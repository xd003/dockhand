import { existsSync, rmSync, readFileSync, mkdirSync, writeFileSync, renameSync, cpSync, readdirSync } from 'node:fs';
import { join, resolve, dirname, basename, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
	getGitStack,
	getGitRepository,
	getGitCredential,
	updateGitStack,
	getEnvironment
} from './db';
import { assertSafeGitRef, repoFilePath } from './git-url-safety';
import { isPathUnderRoot } from './stack-path-utils';
import { parseComposePathsColumn, firstComposePathOutsideDir } from './compose-files';
import { SYNC_IN_PROGRESS_ERROR, isConcurrentSyncSkip } from '../utils/git-deploy-gating';
import {
	buildGitEnv,
	buildRepoUrl,
	execGit,
	getChangedFilesInDir,
	computeSyncDeletionPlan,
	publishesTrackedGitFilesOnly,
	notifyGitSync,
	getGitReposDir,
	stackRepoPath,
	parseEnvFileContent,
	listEnvFilesInRepo,
	readEnvFileContentInRepo,
	readComposeFilesInRepo,
	type SyncResult,
	type ProgressCallback,
	type DeployGitStackResult,
	type GitEngine
} from './git';
import { cleanupSshKey } from './git-ssh-key';
import { deployStackFromSync } from './git-deploy-shared';
import { withGitRepositoryMutationLock } from './git-stack-files';
import { notifyStackDeploy, withStackLock } from './stacks';
import { placeEnvFileInSourceDir } from './git-env-file-place';
import { reviewBaseDir } from './git-review-core';
import type { DeployGitStackOpts } from '../utils/git-deploy-gating';

// Generous per-clone bound: a frozen network/SSH connection must not hold a
// webhook/worker slot forever (the subprocess is SIGKILLed on timeout).
const STACK_CLONE_TIMEOUT_MS = 10 * 60 * 1000;
const PENDING_CLONE_PREFIX = 'pending-';
const PENDING_CLONE_TOKEN = /^[a-f0-9-]+$/;
const PENDING_CLONE_METADATA_SUFFIX = '.json';
// Unadopted create-flow checkouts are removed after this long.
const PENDING_CLONE_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_CLONE_MARKER = '.dockhand-pending-clone.json';

interface PendingCloneRecord {
	token: string;
	repositoryId: number;
	branch: string;
	createdAt: number;
}

function pendingClonePath(token: string): string {
	return join(getGitReposDir(), `${PENDING_CLONE_PREFIX}${token}`);
}

function pendingCloneMetadataPath(token: string): string {
	return join(getGitReposDir(), `${PENDING_CLONE_PREFIX}${token}${PENDING_CLONE_METADATA_SUFFIX}`);
}

function readPendingClone(token: string): PendingCloneRecord | null {
	if (!PENDING_CLONE_TOKEN.test(token)) return null;
	try {
		const record = JSON.parse(readFileSync(pendingCloneMetadataPath(token), 'utf-8')) as PendingCloneRecord;
		if (
			record.token !== token ||
			typeof record.repositoryId !== 'number' ||
			typeof record.branch !== 'string' ||
			typeof record.createdAt !== 'number' ||
			record.createdAt < Date.now() - PENDING_CLONE_TTL_MS ||
			!existsSync(pendingClonePath(token))
		) return null;
		return record;
	} catch {
		return null;
	}
}

function cleanupPendingClone(token: string): void {
	try { rmSync(pendingClonePath(token), { recursive: true, force: true }); } catch { /* best effort */ }
	try { rmSync(pendingCloneMetadataPath(token), { force: true }); } catch { /* best effort */ }
}

export function discardPendingGitClone(token: string, repositoryId: number): void {
	const record = readPendingClone(token);
	if (record?.repositoryId === repositoryId) cleanupPendingClone(token);
}

/** Remove expired or invalid create-flow checkouts without touching stack-owned clones. */
function cleanupPendingGitClones(): void {
	try {
		for (const name of readdirSync(getGitReposDir())) {
			if (!name.startsWith(PENDING_CLONE_PREFIX) || !name.endsWith(PENDING_CLONE_METADATA_SUFFIX)) continue;
			const token = name.slice(PENDING_CLONE_PREFIX.length, -PENDING_CLONE_METADATA_SUFFIX.length);
			if (!readPendingClone(token)) cleanupPendingClone(token);
		}
	} catch {
		// Cleanup is opportunistic; clone and deployment correctness do not depend on it.
	}
}

/** Clone a repository for the Git-stack create flow, outside any stack directory. */
export async function cloneGitRepositoryToPending(
	repositoryId: number,
	branchOverride?: string | null
): Promise<{ success: boolean; token?: string; commit?: string; error?: string }> {
	cleanupPendingGitClones();
	const repo = await getGitRepository(repositoryId);
	if (!repo) return { success: false, error: 'Repository not found' };

	const branch = branchOverride?.trim() || repo.branch;
	const credential = repo.credentialId ? await getGitCredential(repo.credentialId) : null;
	const token = randomUUID();
	const clonePath = pendingClonePath(token);
	const env = await buildGitEnv(credential);
	try {
		assertSafeGitRef(branch);
		const repoUrl = buildRepoUrl(repo.url, credential);
		const result = await execGit(
			['clone', '--filter=blob:none', '--branch', branch, repoUrl, clonePath],
			process.cwd(),
			env,
			STACK_CLONE_TIMEOUT_MS
		);
		if (result.code !== 0) {
			cleanupPendingClone(token);
			return { success: false, error: `Git clone failed: ${result.stderr}` };
		}

		const commitResult = await execGit(['rev-parse', 'HEAD'], clonePath, env);
		const commit = commitResult.code === 0 ? commitResult.stdout.trim() : undefined;
		const record: PendingCloneRecord = { token, repositoryId, branch, createdAt: Date.now() };
		writeFileSync(pendingCloneMetadataPath(token), JSON.stringify(record));
		return { success: true, token, commit };
	} catch (error: any) {
		cleanupPendingClone(token);
		return { success: false, error: error?.message || String(error) };
	} finally {
		cleanupSshKey(credential, env);
	}
}

/** Resolve a pending checkout only when its token belongs to the requested repo. */
export function getPendingGitClonePath(token: string, repositoryId: number): string | null {
	const record = readPendingClone(token);
	return record?.repositoryId === repositoryId ? pendingClonePath(token) : null;
}

/** Move a pending checkout into its stack-owned location before first deploy. */
export async function adoptPendingGitClone(
	stackId: number,
	token: string
): Promise<{ success: boolean; path?: string; error?: string }> {
	const gitStack = await getGitStack(stackId);
	const record = readPendingClone(token);
	if (!gitStack || !record || record.repositoryId !== gitStack.repositoryId) {
		return { success: false, error: 'Pending repository checkout is invalid or expired' };
	}

	const destination = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	if (existsSync(destination)) {
		return { success: false, error: 'The stack repository directory already exists' };
	}

	try {
		mkdirSync(dirname(destination), { recursive: true });
		try {
			renameSync(pendingClonePath(token), destination);
		} catch (error: any) {
			if (error?.code !== 'EXDEV') throw error;
			cpSync(pendingClonePath(token), destination, { recursive: true, force: false });
			rmSync(pendingClonePath(token), { recursive: true, force: true });
		}
		writeFileSync(join(destination, PENDING_CLONE_MARKER), JSON.stringify({ repositoryId: record.repositoryId, branch: record.branch }));
		rmSync(pendingCloneMetadataPath(token), { force: true });
		return { success: true, path: destination };
	} catch (error: any) {
		return { success: false, error: error?.message || String(error) };
	}
}

function isAdoptedPendingClone(repoPath: string, repositoryId: number): boolean {
	try {
		const marker = JSON.parse(readFileSync(join(repoPath, PENDING_CLONE_MARKER), 'utf-8')) as { repositoryId?: number };
		return marker.repositoryId === repositoryId;
	} catch {
		return false;
	}
}

function consumeAdoptedPendingClone(repoPath: string): void {
	try { rmSync(join(repoPath, PENDING_CLONE_MARKER), { force: true }); } catch { /* best effort */ }
}

/**
 * Stack ids with a stack-engine deploy in flight. syncGitStack clears
 * `syncStatus` to 'synced' BEFORE the deploy phase runs (cpSync + docker
 * compose), so the per-stack migration drain cannot rely on that status column
 * alone to detect a running deploy. Mirrors the centralized engine's coalesce
 * slots (F15).
 */
const activeStackDeployIds = new Set<number>();

/** Stack ids with a stack-engine deploy in flight (per-stack migration drain). */
export function getActiveStackDeployIds(): number[] {
	return [...activeStackDeployIds];
}

/**
 * Stack (per-stack) clone path:
 *  - git-repos/stack-<id> (fallback / older stacks)
 *  - git-repos/<envName>/<stackName> (env-scoped, consistent with internal stacks)
 * Exported for the stack delete-preview route (upstream) to resolve the git dir
 * it will report as removed.
 */
export async function getStackRepoPath(stackId: number, stackName?: string, environmentId?: number | null): Promise<string> {
	if (stackName && environmentId) {
		// Use old path if it already exists (backward compat), otherwise use name-based path
		const oldPath = join(getGitReposDir(), `stack-${stackId}`);
		if (existsSync(oldPath)) {
			return oldPath;
		}
		// Format: envName/stackName (e.g. production/webapp) - consistent with internal stacks
		const env = await getEnvironment(environmentId);
		return stackRepoPath(stackId, env ? env.name : String(environmentId), stackName);
	}
	return stackRepoPath(stackId);
}

/**
 * Get the current commit hash from a repo path (if it exists).
 * Used to detect if repo was updated after re-clone.
 */
async function getPreviousCommit(repoPath: string, env: Record<string, string>): Promise<string | null> {
	if (!existsSync(repoPath)) {
		return null;
	}
	try {
		const result = await execGit(['rev-parse', 'HEAD'], repoPath, env);
		return result.code === 0 ? result.stdout.trim() : null;
	} catch {
		return null;
	}
}

export async function syncGitStack(stackId: number, _onProgress?: ProgressCallback): Promise<SyncResult> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) return { success: false, error: 'Git stack not found' };
	return withGitRepositoryMutationLock(gitStack.repositoryId, () => syncGitStackUnlocked(stackId, _onProgress));
}

async function syncGitStackUnlocked(stackId: number, _onProgress?: ProgressCallback): Promise<SyncResult> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		return { success: false, error: 'Git stack not found' };
	}

	const logPrefix = `[Stack:${gitStack.stackName}]`;
	console.log(`${logPrefix} ========================================`);
	console.log(`${logPrefix} SYNC GIT STACK START`);
	console.log(`${logPrefix} ========================================`);
	console.log(`${logPrefix} Stack ID:`, stackId);
	console.log(`${logPrefix} Stack name:`, gitStack.stackName);
	console.log(`${logPrefix} Repository ID:`, gitStack.repositoryId);
	console.log(`${logPrefix} Compose path:`, gitStack.composePath);
	console.log(`${logPrefix} Env file path:`, gitStack.envFilePath || '(none)');
	console.log(`${logPrefix} Environment ID:`, gitStack.environmentId);

	// Check if sync is already in progress
	if (gitStack.syncStatus === 'syncing') {
		console.log(`${logPrefix} ERROR: Sync already in progress`);
		return { success: false, error: SYNC_IN_PROGRESS_ERROR };
	}

	const repo = await getGitRepository(gitStack.repositoryId);
	if (!repo) {
		console.log(`${logPrefix} ERROR: Repository not found`);
		return { success: false, error: 'Repository not found' };
	}

	console.log(`${logPrefix} Repository URL:`, repo.url);
	console.log(`${logPrefix} Repository branch:`, repo.branch);

	const credential = repo.credentialId ? await getGitCredential(repo.credentialId) : null;
	const repoPath = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	const env = await buildGitEnv(credential);

	console.log(`${logPrefix} Local repo path:`, repoPath);
	console.log(`${logPrefix} Has credential:`, !!credential);

	try {
		// Update sync status
		await updateGitStack(stackId, { syncStatus: 'syncing', syncError: null });

		let updated = false;
		let currentCommit = '';

		// A newly-created stack may already own a checkout moved from the create-flow
		// pending directory. Consume it once instead of cloning the repository again.
		const adoptedPendingClone = isAdoptedPendingClone(repoPath, gitStack.repositoryId);
		// Always re-clone normal stack syncs to ensure clean state (handles branch/URL/
		// credential changes and force pushes). Blobless clones fetch commits but load
		// blobs on demand. Fall back to DB lastCommit when the repo was deleted (#693).
		const previousCommit = adoptedPendingClone ? null : await getPreviousCommit(repoPath, env) ?? gitStack.lastCommit ?? null;
		if (existsSync(repoPath) && !adoptedPendingClone) {
			console.log(`${logPrefix} Removing existing clone for fresh sync...`);
			rmSync(repoPath, { recursive: true, force: true });
		}

		if (adoptedPendingClone) {
			console.log(`${logPrefix} Using repository checkout moved from the create flow`);
		} else {
			console.log(`${logPrefix} Cloning repository...`);
			assertSafeGitRef(repo.branch);
			const repoUrl = buildRepoUrl(repo.url, credential);

			const result = await execGit(
				['clone', '--filter=blob:none', '--branch', repo.branch, repoUrl, repoPath],
				process.cwd(),
				env,
				STACK_CLONE_TIMEOUT_MS
			);
			console.log(`${logPrefix} Clone exit code:`, result.code);
			if (result.stdout) console.log(`${logPrefix} Clone stdout:`, result.stdout);
			if (result.stderr) console.log(`${logPrefix} Clone stderr:`, result.stderr);

			if (result.code !== 0) {
				// Clean up partial clone directory on failure
				if (existsSync(repoPath)) {
					rmSync(repoPath, { recursive: true, force: true });
				}
				throw new Error(`Git clone failed: ${result.stderr}`);
			}
		}

		// Check if commit changed
		const newCommitResult = await execGit(['rev-parse', 'HEAD'], repoPath, env);
		const newCommit = newCommitResult.stdout.trim();
		// Normalize to 7-char short hash for comparison (DB stores 7-char, git returns 40-char)
		const commitChanged = previousCommit?.substring(0, 7) !== newCommit.substring(0, 7);
		console.log(`${logPrefix} Previous commit: ${previousCommit || '(none)'}, new commit: ${newCommit.substring(0, 7)}, commit changed: ${commitChanged}`);

		// Check if any files in the compose file's directory have changed
		// This catches changes to the compose file, env files, and any other referenced files
		// (e.g., config files, scripts, additional env files)
		let changedFiles: string[] = [];
		if (commitChanged) {
			// Use contextDir if set, otherwise fall back to compose file's directory
			const diffDirRelative = gitStack.contextDir || dirname(gitStack.composePath);
			console.log(`${logPrefix} Checking for changes in directory: ${diffDirRelative || '(root)'}`);

			const diffResult = await getChangedFilesInDir(
				repoPath,
				previousCommit,
				newCommit,
				diffDirRelative || '.',
				env
			);

			updated = diffResult.changed;
			changedFiles = diffResult.files;

			if (diffResult.error) {
				console.log(`${logPrefix} Diff error: ${diffResult.error}`);
			}

			if (changedFiles.length > 0) {
				console.log(`${logPrefix} Changed files (${changedFiles.length}):`);
				for (const file of changedFiles) {
					console.log(`${logPrefix}   - ${file}`);
				}
			} else {
				console.log(`${logPrefix} No files changed in stack directory`);
			}
		} else {
			updated = false;
			console.log(`${logPrefix} No commit change, skipping file diff`);
		}

		// Get current commit hash
		const commitResult = await execGit(['rev-parse', 'HEAD'], repoPath, env);
		currentCommit = commitResult.stdout.substring(0, 7);
		console.log(`${logPrefix} Current commit:`, currentCommit);

		// Read the compose file
		const composePath = repoFilePath(repoPath, gitStack.composePath, "Compose path");
		console.log(`${logPrefix} Reading compose file from:`, composePath);
		if (!existsSync(composePath)) {
			console.log(`${logPrefix} ERROR: Compose file not found at:`, composePath);
			throw new Error(`Compose file not found: ${gitStack.composePath}`);
		}

		const composeContent = readFileSync(composePath, 'utf-8');
		console.log(`${logPrefix} Compose content length:`, composeContent.length, 'chars');

		// Determine the source directory and compose filename
		// If contextDir is set, use it as the source directory (relative to repo root)
		// and compute composeFileName as relative path from contextDir to compose file
		let composeDir: string;
		let composeFileName: string;
		if (gitStack.contextDir) {
			const contextDirAbsolute = resolve(repoPath, gitStack.contextDir);
			// Validate: context dir must be within repo (sep-aware backport — N7)
			if (!isPathUnderRoot(contextDirAbsolute, repoPath)) {
				throw new Error('Context directory must be within the repository');
			}
			// Validate: compose file must be within context directory
			const relCompose = relative(contextDirAbsolute, composePath);
			if (relCompose.startsWith('..') || isAbsolute(relCompose)) {
				throw new Error('Compose file must be within the context directory');
			}
			composeDir = contextDirAbsolute;
			composeFileName = relCompose; // e.g., "apps/myapp/compose.yaml"
		} else {
			composeDir = dirname(composePath);
			composeFileName = basename(gitStack.composePath); // e.g., "docker-compose.yaml"
		}
		console.log(`${logPrefix} Source directory (composeDir):`, composeDir);
		console.log(`${logPrefix} Compose filename:`, composeFileName);

		// Every configured compose file must reside within the copied source
		// directory (contextDir or the primary file's dir) — change detection,
		// the directory copy, and path rebasing all operate on that directory
		// only, so a file outside it can never sync or deploy correctly.
		const configuredPaths = parseComposePathsColumn(gitStack.composePaths);
		const relBaseDir = gitStack.contextDir || dirname(gitStack.composePath);
		const outsidePath = firstComposePathOutsideDir(configuredPaths, relBaseDir);
		if (outsidePath) {
			throw new Error(
				`Configured compose file "${outsidePath}" is outside the source directory "${relBaseDir}". ` +
				`Every compose file must reside within it (adjust contextDir or the file set).`
			);
		}

		// Read env file if configured (optional - don't fail if missing)
		let envFileVars: Record<string, string> | undefined;
		let envFileContent: string | undefined;
		let envFileName: string | undefined;
		if (gitStack.envFilePath) {
			const envFilePath = repoFilePath(repoPath, gitStack.envFilePath, "Env file path");
			console.log(`${logPrefix} Looking for env file at:`, envFilePath);
			if (existsSync(envFilePath)) {
				try {
					console.log(`${logPrefix} Reading env file...`);
					envFileContent = readFileSync(envFilePath, 'utf-8');
					envFileVars = parseEnvFileContent(envFileContent, gitStack.stackName);
					console.log(`${logPrefix} Env file parsed, vars count:`, Object.keys(envFileVars).length);

					envFileName = placeEnvFileInSourceDir(repoPath, composeDir, envFilePath, logPrefix);
					console.log(`${logPrefix} Env filename relative to compose dir:`, envFileName);
				} catch (err) {
					// Log but don't fail - env file is optional
					console.warn(`${logPrefix} Failed to read env file ${gitStack.envFilePath}:`, err);
				}
			} else {
				console.warn(`${logPrefix} Configured env file not found:`, gitStack.envFilePath);
			}
		} else {
			console.log(`${logPrefix} No env file path configured`);
		}

		// Deletion sync (#966): manifest-vs-clone deletion plan
		const deletionData = await computeSyncDeletionPlan({
			logPrefix,
			composeDir,
			composeFileName,
			rawManifest: gitStack.syncedFiles,
			changedInComposeDir: updated,
			diffBaselineCommit: previousCommit,
			sourceDir: reviewBaseDir(gitStack),
			stackId,
			trackedOnly: await publishesTrackedGitFilesOnly(gitStack.stackName, gitStack.environmentId),
			envFileName
		});

		// Update git stack status
		await updateGitStack(stackId, {
			syncStatus: 'synced',
			lastSync: new Date().toISOString(),
			lastCommit: currentCommit,
			syncError: null
		});
		if (adoptedPendingClone) consumeAdoptedPendingClone(repoPath);

		cleanupSshKey(credential, env);

		console.log(`${logPrefix} ----------------------------------------`);
		console.log(`${logPrefix} SYNC GIT STACK COMPLETE`);
		console.log(`${logPrefix} ----------------------------------------`);
		console.log(`${logPrefix} Success: true`);
		console.log(`${logPrefix} Updated:`, updated);
		console.log(`${logPrefix} Changed files:`, changedFiles.length > 0 ? changedFiles.join(', ') : '(none)');
		console.log(`${logPrefix} Commit:`, currentCommit);
		console.log(`${logPrefix} Env file vars count:`, envFileVars ? Object.keys(envFileVars).length : 0);

		return {
			success: true,
			commit: currentCommit,
			composeContent,
			composeDir,
			composeFileName,
			envFileVars,
			envFileName,
			updated,
			changedFiles,
			deletionPlan: deletionData.plan,
			newFiles: deletionData.newFiles,
			newCommitFull: newCommit,
			previousManifest: deletionData.previousManifest,
			sourceDir: deletionData.sourceDir
		};
	} catch (error: any) {
		cleanupSshKey(credential, env);
		await updateGitStack(stackId, {
			syncStatus: 'error',
			syncError: error.message
		});
		console.log(`${logPrefix} SYNC ERROR:`, error.message);
		return { success: false, error: error.message };
	}
}

export async function deployGitStack(
	stackId: number,
	options?: Partial<DeployGitStackOpts>
): Promise<DeployGitStackResult> {
	activeStackDeployIds.add(stackId);
	try {
		return await deployGitStackCore(stackId, options);
	} finally {
		activeStackDeployIds.delete(stackId);
	}
}

async function deployGitStackCore(
	stackId: number,
	options?: Partial<DeployGitStackOpts>
): Promise<DeployGitStackResult> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) return { success: false, error: 'Git stack not found' };
	return withStackLock(gitStack.stackName, () => deployGitStackCoreUnlocked(stackId, options));
}

async function deployGitStackCoreUnlocked(
	stackId: number,
	options?: Partial<DeployGitStackOpts>
): Promise<DeployGitStackResult> {
	const force = options?.force ?? true; // Default to force for backward compatibility

	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		return { success: false, error: 'Git stack not found' };
	}

	const logPrefix = `[Stack:${gitStack.stackName}]`;
	console.log(`${logPrefix} ========================================`);
	console.log(`${logPrefix} DEPLOY GIT STACK START`);
	console.log(`${logPrefix} ========================================`);
	console.log(`${logPrefix} Stack ID:`, stackId);
	console.log(`${logPrefix} Force deploy:`, force);

	// Sync first
	console.log(`${logPrefix} Syncing git repository...`);
	const syncResult = await syncGitStack(stackId);
	if (!syncResult.success) {
		console.log(`${logPrefix} Sync failed:`, syncResult.error);
		const failResult = { success: false, error: syncResult.error };
		// A sync running elsewhere is neither a failed deploy nor a failed sync; that run
		// notifies for itself, so a git_sync_failed here would be a false alarm.
		if (!isConcurrentSyncSkip(syncResult.error)) {
			await notifyStackDeploy(gitStack.stackName, gitStack.environmentId, failResult, true);
			await notifyGitSync(gitStack.stackName, gitStack.environmentId, failResult);
		}
		return failResult;
	}

	console.log(`${logPrefix} Sync successful`);
	console.log(`${logPrefix} Sync result - updated:`, syncResult.updated);
	console.log(`${logPrefix} Sync result - commit:`, syncResult.commit);
	console.log(`${logPrefix} Sync result - env file vars:`, syncResult.envFileVars ? Object.keys(syncResult.envFileVars).length : 0);
	if (syncResult.envFileVars && Object.keys(syncResult.envFileVars).length > 0) {
		console.log(`${logPrefix} Env file var keys:`, Object.keys(syncResult.envFileVars).join(', '));
	}

	// Deploy using the shared post-sync body (git-deploy-shared.ts).
	return deployStackFromSync({
		stackId,
		gitStack,
		opts: {
			force,
			ignoreForceRedeploy: options?.ignoreForceRedeploy ?? false,
			triggeredBy: options?.triggeredBy,
			userId: options?.userId,
			onLine: options?.onLine,
			serviceName: options?.serviceName
		},
		syncResult,
		onLine: options?.onLine,
		logPrefix,
		lockHeld: true
	});
}

export async function deleteGitStackFiles(stackId: number, stackName?: string, environmentId?: number | null): Promise<void> {
	const repoPath = await getStackRepoPath(stackId, stackName, environmentId);
	try {
		if (existsSync(repoPath)) {
			rmSync(repoPath, { recursive: true, force: true });
		}
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error);
		console.error('[Git] Failed to delete git stack files:', errorMsg);
	}
}

export async function deployGitStackWithProgress(
	stackId: number,
	onProgress: ProgressCallback
): Promise<DeployGitStackResult> {
	activeStackDeployIds.add(stackId);
	try {
		return await deployGitStackWithProgressCore(stackId, onProgress);
	} finally {
		activeStackDeployIds.delete(stackId);
	}
}

async function deployGitStackWithProgressCore(
	stackId: number,
	onProgress: ProgressCallback
): Promise<DeployGitStackResult> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		onProgress({ status: 'error', error: 'Git stack not found' });
		return { success: false, error: 'Git stack not found' };
	}
	return withStackLock(gitStack.stackName, () => deployGitStackWithProgressCoreUnlocked(stackId, onProgress));
}

async function deployGitStackWithProgressCoreUnlocked(
	stackId: number,
	onProgress: ProgressCallback
): Promise<DeployGitStackResult> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		onProgress({ status: 'error', error: 'Git stack not found' });
		return { success: false, error: 'Git stack not found' };
	}

	// Check if sync is already in progress
	if (gitStack.syncStatus === 'syncing') {
		onProgress({ status: 'error', error: SYNC_IN_PROGRESS_ERROR });
		return { success: false, error: SYNC_IN_PROGRESS_ERROR };
	}

	const repo = await getGitRepository(gitStack.repositoryId);
	if (!repo) {
		onProgress({ status: 'error', error: 'Repository not found' });
		return { success: false, error: 'Repository not found' };
	}

	const credential = repo.credentialId ? await getGitCredential(repo.credentialId) : null;
	const repoPath = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	const env = await buildGitEnv(credential);

	const totalSteps = 5;

	try {
		// Step 1: Connecting
		onProgress({ status: 'connecting', message: 'Connecting to repository...', step: 1, totalSteps });
		await updateGitStack(stackId, { syncStatus: 'syncing', syncError: null });

		let updated = false;
		let currentCommit = '';

		const adoptedPendingClone = isAdoptedPendingClone(repoPath, gitStack.repositoryId);
		// Fall back to DB lastCommit when repo dir was deleted by a previous failed sync (#693).
		const previousCommit = adoptedPendingClone ? null : await getPreviousCommit(repoPath, env) ?? gitStack.lastCommit ?? null;

		// Step 2: Cloning
		onProgress({ status: 'cloning', message: adoptedPendingClone ? 'Using pre-cloned repository...' : 'Cloning repository...', step: 2, totalSteps });

		if (existsSync(repoPath) && !adoptedPendingClone) {
			rmSync(repoPath, { recursive: true, force: true });
		}

		if (adoptedPendingClone) {
			onProgress({ status: 'fetching', message: 'Using the selected repository checkout', step: 3, totalSteps });
		} else {
			assertSafeGitRef(repo.branch);
			const repoUrl = buildRepoUrl(repo.url, credential);

			// Step 3: Fetching (blobless clone - fetches all commits but blobs on-demand)
			onProgress({ status: 'fetching', message: `Fetching branch ${repo.branch}...`, step: 3, totalSteps });
			const cloneResult = await execGit(
				['clone', '--filter=blob:none', '--branch', repo.branch, repoUrl, repoPath],
				process.cwd(),
				env,
				STACK_CLONE_TIMEOUT_MS
			);
			if (cloneResult.code !== 0) {
				// Clean up partial clone directory on failure
				if (existsSync(repoPath)) {
					rmSync(repoPath, { recursive: true, force: true });
				}
				throw new Error(`Git clone failed: ${cloneResult.stderr}`);
			}
		}

		// Check if commit changed
		const newCommitResult = await execGit(['rev-parse', 'HEAD'], repoPath, env);
		const newCommit = newCommitResult.stdout.trim();
		// Normalize to 7-char short hash for comparison (DB stores 7-char, git returns 40-char)
		const commitChanged = previousCommit?.substring(0, 7) !== newCommit.substring(0, 7);

		// Check if any files in the context/compose directory have changed
		// (for consistency with syncGitStack, though this function always deploys)
		if (commitChanged) {
			const diffDir = gitStack.contextDir || dirname(gitStack.composePath);
			const diffResult = await getChangedFilesInDir(
				repoPath,
				previousCommit,
				newCommit,
				diffDir || '.',
				env
			);
			updated = diffResult.changed;
		} else {
			updated = false;
		}

		// Get current commit hash
		const commitResult = await execGit(['rev-parse', 'HEAD'], repoPath, env);
		currentCommit = commitResult.stdout.substring(0, 7);

		// Step 4: Reading compose file
		onProgress({ status: 'reading', message: `Reading ${gitStack.composePath}...`, step: 4, totalSteps });
		const composePath = repoFilePath(repoPath, gitStack.composePath, "Compose path");
		if (!existsSync(composePath)) {
			throw new Error(`Compose file not found: ${gitStack.composePath}`);
		}

		const composeContent = readFileSync(composePath, 'utf-8');

		// Determine the source directory and compose filename
		let composeDir: string;
		let progressComposeFileName: string;
		if (gitStack.contextDir) {
			const contextDirAbsolute = resolve(repoPath, gitStack.contextDir);
			// Sep-aware containment backport (N7)
			if (!isPathUnderRoot(contextDirAbsolute, repoPath)) {
				throw new Error('Context directory must be within the repository');
			}
			const relCompose = relative(contextDirAbsolute, composePath);
			if (relCompose.startsWith('..')) {
				throw new Error('Compose file must be within the context directory');
			}
			composeDir = contextDirAbsolute;
			progressComposeFileName = relCompose;
		} else {
			composeDir = dirname(composePath);
			progressComposeFileName = basename(gitStack.composePath);
		}

		// Read env file if configured (optional - don't fail if missing)
		let envFileVars: Record<string, string> | undefined;
		let envFileName: string | undefined;
		if (gitStack.envFilePath) {
			const envFilePath = repoFilePath(repoPath, gitStack.envFilePath, "Env file path");
			if (existsSync(envFilePath)) {
				try {
					const envContent = readFileSync(envFilePath, 'utf-8');
					envFileVars = parseEnvFileContent(envContent, gitStack.stackName);
					envFileName = placeEnvFileInSourceDir(repoPath, composeDir, envFilePath, `[Stack:${gitStack.stackName}]`);
				} catch (err) {
					// Log but don't fail - env file is optional
					console.warn(`Failed to read env file ${gitStack.envFilePath}:`, err);
				}
			} else {
				console.warn(`Configured env file not found: ${gitStack.envFilePath}`);
			}
		}

		// Determine env filename relative to compose dir (same logic as syncGitStack)
		let envFileName: string | undefined;
		if (gitStack.envFilePath) {
			const envFilePath = repoFilePath(repoPath, gitStack.envFilePath, "Env file path");
			if (existsSync(envFilePath)) {
				envFileName = relative(composeDir, envFilePath);
			}
		}

		// Deletion sync (#966): manifest-vs-clone deletion plan
		const logPrefix = `[Stack:${gitStack.stackName}]`;
		const deletionData = await computeSyncDeletionPlan({
			logPrefix,
			composeDir,
			composeFileName: progressComposeFileName,
			rawManifest: gitStack.syncedFiles,
			changedInComposeDir: updated,
			diffBaselineCommit: previousCommit,
			sourceDir: reviewBaseDir(gitStack),
			stackId,
			trackedOnly: await publishesTrackedGitFilesOnly(gitStack.stackName, gitStack.environmentId),
			envFileName
		});

		// Update git stack status
		await updateGitStack(stackId, {
			syncStatus: 'synced',
			lastSync: new Date().toISOString(),
			lastCommit: currentCommit,
			syncError: null
		});
		if (adoptedPendingClone) consumeAdoptedPendingClone(repoPath);

		cleanupSshKey(credential, env);

		// Deploy using the shared post-sync body (git-deploy-shared.ts): it emits
		// the change-table + deploy progress, runs docker compose, finalizes the
		// deletion sync, records the stack source, marks a failed deploy for
		// retry, and emits the single git_sync_* notification.
		const syncResult: SyncResult = {
			success: true,
			commit: currentCommit,
			composeContent,
			composeDir,
			composeFileName: progressComposeFileName,
			envFileVars,
			envFileName,
			updated,
			deletionPlan: deletionData.plan,
			newFiles: deletionData.newFiles,
			newCommitFull: newCommit,
			previousManifest: deletionData.previousManifest,
			sourceDir: deletionData.sourceDir
		};
		return deployStackFromSync({ stackId, gitStack, opts: { force: true, ignoreForceRedeploy: false }, syncResult, onProgress, logPrefix, lockHeld: true });
	} catch (error: any) {
		cleanupSshKey(credential, env);
		await updateGitStack(stackId, {
			syncStatus: 'error',
			syncError: error.message
		});
		onProgress({ status: 'error', error: error.message });
		// deployStack has not run: a deploy error rejects deployStackFromSync's promise,
		// which is returned, not awaited, here.
		const failResult = { success: false, error: error.message };
		await notifyStackDeploy(gitStack.stackName, gitStack.environmentId, failResult, true);
		await notifyGitSync(gitStack.stackName, gitStack.environmentId, failResult);
		return failResult;
	}
}

// =============================================================================
// ENV FILE OPERATIONS (stack mode: reads the per-stack clone)
// =============================================================================

/**
 * List all .env* files in a git stack's repository.
 * Returns relative paths from the repository root.
 */
export async function listGitStackEnvFiles(stackId: number): Promise<{ files: string[]; error?: string }> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		return { files: [], error: 'Git stack not found' };
	}

	const repoPath = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	if (!existsSync(repoPath)) {
		return { files: [], error: 'Repository not synced - deploy the stack first' };
	}

	return listEnvFilesInRepo(repoPath);
}

/** The raw text of an env file in a git stack's repository clone. */
export async function readGitStackEnvFileContent(
	stackId: number,
	envFilePath: string
): Promise<{ content?: string; error?: string }> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		return { error: 'Git stack not found' };
	}

	const repoPath = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	if (!existsSync(repoPath)) {
		return { error: 'Repository not synced - deploy the stack first' };
	}

	return readEnvFileContentInRepo(repoPath, envFilePath);
}

/**
 * Read the stack's compose files from its per-stack clone. A never-deployed stack
 * without a clone gets one the same way the create flow provisions it (pending clone
 * adopted into the stack location), so lastCommit and first-deploy change detection
 * stay untouched.
 */
export async function readGitStackComposeFiles(stackId: number): Promise<{ contents: string[]; error?: string }> {
	const gitStack = await getGitStack(stackId);
	if (!gitStack) {
		return { contents: [], error: 'Git stack not found' };
	}
	const repoPath = await getStackRepoPath(stackId, gitStack.stackName, gitStack.environmentId);
	if (!existsSync(repoPath)) {
		const provisioned = await withGitRepositoryMutationLock(gitStack.repositoryId, async () => {
			if (existsSync(repoPath)) return { success: true };
			const clone = await cloneGitRepositoryToPending(gitStack.repositoryId, gitStack.branch);
			if (!clone.success || !clone.token) return clone;
			const adopted = await adoptPendingGitClone(stackId, clone.token);
			if (!adopted.success) discardPendingGitClone(clone.token, gitStack.repositoryId);
			return adopted;
		});
		if (!provisioned.success) {
			return { contents: [], error: provisioned.error || 'Failed to clone the repository' };
		}
	}
	const configured = parseComposePathsColumn(gitStack.composePaths);
	return readComposeFilesInRepo(repoPath, configured.length > 0 ? configured : [gitStack.composePath]);
}

// =============================================================================
// ENGINE EXPORT
// =============================================================================

export const StackGitEngine: GitEngine = {
	syncGitStack,
	deployGitStack,
	deployGitStackWithProgress,
	deleteGitStackFiles,
	listGitStackEnvFiles,
	readGitStackEnvFileContent,
	readGitStackComposeFiles
};
