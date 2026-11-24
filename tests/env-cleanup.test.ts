// @ts-expect-error -- bun:test is a runtime built-in with no types installed
import { describe, test, expect } from 'bun:test';
import { normalizeCleanupSettings, normalizeCleanupTargets, DEFAULT_CLEANUP_TARGETS, type CleanupTargets } from '../src/lib/utils/env-cleanup';
import { runCleanup, summarizeCleanup, type CleanupPorts } from '../src/lib/server/env-cleanup-core';
import { selectVolumesToPrune, ANONYMOUS_VOLUME_LABEL } from '../src/lib/server/volume-prune-core';

const everything: CleanupTargets = { containers: true, networks: true, volumes: 'anonymous', images: 'all' };

function recordingPorts(fail: Partial<Record<keyof CleanupPorts, Error>> = {}) {
	const calls: string[] = [];
	const port = (name: keyof CleanupPorts, removed: number, spaceReclaimed?: number) => async (arg?: boolean) => {
		calls.push(arg === undefined ? name : `${name}(${arg})`);
		if (fail[name]) throw fail[name];
		return { removed, spaceReclaimed };
	};
	const ports: CleanupPorts = {
		pruneContainers: port('pruneContainers', 2, 100),
		pruneNetworks: port('pruneNetworks', 1),
		pruneVolumes: port('pruneVolumes', 3),
		pruneImages: port('pruneImages', 4, 1000)
	};
	return { ports, calls };
}

describe('settings saved before the cleanup covered more than images', () => {
	test('keep pruning only images, in their old mode', () => {
		const s = normalizeCleanupSettings({ enabled: true, cronExpression: '0 1 * * *', pruneMode: 'all', lastResult: { imagesRemoved: 7, spaceReclaimed: 9 } });
		expect(s).toMatchObject({ enabled: true, cronExpression: '0 1 * * *', containers: false, networks: false, images: 'all', volumes: 'off' });
		expect(s.lastResult).toEqual({ images: 7, spaceReclaimed: 9 });
	});

	test('an unknown mode falls back to the default rather than pruning more', () => {
		expect(normalizeCleanupTargets({ images: 'everything', volumes: 'yes', containers: 'true' })).toEqual(DEFAULT_CLEANUP_TARGETS);
	});
});

describe('runCleanup', () => {
	test('runs in docker system prune order with the chosen modes', async () => {
		const { ports, calls } = recordingPorts();
		await runCleanup(everything, ports);
		// Containers first: what they held is unused by the time its own prune runs.
		expect(calls).toEqual(['pruneContainers', 'pruneNetworks', 'pruneVolumes(true)', 'pruneImages(false)']);
	});

	test('runs nothing that is off', async () => {
		const { ports, calls } = recordingPorts();
		await runCleanup({ containers: false, networks: false, volumes: 'off', images: 'dangling' }, ports);
		expect(calls).toEqual(['pruneImages(true)']);
	});

	test('a failing prune does not stop the others and is left out of the totals', async () => {
		const { ports, calls } = recordingPorts({ pruneVolumes: Object.assign(new Error('volume in use'), { statusCode: 409 }) });
		const steps = await runCleanup(everything, ports);
		expect(calls).toHaveLength(4);
		expect(steps.find((s) => s.resource === 'volumes')?.error).toBe('volume in use (HTTP 409)');
		expect(summarizeCleanup(steps)).toEqual({ containers: 2, networks: 1, images: 4, spaceReclaimed: 1100 });
	});

	test('space stays unknown when no prune reported it', async () => {
		const { ports } = recordingPorts();
		const steps = await runCleanup({ ...DEFAULT_CLEANUP_TARGETS, images: 'off', networks: true, volumes: 'all' }, ports);
		expect(summarizeCleanup(steps)).toEqual({ networks: 1, volumes: 3 });
	});
});

describe('anonymous-only volume prune', () => {
	const unused = (name: string, labels: Record<string, string> = {}) => ({ name, usedBy: [] as unknown[], labels });

	test('keeps named volumes and still protects the scanner caches', () => {
		const volumes = [
			unused('3f2a9c', { [ANONYMOUS_VOLUME_LABEL]: '' }),
			unused('app-data'),
			unused('dockhand-grype-db', { [ANONYMOUS_VOLUME_LABEL]: '' }),
			{ name: 'busy', usedBy: [{}], labels: { [ANONYMOUS_VOLUME_LABEL]: '' } }
		];
		expect(selectVolumesToPrune(volumes, undefined, true)).toEqual(['3f2a9c']);
		expect(selectVolumesToPrune(volumes)).toEqual(['3f2a9c', 'app-data']);
	});
});
