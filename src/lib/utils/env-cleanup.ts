/**
 * Scheduled Docker cleanup of an environment: what `docker system prune -af --volumes`
 * removes, each resource type chosen on its own, except the build cache, which has its
 * own `build_cache_prune` schedule. Shared by the settings UI and the server; no server
 * imports.
 *
 * Persisted as the environment's `env_<id>_image_prune` setting (the schedule started
 * out pruning images only, so the key, the `image_prune` schedule type and its
 * notification events keep that name).
 */

/** Images: untagged only, or every image no container uses. */
export type ImageCleanupMode = 'off' | 'dangling' | 'all';
/**
 * Volumes: anonymous only (what `docker system prune --volumes` removes since
 * Docker 23), or every unused volume, named ones included (`docker volume prune -a`).
 */
export type VolumeCleanupMode = 'off' | 'anonymous' | 'all';

export interface CleanupTargets {
	/** Stopped containers. */
	containers: boolean;
	/** Networks no container uses. */
	networks: boolean;
	images: ImageCleanupMode;
	volumes: VolumeCleanupMode;
}

/** What one run removed, per resource type; a type that was not cleaned is absent. */
export interface CleanupCounts {
	containers?: number;
	networks?: number;
	images?: number;
	volumes?: number;
}

export interface CleanupLastResult extends CleanupCounts {
	/** Bytes freed, summed over the types that report it; absent when none did. */
	spaceReclaimed?: number;
}

export interface CleanupSettings extends CleanupTargets {
	enabled: boolean;
	cronExpression: string;
	lastPruned?: string;
	lastResult?: CleanupLastResult;
}

export const DEFAULT_CLEANUP_CRON = '0 3 * * 0';

/** Images untagged only, nothing else: what the schedule did before it covered more. */
export const DEFAULT_CLEANUP_TARGETS: CleanupTargets = {
	containers: false,
	networks: false,
	images: 'dangling',
	volumes: 'off'
};

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * Cleanup targets from stored settings or a request body. Settings saved before the
 * schedule covered more than images carry only `pruneMode`, which is their image mode.
 */
export function normalizeCleanupTargets(raw: Record<string, unknown> | null | undefined): CleanupTargets {
	const r = raw ?? {};
	return {
		containers: r.containers === true,
		networks: r.networks === true,
		images: pick(r.images ?? r.pruneMode, ['off', 'dangling', 'all'] as const, DEFAULT_CLEANUP_TARGETS.images),
		volumes: pick(r.volumes, ['off', 'anonymous', 'all'] as const, DEFAULT_CLEANUP_TARGETS.volumes)
	};
}

/** Stored settings in the current shape, whatever version wrote them. */
export function normalizeCleanupSettings(raw: Record<string, unknown>): CleanupSettings {
	const last = raw.lastResult as (CleanupLastResult & { imagesRemoved?: number }) | undefined;
	let lastResult: CleanupLastResult | undefined;
	if (last) {
		const { imagesRemoved, ...rest } = last;
		lastResult = imagesRemoved === undefined || rest.images !== undefined ? rest : { ...rest, images: imagesRemoved };
	}
	return {
		enabled: raw.enabled === true,
		cronExpression: typeof raw.cronExpression === 'string' && raw.cronExpression ? raw.cronExpression : DEFAULT_CLEANUP_CRON,
		...normalizeCleanupTargets(raw),
		lastPruned: typeof raw.lastPruned === 'string' ? raw.lastPruned : undefined,
		lastResult
	};
}

export function hasCleanupTargets(t: CleanupTargets): boolean {
	return t.containers || t.networks || t.images !== 'off' || t.volumes !== 'off';
}
