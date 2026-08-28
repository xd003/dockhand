import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getGitRepository, getFullGitStacksByRepositoryId } from '$lib/server/db';
import { deployFromRepositoryWithFanOut } from '$lib/server/git';
import { assertNotMigrating } from '$lib/server/git-migration-guard';
import { auditGitRepository } from '$lib/server/audit';
import { authorize } from '$lib/server/authorize';
import { deniesEnvScope } from '$lib/server/env-scope';
import { filterCentralizedStacks } from '$lib/utils/git-model-routing';
import { filterStacksByEnvAccess } from '$lib/utils/git-deploy-gating';

/**
 * @openapi
 * summary: Deploy the repository's compose file as one stack named after the repository (clones/pulls, then runs docker compose)
 * path: id:integer! Git repository ID (from GET /api/git/repositories)
 * resp-200: {success:boolean!, error:string}
 * resp-200-example: {"success":true}
 * resp-400: The id path segment is not a valid integer
 * resp-403: Caller lacks git:edit, or cannot deploy any of the repository's stacks' environments (stacks:create and stacks:start there, plus access to that environment; an Enterprise non-admin cannot deploy a stack without one)
 * resp-404: No repository exists with that ID
 * resp-500: The deployment failed
 */
export const POST: RequestHandler = async (event) => {
	const { params, cookies } = event;
	const auth = await authorize(cookies);
	if (auth.authEnabled && !await auth.can('git', 'edit')) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}

	try {
		const id = parseInt(params.id);
		if (isNaN(id)) {
			return json({ error: 'Invalid repository ID' }, { status: 400 });
		}

		// Block only while THIS repository is being provisioned by a migration.
		const locked = await assertNotMigrating([], [id]);
		if (locked) return locked;

		const repository = await getGitRepository(id);
		if (!repository) {
			return json({ error: 'Repository not found' }, { status: 404 });
		}

		// Fan-out must be env-scoped: the repo deploy resolves each stack's
		// environment and only fans out to stacks the caller may deploy there
		// (stacks:create and stacks:start, as a repository deploy needs). A stack
		// without an environment targets Dockhand's own daemon, which an
		// Enterprise non-admin may not reach.
		let allowed: number[] | undefined;
		if (auth.authEnabled) {
			const stacks = filterCentralizedStacks(await getFullGitStacksByRepositoryId(id));
			allowed = await filterStacksByEnvAccess(
				stacks,
				async (envId) =>
					(await auth.can('stacks', 'create', envId ?? undefined)) &&
					(await auth.can('stacks', 'start', envId ?? undefined)) &&
					!(await deniesEnvScope(auth, envId))
			);
			if (allowed.length === 0) {
				return json({ error: 'Permission denied' }, { status: 403 });
			}
		}

		// Deploy from repository using fan-out logic
		const result = await deployFromRepositoryWithFanOut(id, undefined, allowed);
		await auditGitRepository(event, 'deploy', id, repository.name, {
			result: result.success ? 'deployed' : 'failed'
		});
		return json(result);
	} catch (error: any) {
		console.error('Failed to deploy from git repository:', error);
		return json({ success: false, error: error.message }, { status: 500 });
	}
};
