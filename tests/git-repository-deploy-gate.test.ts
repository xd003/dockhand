/**
 * POST /api/git/repositories/{id}/deploy fans a compose deploy out to the repository's
 * stacks, each on its own environment, so git:edit alone is not enough: a stack is only
 * deployed where the caller has stacks:create and stacks:start and may reach that
 * environment, and an Enterprise non-admin cannot reach Dockhand's own daemon through a
 * stack with no environment.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { registerDbFake } from './helpers/db-fake';
import { registerGitFake } from './helpers/git-fake';
import { registerAuthorizeFake } from './helpers/authorize-fake';

// Same export set as environment-create-admin-gate: the first mock of a specifier fixes
// its exports for the whole run.
mock.module('$lib/server/audit', () => ({ auditEnvironment: async () => {}, auditGitRepository: async () => {} }));

let deployed: Array<number[] | undefined>;
registerGitFake('deployFromRepositoryWithFanOut', async (_id: number, _log: unknown, stackIds?: number[]) => {
	deployed.push(stackIds);
	return { success: true, stacks: [] };
});

// permEnvs: the environments the stack roles are scoped to. can() without an environment
// merges every role, as checkPermission does.
let ctx: { authEnabled: boolean; isAdmin: boolean; isEnterprise: boolean; perms: string[]; permEnvs: number[]; access: number[] };
let stacks: Array<{ id: number; environmentId: number | null; engine: 'centralized' | 'stack' }>;

registerAuthorizeFake(async () => ({
	authEnabled: ctx.authEnabled,
	isAuthenticated: true,
	isAdmin: ctx.isAdmin,
	isEnterprise: ctx.isEnterprise,
	can: async (resource: string, action: string, envId?: number) =>
		ctx.perms.includes(`${resource}:${action}`) && (envId === undefined || ctx.permEnvs.includes(envId)),
	canAccessEnvironment: async (id: number) => ctx.access.includes(id)
}));
registerDbFake('getGitRepository', async (id: number) => ({ id, name: 'repo' }));
registerDbFake('getFullGitStacksByRepositoryId', async () => stacks);
registerDbFake('getGitMigrationState', async () => null);

const { POST } = await import('../src/routes/api/git/repositories/[id]/deploy/+server');
const call = () => POST({ params: { id: '4' }, cookies: {} } as never);

beforeEach(() => {
	deployed = [];
	stacks = [{ id: 10, environmentId: 2, engine: 'centralized' }];
	ctx = { authEnabled: true, isAdmin: false, isEnterprise: true, perms: ['git:edit', 'stacks:create', 'stacks:start'], permEnvs: [2], access: [2] };
});

describe('git repository deploy gate', () => {
	test('git:edit alone is refused', async () => {
		ctx.perms = ['git:edit'];
		expect((await call()).status).toBe(403);
		expect(deployed).toEqual([]);
	});

	test('stack rights must be on the stack environment, not another one', async () => {
		ctx.permEnvs = [3];
		ctx.access = [2, 3];
		expect((await call()).status).toBe(403);
		expect(deployed).toEqual([]);
	});

	test('both stacks:create and stacks:start are needed', async () => {
		ctx.perms = ['git:edit', 'stacks:create'];
		expect((await call()).status).toBe(403);
		ctx.perms = ['git:edit', 'stacks:start'];
		expect((await call()).status).toBe(403);
		expect(deployed).toEqual([]);
	});

	test('stack rights on an accessible environment deploy', async () => {
		expect((await call()).status).toBe(200);
		expect(deployed).toEqual([[10]]);
	});

	test('an environment outside the user scope is refused', async () => {
		ctx.access = [3];
		expect((await call()).status).toBe(403);
		expect(deployed).toEqual([]);
	});

	test('only the stacks the caller may deploy are fanned out', async () => {
		stacks = [
			{ id: 10, environmentId: 2, engine: 'centralized' },
			{ id: 11, environmentId: 3, engine: 'centralized' },
			{ id: 12, environmentId: null, engine: 'centralized' }
		];
		ctx.permEnvs = [2, 3];
		ctx.access = [2];
		expect((await call()).status).toBe(200);
		expect(deployed).toEqual([[10]]);
	});

	test('an enterprise non-admin cannot deploy a stack without an environment', async () => {
		stacks = [{ id: 12, environmentId: null, engine: 'centralized' }];
		expect((await call()).status).toBe(403);
		expect(deployed).toEqual([]);
	});

	test('an admin, or the free edition, may deploy a stack without an environment', async () => {
		stacks = [{ id: 12, environmentId: null, engine: 'centralized' }];
		ctx.isAdmin = true;
		expect((await call()).status).toBe(200);
		ctx = { authEnabled: true, isAdmin: true, isEnterprise: false, perms: ['git:edit', 'stacks:create', 'stacks:start'], permEnvs: [], access: [] };
		expect((await call()).status).toBe(200);
		expect(deployed).toEqual([[12], [12]]);
	});
});
