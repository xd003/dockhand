import { json } from '@sveltejs/kit';
import { parseEnvFileForForm } from '$lib/utils/env-file-values';
import type { RequestHandler } from './$types';
import { authorize } from '$lib/server/authorize';
import { getStackSource, getStackComposePaths, getEnvironment, updateStackSource } from '$lib/server/db';
import { findStackDir } from '$lib/server/stacks';
import { isForbiddenStackPath, holdsForbiddenStackPath, isProtectedPath } from '$lib/server/fs-guard';
import { moveDirEntries } from '$lib/server/stack-relocate-move';
import { existsSync, readdirSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { deniesEnvScope } from '$lib/server/env-scope';
import { parseComposePathsColumn } from '$lib/server/compose-files';

import { hawserStackFiles } from '$lib/server/hawser-stack-files';
import { ensureHawserStackFilesReady } from '$lib/server/hawser-stack-file-migration';
import { isHawserConnection } from '$lib/server/stacks';
/**
 * POST /api/stacks/[name]/relocate
 *
 * @openapi
 * summary: Move all stack files from the old directory to a new location, update the stored compose/env paths, and return the refreshed compose/env content
 * path: name:string! Stack name (from GET /api/stacks)
 * query: env:integer Environment ID the stack belongs to (from GET /api/environments)
 * body: {oldDir:string!, newComposePath:string!, newEnvPath:string}
 * body-example: {"oldDir":"/opt/stacks/old","newComposePath":"/opt/stacks/web/compose.yaml","newEnvPath":"/opt/stacks/web/.env"}
 * resp-200: {success:boolean!, movedFiles:array<string>!, errors:array<string>, composeContent:string!, rawEnvContent:string!, envVars:array<{key:string!, value:string!, isSecret:boolean!}>!}
 * resp-200-example: {"success":true,"movedFiles":["compose.yaml",".env"],"composeContent":"services: {}","rawEnvContent":"FOO=bar\n","envVars":[{"key":"FOO","value":"bar","isSecret":false}]}
 * resp-400: oldDir and newComposePath are required, or the source directory does not exist
 * resp-403: Permission denied (requires stacks:edit; administrators only under Enterprise RBAC), a supplied path is not allowed, or oldDir is not the stack's current directory, or the environment is missing or out of scope (Enterprise non-admin)
 * resp-404: No stack source row for this name and environment
 * resp-409: On Hawser, the old directory is not the agent-bound stack root (the agent moves only its own STACKS_DIR leaves; relative bind paths may change)
 * resp-500: Failed to relocate stack
 */
export const POST: RequestHandler = async ({ params, request, url, cookies }) => {
	const auth = await authorize(cookies);
	const { name } = params;
	const envId = url.searchParams.get('env');
	const envIdNum = envId ? parseInt(envId) : undefined;
	if (auth.authEnabled && !(await auth.can('stacks', 'edit', envIdNum))) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}
	if (await deniesEnvScope(auth, envIdNum)) {
		return json({ error: 'Access denied to this environment' }, { status: 403 });
	}
	// Adopting or moving a stack points it at files on the host Dockhand runs on, which every
	// environment shares: admin-only under RBAC, like browsing that host.
	if (auth.authEnabled && auth.isEnterprise && !auth.isAdmin) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}

	try {
		const body = await request.json();
		const { oldDir, newComposePath, newEnvPath } = body;

		if (!oldDir || !newComposePath) {
			return json({ error: 'oldDir and newComposePath are required' }, { status: 400 });
		}
		const environment = envIdNum ? await getEnvironment(envIdNum) : null;
		if (isHawserConnection(environment)) {
			const source = await getStackSource(name, envIdNum);
			if (!source) return json({ error: 'Stack not found' }, { status: 404 });
			await ensureHawserStackFilesReady(name, envIdNum!);
			const files = await hawserStackFiles(envIdNum!, name);
			const { root } = await files.binding();
			if (oldDir !== root) return json({ error: 'Source is not the bound Hawser stack directory' }, { status: 409 });
			const nextRoot = dirname(newComposePath);
			const oldCompose = source.composePath || join(root, 'compose.yaml');
			const relCompose = relative(root, oldCompose);
			if (join(nextRoot, relCompose) !== newComposePath) return json({ error: 'Relocation must preserve Compose file names and relative layout' }, { status: 400 });
			const oldPaths = getStackComposePaths(source);
			const nextPaths = oldPaths.map((path) => join(nextRoot, relative(root, path)));
			const nextEnv = source.envPath === '' ? '' : newEnvPath || (source.envPath ? join(nextRoot, relative(root, source.envPath)) : null);
			if (nextEnv && !nextEnv.startsWith(`${nextRoot}/`)) return json({ error: 'Environment file must remain inside the bound stack directory' }, { status: 400 });
			const entries = await files.list();
			await files.relocate(nextRoot);
			try {
				if (!await updateStackSource(name, envIdNum ?? null, {
					composePath: newComposePath, composePaths: nextPaths.length ? nextPaths : null,
					envPath: nextEnv, fileLocation: 'hawser'
				})) throw new Error('Stack source no longer exists');
			} catch (error) {
				await files.relocate(root).catch(() => {});
				throw error;
			}
			const composeContent = new TextDecoder().decode((await files.read(relative(nextRoot, newComposePath))).content);
			let rawEnvContent = '';
			if (nextEnv) {
				try { rawEnvContent = new TextDecoder().decode((await files.read(relative(nextRoot, nextEnv))).content); }
				catch (error) {
					if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error;
				}
			}
			const envVars = parseEnvFileForForm(rawEnvContent).map(({ key, value }) => ({ key, value, isSecret: false }));
			return json({ success: true, movedFiles: entries.map((entry) => entry.path), composeContent, rawEnvContent, envVars, relativeBindWarning: 'Verify relative bind paths on the Hawser host after moving this stack.' });
		}

		const newDir = dirname(newComposePath);

		// Every caller-supplied path is read from / written to / deleted below, so they must
		// not reach Dockhand's own secrets (.encryption_key, db/, /proc) nor the system roots
		// (/etc, /root) where a moved file becomes a cron unit or a home-dir payload.
		// isProtectedPath carries the /etc,/root block; isForbiddenStackPath carries the
		// Dockhand-secret block. Both match the compose-path guard (validateStackPath), so a
		// stack's files may not sit under /etc or /root anywhere in Dockhand - including as the
		// oldDir of a stack adoption admitted one there before this guard existed; such a stack
		// is then view/edit/relocate-locked, the consistent cost of blocking the write vector.
		for (const p of [oldDir, newComposePath, newDir, newEnvPath].filter(Boolean)) {
			if (isForbiddenStackPath(p) || isProtectedPath(p)) {
				return json({ error: 'Path is not allowed' }, { status: 403 });
			}
		}
		// Every entry of oldDir is moved into newDir, so neither may hold a protected
		// location (DATA_DIR holds db/ and the key; / holds /proc).
		if (holdsForbiddenStackPath(oldDir) || holdsForbiddenStackPath(newDir)) {
			return json({ error: 'Path is not allowed' }, { status: 403 });
		}

		// Relocate only manages an existing stack's own source row. Reject an unknown
		// stack name up front so this can't be used as a generic move/read primitive
		// against an arbitrary route name.
		const source = await getStackSource(name, envIdNum ?? null);
		if (!source) {
			return json({ error: 'Stack not found' }, { status: 404 });
		}

		// Only this stack's own directory can be moved; the target may be anywhere allowed.
		const currentDir = source.composePath ? dirname(source.composePath) : await findStackDir(name, envIdNum ?? null);
		if (!currentDir || resolve(oldDir) !== resolve(currentDir)) {
			return json({ error: 'oldDir must be the stack\'s current directory' }, { status: 403 });
		}

		// Verify old directory exists
		if (!existsSync(oldDir)) {
			return json({ error: 'Source directory does not exist' }, { status: 400 });
		}

		// Create new directory if it doesn't exist
		if (!existsSync(newDir)) {
			mkdirSync(newDir, { recursive: true });
		}

		const { movedFiles, errors } = moveDirEntries(oldDir, newDir);

		// Remove old directory if it's now empty
		try {
			const remaining = readdirSync(oldDir);
			if (remaining.length === 0) {
				rmSync(oldDir, { recursive: true, force: true });
			}
		} catch {
			// Ignore errors when checking/removing old directory
		}

		// A configured Compose list moves with its files; the caller may also have
		// renamed the primary. An implicit single-file stack stays implicit.
		const oldPaths = parseComposePathsColumn(source.composePaths);
		const nextPaths = oldPaths.length > 0
			? oldPaths.map((path, index) => {
				if (index === 0) return newComposePath;
				const rel = relative(oldDir, path);
				return rel && !rel.startsWith('..') && !isAbsolute(rel) ? join(newDir, rel) : path;
			})
			: undefined;
		await updateStackSource(name, envIdNum ?? null, {
			composePath: newComposePath,
			...(nextPaths ? { composePaths: nextPaths } : {}),
			envPath: newEnvPath || null,
			...(source.projectDir ? { projectDir: newDir } : {})
		});

		// Read content from new location
		let composeContent = '';
		let rawEnvContent = '';
		const envVars: { key: string; value: string; isSecret: boolean }[] = [];

		// Read compose file. Guarded again: an entry moved into place can be a link.
		if (existsSync(newComposePath) && !isForbiddenStackPath(newComposePath) && !isProtectedPath(newComposePath)) {
			composeContent = readFileSync(newComposePath, 'utf-8');
		}

		// Read env file if it exists. Re-guard the resolved path: when newEnvPath is
		// omitted the fallback is join(newDir, '.env'), which readFileSync would follow
		// through a final symlink - so guard it here too, matching the explicit form.
		const envFilePath = newEnvPath || join(newDir, '.env');
		if (existsSync(envFilePath) && !isForbiddenStackPath(envFilePath) && !isProtectedPath(envFilePath)) {
			rawEnvContent = readFileSync(envFilePath, 'utf-8');

			for (const { key, value } of parseEnvFileForForm(rawEnvContent)) {
				envVars.push({ key, value, isSecret: false });
			}
		}

		return json({
			success: true,
			movedFiles,
			errors: errors.length > 0 ? errors : undefined,
			composeContent,
			rawEnvContent,
			envVars
		});
	} catch (error: any) {
		console.error(`Error relocating stack ${name}:`, error);
		return json({ error: error.message || 'Failed to relocate stack' }, { status: 500 });
	}
};
