/**
 * Environment cleanup task (schedule type `image_prune`).
 *
 * Removes, per environment and on a schedule, what `docker system prune` removes:
 * stopped containers, unused networks, volumes and images, each type as the
 * environment's cleanup settings choose. The build cache has its own schedule
 * (build-cache-prune.ts).
 */

import type { ScheduleTrigger } from '../../db';
import {
	getImagePruneSettings,
	setImagePruneSettings,
	getEnvironment,
	createScheduleExecution,
	updateScheduleExecution,
	appendScheduleExecutionLog
} from '../../db';
import { pruneContainers, pruneImages, pruneNetworks, pruneVolumes } from '../../docker';
import { invalidateDiskUsage } from '../../disk-usage-cache';
import { prunedImageCount } from '../../../utils/pruned-image-count';
import { hasCleanupTargets } from '../../../utils/env-cleanup';
import { describeCleanupTargets, formatCleanupCounts, runCleanup, summarizeCleanup } from '../../env-cleanup-core';
import { sendEventNotification } from '../../notifications';

function formatBytes(bytes: number): string {
	if (bytes === 0) return '0 B';
	const k = 1024;
	const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Run the cleanup of an environment.
 */
export async function runImagePrune(
	envId: number,
	triggeredBy: ScheduleTrigger
): Promise<void> {
	const startTime = Date.now();

	const env = await getEnvironment(envId);
	if (!env) {
		console.error(`[Cleanup] Environment ${envId} not found`);
		return;
	}

	const settings = await getImagePruneSettings(envId);
	if (!settings) {
		console.error(`[Cleanup] No settings found for environment ${envId}`);
		return;
	}

	const execution = await createScheduleExecution({
		scheduleType: 'image_prune',
		scheduleId: envId,
		environmentId: envId,
		entityName: `Cleanup: ${env.name}`,
		triggeredBy,
		status: 'running'
	});

	await updateScheduleExecution(execution.id, {
		startedAt: new Date().toISOString()
	});

	const log = async (message: string) => {
		console.log(`[Cleanup] [${env.name}] ${message}`);
		await appendScheduleExecutionLog(execution.id, `[${new Date().toISOString()}] ${message}`);
	};

	const targets = {
		containers: settings.containers,
		networks: settings.networks,
		images: settings.images,
		volumes: settings.volumes
	};

	try {
		if (!hasCleanupTargets(targets)) {
			await log('Nothing selected to remove');
			await updateScheduleExecution(execution.id, {
				status: 'skipped',
				completedAt: new Date().toISOString(),
				duration: Date.now() - startTime,
				details: { targets }
			});
			return;
		}

		await log(`Starting cleanup (env id ${envId}): ${describeCleanupTargets(targets)}`);

		const deletedImages: string[] = [];
		const deletedVolumes: string[] = [];
		// A prune that fails part way may still have freed space.
		const steps = await runCleanup(targets, {
			async pruneContainers() {
				const r = await pruneContainers(envId);
				return { removed: r?.ContainersDeleted?.length ?? 0, spaceReclaimed: r?.SpaceReclaimed };
			},
			async pruneNetworks() {
				const r = await pruneNetworks(envId);
				return { removed: r?.NetworksDeleted?.length ?? 0 };
			},
			async pruneVolumes(anonymousOnly) {
				// No byte count: the volume list carries no sizes.
				const r = await pruneVolumes(envId, anonymousOnly);
				deletedVolumes.push(...r.VolumesDeleted);
				return { removed: r.VolumesDeleted.length };
			},
			async pruneImages(danglingOnly) {
				// The one-by-one prune on an engine with a broken label filter does not know the space.
				const r = await pruneImages(danglingOnly, envId);
				deletedImages.push(...(r?.ImagesDeleted ?? []).map((img) => img.Deleted || img.Untagged).filter((x): x is string => !!x));
				return { removed: prunedImageCount(r?.ImagesDeleted), spaceReclaimed: r?.SpaceReclaimed };
			}
		}).finally(() => invalidateDiskUsage(envId));

		for (const step of steps) {
			if (step.error) await log(`${step.resource}: failed: ${step.error}`);
		}
		const result = summarizeCleanup(steps);
		const counts = formatCleanupCounts(result);
		const reclaimed = result.spaceReclaimed === undefined ? '' : `, ${formatBytes(result.spaceReclaimed)} reclaimed`;
		await log(`Cleanup completed: removed ${counts}${reclaimed}`);

		await setImagePruneSettings(envId, {
			...settings,
			lastPruned: new Date().toISOString(),
			lastResult: result
		});

		const failed = steps.filter((s) => s.error);
		const errorMessage = failed.map((s) => `${s.resource}: ${s.error}`).join('; ');
		await updateScheduleExecution(execution.id, {
			// Some types cleaned, some failed: a warning; nothing cleaned: a failure.
			status: !failed.length ? 'success' : failed.length < steps.length ? 'warning' : 'failed',
			completedAt: new Date().toISOString(),
			duration: Date.now() - startTime,
			...(failed.length ? { errorMessage } : {}),
			details: {
				targets,
				...result,
				deletedImages,
				deletedVolumes
			}
		});

		const removedAny = steps.some((s) => (s.removed ?? 0) > 0);
		if (failed.length) {
			await sendEventNotification('image_prune_failed', {
				title: `Cleanup failed — ${env.name}`,
				message: `${errorMessage}${removedAny ? `. Removed ${counts}` : ''}`,
				type: 'error'
			}, envId);
		} else if (removedAny) {
			// Only when something was actually cleaned up.
			await sendEventNotification('image_prune_success', {
				title: `Cleanup completed — ${env.name}`,
				message: `Removed ${counts}${reclaimed}`,
				type: 'success'
			}, envId);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await log(`Error: ${message}`);

		await updateScheduleExecution(execution.id, {
			status: 'failed',
			completedAt: new Date().toISOString(),
			duration: Date.now() - startTime,
			errorMessage: message
		});

		await sendEventNotification('image_prune_failed', {
			title: `Cleanup failed — ${env.name}`,
			message: `Failed to clean up: ${message}`,
			type: 'error'
		}, envId);
	}
}
