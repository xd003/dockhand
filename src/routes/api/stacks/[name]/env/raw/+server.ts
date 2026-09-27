import { json } from '@sveltejs/kit';
import { isValidStackName } from '$lib/server/stack-name-guard';
import { findStackDir, getStackDir, getStackComposeFile, hawserRelativeFilePath } from '$lib/server/stacks';
import { gitStackEnvFileRelPath } from '$lib/server/git-stack-env-path';
import { isSopsDotenv } from '$lib/server/secretproviders/sops-core';
import { getStackSource, getEnvironment } from '$lib/server/db';
import { authorize } from '$lib/server/authorize';
import { existsSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { isForbiddenStackPath, isProtectedPath } from '$lib/server/fs-guard';
import { join, dirname } from 'node:path';
import type { RequestHandler } from './$types';
import { deniesEnvScope } from '$lib/server/env-scope';
import { checkExpectedHash, stackFileHash } from '$lib/server/stack-file-conflict-core';
import { hawserStackFiles } from '$lib/server/hawser-stack-files';
import { ensureHawserStackFilesReady } from '$lib/server/hawser-stack-file-migration';

async function remoteEnv(name: string, envId: number | null) {
	const source = await getStackSource(name, envId);
	if (!source || envId == null) return null;
	const env = await getEnvironment(envId);
	if (env?.connectionType !== 'hawser-standard' && env?.connectionType !== 'hawser-edge') return null;
	await ensureHawserStackFilesReady(name, envId);
	const files = await hawserStackFiles(envId, name);
	const { root } = await files.binding();
	const current = await getStackSource(name, envId);
	return { files, root, path: current?.envPath || join(dirname(current?.composePath || join(root, 'compose.yaml')), '.env'), noEnvFile: current?.envPath === '' };
}

async function resolveEnvFilePath(stackName: string, envId: number | null): Promise<{ path: string | null; noEnvFile: boolean }> {
	const source = await getStackSource(stackName, envId);

	if (source?.envPath === '') return { path: null, noEnvFile: true };
	if (source?.envPath) return { path: source.envPath, noEnvFile: false };

	// This resolver converts Git's repository-relative compose paths into paths
	// in the copied stack directory. Older stack_sources rows may be relative too.
	const composeResult = await getStackComposeFile(stackName, envId ?? undefined);
	if (composeResult.success && composeResult.composePath) {
		return { path: join(dirname(composeResult.composePath), '.env'), noEnvFile: false };
	}

	const stackDir = await findStackDir(stackName, envId);
	return { path: stackDir ? join(stackDir, '.env') : null, noEnvFile: false };
}

/**
 * GET /api/stacks/[name]/env/raw?env=X
 *
 * @openapi
 * summary: Get the raw .env file content as-is (comments and formatting preserved) for a stack
 * description: For a git stack with an additional env file that is not SOPS-encrypted, `additionalName` and `additionalContent` carry that file as the deploy placed it in the stack directory; the deploy applies it after `content` and before the stack's overrides. `hash` identifies the .env as read; send it back as `expectedHash` on PUT to refuse a write over a file changed since.
 * path: name:string! Stack name (from GET /api/stacks)
 * query: env:integer Environment ID the stack belongs to (from GET /api/environments)
 * resp-400: Invalid stack name (or malformed request body)
 * resp-200: {content:string!, hash:string, noEnvFile:boolean, additionalName:string, additionalContent:string}
 * resp-200-example: {"content":"FOO=bar\n# comment\nBAZ=qux\n","hash":"3f2a..."}
 * resp-403: Permission denied (requires stacks:view, or environment access denied on enterprise), or the env file path is a protected location
 * resp-503: Env file could not be read (e.g. the Hawser agent is offline, must be upgraded, or migration is pending); agent 4xx statuses are passed through
 */
export const GET: RequestHandler = async ({ params, url, cookies }) => {
	const auth = await authorize(cookies);
	const envId = url.searchParams.get('env');
	const envIdNum = envId ? parseInt(envId) : null;

	// Permission check with environment context
	if (auth.authEnabled && !await auth.can('stacks', 'view', envIdNum ?? undefined)) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}

	// Environment access check (enterprise only)
	if (envIdNum && auth.isEnterprise && !await auth.canAccessEnvironment(envIdNum)) {
		return json({ error: 'Access denied to this environment' }, { status: 403 });
	}

	try {
		// Validate the name shape before it is used in a filesystem path.
		const stackName = params.name;
		if (!isValidStackName(stackName)) {
			return json({ error: 'Invalid stack name' }, { status: 400 });
		}
		const remote = await remoteEnv(stackName, envIdNum);
		if (remote) {
			if (remote.noEnvFile) return json({ content: '', noEnvFile: true });
			try {
				const file = await remote.files.read(hawserRelativeFilePath(remote.root, remote.path));
				return json({ content: new TextDecoder().decode(file.content), revision: file.revision });
			} catch (error) {
				if (error && typeof error === 'object' && 'status' in error && error.status === 404) return json({ content: '' });
				throw error;
			}
		}

		const { path: envFilePath, noEnvFile } = await resolveEnvFilePath(stackName, envIdNum);
		if (noEnvFile) {
			return json({ content: '', noEnvFile: true });
		}

		let content = '';
		// The stored path is client-chosen; never read or write a protected location through it.
		// isProtectedPath adds /etc,/root on top of isForbiddenStackPath's /proc + Dockhand
		// secrets, matching the compose-path guard so a stored envPath cannot read a home dir.
		if (envFilePath && (isForbiddenStackPath(envFilePath) || isProtectedPath(envFilePath))) {
			return json({ error: 'Env file path is not allowed' }, { status: 403 });
		}
		if (envFilePath && existsSync(envFilePath)) {
			try {
				content = readFileSync(envFilePath, 'utf-8');
			} catch {
				// File read failed
			}
		}

		// A git stack's configured env file, which the deploy applies on top of the .env.
		const rel = source?.gitStack ? gitStackEnvFileRelPath(source.gitStack) : null;
		if (rel) {
			const additionalPath = join(await getStackDir(stackName, envIdNum), rel);
			if (additionalPath !== envFilePath && existsSync(additionalPath) && !isForbiddenStackPath(additionalPath) && !isProtectedPath(additionalPath)) {
				try {
					const additionalContent = readFileSync(additionalPath, 'utf-8');
					// A SOPS file holds ciphertext and metadata, not the values the deploy applies.
					if (!isSopsDotenv(additionalContent)) return json({ content, hash: stackFileHash(content), additionalName: rel, additionalContent });
				} catch {
					// Unreadable: show the .env alone
				}
			}
		}

		return json({ content, hash: stackFileHash(content) });
	} catch (error) {
		console.error('Error getting raw env file:', error);
		const agentStatus = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : null;
		if (agentStatus) return json({ error: error instanceof Error ? error.message : 'Failed to get environment file' }, { status: agentStatus });
		return json({ error: error instanceof Error ? error.message : 'Failed to get environment file' }, { status: 503 });
	}
};

/**
 * PUT /api/stacks/[name]/env/raw?env=X
 *
 * @openapi
 * summary: Write raw .env file content for a stack (to the Hawser agent's stack directory on Hawser environments); empty content deletes the .env file, and masked "***" placeholders are rejected to avoid corrupting secrets
 * path: name:string! Stack name (from GET /api/stacks)
 * query: env:integer Environment ID the stack belongs to (from GET /api/environments)
 * description: With `expectedHash` (the `hash` from GET) the write is refused with 409 when the .env on disk no longer matches it, so a change made outside Dockhand is not overwritten. Without it the file is written as before.
 * body: {content:string!, expectedHash:string}
 * body-example: {"content":"FOO=bar\nBAZ=qux\n","expectedHash":"3f2a..."}
 * resp-200: {success:boolean!, hash:string, noEnvFile:boolean, deleted:boolean}
 * resp-200-example: {"success":true,"hash":"9c1e..."}
 * resp-400: Invalid body (content string required, expectedHash must be a string) or refusal to write a masked "***" placeholder
 * resp-409: The .env file changed on disk since it was read (expectedHash does not match); the body carries the current `hash`
 * resp-403: Permission denied (requires stacks:edit, or environment access denied on enterprise), or the env file path is a protected location, or the environment is missing or out of scope (Enterprise non-admin)
 * resp-503: Env file could not be written (e.g. the Hawser agent is offline or must be upgraded); a stale revision returns the agent's 409
 */
export const PUT: RequestHandler = async ({ params, url, cookies, request }) => {
	const auth = await authorize(cookies);
	const envId = url.searchParams.get('env');
	const envIdNum = envId ? parseInt(envId) : null;

	// Permission check with environment context
	if (auth.authEnabled && !await auth.can('stacks', 'edit', envIdNum ?? undefined)) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}

	// Environment access check (enterprise only)
	if (await deniesEnvScope(auth, envIdNum)) {
		return json({ error: 'Access denied to this environment' }, { status: 403 });
	}

	try {
		// Validate the name shape before it is used in a filesystem path.
		const stackName = params.name;
		if (!isValidStackName(stackName)) {
			return json({ error: 'Invalid stack name' }, { status: 400 });
		}
		const body = await request.json();
		if (typeof body.content !== 'string') return json({ error: 'Invalid request body: content string required' }, { status: 400 });
		const remote = await remoteEnv(stackName, envIdNum);
		if (remote) {
			if (remote.noEnvFile) return json({ success: true, noEnvFile: true });
			if (body.content.match(/^[A-Za-z_][A-Za-z0-9_]*=\*\*\*$/m)) return json({ error: 'Cannot write masked placeholder "***" to .env file' }, { status: 400 });
			const path = hawserRelativeFilePath(remote.root, remote.path);
			let revision: string | undefined;
			try { revision = (await remote.files.stat(path)).revision; }
			catch (error) {
				if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error;
			}
			if (!body.content.trim()) {
				if (revision) await remote.files.delete(path, revision);
				return json({ success: true, deleted: !!revision });
			}
			await remote.files.write(path, Buffer.from(body.content.endsWith('\n') ? body.content : `${body.content}\n`), revision);
			return json({ success: true });
		}

		if (typeof body.content !== 'string') {
			return json({ error: 'Invalid request body: content string required' }, { status: 400 });
		}

		const { path: envFilePath, noEnvFile } = await resolveEnvFilePath(stackName, envIdNum);
		if (noEnvFile) {
			return json({ success: true, noEnvFile: true });
		}

		// The stored path is client-chosen; never read or write a protected location through it.
		// isProtectedPath adds /etc,/root so a stored envPath cannot write a cron unit or a
		// home-dir payload (the arbitrary-write vector), matching the compose-path guard.
		if (envFilePath && (isForbiddenStackPath(envFilePath) || isProtectedPath(envFilePath))) {
			return json({ error: 'Env file path is not allowed' }, { status: 403 });
		}
		// Only write if we have a valid path
		if (!envFilePath) {
			return json({ success: true });
		}

		const current = existsSync(envFilePath) ? readFileSync(envFilePath, 'utf-8') : '';
		const check = checkExpectedHash(body.expectedHash, current);
		if (check === 'invalid') {
			return json({ error: 'Invalid request body: expectedHash must be a string' }, { status: 400 });
		}
		if (check === 'conflict') {
			return json({ error: 'The .env file changed on disk since it was opened', conflict: 'env', hash: stackFileHash(current) }, { status: 409 });
		}

		let content = body.content;

		// If content is empty, delete the .env file instead of writing empty file
		if (!content || !content.trim()) {
			if (existsSync(envFilePath)) {
				rmSync(envFilePath);
				return json({ success: true, deleted: true, hash: stackFileHash('') });
			}
			return json({ success: true, hash: stackFileHash('') });
		}

		// Guard against writing masked secret placeholders (would corrupt the file)
		if (content.match(/^[A-Za-z_][A-Za-z0-9_]*=\*\*\*$/m)) {
			return json({
				error: 'Cannot write masked placeholder "***" to .env file - this would corrupt secret values'
			}, { status: 400 });
		}

		// Ensure content ends with newline
		if (!content.endsWith('\n')) {
			content += '\n';
		}

		writeFileSync(envFilePath, content);

		return json({ success: true, hash: stackFileHash(content) });
	} catch (error) {
		console.error('Error saving raw env file:', error);
		const agentStatus = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : null;
		if (agentStatus) return json({ error: error instanceof Error ? error.message : 'Failed to save environment file' }, { status: agentStatus });
		return json({ error: error instanceof Error ? error.message : 'Failed to save environment file' }, { status: 503 });
	}
};
