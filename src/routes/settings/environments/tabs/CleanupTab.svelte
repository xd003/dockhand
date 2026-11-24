<script lang="ts">
	import { Label } from '$lib/components/ui/label';
	import { Input } from '$lib/components/ui/input';
	import * as Select from '$lib/components/ui/select';
	import { TogglePill } from '$lib/components/ui/toggle-pill';
	import CronEditor from '$lib/components/cron-editor.svelte';
	import { Box, Network, HardDrive, Layers, RefreshCw, Info, Trash2, TriangleAlert } from 'lucide-svelte';
	import { formatDateTime } from '$lib/stores/settings';
	import { formatBytes } from '$lib/utils/format';
	import {
		hasCleanupTargets,
		type CleanupLastResult,
		type ImageCleanupMode,
		type VolumeCleanupMode
	} from '$lib/utils/env-cleanup';
	import { m } from '$lib/paraglide/messages.js';

	interface Props {
		loading: boolean;
		enabled: boolean;
		cron: string;
		containers: boolean;
		networks: boolean;
		images: ImageCleanupMode;
		volumes: VolumeCleanupMode;
		lastPruned?: string;
		lastResult?: CleanupLastResult;
		// Build cache prune settings (a schedule of its own)
		buildCachePruneLoading: boolean;
		buildCachePruneEnabled: boolean;
		buildCachePruneCron: string;
		buildCachePruneMode: 'dangling' | 'all';
		buildCachePruneUntil: string;
		buildCachePruneReservedGiB: string;
		buildCachePruneLastPruned?: string;
		buildCachePruneLastResult?: { spaceReclaimed?: number; cachesDeleted: number };
	}

	let {
		loading,
		enabled = $bindable(),
		cron = $bindable(),
		containers = $bindable(),
		networks = $bindable(),
		images = $bindable(),
		volumes = $bindable(),
		lastPruned,
		lastResult,
		buildCachePruneLoading,
		buildCachePruneEnabled = $bindable(),
		buildCachePruneCron = $bindable(),
		buildCachePruneMode = $bindable(),
		buildCachePruneUntil = $bindable(),
		buildCachePruneReservedGiB = $bindable(),
		buildCachePruneLastPruned,
		buildCachePruneLastResult
	}: Props = $props();

	const imageOptions: Array<{ value: ImageCleanupMode; label: () => string; hint: () => string }> = [
		{ value: 'off', label: m.settings_envs_cleanup_off, hint: m.settings_envs_cleanup_images_off_hint },
		{ value: 'dangling', label: m.settings_envs_cleanup_images_dangling, hint: m.settings_envs_cleanup_images_dangling_hint },
		{ value: 'all', label: m.settings_envs_cleanup_images_all, hint: m.settings_envs_cleanup_images_all_hint }
	];
	const volumeOptions: Array<{ value: VolumeCleanupMode; label: () => string; hint: () => string }> = [
		{ value: 'off', label: m.settings_envs_cleanup_off, hint: m.settings_envs_cleanup_volumes_off_hint },
		{ value: 'anonymous', label: m.settings_envs_cleanup_volumes_anonymous, hint: m.settings_envs_cleanup_volumes_anonymous_hint },
		{ value: 'all', label: m.settings_envs_cleanup_volumes_all, hint: m.settings_envs_cleanup_volumes_all_hint }
	];

	const nothingSelected = $derived(!hasCleanupTargets({ containers, networks, images, volumes }));

	/** "3 containers, 12 images" for the types the last run cleaned. */
	const lastCounts = $derived.by(() => {
		if (!lastResult) return '';
		const parts: string[] = [];
		if (lastResult.containers !== undefined) parts.push(m.settings_envs_cleanup_count_containers({ count: lastResult.containers }));
		if (lastResult.networks !== undefined) parts.push(m.settings_envs_cleanup_count_networks({ count: lastResult.networks }));
		if (lastResult.volumes !== undefined) parts.push(m.settings_envs_cleanup_count_volumes({ count: lastResult.volumes }));
		if (lastResult.images !== undefined) parts.push(m.settings_envs_cleanup_count_images({ count: lastResult.images }));
		if (lastResult.spaceReclaimed !== undefined) parts.push(m.settings_envs_cleanup_count_space({ size: formatBytes(lastResult.spaceReclaimed) }));
		return parts.join(', ');
	});
</script>

<div class="space-y-4">
	<div class="text-sm font-medium">{m.settings_envs_cleanup_title()}</div>
	<p class="text-xs text-muted-foreground">{m.settings_envs_cleanup_description()}</p>

	{#if loading}
		<div class="flex items-center justify-center py-4">
			<RefreshCw class="w-5 h-5 animate-spin text-muted-foreground" />
		</div>
	{:else}
		<div class="flex items-start gap-2">
			<Trash2 class="w-4 h-4 text-amber-500 glow-amber mt-0.5 shrink-0" />
			<div class="flex-1">
				<Label>{m.settings_envs_cleanup_enable()}</Label>
				<p class="text-xs text-muted-foreground">{m.settings_envs_cleanup_enable_hint()}</p>
			</div>
			<TogglePill bind:checked={enabled} />
		</div>

		{#if enabled}
			<div class="flex items-start gap-2">
				<div class="w-4 shrink-0"></div>
				<div class="flex-1 space-y-2">
					<Label>{m.settings_envs_schedule()}</Label>
					<CronEditor value={cron} onchange={(value) => cron = value} />
				</div>
			</div>

			{#if lastPruned}
				<div class="flex items-start gap-2">
					<div class="w-4 shrink-0"></div>
					<p class="flex-1 text-xs text-muted-foreground">
						{m.settings_envs_cleanup_last_run({ date: formatDateTime(lastPruned) })}{#if lastCounts}{' - '}{lastCounts}{/if}
					</p>
				</div>
			{/if}
		{/if}
	{/if}
</div>

{#if !loading && enabled}
	<div class="space-y-4 pt-4 border-t">
		<div class="text-sm font-medium">{m.settings_envs_cleanup_what_title()}</div>
		<p class="text-xs text-muted-foreground">{m.settings_envs_cleanup_what_description()}</p>

		<div class="flex items-start gap-2">
			<Box class="w-4 h-4 text-muted-foreground mt-0.5 shrink-0" />
			<div class="flex-1">
				<Label>{m.settings_envs_cleanup_containers()}</Label>
				<p class="text-xs text-muted-foreground">{m.settings_envs_cleanup_containers_hint()}</p>
				{#if containers}
					<p class="text-xs text-amber-500 flex items-start gap-1 mt-1">
						<TriangleAlert class="w-3 h-3 mt-0.5 shrink-0" />
						<span>{m.settings_envs_cleanup_containers_warning()}</span>
					</p>
				{/if}
			</div>
			<TogglePill bind:checked={containers} />
		</div>

		<div class="flex items-start gap-2">
			<Network class="w-4 h-4 text-muted-foreground mt-0.5 shrink-0" />
			<div class="flex-1">
				<Label>{m.settings_envs_cleanup_networks()}</Label>
				<p class="text-xs text-muted-foreground">{m.settings_envs_cleanup_networks_hint()}</p>
			</div>
			<TogglePill bind:checked={networks} />
		</div>

		{@render modeRow(HardDrive, m.settings_envs_cleanup_volumes(), volumeOptions, volumes, (v) => volumes = v as VolumeCleanupMode, volumes === 'all' ? m.settings_envs_cleanup_volumes_all_warning() : null)}
		{@render modeRow(Layers, m.settings_envs_cleanup_images(), imageOptions, images, (v) => images = v as ImageCleanupMode, null)}

		{#if enabled && nothingSelected}
			<p class="text-xs text-amber-500 flex items-start gap-1">
				<TriangleAlert class="w-3 h-3 mt-0.5 shrink-0" />
				<span>{m.settings_envs_cleanup_nothing_selected()}</span>
			</p>
		{/if}

		<div class="text-xs text-muted-foreground bg-muted/50 rounded-md p-2 flex items-start gap-2">
			<Info class="w-3 h-3 mt-0.5 shrink-0" />
			<span>{m.settings_envs_cleanup_in_use_note()}</span>
		</div>
	</div>
{/if}

<!-- Build Cache Pruning Section -->
<div class="space-y-4 pt-4 border-t">
	<div class="text-sm font-medium">
		{m.settings_envs_build_cache_prune_title()}
	</div>
	<p class="text-xs text-muted-foreground">
		{m.settings_envs_build_cache_prune_description()}
	</p>

	{#if buildCachePruneLoading}
		<div class="flex items-center justify-center py-4">
			<RefreshCw class="w-5 h-5 animate-spin text-muted-foreground" />
		</div>
	{:else}
		<div class="flex items-start gap-2">
			<Trash2 class="w-4 h-4 text-violet-500 mt-0.5 shrink-0" />
			<div class="flex-1">
				<Label>{m.settings_envs_build_cache_prune_enable()}</Label>
				<p class="text-xs text-muted-foreground">{m.settings_envs_build_cache_prune_enable_hint()}</p>
			</div>
			<TogglePill bind:checked={buildCachePruneEnabled} />
		</div>

		{#if buildCachePruneEnabled}
			<div class="flex items-start gap-2">
				<div class="w-4 shrink-0"></div>
				<div class="flex-1 space-y-2">
					<Label>{m.settings_envs_schedule()}</Label>
					<CronEditor value={buildCachePruneCron} onchange={(cron) => buildCachePruneCron = cron} />
				</div>
			</div>

			<div class="flex items-start gap-2">
				<div class="w-4 shrink-0"></div>
				<div class="flex-1 space-y-2">
					<Label>{m.settings_envs_prune_mode()}</Label>
					<Select.Root type="single" bind:value={buildCachePruneMode}>
						<Select.Trigger class="w-full">
							{buildCachePruneMode === 'dangling' ? m.settings_envs_prune_mode_dangling() : m.settings_envs_prune_mode_all()}
						</Select.Trigger>
						<Select.Content>
							<Select.Item value="dangling">{m.settings_envs_prune_mode_dangling()}</Select.Item>
							<Select.Item value="all">{m.settings_envs_prune_mode_all()}</Select.Item>
						</Select.Content>
					</Select.Root>
				</div>
			</div>

			<div class="flex items-start gap-2">
				<div class="w-4 shrink-0"></div>
				<div class="flex-1 grid grid-cols-2 gap-2">
					<div class="space-y-1.5">
						<Label>{m.images_build_cache_until_label()}</Label>
						<Input bind:value={buildCachePruneUntil} placeholder="336h" />
					</div>
					<div class="space-y-1.5">
						<Label>{m.images_build_cache_reserved_label()}</Label>
						<Input type="number" min="0" step="0.5" bind:value={buildCachePruneReservedGiB} placeholder="0" />
					</div>
				</div>
			</div>
			<div class="flex items-start gap-2">
				<div class="w-4 shrink-0"></div>
				<p class="flex-1 text-xs text-muted-foreground">{m.images_build_cache_fields_hint()}</p>
			</div>

			{#if buildCachePruneMode === 'all'}
				<div class="flex items-start gap-2">
					<div class="w-4 shrink-0"></div>
					<div class="flex-1 text-xs text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-md p-2 flex items-start gap-2">
						<Info class="w-3 h-3 mt-0.5 shrink-0" />
						<span>{m.images_build_cache_all_warning()}</span>
					</div>
				</div>
			{/if}

			{#if buildCachePruneLastPruned}
				<div class="flex items-start gap-2">
					<div class="w-4 shrink-0"></div>
					<div class="flex-1">
						<p class="text-xs text-muted-foreground">
							{m.settings_envs_prune_last_pruned({ date: formatDateTime(buildCachePruneLastPruned) })}
							{#if buildCachePruneLastResult && buildCachePruneLastResult.spaceReclaimed !== undefined}
								- {formatBytes(buildCachePruneLastResult.spaceReclaimed)}
							{/if}
						</p>
					</div>
				</div>
			{/if}
		{/if}
	{/if}
</div>

{#snippet modeRow(
	Icon: typeof Box,
	label: string,
	options: Array<{ value: string; label: () => string; hint: () => string }>,
	value: string,
	onchange: (value: string) => void,
	warning: string | null
)}
	{@const selected = options.find((o) => o.value === value) ?? options[0]}
	<div class="flex items-start gap-2">
		<Icon class="w-4 h-4 text-muted-foreground mt-0.5 shrink-0" />
		<div class="flex-1 min-w-0 flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
			<div class="flex-1 min-w-0">
				<Label>{label}</Label>
				<p class="text-xs text-muted-foreground">{selected.hint()}</p>
				{#if warning}
					<p class="text-xs text-amber-500 flex items-start gap-1 mt-1">
						<TriangleAlert class="w-3 h-3 mt-0.5 shrink-0" />
						<span>{warning}</span>
					</p>
				{/if}
			</div>
			<Select.Root type="single" {value} onValueChange={(v) => v && onchange(v)}>
				<Select.Trigger class="w-full sm:w-[200px] shrink-0">{selected.label()}</Select.Trigger>
				<Select.Content>
					{#each options as option (option.value)}
						<Select.Item value={option.value}>{option.label()}</Select.Item>
					{/each}
				</Select.Content>
			</Select.Root>
		</div>
	</div>
{/snippet}
