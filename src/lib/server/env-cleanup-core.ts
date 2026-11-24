// Pure logic of the scheduled environment cleanup: which prunes run, in which order,
// and what the run adds up to. No db / docker imports, so it loads under `bun test`.

import type { CleanupCounts, CleanupLastResult, CleanupTargets } from '../utils/env-cleanup';

export type CleanupResource = keyof CleanupCounts;

export interface PruneOutcome {
	removed: number;
	/** Absent when the engine does not say (networks, one-by-one removals). */
	spaceReclaimed?: number;
}

export interface CleanupStep extends Partial<PruneOutcome> {
	resource: CleanupResource;
	error?: string;
}

export interface CleanupPorts {
	pruneContainers(): Promise<PruneOutcome>;
	pruneNetworks(): Promise<PruneOutcome>;
	pruneVolumes(anonymousOnly: boolean): Promise<PruneOutcome>;
	pruneImages(danglingOnly: boolean): Promise<PruneOutcome>;
}

/**
 * Run the prunes the targets ask for, in `docker system prune` order: containers
 * first, so what they held (networks, volumes, images) is unused when its turn comes.
 * A failing prune does not stop the others; its error is in its step.
 */
export async function runCleanup(targets: CleanupTargets, ports: CleanupPorts): Promise<CleanupStep[]> {
	const plan: Array<[CleanupResource, () => Promise<PruneOutcome>]> = [];
	if (targets.containers) plan.push(['containers', () => ports.pruneContainers()]);
	if (targets.networks) plan.push(['networks', () => ports.pruneNetworks()]);
	if (targets.volumes !== 'off') plan.push(['volumes', () => ports.pruneVolumes(targets.volumes === 'anonymous')]);
	if (targets.images !== 'off') plan.push(['images', () => ports.pruneImages(targets.images === 'dangling')]);

	const steps: CleanupStep[] = [];
	for (const [resource, prune] of plan) {
		try {
			steps.push({ resource, ...(await prune()) });
		} catch (err) {
			const status = (err as { statusCode?: number } | null)?.statusCode;
			const message = err instanceof Error ? err.message : String(err);
			steps.push({ resource, error: status ? `${message} (HTTP ${status})` : message });
		}
	}
	return steps;
}

/** Counts of the prunes that ran, and the space of those that reported it. */
export function summarizeCleanup(steps: CleanupStep[]): CleanupLastResult {
	const result: CleanupLastResult = {};
	for (const step of steps) {
		if (step.error) continue;
		result[step.resource] = step.removed ?? 0;
		if (step.spaceReclaimed !== undefined) result.spaceReclaimed = (result.spaceReclaimed ?? 0) + step.spaceReclaimed;
	}
	return result;
}

const LABELS: Record<CleanupResource, string> = {
	containers: 'stopped containers',
	networks: 'unused networks',
	volumes: 'volumes',
	images: 'images'
};

/** One line per run for the log and the notification, e.g. "3 stopped containers, 12 images". */
export function formatCleanupCounts(result: CleanupLastResult): string {
	const parts = (Object.keys(LABELS) as CleanupResource[])
		.filter((r) => result[r] !== undefined)
		.map((r) => `${result[r]} ${LABELS[r]}`);
	return parts.join(', ') || 'nothing';
}

/** Schedule description: what a run removes. */
export function describeCleanupTargets(t: CleanupTargets): string {
	const parts: string[] = [];
	if (t.containers) parts.push('stopped containers');
	if (t.networks) parts.push('unused networks');
	if (t.volumes !== 'off') parts.push(t.volumes === 'anonymous' ? 'anonymous volumes' : 'unused volumes');
	if (t.images !== 'off') parts.push(t.images === 'dangling' ? 'dangling images' : 'unused images');
	return parts.length ? `Remove ${parts.join(', ')}` : 'Nothing selected to remove';
}
