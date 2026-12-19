import { describe, expect, test } from 'bun:test';
import { filterRepositories, formatRepositoryPath, type FilterableGitRepository } from '../src/routes/stacks/repository-filter';

const REPOS: FilterableGitRepository[] = [
	{ id: 1, name: 'homelab-stacks', url: 'https://github.com/alice/homelab-stacks.git', branch: 'main' },
	{ id: 2, name: 'media-server', url: 'https://git.example.com/ops/media-server.git', branch: 'production' },
	{ id: 3, name: 'monitoring', url: 'git@github.com:alice/infra-monitoring.git', branch: 'develop' },
	{ id: 4, name: 'traefik-proxy', url: 'https://gitlab.com/net/traefik-proxy', branch: 'main' }
];

describe('formatRepositoryPath', () => {
	test('strips https host and .git suffix', () => {
		expect(formatRepositoryPath('https://github.com/alice/homelab-stacks.git')).toBe('alice/homelab-stacks');
	});

	test('strips http host without .git suffix', () => {
		expect(formatRepositoryPath('http://git.local/team/app')).toBe('team/app');
	});

	test('strips .git suffix on SSH URLs while keeping path', () => {
		expect(formatRepositoryPath('git@github.com:alice/infra-monitoring.git')).toBe('git@github.com:alice/infra-monitoring');
	});
});

describe('filterRepositories', () => {
	test('returns all repositories when query is empty or whitespace', () => {
		expect(filterRepositories(REPOS, '')).toEqual(REPOS);
		expect(filterRepositories(REPOS, '   ')).toEqual(REPOS);
	});

	test('matches by repository name case-insensitively', () => {
		expect(filterRepositories(REPOS, 'MEDIA').map((r) => r.id)).toEqual([2]);
	});

	test('matches by URL path or host', () => {
		expect(filterRepositories(REPOS, 'gitlab').map((r) => r.id)).toEqual([4]);
		expect(filterRepositories(REPOS, 'ops/media').map((r) => r.id)).toEqual([2]);
	});

	test('matches by branch name', () => {
		expect(filterRepositories(REPOS, 'develop').map((r) => r.id)).toEqual([3]);
	});

	test('requires all whitespace-separated tokens to match across fields', () => {
		expect(filterRepositories(REPOS, 'alice main').map((r) => r.id)).toEqual([1]);
		expect(filterRepositories(REPOS, 'alice develop').map((r) => r.id)).toEqual([3]);
		expect(filterRepositories(REPOS, 'alice production')).toEqual([]);
	});
});
