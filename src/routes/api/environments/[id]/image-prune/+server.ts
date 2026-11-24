import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorize } from '$lib/server/authorize';
import {
	getImagePruneSettings,
	setImagePruneSettings,
	getEnvironment
} from '$lib/server/db';
import { registerSchedule, unregisterSchedule, triggerImagePrune } from '$lib/server/scheduler';
import { DEFAULT_CLEANUP_CRON, DEFAULT_CLEANUP_TARGETS, normalizeCleanupTargets, type CleanupSettings } from '$lib/utils/env-cleanup';

/**
 * Get the scheduled cleanup settings of an environment.
 *
 * @openapi
 * summary: Get the scheduled Docker cleanup settings for an environment (what `docker system prune` removes, per resource type)
 * path: id:integer! Environment id (from GET /api/environments)
 * resp-200: {settings:{enabled:boolean!, cronExpression:string!, containers:boolean!, networks:boolean!, images:string!, volumes:string!, lastPruned:string, lastResult:{containers:integer, networks:integer, volumes:integer, images:integer, spaceReclaimed:integer}}!}
 * resp-200-example: {"settings":{"enabled":false,"cronExpression":"0 3 * * 0","containers":false,"networks":false,"images":"dangling","volumes":"off"}}
 * resp-403: Permission denied (RBAC 'environments:view' missing)
 * resp-404: Environment not found
 * resp-500: Unexpected error while loading the settings
 */
export const GET: RequestHandler = async ({ params, cookies }) => {
	const auth = await authorize(cookies);
	if (auth.authEnabled && !await auth.can('environments', 'view')) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}
	const id = parseInt(params.id);
	const envAccessDenied = await auth.requireEnvAccess(id);
	if (envAccessDenied) return envAccessDenied;
	// The permission must hold IN this environment: a role scoped to another one does not count.
	const envPermissionDenied = await auth.requirePermission('environments', 'view', id);
	if (envPermissionDenied) return envPermissionDenied;

	try {
		// Verify environment exists
		const env = await getEnvironment(id);
		if (!env) {
			return json({ error: 'Environment not found' }, { status: 404 });
		}

		const settings: CleanupSettings = (await getImagePruneSettings(id)) ?? {
			enabled: false,
			cronExpression: DEFAULT_CLEANUP_CRON,
			...DEFAULT_CLEANUP_TARGETS
		};

		return json({ settings });
	} catch (error) {
		console.error('Failed to get cleanup settings:', error);
		return json({ error: 'Failed to get cleanup settings' }, { status: 500 });
	}
};

/**
 * Save the scheduled cleanup settings of an environment.
 *
 * @openapi
 * summary: Save the scheduled Docker cleanup for an environment (registers/unregisters the croner job)
 * path: id:integer! Environment id (from GET /api/environments)
 * body: {enabled:boolean, cronExpression:string, containers:boolean, networks:boolean, images:string, volumes:string}
 * body-example: {"enabled":true,"cronExpression":"0 3 * * 0","containers":true,"networks":true,"images":"all","volumes":"anonymous"}
 * resp-200: {success:boolean!, settings:{enabled:boolean!, cronExpression:string!, containers:boolean!, networks:boolean!, images:string!, volumes:string!}!}
 * resp-403: Permission denied (RBAC 'environments:edit' missing)
 * resp-404: Environment not found
 * resp-500: Unexpected error while saving the settings
 */
export const POST: RequestHandler = async ({ params, request, cookies }) => {
	const auth = await authorize(cookies);
	if (auth.authEnabled && !await auth.can('environments', 'edit')) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}
	const id = parseInt(params.id);
	const envAccessDenied = await auth.requireEnvAccess(id);
	if (envAccessDenied) return envAccessDenied;
	// The permission must hold IN this environment: a role scoped to another one does not count.
	const envPermissionDenied = await auth.requirePermission('environments', 'edit', id ?? undefined);
	if (envPermissionDenied) return envPermissionDenied;

	try {
		// Verify environment exists
		const env = await getEnvironment(id);
		if (!env) {
			return json({ error: 'Environment not found' }, { status: 404 });
		}

		const data = await request.json();

		// Get existing settings to preserve lastPruned and lastResult
		const existingSettings = await getImagePruneSettings(id);

		const settings: CleanupSettings = {
			enabled: data.enabled ?? false,
			cronExpression: data.cronExpression || DEFAULT_CLEANUP_CRON,
			...normalizeCleanupTargets(data),
			lastPruned: existingSettings?.lastPruned,
			lastResult: existingSettings?.lastResult
		};

		// Save settings to database
		await setImagePruneSettings(id, settings);

		// Register or unregister schedule based on enabled state
		if (settings.enabled) {
			await registerSchedule(id, 'image_prune', id);
		} else {
			unregisterSchedule(id, 'image_prune');
		}

		return json({ success: true, settings });
	} catch (error) {
		console.error('Failed to save cleanup settings:', error);
		return json({ error: 'Failed to save cleanup settings' }, { status: 500 });
	}
};

/**
 * Run the environment's cleanup now.
 *
 * @openapi
 * summary: Immediately run the scheduled Docker cleanup for an environment (outside its schedule)
 * path: id:integer! Environment id (from GET /api/environments)
 * resp-200: {success:boolean!}
 * resp-400: The prune operation itself failed (Docker error)
 * resp-403: Permission denied (RBAC 'environments:edit' missing)
 * resp-404: Environment not found
 * resp-500: Unexpected error while triggering the prune
 */
export const PUT: RequestHandler = async ({ params, cookies }) => {
	const auth = await authorize(cookies);
	if (auth.authEnabled && !await auth.can('environments', 'edit')) {
		return json({ error: 'Permission denied' }, { status: 403 });
	}
	const id = parseInt(params.id);
	const envAccessDenied = await auth.requireEnvAccess(id);
	if (envAccessDenied) return envAccessDenied;
	// The permission must hold IN this environment: a role scoped to another one does not count.
	const envPermissionDenied = await auth.requirePermission('environments', 'edit', id ?? undefined);
	if (envPermissionDenied) return envPermissionDenied;

	try {
		// Verify environment exists
		const env = await getEnvironment(id);
		if (!env) {
			return json({ error: 'Environment not found' }, { status: 404 });
		}

		const result = await triggerImagePrune(id);

		if (!result.success) {
			return json({ error: result.error }, { status: 400 });
		}

		return json({ success: true });
	} catch (error) {
		console.error('Failed to trigger image prune:', error);
		return json({ error: 'Failed to trigger image prune' }, { status: 500 });
	}
};
