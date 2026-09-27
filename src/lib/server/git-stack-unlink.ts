import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { deleteGitStack, getStackSource, upsertStackSource, getStackEnvVars } from './db';
import { deleteGitStackFiles } from './git';
import { unregisterSchedule } from './scheduler';
import { getStackDir, hawserRelativeFilePath, writeStackEnvFile } from './stacks';
import { hawserStackFiles } from './hawser-stack-files';
import { parseEnvVars } from './env-parser';
import { mergeGitStackEnvVars } from '../env-merge';
import { gitStackEnvFileRelPath, type GitStackEnvPathInput } from './git-stack-env-path';

export interface UnlinkableGitStack extends GitStackEnvPathInput {
	id: number;
	stackName: string;
	environmentId: number | null;
}

/**
 * Reads env files of the deployed stack. A Hawser stack's files are owned by the agent,
 * so they are read through the bound agent root; everything else is on Dockhand's disk.
 */
async function deployedEnvReader(stackName: string, environmentId: number | null, hawser: boolean) {
	if (!hawser) {
		return async (path: string) => existsSync(path) ? parseEnvVars(readFileSync(path, 'utf-8')) : null;
	}
	const files = await hawserStackFiles(environmentId!, stackName);
	const { root } = await files.binding();
	return async (path: string) => {
		try {
			return parseEnvVars(new TextDecoder().decode((await files.read(hawserRelativeFilePath(root, path))).content));
		} catch (error) {
			if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null;
			throw error;
		}
	};
}

/**
 * Turn a git stack into an internal stack whose compose file is `composePath`. Internal
 * stacks read non-secrets only from .env, so the deployed env files and the overrides set
 * in Dockhand are written there first; then the git stack, its schedule and clone go.
 */
export async function unlinkGitStack(gitStack: UnlinkableGitStack, composePath: string, composePaths?: string[] | null): Promise<void> {
	const envId = gitStack.environmentId ?? null;
	const envVars = await getStackEnvVars(gitStack.stackName, envId, false);
	const source = await getStackSource(gitStack.stackName, envId);
	const readEnv = await deployedEnvReader(gitStack.stackName, envId, source?.fileLocation === 'hawser');

	const targetEnvPath = join(dirname(composePath), '.env');
	const baseFileVars = await readEnv(targetEnvPath);
	const baseExists = baseFileVars !== null;
	const baseVars = baseFileVars ?? {};
	let overlayExists = false;
	let overlayVars: Record<string, string> = {};

	// The env file as the deploy placed it in the stack directory: the same place deploy
	// and start/stop use, including a file outside the copied directory copied in.
	const envRelPath = gitStackEnvFileRelPath(gitStack);
	if (envRelPath) {
		const deployedStackDir = resolve(await getStackDir(gitStack.stackName, envId));
		const deployedEnvPath = resolve(deployedStackDir, envRelPath);
		const isInsideDeployedStack =
			deployedEnvPath === deployedStackDir || deployedEnvPath.startsWith(deployedStackDir + sep);
		if (isInsideDeployedStack && deployedEnvPath !== targetEnvPath) {
			const deployedVars = await readEnv(deployedEnvPath);
			if (deployedVars) {
				overlayExists = true;
				overlayVars = deployedVars;
			}
		}
	}

	const effectiveVars = mergeGitStackEnvVars({ ...baseVars, ...overlayVars }, envVars);
	const nonSecretVars = effectiveVars.filter((variable) => !variable.isSecret);
	const shouldWriteEnv = baseExists || overlayExists || nonSecretVars.length > 0;
	if (shouldWriteEnv) {
		await writeStackEnvFile(gitStack.stackName, nonSecretVars, envId, targetEnvPath);
	}

	// The stack keeps its file location (fileLocation and projectDir are preserved when
	// omitted) and its Compose file set, so it continues from the deployed files.
	await upsertStackSource({
		stackName: gitStack.stackName,
		environmentId: envId,
		sourceType: 'internal',
		gitRepositoryId: null,
		gitStackId: null,
		composePath,
		...(composePaths !== undefined ? { composePaths } : {}),
		envPath: shouldWriteEnv ? targetEnvPath : null
	});

	unregisterSchedule(gitStack.id, 'git_stack_sync');
	await deleteGitStack(gitStack.id);
	await deleteGitStackFiles(gitStack.id, gitStack.stackName, gitStack.environmentId);
}
