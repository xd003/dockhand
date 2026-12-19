<script lang="ts">
	import { Check, ChevronDown, FolderGit2, GitBranch, Github } from 'lucide-svelte';
	import * as Command from '$lib/components/ui/command';
	import * as Popover from '$lib/components/ui/popover';
	import { buttonVariants } from '$lib/components/ui/button';
	import { cn } from '$lib/utils';
	import { m } from '$lib/paraglide/messages.js';
	import { filterRepositories, formatRepositoryPath, type FilterableGitRepository } from './repository-filter';

	interface Props {
		value: number | null;
		repositories: FilterableGitRepository[];
		onchange?: (repositoryId: number | null) => void;
		error?: boolean;
		disabled?: boolean;
		id?: string;
		class?: string;
	}

	let {
		value = $bindable<number | null>(null),
		repositories = [],
		onchange,
		error = false,
		disabled = false,
		id,
		class: className
	}: Props = $props();

	let open = $state(false);
	let searchQuery = $state('');
	let searchInputRef = $state<HTMLInputElement | null>(null);

	const selectedRepo = $derived(
		value !== null ? (repositories.find((r) => r.id === value) ?? null) : null
	);

	const filteredRepositories = $derived(filterRepositories(repositories, searchQuery));

	function selectRepository(repoId: number) {
		value = repoId;
		open = false;
		searchQuery = '';
		onchange?.(repoId);
	}

	function handleOpenChange(isOpen: boolean) {
		if (!isOpen) {
			searchQuery = '';
		}
	}

	function handleOpenAutoFocus(event: Event) {
		event.preventDefault();
		searchInputRef?.focus();
	}

	function handleTriggerKeydown(event: KeyboardEvent) {
		if (open || disabled) return;
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key.length === 1 && event.key !== ' ') {
			event.preventDefault();
			searchQuery = event.key;
			open = true;
		}
	}
</script>

<Popover.Root bind:open onOpenChange={handleOpenChange}>
	<Popover.Trigger
		role="combobox"
		aria-expanded={open}
		{disabled}
		{id}
		onkeydown={handleTriggerKeydown}
		class={cn(
			buttonVariants({ variant: 'outline' }),
			'w-full justify-between font-normal cursor-pointer select-none',
			error && 'border-destructive',
			className
		)}
	>
		{#if selectedRepo}
			{@const repoPath = formatRepositoryPath(selectedRepo.url)}
			<div class="flex min-w-0 items-center gap-2 text-left">
				{#if selectedRepo.url.includes('github.com')}
					<Github class="w-4 h-4 shrink-0 text-muted-foreground" />
				{:else}
					<FolderGit2 class="w-4 h-4 shrink-0 text-muted-foreground" />
				{/if}
				<span class="truncate">{selectedRepo.name}</span>
				<span class="text-muted-foreground text-xs truncate hidden sm:inline">({repoPath})</span>
			</div>
		{:else}
			<span class="text-muted-foreground truncate">{m.stacks_git_select_repository_placeholder()}</span>
		{/if}
		<ChevronDown class="ml-2 h-4 w-4 shrink-0 opacity-50" />
	</Popover.Trigger>
	<Popover.Content
		class="w-[var(--bits-popover-anchor-width)] min-w-[min(350px,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] p-0 z-[200]"
		align="start"
		onOpenAutoFocus={handleOpenAutoFocus}
	>
		<Command.Root shouldFilter={false}>
			<Command.Input
				bind:ref={searchInputRef}
				bind:value={searchQuery}
				placeholder={m.stacks_git_repository_search_placeholder()}
			/>
			<Command.List class="max-h-[300px]">
				{#if filteredRepositories.length === 0}
					<Command.Empty>{m.stacks_git_repository_empty()}</Command.Empty>
				{:else}
					{#each filteredRepositories as repo (repo.id)}
						{@const repoPath = formatRepositoryPath(repo.url)}
						<Command.Item value={repo.id.toString()} onSelect={() => selectRepository(repo.id)}>
							<Check class={cn('mr-2 h-4 w-4 shrink-0', value === repo.id ? 'opacity-100' : 'opacity-0')} />
							<div class="flex min-w-0 flex-1 items-center gap-2">
								{#if repo.url.includes('github.com')}
									<Github class="w-4 h-4 shrink-0 text-muted-foreground" />
								{:else}
									<FolderGit2 class="w-4 h-4 shrink-0 text-muted-foreground" />
								{/if}
								<span class="truncate">{repo.name}</span>
								<span class="text-muted-foreground text-xs truncate">- {repoPath}</span>
								<span class="ml-auto shrink-0 text-muted-foreground text-xs flex items-center gap-1">
									<GitBranch class="w-3 h-3" />
									{repo.branch}
								</span>
							</div>
						</Command.Item>
					{/each}
				{/if}
			</Command.List>
		</Command.Root>
	</Popover.Content>
</Popover.Root>
