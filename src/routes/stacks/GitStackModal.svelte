<script lang="ts">
	import HeaderEnvPicker from '$lib/components/HeaderEnvPicker.svelte';
	import { initialEnvPick } from '$lib/utils/env-pick-core';
	import { onMount, onDestroy } from 'svelte';
	import { appSettings } from '$lib/stores/settings';
	import { Button } from '$lib/components/ui/button';
	import { Badge } from '$lib/components/ui/badge';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import * as Select from '$lib/components/ui/select';
	import { Label } from '$lib/components/ui/label';
	import { Input } from '$lib/components/ui/input';
	import { TogglePill } from '$lib/components/ui/toggle-pill';
	import { Loader2, GitBranch, RefreshCw, Webhook, Rocket, RefreshCcw, Copy, Check, XCircle, FolderGit2, Github, Key, KeyRound, Lock, FileText, HelpCircle, GripVertical, X, Hammer, ArrowDownToLine, Zap, FolderOpen, Ban, TriangleAlert, Settings2, Archive, History, EllipsisVertical, GitFork, ArrowUp, ArrowDown, Code, GitGraph, ListChecks } from 'lucide-svelte';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import { page } from '$app/stores'; // BETA GATE: backups feature flag
	import BackupPanel from '../containers/BackupPanel.svelte';
	import DeploysPanel from './DeploysPanel.svelte';
	import { volumesForStack, type VolumeInfo } from '$lib/utils/mounts';
	import { fetchBackupExecutions } from '$lib/utils/backup';
	import { deployTallyFromRuns } from '$lib/utils/deploy-run-view';
	import { copyToClipboard } from '$lib/utils/clipboard';
	import CronEditor from '$lib/components/cron-editor.svelte';
	import StackEnvVarsPanel from '$lib/components/StackEnvVarsPanel.svelte';
	import type { VariableMarker } from '$lib/components/CodeEditor.svelte';
	import SecretProviderPicker from '$lib/components/SecretProviderPicker.svelte';
	import { SELECTOR_VARS } from '$lib/utils/bulk-selector';
	import { classifyMarker, classifyOptionalMarker } from '$lib/utils/invault-markers';
	import { probeProviderKeys, providerProbeInput } from '$lib/utils/provider-probe';
	import BranchCombobox from './BranchCombobox.svelte';
	import IconPickerModal from './IconPickerModal.svelte';
	import ComposeOutputModal from './ComposeOutputModal.svelte';
	import StackIcon from '$lib/components/StackIcon.svelte';
	import StackTagsSection from '$lib/components/StackTagsSection.svelte';
	import EnvironmentIcon from '$lib/components/EnvironmentIcon.svelte';
	import { appendEnvParam, environments } from '$lib/stores/environment';
	import { fallbackEnv } from '$lib/stores/environment-scope';
	import { isHawserConnectionType } from '$lib/shared/repo-predicates';
	import { persistStackIcon } from '$lib/utils/stack-icon';
	import { type EnvVar, type ValidationResult } from '$lib/components/StackEnvVarsEditor.svelte';
	import { mergeGitStackEnvVars, isGitStackOverride } from '$lib/env-merge';
	import { toast } from 'svelte-sonner';
	import { focusFirstInput } from '$lib/utils';
	import { readJobResponse } from '$lib/utils/sse-fetch';
	import { m } from '$lib/paraglide/messages.js';
	import FilesystemBrowser from './FilesystemBrowser.svelte';
	import StackFileEditor from './StackFileEditor.svelte';
	import StackWorkspace, { type WorkspaceDraft } from './StackWorkspace.svelte';
	import { STACK_VIEW_TABLIST_CLASS, stackViewTabClass } from './view-tabs';
	import ComposeValidatePanel, { findingLintMarkers } from './ComposeValidatePanel.svelte';
	import WebhookSecretInput from '$lib/components/WebhookSecretInput.svelte';
	import WebhookUrlCopyField from '$lib/components/WebhookUrlCopyField.svelte';
	import { ensureWebhookSecret, webhookSecretValidationError } from '$lib/utils/webhook-secret';
	import { startJobPolling, type JobPollingHandle } from '$lib/utils/job-polling';
	import { fetchDetectedComposeOverridePaths } from '$lib/compose-overrides';
	import { saveCloseTiming } from '$lib/utils/save-close-policy';


	// localStorage key for persisted split ratio
	const STORAGE_KEY_SPLIT = 'dockhand-git-stack-modal-split';
	const DEPLOY_SUCCESS_CLOSE_DELAY_MS = 1500;

	interface GitCredential {
		id: number;
		name: string;
		authType: string;
	}

	function getAuthLabel(authType: string) {
		switch (authType) {
			case 'ssh': return m.stacks_git_auth_ssh_key();
			case 'password': return m.stacks_git_auth_password();
			default: return m.stacks_git_auth_none();
		}
	}

	interface GitRepository {
		id: number;
		name: string;
		url: string;
		branch: string;
		credentialId: number | null;
	}

	interface GitStack {
		id: number;
		stackName: string;
		repositoryId: number;
		branch?: string | null; // Per-stack branch override; null = use repository default
		environmentId: number | null;
		composePath: string;
		composePaths: string | null;
		envFilePath: string | null;

		contextDir: string | null;
		buildOnDeploy: boolean;
		noBuildCache: boolean;
		repullImages: boolean;
		forceRedeploy: boolean;
		webhookEnabled: boolean;
		hasWebhookSecret?: boolean;
		engine?: 'stack' | 'centralized';
		// Stack-level scheduled sync (deprecated in centralized mode)
		autoUpdate?: boolean;
		autoUpdateSchedule?: string | null;
		autoUpdateCron?: string | null;
	}

	interface Props {
		open: boolean;
		readonly?: boolean;
		gitStack?: GitStack | null;
		convertStackName?: string | null;
		environmentId?: number | null;
		/** Environments to pick from when creating a new stack with several on screen. */
		envChoices?: { id: number; name: string }[];
		icon?: string | null;
		repositories: GitRepository[];
		credentials: GitCredential[];
		onClose: () => void;
		onConvertToLocal?: (() => void) | null;
		onSaved: () => void;
		onOpenStackView?: (tab: 'editor' | 'graph') => void;
		/** Existing external stack being intentionally converted to Git. */
		adoptionTarget?: { stackName: string; environmentId: number | null; displayName?: string; envPath?: string | null } | null;
		/** Called when a new repository is created inline (via Browse) so the parent can refresh the repos list */
		onRepositoryCreated?: () => void;
	}

	let {
		open = $bindable(),
		readonly = false,
		gitStack = null,
		convertStackName = null,
		adoptionTarget = null,
		environmentId = null,
		envChoices = [],
		icon = null,
		repositories,
		credentials,
		onClose,
		onConvertToLocal = null,
		onSaved,
		onOpenStackView,
		onRepositoryCreated
	}: Props = $props();
	const isAdopting = $derived(adoptionTarget !== null && gitStack === null);
	// Settings as last loaded. Editor/Graph open a different modal that reloads the
	// saved stack, so switching with unsaved edits would silently drop them.
	let savedSettings = $state<string | null>(null);
	let pendingStackView = $state<'editor' | 'graph' | null>(null);
	function settingsSnapshot(): string {
		return JSON.stringify([
			formStackName, formBranch, formComposePaths.map((path) => path.trim()).filter(Boolean),
			formEnvFilePath || null, formContextDir || null, formBuildOnDeploy, formNoBuildCache,
			formRepullImages, formForceRedeploy, formStackWebhookEnabled, formStackWebhookSecret,
			formStackAutoUpdate, formStackAutoUpdateCron, formSecretProviderId,
			envVars.filter((v) => v.key.trim()).map((v) => [v.key.trim(), v.value, !!v.isSecret])
		]);
	}
	function openStackView(tab: 'editor' | 'graph') {
		if (!readonly && savedSettings !== null && settingsSnapshot() !== savedSettings) {
			pendingStackView = tab;
			return;
		}
		onOpenStackView?.(tab);
	}
	function discardAndOpenStackView() {
		const tab = pendingStackView;
		pendingStackView = null;
		if (tab) onOpenStackView?.(tab);
	}

	// Per-stack icon override (same name-based /icon endpoint as internal stacks, #1473).
	let formIcon = $state<string | null>(icon);
	let showIconPicker = $state(false);
	$effect(() => { formIcon = icon; });

	// value: '' clear, 'upload:<dataUrl>' custom upload, or a lucide name / 'selfhst:<ref>'.
	async function onIconSelect(value: string) {
		if (readonly) return;
		if (!gitStack?.stackName) return;
		const target = appendEnvParam(`/api/stacks/${encodeURIComponent(gitStack.stackName)}/icon`, effectiveEnvId);
		try {
			const next = await persistStackIcon(target, value);
			if (next !== undefined) formIcon = next; // undefined = POST failed, keep current
			onSaved();
		} catch (e) {
			console.error('Failed to set stack icon:', e);
		}
	}

	// Form state - repository selection or creation
	let formRepoMode = $state<'existing' | 'new'>('existing');
	let formRepositoryId = $state<number | null>(null);
	let formNewRepoName = $state('');
	let formNewRepoUrl = $state('');
	let formNewRepoBranch = $state('main');
	let formNewRepoCredentialId = $state<number | null>(null);
	let formNewRepoAutoUpdate = $state(false);
	let formNewRepoAutoUpdateCron = $state('0 3 * * *');
	let formNewRepoWebhookEnabled = $state(false);
	let formNewRepoWebhookSecret = $state('');

	// Tabs: Settings (the deploy form), Deploys (recorded run history, edit mode),
	// and Backups (edit mode + feature flag only).
	let activeTab = $state<'settings' | 'editor' | 'deploys' | 'backups'>('settings');
	// Bumped after a deploy finishes so the Deploys tab re-fetches the new run.
	let deploysReloadKey = $state(0);
	// Deploys tab badge tally (total + ok/failed). Fetched cheaply when the modal
	// opens so the badge shows immediately; DeploysPanel's onTally keeps it fresh.
	let deploysTally = $state<{ total: number; ok: number; failed: number }>({ total: 0, ok: 0, failed: 0 });

	// Live compose output for "Save and deploy" (mirrors StackModal's deploy output;
	// shown in the shared ComposeOutputModal). Without this the streamed lines from
	// the deploy job are consumed and discarded, so the user sees no live output.
	let outputOpen = $state(false);
	let outputTitle = $state('');
	let outputLines = $state<string[]>([]);
	let outputRunning = $state(false);
	let outputOk = $state<boolean | undefined>(undefined);
	let outputMs = $state<number | undefined>(undefined);
	let outputExitCode = $state<number | undefined>(undefined);
	let outputStartedAt = 0;
	// The stack's volumes, loaded lazily when the Backups tab opens (git stacks
	// don't otherwise need them). Feeds the backup volume picker.
	let stackVolumes = $state<VolumeInfo[]>([]);
	let stackVolumesLoaded = $state(false);
	// Ok/fail run tally shown on the Backups tab (edit mode only).
	let backupTally = $state<{ ok: number; failed: number }>({ ok: 0, failed: 0 });
	let backupTallyLoaded = $state(false);
	const effectiveEnvId = $derived(gitStack?.environmentId ?? adoptionTarget?.environmentId ?? environmentId ?? null);
	const effectiveEnvRow = $derived(
		$environments.find((e) => e.id === (effectiveEnvId ?? $fallbackEnv?.id)) ?? null
	);
	const effectiveEnvName = $derived(effectiveEnvRow?.name ?? $fallbackEnv?.name);
	const isHawserAdoption = $derived(isAdopting && $environments.some((env) =>
		env.id === effectiveEnvId && isHawserConnectionType(env.connectionType)
	));

	async function loadBackupTally() {
		if (backupTallyLoaded || !gitStack) return;
		backupTallyLoaded = true;
		try {
			const p = new URLSearchParams({ target: formStackName, type: 'stack' });
			if (effectiveEnvId != null) p.set('env', String(effectiveEnvId));
			const res = await fetch(`/api/backup/configs?${p}`);
			if (!res.ok) return;
			const data = await res.json();
			const cfgs = Array.isArray(data) ? data : data?.id ? [data] : [];
			if (cfgs.length > 0) {
				const t = await fetchBackupExecutions(cfgs.map((c: any) => c.id));
				backupTally = { ok: t.ok, failed: t.failed };
			}
		} catch { /* tally is best-effort */ }
	}

	async function loadStackVolumes() {
		if (stackVolumesLoaded) return;
		stackVolumesLoaded = true;
		try {
			const url = effectiveEnvId != null ? `/api/containers?env=${effectiveEnvId}` : '/api/containers';
			const res = await fetch(url);
			if (res.ok) stackVolumes = volumesForStack(await res.json(), formStackName);
		} catch { /* picker just shows "no volumes" — backup still defaults to all */ }
	}

	// Load volumes the first time the Backups tab is opened.
	$effect(() => {
		if (activeTab === 'backups') void loadStackVolumes();
	});

	async function loadDeploysCount() {
		if (!gitStack) {
			deploysTally = { total: 0, ok: 0, failed: 0 };
			return;
		}
		try {
			const res = await fetch(appendEnvParam(`/api/stacks/${encodeURIComponent(gitStack.stackName)}/deploys`, effectiveEnvId));
			if (!res.ok) return;
			const data = await res.json();
			deploysTally = deployTallyFromRuns(Array.isArray(data?.runs) ? data.runs : []);
		} catch {
			// Non-fatal: the badge just stays at its current value.
		}
	}

	// Show the Deploys badge count as soon as the modal opens (not only once the tab
	// is viewed); re-count after a deploy bumps the key.
	$effect(() => {
		if (open) {
			void deploysReloadKey;
			void loadDeploysCount();
		}
	});

	// Form state - stack deployment config
	let formStackName = $state('');
	let formStackNameUserModified = $state(false);
	let formComposePath = $state('compose.yaml');

	let formComposePaths = $state<string[]>([]);
	let formContextDir = $state<string | null>(null);

	// Blank rows are still being typed. A single file stays implicit so Compose keeps
	// discovering standard override files next to it.
	function explicitComposePaths(): string[] | null {
		const paths = formComposePaths.map((path) => path.trim()).filter(Boolean);
		return paths.length > 1 ? paths : null;
	}

	// Drag-and-drop state for compose paths reordering
	let gitDragIndex = $state<number | null>(null);

	function gitAddComposePath() {
		clearPreviewState();
		formComposePaths = [...formComposePaths, ''];
	}

	async function gitRemoveComposePath(index: number) {
		if (formComposePaths.length <= 1) return;
		clearPreviewState();
		const newPaths = formComposePaths.filter((_, i) => i !== index);
		formComposePaths = newPaths;
		if (index === 0) formComposePath = newPaths[0] || 'compose.yaml';
		if (!gitStack) await populateEnvVars();
	}

	function gitMovePathUp(index: number) {
		if (index <= 0) return;
		clearPreviewState();
		const newPaths = [...formComposePaths];
		[newPaths[index - 1], newPaths[index]] = [newPaths[index], newPaths[index - 1]];
		formComposePaths = newPaths;
		if (index - 1 === 0) formComposePath = newPaths[0];
	}

	function gitMovePathDown(index: number) {
		if (index >= formComposePaths.length - 1) return;
		clearPreviewState();
		const newPaths = [...formComposePaths];
		[newPaths[index], newPaths[index + 1]] = [newPaths[index + 1], newPaths[index]];
		formComposePaths = newPaths;
		if (index === 0) formComposePath = newPaths[0];
	}

	function gitDragStart(e: DragEvent, index: number) {
		gitDragIndex = index;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', String(index));
		}
	}

	function gitDragOver(e: DragEvent, index: number) {
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
		if (gitDragIndex === null || gitDragIndex === index) return;
		clearPreviewState();
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		const before = e.clientY < rect.top + rect.height / 2;
		const targetIndex = before ? index : index + 1;
		const newPaths = [...formComposePaths];
		const [moved] = newPaths.splice(gitDragIndex, 1);
		const insertAt = gitDragIndex < targetIndex ? targetIndex - 1 : targetIndex;
		newPaths.splice(insertAt, 0, moved);
		formComposePaths = newPaths;
		gitDragIndex = insertAt;
		formComposePath = newPaths[0];
	}

	function gitDragEnd() {
		gitDragIndex = null;
	}

	let gitBrowseForRowIndex = $state<number | null>(null);

	async function gitBrowseForRow(index: number) {
		gitBrowserError = null;
		gitBrowseForRowIndex = index;
		await openGitRepoBrowser();
	}

	async function gitHandleRowBrowseSelect(relativePath: string) {
		if (gitBrowseForRowIndex === null) return;
		clearPreviewState();
		const capturedIndex = gitBrowseForRowIndex;
		const newPaths = [...formComposePaths];
		newPaths[capturedIndex] = relativePath;
		formComposePaths = newPaths;
		if (capturedIndex === 0) {
			formComposePath = relativePath;
			// Mark as browsed so the repo-name $effect no longer overrides the stack name
			formComposePathBrowsed = true;
			await addDetectedGitComposeOverrides(relativePath);
		}
		showGitRepoBrowser = false;
		gitBrowseForRowIndex = null;
		// Auto-derive stack name from parent directory if user hasn't typed one
		if (capturedIndex === 0 && !formStackNameUserModified) {
			const parts = relativePath.split('/');
			if (parts.length >= 2) {
				const parentDir = parts[parts.length - 2];
				formStackName = parentDir
					.toLowerCase()
					.replace(/[\s_]+/g, '-')
					.replace(/[^a-z0-9-]/g, '')
					.replace(/-+/g, '-')
					.replace(/^-|-$/g, '');
			}
		}
		if (!gitStack) await loadGitDraftEditor();
	}

	async function addDetectedGitComposeOverrides(relativePath: string) {
		try {
			const overrides = await fetchDetectedComposeOverridePaths(gitBrowserApiUrl, relativePath, '');
			if (overrides.length === 0 || formComposePaths[0] !== relativePath) return;
			const rest = formComposePaths.slice(1).filter((path) => !overrides.includes(path));
			formComposePaths = [relativePath, ...overrides, ...rest];
		} catch (e) {
			console.warn('Failed to detect Git compose overrides:', e);
		}
	}

	function configureGitBrowser() {
		if (!formRepositoryId) return;
		const params = new URLSearchParams();
		if (gitStack?.engine === 'stack' && formRepositoryId === gitStack.repositoryId) {
			params.set('stackId', String(gitStack.id));
		}
		else if (!isCentralizedMode && temporaryCloneToken) params.set('pending', temporaryCloneToken);
		const query = params.toString();
		gitBrowserApiUrl = `/api/git/repositories/${formRepositoryId}/browse${query ? `?${query}` : ''}`;
	}

	async function prepareTemporaryClone(repositoryId: number, branch?: string | null): Promise<boolean> {
		const effectiveBranch = branch?.trim() || null;
		if (
			temporaryCloneToken &&
			temporaryCloneRepositoryId === repositoryId &&
			(effectiveBranch === null || temporaryCloneBranch === effectiveBranch)
		) {
			configureGitBrowser();
			return true;
		}
		cloneStatus = 'cloning';
		cloneError = null;
		try {
			const response = await fetch(`/api/git/repositories/${repositoryId}/temporary-clone`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ branch: branch || undefined })
			});
			const data = await response.json();
			if (!response.ok || typeof data.token !== 'string') {
				throw new Error(data.error || 'Failed to clone repository');
			}
			temporaryCloneToken = data.token;
			temporaryCloneRepositoryId = repositoryId;
			temporaryCloneBranch = effectiveBranch;
			configureGitBrowser();
			cloneStatus = 'idle';
			return true;
		} catch (error) {
			cloneStatus = 'error';
			cloneError = error instanceof Error ? error.message : 'Failed to clone repository';
			return false;
		}
	}

	async function loadGitDraftEditor() {
		if (gitStack || !formRepositoryId) return;
		const seq = ++draftLoadSeq;
		if (!isCentralizedMode && !(await prepareTemporaryClone(formRepositoryId, formBranch || selectedRepo?.branch))) return;
		if (seq !== draftLoadSeq || (!isCentralizedMode && !temporaryCloneToken)) return;
		const paths = formComposePaths.map((path) => path.trim()).filter(Boolean);
		if (paths.length === 0) return;
		try {
			const checkout = isCentralizedMode ? { shared: '1' } : { token: temporaryCloneToken! };
			const composeQuery = new URLSearchParams(checkout);
			for (const path of paths) composeQuery.append('path', path);
			const composeSlash = paths[0].lastIndexOf('/');
			workspaceRoot = composeSlash < 0 ? '' : paths[0].slice(0, composeSlash);
			const workspaceQuery = new URLSearchParams(checkout);
			workspaceQuery.set('directory', workspaceRoot);
			// Converting in place: files outside Git in the selected project directory are part of the workspace too.
			const projectRequest = isAdopting && existingComposePath ? fetch(adoptionFilesUrl('')) : null;
			const [response, workspaceResponse, projectResponse] = await Promise.all([
				fetch(`/api/git/repositories/${formRepositoryId}/draft-files?${composeQuery}`),
				fetch(`/api/git/repositories/${formRepositoryId}/draft-files?${workspaceQuery}`),
				projectRequest
			]);
			const [data, workspace, project] = await Promise.all([response.json(), workspaceResponse.json(), projectResponse?.json()]);
			if (seq !== draftLoadSeq) return;
			if (!response.ok) throw new Error(data.error || 'Failed to load Compose files');
			if (!workspaceResponse.ok) throw new Error(workspace.error || 'Failed to load stack workspace');
			if (projectResponse && !projectResponse.ok) throw new Error(project.error || 'Failed to load project files');
			const entries = Array.isArray(data.entries) ? data.entries : [];
			const contents = Object.fromEntries(entries.map((entry: any) => [entry.path, entry.content]));
			draftComposeContents = contents;
			workspaceDraft = { files: { ...(workspace.files ?? {}) }, binaryFiles: { ...(workspace.binaryFiles ?? {}) }, folders: Array.isArray(workspace.folders) ? workspace.folders : [] };
			adoptionGitFiles = new Set([...Object.keys(workspaceDraft.files), ...Object.keys(workspaceDraft.binaryFiles)]);
			adoptionGitFolders = new Set(workspaceDraft.folders);
			adoptionGitOriginals = { ...workspaceDraft.files };
			adoptionLocalOriginals = new Map();
			draftGitDecisions = {};
			if (project) workspaceDraft = mergeAdoptionEntries(workspaceDraft, project.entries ?? [], '');
			draftComposeRevisions = workspace.revisions ?? Object.fromEntries(entries.filter((entry: any) => typeof entry.revision === 'string').map((entry: any) => [entry.path, entry.revision]));
			draftComposeClassifications = Array.isArray(workspace.classifications) ? workspace.classifications : entries.map((entry: any) => ({ path: entry.path, tracked: entry.tracked === true, ignored: entry.ignored === true }));
			draftActiveComposePath = paths[0];
			draftEditorDirty = false;
			draftEditorReady = true;
			await populateEnvVars();
		} catch (error) {
			draftEditorReady = false;
			formError = error instanceof Error ? error.message : 'Failed to load Compose files';
		}
	}

	function applyGitWorkspaceDraft(draft: WorkspaceDraft) {
		workspaceDraft = draft;
		draftComposeContents = Object.fromEntries(Object.entries(draft.files).map(([path, content]) => [workspaceRepositoryPath(path), content]));
		draftEditorDirty = true;
		previewedComposeContents = { ...draftComposeContents };
		previewedComposeContent = draftComposeContents[formComposePaths[0] || formComposePath] ?? '';
	}

	function workspaceRepositoryPath(path: string) {
		return workspaceRoot ? `${workspaceRoot}/${path}` : path;
	}

	/** Save choices from the workspace, keyed by repository path, applied when the stack deploys. */
	let draftGitDecisions: Record<string, { decision: 'commit' | 'local'; message?: string }> = {};

	/** Changed files without a recorded choice stay local; nothing reaches Git unless its save chose to push. */
	function applyDraftGitDecisions(body: Record<string, unknown>, paths: string[]) {
		const chosen = paths.flatMap((path) => draftGitDecisions[path] ? [[path, draftGitDecisions[path]] as const] : []);
		body.editorDecisions = Object.fromEntries(chosen.map(([path, choice]) => [path, choice.decision]));
		body.trackedDecision = 'internal';
		body.untrackedDecision = 'local';
		const messages = [...new Set(chosen.flatMap(([, choice]) => choice.decision === 'commit' && choice.message ? [choice.message] : []))];
		if (messages.length) body.commitMessage = messages.join('\n');
	}

	/** Git state of a new stack's checkout files; files created in the draft are untracked. */
	function checkoutGitState(path: string, type: 'file' | 'directory') {
		const classifications = new Map(draftComposeClassifications.map((entry) => [entry.path, entry]));
		if (type === 'file') {
			const entry = classifications.get(workspaceRepositoryPath(path));
			return { tracked: entry?.tracked === true, ignored: entry?.ignored === true };
		}
		const states = [...Object.keys(workspaceDraft.files), ...Object.keys(workspaceDraft.binaryFiles)]
			.filter((file) => file.startsWith(`${path}/`))
			.map((file) => classifications.get(workspaceRepositoryPath(file)));
		if (states.some((entry) => entry?.tracked)) return { tracked: true, ignored: false, mixed: states.some((entry) => !entry?.tracked) };
		return { tracked: false, ignored: states.length > 0 && states.every((entry) => entry?.ignored) };
	}

	// In-place conversion: the workspace overlays the selected project directory with the
	// Git checkout. Git files replace same-path project files when the stack deploys; the
	// project's other files are loaded on demand and edited before Compose runs.
	type AdoptionOriginal = { type: 'file' | 'directory'; revision?: string; content?: string; contentBase64?: string };
	let adoptionGitFiles = new Set<string>();
	let adoptionGitFolders = new Set<string>();
	let adoptionGitOriginals: Record<string, string> = {};
	let adoptionLocalOriginals = new Map<string, AdoptionOriginal>();

	function adoptionFilesUrl(path: string, content = false) {
		const query = new URLSearchParams({ existingComposePath, path });
		if (content) query.set('content', '1');
		return appendEnvParam(`/api/stacks/${encodeURIComponent(adoptionTarget!.stackName)}/adoption-files?${query}`, effectiveEnvId);
	}

	function mergeAdoptionEntries(draft: WorkspaceDraft, entries: Array<{ path: string; type: 'file' | 'directory' }>, listed: string): WorkspaceDraft {
		const next = { files: { ...draft.files }, binaryFiles: { ...draft.binaryFiles }, folders: [...draft.folders], pending: [...(draft.pending ?? [])], unlisted: (draft.unlisted ?? []).filter((path) => path !== listed) };
		for (const entry of entries) {
			if (adoptionLocalOriginals.has(entry.path)) continue;
			adoptionLocalOriginals.set(entry.path, { type: entry.type });
			if (entry.type === 'directory') {
				if (!next.folders.includes(entry.path)) next.folders.push(entry.path);
				next.unlisted.push(entry.path);
			} else if (!adoptionGitFiles.has(entry.path)) next.pending.push(entry.path);
		}
		return next;
	}

	async function loadAdoptionDraftPath(path: string): Promise<WorkspaceDraft> {
		const listing = workspaceDraft.unlisted?.includes(path);
		const response = await fetch(adoptionFilesUrl(path, !listing));
		const data = await response.json();
		if (!response.ok) throw new Error(data.error || `Failed to load ${path}`);
		if (listing) {
			workspaceDraft = mergeAdoptionEntries(workspaceDraft, data.entries ?? [], path);
			return workspaceDraft;
		}
		adoptionLocalOriginals.set(path, { type: 'file', revision: data.revision, content: data.content, contentBase64: data.contentBase64 });
		workspaceDraft = {
			...workspaceDraft,
			files: data.binary ? workspaceDraft.files : { ...workspaceDraft.files, [path]: data.content },
			binaryFiles: data.binary ? { ...workspaceDraft.binaryFiles, [path]: data.contentBase64 } : workspaceDraft.binaryFiles,
			pending: workspaceDraft.pending?.filter((pendingPath) => pendingPath !== path)
		};
		return workspaceDraft;
	}

	function adoptionGitState(path: string, type: 'file' | 'directory') {
		const localOnly = { tracked: false, ignored: true };
		if (type === 'file') return adoptionGitFiles.has(path) ? { tracked: true, ignored: false } : localOnly;
		if (!adoptionGitFolders.has(path)) return localOnly;
		const mixed = [...adoptionLocalOriginals.keys()].some((local) => local.startsWith(`${path}/`) && !adoptionGitFiles.has(local) && !adoptionGitFolders.has(local));
		return { tracked: true, ignored: false, mixed };
	}

	/** Project-file edits outside Git, as the difference between the draft and what was loaded. */
	function adoptionLocalChanges() {
		const draft = workspaceDraft;
		const files = new Set([...Object.keys(draft.files), ...Object.keys(draft.binaryFiles), ...(draft.pending ?? [])]);
		const folders = new Set([...draft.folders, ...(draft.unlisted ?? [])]);
		for (const path of [...files, ...folders]) {
			for (let index = path.indexOf('/'); index > 0; index = path.indexOf('/', index + 1)) folders.add(path.slice(0, index));
		}
		const writes: Array<{ path: string; content?: string; contentBase64?: string; expectedRevision?: string | null }> = [];
		const expectedRevision = (path: string) => {
			const original = adoptionLocalOriginals.get(path);
			return original?.type === 'file' ? original.revision : null;
		};
		for (const [path, content] of Object.entries(draft.files)) {
			if (adoptionGitFiles.has(path) || adoptionLocalOriginals.get(path)?.content === content) continue;
			writes.push({ path, content, expectedRevision: expectedRevision(path) });
		}
		for (const [path, contentBase64] of Object.entries(draft.binaryFiles)) {
			if (adoptionGitFiles.has(path) || adoptionLocalOriginals.get(path)?.contentBase64 === contentBase64) continue;
			writes.push({ path, contentBase64, expectedRevision: expectedRevision(path) });
		}
		const deletions = [...adoptionLocalOriginals]
			.filter(([path, original]) => !adoptionGitFiles.has(path) && (original.type === 'file' ? !files.has(path) : !folders.has(path)))
			.map(([path, original]) => ({ path, expectedRevision: original.revision }));
		const created = draft.folders.filter((path) => !adoptionLocalOriginals.has(path) && !adoptionGitFolders.has(path));
		return writes.length || deletions.length || created.length ? { writes, deletions, folders: created } : null;
	}

	async function copyDraftCompose() {
		const ok = await copyToClipboard(draftActiveContent);
		draftContentCopied = ok ? 'ok' : 'error';
		setTimeout(() => (draftContentCopied = null), 1500);
	}

	async function validateGitDraft() {
		const primaryPath = formComposePaths.find((path) => path.trim()) || formComposePath;
		const primaryContent = draftComposeContents[primaryPath] ?? '';
		if (!primaryContent.trim()) return;
		draftValidateLoading = true;
		draftValidateError = null;
		draftValidatePanelOpen = true;
		const seq = ++draftValidateSeq;
		try {
			// Re-read the provider first so the key set behind providerKeys is current.
			await runProbe();
			if (seq !== draftValidateSeq) return;
			const validationEnvVars = Object.fromEntries(envVars.filter((variable) => variable.key.trim()).map((variable) => [variable.key.trim(), variable.value ?? '']));
			const response = await fetch(appendEnvParam(`/api/stacks/${encodeURIComponent(formStackName.trim() || 'stack')}/validate`, effectiveEnvId), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ compose: primaryContent, composePaths: formComposePaths.filter((path) => path.trim()), composeContents: draftComposeContents, envVars: validationEnvVars, providerKeys: [...providerKeySet], existing: false })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				throw new Error(body.error || `Validation failed (${response.status})`);
			}
			if (seq === draftValidateSeq) draftValidateReport = await response.json();
		} catch (error) {
			if (seq === draftValidateSeq) {
				draftValidateError = error instanceof Error ? error.message : 'Validation failed';
				draftValidateReport = null;
			}
		} finally {
			if (seq === draftValidateSeq) draftValidateLoading = false;
		}
	}

	function closeDraftValidatePanel() {
		draftValidatePanelOpen = false;
		draftValidateReport = null;
		draftValidateError = null;
	}

	let formBuildOnDeploy = $state(false);
	let formNoBuildCache = $state(false);
	let formRepullImages = $state(false);
	let formForceRedeploy = $state(false);
	let formStackWebhookEnabled = $state(false);
	let formStackWebhookSecret = $state('');
	// In edit mode, whether the stack already has a stored webhook secret. Lets the form
	// leave the secret untouched (send undefined) when the user does not type a new one.
	let editHadWebhookSecret = $state(false);
	// Stack-level scheduled sync
	let formStackAutoUpdate = $state(false);
	let formStackAutoUpdateCron = $state('0 3 * * *');
	let formDeployNow = $state(false);
	let formError = $state('');
	let formSaving = $state(false);
	let showExistsWarning = $state(false);
	let errors = $state<{ stackName?: string; repository?: string; repoName?: string; repoUrl?: string; newRepoWebhookSecret?: string; stackWebhookSecret?: string; stackAutoUpdateCron?: string }>({});
	// Per-stack model: new stacks inherit the global DEFAULT (no chooser); editing
	// follows the stack's own engine. This drives which fields/contracts apply.
	const isCentralizedMode = $derived(
		gitStack ? (gitStack.engine === 'centralized') : ($appSettings.gitRepositoryDesiredMode === 'centralized')
	);
	let migrating = $state(false);

// Branch selection
	let formBranch = $state<string | null>(null);
	let branches = $state<{ name: string; sha: string }[]>([]);
	let branchesLoading = $state(false);
	// Monotonic token that guards against a stale branch-enumeration response
	// overwriting `branches` for a newer repository URL (the $effect below can
	// fire multiple times as the repo selection changes; a slow response for
	// repo A must not clobber the branch list belonging to repo B).
	let branchesFetchSeq = 0;

	// Sentinel select value meaning "no per-stack override — use the repository's
	// default branch". Contains ':' which is invalid in git refs, so it can never
	// collide with a real branch name.

	// Stack name validation: Docker Compose requires lowercase; must start with a
	// letter or number, and contain only lowercase letters, numbers, hyphens, underscores
	const STACK_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

	async function migrateStack() {
		if (!gitStack || gitStack.engine !== 'stack') return;
		if (!window.confirm(
			`Migrate "${gitStack.stackName}" to centralized Git mode?\n\nThis stack will move onto the shared repository clone, its per-stack sync schedule and webhook URL may change, and the per-stack clone will be removed after the shared clone is ready. This only affects this stack.`
		)) return;
		migrating = true;
		try {
			const res = await fetch(`/api/git/stacks/${gitStack.id}/migrate`, { method: 'POST' });
			const data = await res.json();
			if (res.ok) {
				toast.success('Migration started for this stack');
				onSaved();
				onClose();
			} else {
				toast.error(data.error || 'Failed to start migration');
			}
		} catch {
			toast.error('Failed to start migration');
		} finally {
			migrating = false;
		}
	}

	// Secret providers
	type SecretProviderOption = { id: number; name: string; type: string };
	let secretProviders = $state<SecretProviderOption[]>([]);
	let formSecretProviderId = $state<number | null>(null);
	let secretProviderBindingLoaded = $state(false);
	let secretProviderChanged = $state(false);
	let injectedSecretKeys = $state<string[]>([]);
	const selectedProvider = $derived(secretProviders.find((provider) => provider.id === formSecretProviderId) ?? null);
	// Live probe of the bound provider: key NAMES it supplies right now (bulk selector
	// + resolved inline refs). Drops those keys from "missing" in the panel and turns
	// their editor markers green. Empty when nothing is bound or the probe failed.
	let providerKeySet = $state<Set<string>>(new Set());
	let probeError = $state<string | null>(null);
	let probeSeq = 0;

	// Environment variables state
	let formEnvFilePath = $state<string | null>(null);
	const displayEnvFilePath = $derived(
		formEnvFilePath?.trim() || (formComposePaths[0]?.trim() || formComposePath.trim() || 'compose.yaml').replace(/(^|\/)[^/]+$/, '$1.env')
	);
	let envFiles = $state<string[]>([]);
	let loadingEnvFiles = $state(false);
	let envVars = $state<EnvVar[]>([]);
	let fileEnvVars = $state<Record<string, string>>({});
	let loadingFileVars = $state(false);
	let existingSecretKeys = $state<Set<string>>(new Set());
	let localStackEnvVarsLoaded = $state(false);
	let populatingEnvVars = $state(false);
	let confirmConvertToLocal = $state(false);
	let envValidation = $state<ValidationResult | null>(null);
	let previewedComposePaths = $state<string[]>([]);
	let previewedComposeContent = $state('');
	let previewedComposeContents = $state<Record<string, string>>({});
	let previewRequestSeq = 0;
	let envValidationSeq = 0;
	let skipNextEnvValidationEffect = false;
	const envVarMap = $derived(new Map(envVars.filter((v) => v.key.trim()).map((v) => [v.key.trim(), v])));
	const variableMarkers = $derived.by<VariableMarker[]>(() => {
		if (!envValidation) return [];

		return [
			...envValidation.missing.map((name) => ({
				name,
				type: classifyMarker(name, true, providerKeySet, probeError !== null),
				value: envVarMap.get(name)?.value,
				isSecret: envVarMap.get(name)?.isSecret
			})),
			...envValidation.required.filter((name) => !envValidation!.missing.includes(name)).map((name) => ({
				name,
				type: 'required' as const,
				value: envVarMap.get(name)?.value,
				isSecret: envVarMap.get(name)?.isSecret
			})),
			...envValidation.optional.map((name) => ({
				name,
				type: classifyOptionalMarker(name, !!envVarMap.get(name)?.value, providerKeySet, probeError !== null),
				value: envVarMap.get(name)?.value,
				isSecret: envVarMap.get(name)?.isSecret
			}))
		];
	});
	// The selector vars feed the secret provider, not compose: not "unused" while a
	// provider is bound.
	const effectiveValidation = $derived.by<ValidationResult | null>(() => {
		if (!envValidation || formSecretProviderId === null) return envValidation;
		if (!envValidation.unused.some((v) => SELECTOR_VARS.includes(v))) return envValidation;
		return { ...envValidation, unused: envValidation.unused.filter((v) => !SELECTOR_VARS.includes(v)) };
	});

	const probeInput = $derived(providerProbeInput(formSecretProviderId, envVars));
	// Serialized so the probe effect re-runs only when the probe inputs change, not on
	// every unrelated env-var edit.
	const probeInputKey = $derived(JSON.stringify(probeInput));

	async function runProbe() {
		const seq = ++probeSeq;
		const result = await probeProviderKeys(probeInput);
		if (seq !== probeSeq) return; // superseded by a newer probe or a reset
		providerKeySet = result.keys;
		probeError = result.error;
	}

	function clearProbe() {
		probeSeq++;
		providerKeySet = new Set();
		probeError = null;
	}

	// Re-probe when the provider, selector, or inline refs change (debounced - the
	// selector is typed character by character).
	$effect(() => {
		probeInputKey;
		if (!open) return;
		const timeout = setTimeout(() => void runProbe(), 600);
		return () => clearTimeout(timeout);
	});

	// Resizable split panel state
	let splitRatio = $state(60); // percentage for form panel
	// Mobile-only: which pane is shown (desktop uses the resizable split instead).
	let mobilePane: 'form' | 'vars' = $state('form');
	let isDraggingSplit = $state(false);
	let containerRef: HTMLDivElement | null = $state(null);


	// Git repository browse state
	let showGitRepoBrowser = $state(false);
	// Convert to Git: the project's existing Compose file, chosen on Dockhand's or the agent's filesystem.
	let showExistingComposeBrowser = $state(false);
	let existingComposeBrowseRoot = $state<{ root?: string; path?: string }>({});
	let existingComposePath = $state('');
	const existingProjectDir = $derived(existingComposePath ? existingComposePath.replace(/\/[^/]*$/, '') || '/' : '');

	async function openExistingComposeBrowser() {
		if (!adoptionTarget) return;
		// Start in the project's working_dir (falling back to STACKS_DIR), confined to its host-attached root.
		const response = await fetch(appendEnvParam(`/api/stacks/${encodeURIComponent(adoptionTarget.stackName)}/browse-root`, effectiveEnvId));
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			toast.error(data.error || 'Failed to locate stack files');
			return;
		}
		existingComposeBrowseRoot = data;
		showExistingComposeBrowser = true;
	}
	let gitBrowserApiUrl = $state('');
	let gitBrowserError = $state<string | null>(null);
	let temporaryCloneToken = $state<string | null>(null);
	let temporaryCloneRepositoryId = $state<number | null>(null);
	let temporaryCloneBranch = $state<string | null>(null);
	let draftEditorReady = $state(false);
	let workspaceEnabled = $state(false);
	let workspaceRoot = $state('');
	let workspaceDraft = $state<WorkspaceDraft>({ files: {}, binaryFiles: {}, folders: [] });
	let draftEditorDirty = $state(false);
	let draftComposeContents = $state<Record<string, string>>({});
	let draftComposeRevisions = $state<Record<string, string>>({});
	let draftComposeClassifications = $state<Array<{ path: string; tracked: boolean; ignored: boolean }>>([]);
	let draftActiveComposePath = $state('');
	let draftContentCopied = $state<'ok' | 'error' | null>(null);
	let draftValidatePanelOpen = $state(false);
	let draftValidateLoading = $state(false);
	let draftValidateError = $state<string | null>(null);
	let draftValidateReport = $state<import('./ComposeValidatePanel.svelte').ValidateReport | null>(null);
	let draftValidateSeq = 0;
	const draftActiveContent = $derived(draftComposeContents[draftActiveComposePath] ?? '');
	const draftValidateMarkers = $derived(findingLintMarkers(draftValidateReport?.findings ?? [], draftActiveComposePath));
	let draftLoadSeq = 0;
	/** Tracks whether formComposePath was set by the Browse button (vs. typed manually) */
	let formComposePathBrowsed = $state(false);

	let cloneStatus = $state<'idle' | 'cloning' | 'success' | 'error'>('idle');
	let cloneError = $state<string | null>(null);
	let cloningRepoId = $state<number | null>(null);
	/** Repository created by this modal session; only it may be deleted after a failed clone. */
	let createdRepositoryId = $state<number | null>(null);
	let pollHandle: JobPollingHandle | null = null;

	function stopPolling() {
		pollHandle?.stop();
		pollHandle = null;
	}

	async function deleteRepositoryAndClose() {
		const targetId = createdRepositoryId;
		if (!targetId || targetId !== formRepositoryId) return;
		try {
			await fetch(`/api/git/repositories/${targetId}`, { method: 'DELETE' });
			createdRepositoryId = null;
			formRepositoryId = null;
			onRepositoryCreated?.(); // Refresh list
		} catch (e) {
			// ignore
		}
		cloneStatus = 'idle';
		stopPolling();
		cloningRepoId = null;
	}

	function startPolling(jobId: string, repoId: number) {
		stopPolling();
		pollHandle = startJobPolling(jobId, {
			onDone: async () => {
				cloneStatus = 'success';
				cloningRepoId = null;
				onRepositoryCreated?.(); // refresh list
				// Switch to 'existing' mode so the stack-save flow uses the real repo ID
				formRepositoryId = repoId;
				formRepoMode = 'existing';
				configureGitBrowser();
				showGitRepoBrowser = true;
				await addDetectedGitComposeOverrides(formComposePaths[0] || formComposePath || 'compose.yaml');
				cloneStatus = 'idle';
			},
			onError: (error) => {
				cloneStatus = 'error';
				// Keep cloningRepoId set so they can delete it
				cloneError = error ?? 'Clone failed — check the repository URL and credentials.';
				onRepositoryCreated?.();
			},
			onUnavailable: () => {
				cloneStatus = 'error';
				cloneError = 'Could not retrieve clone status. The repository may still be cloning in the background.';
			}
		});
	}

	// Track which gitStack was initialized to avoid repeated resets
	let lastInitializedStackKey = $state<string | undefined>(undefined);
	let isInitializing = $state(false);
	const isConvertMode = $derived(!!convertStackName && !gitStack);
	// A brand-new stack with several environments on screen: the user picks where it goes.
	// Converting or adopting a stack keeps the environment of the row it came from.
	const pickCreateEnv = $derived(!gitStack && !convertStackName && !isAdopting && envChoices.length > 1);
	let pickedCreateEnvId = $state<number | null>(null);
	let envPickOpened = false;
	$effect(() => {
		if (open && !envPickOpened && pickCreateEnv) pickedCreateEnvId = initialEnvPick(envChoices, environmentId, $fallbackEnv?.id);
		envPickOpened = open;
	});
	const createEnvId = $derived(pickCreateEnv ? (pickedCreateEnvId ?? effectiveEnvId) : effectiveEnvId);
	const usesExistingStackName = $derived(isConvertMode || isAdopting);
	const conversionDataReady = $derived(
		!isConvertMode || (localStackEnvVarsLoaded && secretProviderBindingLoaded)
	);

	$effect(() => {
		if (open) {
			// The init key identifies the TARGET across all four modes, because convert,
			// adoption and create all have gitStack=null and must each re-init the form
			// (stack name, title, env load) when the modal reopens in a different mode.
			const currentStackKey = gitStack ? `git:${gitStack.id}` : convertStackName ? `convert:${convertStackName}` : adoptionTarget ? `adopt:${adoptionTarget.stackName}` : 'create';
			if (lastInitializedStackKey !== currentStackKey && !isInitializing) {
				lastInitializedStackKey = currentStackKey;
				isInitializing = true;
				resetForm().finally(() => {
					isInitializing = false;
				});
			}
		} else {
			lastInitializedStackKey = undefined;
			confirmConvertToLocal = false;
			localStackEnvVarsLoaded = false;
			secretProviderBindingLoaded = false;
			secretProviderChanged = false;
		}
	});

	// Derived state for selected repository
	let selectedRepo = $derived(formRepositoryId ? repositories.find(r => r.id === formRepositoryId) : null);

	onMount(() => {
		// F11: sync the client's git mode with the server before showing the modal.
		appSettings.reload();
		// Load saved split ratio
		const savedSplit = localStorage.getItem(STORAGE_KEY_SPLIT);
		if (savedSplit) {
			const ratio = parseFloat(savedSplit);
			if (!isNaN(ratio) && ratio >= 30 && ratio <= 80) {
				splitRatio = ratio;
			}
		}

		// Add global mouse event listeners for split dragging
		window.addEventListener('mousemove', handleMouseMove);
		window.addEventListener('mouseup', handleMouseUp);

		fetchSecretProviders();
	});

	async function fetchSecretProviders() {
		try {
			const response = await fetch('/api/secret-providers');
			if (!response.ok) return;
			const data = await response.json();
			secretProviders = (data ?? []).map((p: any) => ({ id: p.id, name: p.name, type: p.type }));
		} catch (e) {
			console.warn('Failed to load secret providers:', e);
		}
	}

	onDestroy(() => {
		window.removeEventListener('mousemove', handleMouseMove);
		window.removeEventListener('mouseup', handleMouseUp);
	});

	// Split panel drag handlers
	function startSplitDrag(e: MouseEvent) {
		e.preventDefault();
		isDraggingSplit = true;
	}

	function handleMouseMove(e: MouseEvent) {
		if (isDraggingSplit && containerRef) {
			const rect = containerRef.getBoundingClientRect();
			const newRatio = ((e.clientX - rect.left) / rect.width) * 100;
			splitRatio = Math.max(30, Math.min(80, newRatio));
		}
	}

	function handleMouseUp() {
		if (isDraggingSplit) {
			isDraggingSplit = false;
			// Save split ratio
			localStorage.setItem(STORAGE_KEY_SPLIT, splitRatio.toString());
		}
	}

	async function loadEnvFiles() {
		if (!gitStack) return;

		loadingEnvFiles = true;
		try {
			const response = await fetch(`/api/git/stacks/${gitStack.id}/env-files`);
			if (response.ok) {
				const data = await response.json();
				envFiles = data.files || [];
			}
		} catch (e) {
			console.error('Failed to load env files:', e);
		} finally {
			loadingEnvFiles = false;
		}
	}

	// Read one .env file from the synced clone (repo-root-relative path). Not-found /
	// error yields {} so a missing file is harmless.
	async function readRepoEnvFile(path: string): Promise<Record<string, string>> {
		if (!gitStack || !path) return {};
		try {
			const response = await fetch(`/api/git/stacks/${gitStack.id}/env-files`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ path })
			});
			if (response.ok) {
				const data = await response.json();
				return data.vars || {};
			}
		} catch (e) {
			console.error('Failed to read env file contents:', e);
		}
		return {};
	}

	// Populate fileEnvVars with what the deploy sees: the compose-dir default .env as
	// the base, then the explicit envFilePath layered on top (deploy applies the custom
	// env file second). This is the diff base for save AND the file base for the merge.
	async function loadEnvFileContents(explicitPath: string | null) {
		if (!gitStack) {
			fileEnvVars = {};
			return;
		}
		loadingFileVars = true;
		try {
			const composeDir = (formComposePath || 'compose.yaml').replace(/[^/]*$/, '');
			const defaultEnvPath = `${composeDir}.env`;
			const base = await readRepoEnvFile(defaultEnvPath);
			const overlay =
				explicitPath && explicitPath !== defaultEnvPath
					? await readRepoEnvFile(explicitPath)
					: {};
			fileEnvVars = { ...base, ...overlay };
		} finally {
			loadingFileVars = false;
		}
	}

	async function loadEnvVarsOverrides() {
		if (!gitStack) return;

		try {
			// Use gitStack.environmentId when editing, fall back to prop for new stacks
			const envIdToUse = gitStack.environmentId ?? environmentId;
			const response = await fetch(`/api/stacks/${encodeURIComponent(gitStack.stackName)}/env${envIdToUse ? `?env=${envIdToUse}` : ''}`);
			if (response.ok) {
				const data = await response.json();
				const loadedVars = data.variables || [];
				// Track existing secret keys (secrets loaded from DB cannot have visibility toggled)
				existingSecretKeys = new Set(
					loadedVars.filter((v: EnvVar) => v.isSecret && v.key.trim()).map((v: EnvVar) => v.key.trim())
				);
				// Set envVars - the panel's $effect will auto-sync rawContent for text view
				envVars = loadedVars;
				injectedSecretKeys = data.injectedSecretKeys ?? [];
			}
		} catch (e) {
			console.error('Failed to load env var overrides:', e);
		}
	}

	async function loadLocalStackEnvVars() {
		if (!convertStackName) return;

		try {
			const response = await fetch(appendEnvParam(`/api/stacks/${encodeURIComponent(convertStackName)}/env`, environmentId));
			if (response.ok) {
				const data = await response.json();
				const loadedVars = data.variables || [];
				existingSecretKeys = new Set(
					loadedVars.filter((v: EnvVar) => v.isSecret && v.key.trim()).map((v: EnvVar) => v.key.trim())
				);
				envVars = loadedVars;
				injectedSecretKeys = data.injectedSecretKeys ?? [];
				localStackEnvVarsLoaded = true;
			}
		} catch (e) {
			console.error('Failed to load local stack env vars:', e);
		}
	}

	function clearPreviewState() {
		previewRequestSeq++;
		envValidationSeq++;
		envValidation = null;
		previewedComposePaths = [];
		previewedComposeContent = '';
		previewedComposeContents = {};
		if (gitStack) {
			populatingEnvVars = false;
			return;
		}
		const previousFileKeys = new Set(Object.keys(fileEnvVars));
		if (previousFileKeys.size > 0) {
			envVars = envVars.filter((variable) => !previousFileKeys.has(variable.key));
		}
		fileEnvVars = {};
		populatingEnvVars = false;
	}

	async function validatePreviewedEnvVars(
		composeContent: string = previewedComposeContent,
		composeContents: Record<string, string> = previewedComposeContents,
		composePaths: string[] = previewedComposePaths,
		variables: EnvVar[] = envVars
	) {
		if (!composeContent.trim()) return;

		const seq = ++envValidationSeq;
		try {
			const stackName = encodeURIComponent(formStackName.trim() || 'new');
			const response = await fetch(appendEnvParam(`/api/stacks/${stackName}/env/validate`, effectiveEnvId), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					compose: composeContent,
					composePaths,
					composeContents,
					variables: variables.filter((v) => v.key.trim()).map((v) => v.key.trim())
				})
			});

			if (seq !== envValidationSeq) return;
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw new Error(data.error || `Validation failed (${response.status})`);
			}

			skipNextEnvValidationEffect = true;
			envValidation = await response.json() as ValidationResult;
		} catch (e) {
			if (seq !== envValidationSeq) return;
			console.error('Failed to validate env vars:', e);
			toast.error('Failed to validate environment variables');
		}
	}

	async function populateEnvVars() {
		// Validate we have repository info
		if (formRepoMode === 'existing' && !formRepositoryId) {
			toast.error(m.stacks_git_toast_select_repo_first());
			return;
		}
		if (formRepoMode === 'new' && !formNewRepoUrl.trim()) {
			toast.error(m.stacks_git_toast_enter_repo_url_first());
			return;
		}

		clearPreviewState();
		const seq = previewRequestSeq;
		const selectedComposePaths = formComposePaths.map((path) => path.trim()).filter(Boolean);
		const primaryComposePath = selectedComposePaths[0] || formComposePath.trim() || 'compose.yaml';
		const orderedComposePaths = selectedComposePaths.length > 0 ? selectedComposePaths : [primaryComposePath];
		populatingEnvVars = true;
		try {
			const body: Record<string, any> = {
				composePath: primaryComposePath,
				composePaths: orderedComposePaths,
				envFilePath: formEnvFilePath || null
			};

			if (formRepoMode === 'existing') {
				body.repositoryId = formRepositoryId;
				// Send the selected branch so env files are previewed from it (per-stack override)
				body.branch = formBranch || undefined;
			} else {
				body.url = formNewRepoUrl;
				body.branch = formNewRepoBranch || 'main';
				body.credentialId = formNewRepoCredentialId;
			}

			const response = await fetch(gitStack ? `/api/git/stacks/${gitStack.id}/env-files` : '/api/git/preview-env', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(gitStack ? { populate: true } : body)
			});

			const data = await response.json();
			if (seq !== previewRequestSeq) return;

			if (!response.ok) {
				toast.error(m.stacks_git_toast_env_load_failed(), {
					description: data.error || m.stacks_git_unknown_error()
				});
				return;
			}

			const vars = (data.vars || {}) as Record<string, string>;
			const composeContent = typeof data.composeContent === 'string' ? data.composeContent : '';
			const composeContents = data.composeContents && typeof data.composeContents === 'object' && !Array.isArray(data.composeContents)
				? data.composeContents as Record<string, string>
				: {};
			const previewComposePaths = Object.keys(composeContents).length > 0 ? Object.keys(composeContents) : orderedComposePaths;
			previewedComposePaths = previewComposePaths;
			previewedComposeContent = composeContent;
			previewedComposeContents = composeContents;

			// Refresh the file base from the repo, then merge the current editor state on
			// top so re-populating never clobbers the user's values. Any editor value that
			// differs from the fresh repo (a real edit, or a secret) wins; keys the user
			// never touched follow the refreshed repo value.
			const nextEnvVars = mergeGitStackEnvVars(vars, envVars.filter((v) => v.key.trim()));
			fileEnvVars = vars;
			envVars = nextEnvVars;

			if (Object.keys(vars).length === 0) {
				toast.info(m.stacks_git_toast_no_env_vars(), {
					description: 'No .env files found in the repository. Required compose variables will still be shown as missing.'
				});
			}

			await validatePreviewedEnvVars(composeContent, composeContents, previewComposePaths, nextEnvVars);
		} catch (e) {
			if (seq !== previewRequestSeq) return;
			console.error('Failed to populate env vars:', e);
			toast.error(m.stacks_git_toast_env_load_failed());
		} finally {
			if (seq === previewRequestSeq) populatingEnvVars = false;
		}
	}

	// Revalidate after environment-variable edits, but not on every keystroke.
	$effect(() => {
		const variables = envVars;
		if (!open || !envValidation || !previewedComposeContent.trim()) return;
		if (skipNextEnvValidationEffect) {
			skipNextEnvValidationEffect = false;
			return;
		}

		const timeout = setTimeout(() => {
			void validatePreviewedEnvVars(previewedComposeContent, previewedComposeContents, previewedComposePaths, variables);
		}, 800);
		return () => clearTimeout(timeout);
	});

	async function resetForm() {
		existingComposePath = '';
		savedSettings = null;
		pendingStackView = null;
		// Clear state BEFORE async loads to avoid race conditions
		activeTab = 'settings';
		draftEditorReady = false;
		draftEditorDirty = false;
		draftComposeContents = {};
		draftComposeRevisions = {};
		draftComposeClassifications = [];
		draftActiveComposePath = '';
		draftContentCopied = null;
		closeDraftValidatePanel();
		draftValidateSeq++;
		draftLoadSeq++;
		// Reset the deploy-output overlay so a previous run's window (bound to
		// outputOpen) can't reappear over a freshly opened modal -- the main modal is
		// deliberately left open behind it after a deploy, so closing the main modal
		// first would otherwise leave outputOpen=true with stale lines.
		outputOpen = false;
		outputLines = [];
		outputRunning = false;
		outputOk = undefined;
		outputMs = undefined;
		outputExitCode = undefined;
		stackVolumes = [];
		stackVolumesLoaded = false;
		backupTally = { ok: 0, failed: 0 };
		backupTallyLoaded = false;
		formError = '';
		errors = {};
		envFiles = [];
		envVars = [];
		fileEnvVars = {};
		envValidation = null;
		previewedComposePaths = [];
		previewedComposeContent = '';
		previewedComposeContents = {};
		previewRequestSeq++;
		envValidationSeq++;
		skipNextEnvValidationEffect = false;
		existingSecretKeys = new Set();
		injectedSecretKeys = [];
		localStackEnvVarsLoaded = false;
		secretProviderBindingLoaded = false;
		secretProviderChanged = false;
		clearProbe();
		temporaryCloneToken = null;
		temporaryCloneRepositoryId = null;
		temporaryCloneBranch = null;
		createdRepositoryId = null;

		if (gitStack) {
			formRepoMode = 'existing';
			formRepositoryId = gitStack.repositoryId;
			formStackName = gitStack.stackName;
			if ($page.data.backupsEnabled) void loadBackupTally();
			formComposePath = gitStack.composePath;
			try {
				formComposePaths = gitStack.composePaths ? JSON.parse(gitStack.composePaths) : [];
				if (formComposePaths.length === 0) formComposePaths = [gitStack.composePath || 'compose.yaml'];
			} catch { formComposePaths = [gitStack.composePath || 'compose.yaml']; }
			formEnvFilePath = gitStack.envFilePath;

			formContextDir = gitStack.contextDir ?? null;
			formBuildOnDeploy = gitStack.buildOnDeploy ?? false;
			formNoBuildCache = gitStack.noBuildCache ?? false;
			formRepullImages = gitStack.repullImages ?? false;
			formForceRedeploy = gitStack.forceRedeploy ?? false;
			formStackWebhookEnabled = gitStack.webhookEnabled ?? false;
			// The API no longer returns the secret itself; the form starts blank and the
			// stored secret is kept unless the user types a new one (see the save below).
			formStackWebhookSecret = '';
			editHadWebhookSecret = !!gitStack.hasWebhookSecret;
			formStackAutoUpdate = gitStack.autoUpdate ?? false;
			formStackAutoUpdateCron = gitStack.autoUpdateCron || '0 3 * * *';
			formDeployNow = false;
			formSecretProviderId = null;
			void loadSecretProviderBindingForStack(gitStack.stackName);

			// Per-stack branch override; null means "use the repository default"
			formBranch = gitStack.branch ?? null;

			// Load env files, overrides and the secret binding SYNCHRONOUSLY to avoid race conditions
			// Wait for all loads to complete before allowing any other effect to run.
			// Always read the repo .env (default compose-dir .env + explicit envFilePath)
			// so the editor can show the full effective set, not just DB overrides.
			await Promise.all([
				loadEnvFiles(),
				loadEnvVarsOverrides(),
				loadEnvFileContents(gitStack.envFilePath),
				loadSecretProviderBindingForStack(gitStack.stackName)
			]);

			// Merge repo .env (base) with DB overrides/secrets so untouched populated
			// vars stay visible on reopen. The save filter still drops file-equal
			// non-secrets, keeping the DB override-only (git-sync pickup intact).
			envVars = mergeGitStackEnvVars(fileEnvVars, envVars);
			savedSettings = settingsSnapshot();
		} else if (convertStackName) {
			formRepoMode = repositories.length > 0 ? 'existing' : 'new';
			formRepositoryId = null;
			formNewRepoName = '';
			formNewRepoUrl = '';
			formNewRepoBranch = 'main';
			formNewRepoCredentialId = null;
			formNewRepoAutoUpdate = false;
			formNewRepoAutoUpdateCron = '0 3 * * *';
			formNewRepoWebhookEnabled = false;
			formNewRepoWebhookSecret = '';
			formStackName = convertStackName;
			formStackNameUserModified = true;
			formComposePath = 'compose.yaml';
			formComposePaths = ['compose.yaml'];
			formComposePathBrowsed = false;
			formEnvFilePath = null;
			formStackWebhookEnabled = false;
			formStackWebhookSecret = '';
			editHadWebhookSecret = false;
			formStackAutoUpdate = false;
			formStackAutoUpdateCron = '0 3 * * *';
			formContextDir = null;
			formBuildOnDeploy = false;
			formNoBuildCache = false;
			formRepullImages = false;
			formForceRedeploy = false;
			formDeployNow = false;
			formSecretProviderId = null;
			formBranch = null;

			await Promise.all([
				loadLocalStackEnvVars(),
				loadSecretProviderBindingForStack(convertStackName)
			]);
			if (!localStackEnvVarsLoaded || !secretProviderBindingLoaded) {
				formError = m.stacks_git_error_conversion_settings_load_failed();
			}
		} else if (adoptionTarget) {
			formRepoMode = repositories.length > 0 ? 'existing' : 'new';
			formRepositoryId = null;
			formNewRepoName = '';
			formNewRepoUrl = '';
			formNewRepoBranch = 'main';
			formNewRepoCredentialId = null;
			formNewRepoAutoUpdate = false;
			formNewRepoAutoUpdateCron = '0 3 * * *';
			formNewRepoWebhookEnabled = false;
			formNewRepoWebhookSecret = '';
			formStackName = adoptionTarget.stackName;
			formStackNameUserModified = true;
			formComposePath = 'compose.yaml';
			formComposePaths = ['compose.yaml'];
			formComposePathBrowsed = false;
			formEnvFilePath = null;
			formContextDir = null;
			formBuildOnDeploy = false;
			formNoBuildCache = false;
			formRepullImages = false;
			formForceRedeploy = false;
			formStackWebhookEnabled = false;
			formStackWebhookSecret = '';
			editHadWebhookSecret = false;
			formStackAutoUpdate = false;
			formStackAutoUpdateCron = '0 3 * * *';
			formDeployNow = true;
			formSecretProviderId = null;
		} else {
			formRepoMode = repositories.length > 0 ? 'existing' : 'new';
			formRepositoryId = null;
			formNewRepoName = '';
			formNewRepoUrl = '';
			formNewRepoBranch = 'main';
			formNewRepoCredentialId = null;
			formNewRepoAutoUpdate = false;
			formNewRepoAutoUpdateCron = '0 3 * * *';
			formNewRepoWebhookEnabled = false;
			formNewRepoWebhookSecret = '';
			formStackName = '';
			formStackNameUserModified = false;
			formComposePath = 'compose.yaml';
			formComposePaths = ['compose.yaml'];
			formComposePathBrowsed = false;
			formEnvFilePath = null;
			formContextDir = null;
			formBuildOnDeploy = false;
			formNoBuildCache = false;
			formRepullImages = false;
			formForceRedeploy = false;
			formStackWebhookEnabled = false;
			formStackWebhookSecret = '';
			editHadWebhookSecret = false;
			formStackAutoUpdate = false;
			formStackAutoUpdateCron = '0 3 * * *';
			formDeployNow = false;
			formSecretProviderId = null;
		}
	}

	async function loadSecretProviderBindingForStack(stackName: string) {
		try {
			const url = effectiveEnvId ? `/api/stacks/sources?env=${effectiveEnvId}` : '/api/stacks/sources';
			const response = await fetch(url);
			if (!response.ok) return;
			const sourceMap = await response.json();
			const source = sourceMap?.[stackName];
			// A missing row (deleted/renamed between page load and open) and a row with no
			// provider binding are both savable states, not load failures: mark loaded so the
			// convert save gate opens. Only a genuine fetch error leaves it unset (retry on reopen).
			if (source && !secretProviderChanged) {
				formSecretProviderId = source.secretProviderId ?? null;
			}
			secretProviderBindingLoaded = true;
		} catch (e) {
			console.warn('Failed to load secret provider binding for git stack:', e);
		}
	}

	async function fetchBranches() {
		const seq = ++branchesFetchSeq;
		branchesLoading = true;
		branches = [];
		try {
			const body: Record<string, any> = {};
			if (formRepoMode === 'existing' && formRepositoryId) {
				body.repositoryId = formRepositoryId;
			} else if (formRepoMode === 'new' && formNewRepoUrl) {
				body.url = formNewRepoUrl;
				body.credentialId = formNewRepoCredentialId;
			} else {
				return;
			}
			const response = await fetch('/api/git/branches', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			// A newer fetch (or a repo change) superseded this one — drop the
			// stale response so it cannot overwrite the new repo's branch list.
			if (seq !== branchesFetchSeq) return;
			if (response.ok) {
				const data = await response.json();
				if (seq !== branchesFetchSeq) return;
				branches = data.branches || [];
			}
		} catch (e) {
			if (seq !== branchesFetchSeq) return;
			console.error('Failed to fetch branches:', e);
		} finally {
			if (seq === branchesFetchSeq) branchesLoading = false;
		}
	}

	async function saveGitStack(deployAfterSave: boolean = false) {
		if (isInitializing || !conversionDataReady) return;

		const deploying = deployAfterSave || isAdopting;
		errors = {};
		let hasErrors = false;

		const trimmedStackName = formStackName.trim();
		if (!trimmedStackName) {
			errors.stackName = m.stacks_git_error_stack_name_required();
			hasErrors = true;
		} else if (!STACK_NAME_REGEX.test(trimmedStackName)) {
			errors.stackName = m.stacks_git_error_stack_name_invalid();
			hasErrors = true;
		}

		if (formRepoMode === 'existing' && !formRepositoryId) {
			errors.repository = m.stacks_git_error_repository_required();
			hasErrors = true;
		}

		if (formRepoMode === 'new' && !formNewRepoName.trim()) {
			errors.repoName = m.stacks_git_error_repo_name_required();
			hasErrors = true;
		}

		if (formRepoMode === 'new' && !formNewRepoUrl.trim()) {
			errors.repoUrl = m.stacks_git_error_repo_url_required();
			hasErrors = true;
		}

		const newRepoWebhookSecretError = formRepoMode === 'new'
			? ($page.data.allowSecretlessWebhook && formNewRepoWebhookEnabled && !formNewRepoWebhookSecret.trim()
				? undefined
				: webhookSecretValidationError(formNewRepoWebhookEnabled, formNewRepoWebhookSecret))
			: undefined;
		if (newRepoWebhookSecretError) {
			errors.newRepoWebhookSecret = m.stacks_git_error_webhook_secret_required();
			hasErrors = true;
		}

		// A stack that already has a stored secret passes with a blank field (kept as-is).
		const stackWebhookSecretKept = editHadWebhookSecret && !formStackWebhookSecret.trim();
		const stackWebhookSecretError = stackWebhookSecretKept
			? undefined
			: isCentralizedMode
			? (formForceRedeploy
				? ($page.data.allowSecretlessWebhook && formStackWebhookEnabled && !formStackWebhookSecret.trim()
					? undefined
					: webhookSecretValidationError(formStackWebhookEnabled, formStackWebhookSecret))
				: undefined)
			: ($page.data.allowSecretlessWebhook && formStackWebhookEnabled && !formStackWebhookSecret.trim()
				? undefined
				: webhookSecretValidationError(formStackWebhookEnabled, formStackWebhookSecret));
		if (stackWebhookSecretError) {
			errors.stackWebhookSecret = m.stacks_git_error_webhook_secret_required();
			hasErrors = true;
		}

		if (hasErrors) return;

		// Check if stack already exists only when a new project name is being created.
		// Internal conversions reuse an existing name; adoption has already selected the
		// authoritative external row. Ordinary creation keeps the client-side warning as a
		// convenience only.
		if (!gitStack && !usesExistingStackName) {
			try {
				const stacksResponse = await fetch(`/api/stacks?env=${createEnvId}`);
				if (stacksResponse.ok) {
					const stacks = await stacksResponse.json();
					const existingStack = stacks.find((s: { name: string }) =>
						s.name.toLowerCase() === formStackName.trim().toLowerCase()
					);
					if (existingStack) {
						showExistsWarning = true;
						return;
					}
				}
			} catch (e) {
				console.warn('Failed to check for existing stacks:', e);
			}
		}

		formSaving = true;
		formError = '';

		try {
			// Store only actual overrides (differ from file / new / secret) so file updates
			// from git are picked up on next sync. Shared predicate keeps this in step with
			// the merge round-trip guard and the re-populate preserve step.
			const overrideVars = envVars.filter((v) => isGitStackOverride(v, fileEnvVars));

			let body: any = {
				stackName: formStackName,
				composePath: formComposePath || 'compose.yaml',
				composePaths: explicitComposePaths(),
				envFilePath: formEnvFilePath,
				environmentId: createEnvId,
				contextDir: formContextDir || null,
				buildOnDeploy: formBuildOnDeploy,
				noBuildCache: formNoBuildCache,
				repullImages: formRepullImages,
				forceRedeploy: formForceRedeploy,
				deployNow: isAdopting ? true : deployAfterSave,
				adoptExternal: isAdopting,
				...(isAdopting && existingComposePath ? { existingComposePath } : {}),
				...((isConvertMode && !secretProviderBindingLoaded) ||
					(gitStack && !secretProviderBindingLoaded && !secretProviderChanged)
					? {}
					: { secretProviderId: formSecretProviderId }),
				...(isConvertMode && !localStackEnvVarsLoaded
					? {}
					: {
						envVars: overrideVars.map(v => ({
							key: v.key.trim(),
							value: v.value,
							isSecret: v.isSecret
						}))
					})
			};
			if (temporaryCloneToken && !gitStack) body.temporaryCloneToken = temporaryCloneToken;
			if (!gitStack && draftEditorReady && draftEditorDirty && isAdopting && existingComposePath) {
				// Only changed checkout files go through Git; everything else is a project-file edit.
				const gitChanges = Object.fromEntries(Object.entries(workspaceDraft.files)
					.filter(([path, content]) => adoptionGitFiles.has(path) && adoptionGitOriginals[path] !== content)
					.map(([path, content]) => [workspaceRepositoryPath(path), content]));
				if (Object.keys(gitChanges).length > 0) {
					body.composeContents = gitChanges;
					body.editorRevisions = draftComposeRevisions;
					body.editorClassifications = draftComposeClassifications.filter((entry) => entry.path in gitChanges);
					applyDraftGitDecisions(body, Object.keys(gitChanges));
				}
				body.localChanges = adoptionLocalChanges();
			} else if (!gitStack && draftEditorReady && draftEditorDirty) {
				body.composeContents = workspaceEnabled
					? Object.fromEntries(Object.entries(workspaceDraft.files).map(([path, content]) => [workspaceRepositoryPath(path), content]))
					: draftComposeContents;
				body.editorRevisions = draftComposeRevisions;
				// Only files being submitted: the workspace listing also classifies binaries and untouched paths.
				body.editorClassifications = draftComposeClassifications.filter((entry) => entry.path in body.composeContents);
				applyDraftGitDecisions(body, Object.keys(body.composeContents));
			}
			body.workspaceEnabled = workspaceEnabled;

			// Disabled: clear the secret. Enabled with a typed value: set it. Enabled with
			// a blank field but a secret already stored: send undefined so the backend
			// keeps the existing one ("leave blank to keep").
			const stackWebhookSecret = formStackWebhookSecret || (editHadWebhookSecret ? undefined : null);
			if (isCentralizedMode) {
				// Centralized: stack webhook only under force redeploy; schedules live on the repository.
				body.webhookEnabled = formForceRedeploy ? formStackWebhookEnabled : false;
				body.webhookSecret = (formForceRedeploy && formStackWebhookEnabled) ? stackWebhookSecret : null;
			} else {
				// Stack mode: stack-level scheduled sync + webhook (not gated by force redeploy).
				body.webhookEnabled = formStackWebhookEnabled;
				body.webhookSecret = formStackWebhookEnabled ? stackWebhookSecret : null;
				body.autoUpdate = formStackAutoUpdate;
				body.autoUpdateCron = formStackAutoUpdate ? formStackAutoUpdateCron : undefined;
			}

			if (formRepoMode === 'existing') {
				body.repositoryId = formRepositoryId;
				// Per-stack branch override — sent on both create and update so the
				// stack payload is the single source of truth (null = inherit repo default)
				body.branch = formBranch || null;
			} else {
				// Create new repo inline
				body.repoName = formNewRepoName;
				body.url = formNewRepoUrl;
				body.branch = formNewRepoBranch || 'main';
				body.credentialId = formNewRepoCredentialId;
				if (isCentralizedMode) {
					body.autoUpdate = formNewRepoAutoUpdate;
					body.autoUpdateCron = formNewRepoAutoUpdateCron;
					body.webhookEnabled = formNewRepoWebhookEnabled;
					body.webhookSecret = formNewRepoWebhookEnabled ? formNewRepoWebhookSecret : null;
				}
			}

			const url = gitStack
				? `/api/git/stacks/${gitStack.id}`
				: convertStackName
					? appendEnvParam(`/api/stacks/${encodeURIComponent(convertStackName)}/attach`, environmentId)
					: '/api/git/stacks';
			const method = gitStack ? 'PUT' : 'POST';

			// Live-stream the compose output into the shared window when deploying, so
			// "Save and deploy" shows progress like StackModal's "Save & redeploy".
			// (A plain save with no deploy has no output to show.)
			if (deploying) {
				outputTitle = m.stacks_git_output_title_deploying({ name: formStackName.trim() });
				outputLines = [];
				outputRunning = true;
				outputOk = undefined;
				outputMs = undefined;
				outputExitCode = undefined;
				outputStartedAt = Date.now();
				outputOpen = true;
			}

			const response = await fetch(url, {
				method,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});

			const data = deploying
				? await readJobResponse(response, (line) => (outputLines = [...outputLines, line]))
				: await readJobResponse(response);

			if (!response.ok) {
				if (deploying) {
					// A pre-deploy failure (e.g. git sync) streams no lines, so surface
					// the error text in the window instead of "No logs available".
					if (outputLines.length === 0 && data.error) outputLines = String(data.error).split('\n');
					outputRunning = false;
					outputOk = false;
					outputMs = Date.now() - outputStartedAt;
				}
				formError = data.error || (convertStackName ? m.stacks_git_error_convert_failed() : m.stacks_git_error_save_failed());
				return;
			}

			// Saved. The dialog stays open after a deploy, so track whether a secret is now stored.
			editHadWebhookSecret = formStackWebhookEnabled && (!!formStackWebhookSecret || editHadWebhookSecret);
			// Saved: the modal may stay open (failed deploy), so these become the clean baseline.
			if (gitStack) savedSettings = settingsSnapshot();

			// Check if deployment failed
			const deployResult = data.deployResult as { success?: boolean; error?: string } | undefined;
			if (deploying) {
				const ok = !(deployResult && !deployResult.success);
				// The sync phase (clone/pull) fails before any compose line streams, so
				// on a failure with no streamed output, show the error text.
				if (!ok && outputLines.length === 0 && deployResult?.error) {
					outputLines = String(deployResult.error).split('\n');
				}
				outputRunning = false;
				outputOk = ok;
				outputMs = Date.now() - outputStartedAt;
			}
			if (deployResult && !deployResult.success) {
				toast.error(m.stacks_git_toast_deploy_failed(), {
					description: deployResult.error || m.stacks_git_unknown_error()
				});
				deploysReloadKey++; // the failed run is recorded; refresh the Deploys tab
				onSaved(); // Still refresh the list to show the new stack
				// Keep the modal open so the user can read the output window; they close it.
				return;
			}

			deploysReloadKey++; // a new run was recorded; refresh the Deploys tab
			onSaved();
			switch (saveCloseTiming(deploying, true)) {
				case 'close':
					onClose();
					break;
				case 'close-delayed':
					setTimeout(() => {
						outputOpen = false;
						onClose();
					}, DEPLOY_SUCCESS_CLOSE_DELAY_MS);
					break;
				case 'stay-open':
					break;
			}
		} catch (error) {
			formError = m.stacks_git_error_save_failed();
		} finally {
			formSaving = false;
		}
	}

	// Fetch branches when repository selection changes
	$effect(() => {
		if (formRepoMode === 'existing' && formRepositoryId) {
			void fetchBranches();
			// A fresh stack inherits the repository's default until a branch is
			// picked. When editing, the stored per-stack override (set in
			// resetForm) must be preserved — null means repository default.
			if (!gitStack) formBranch = null;
		} else if (formRepoMode === 'new' && formNewRepoUrl) {
			void fetchBranches();
		} else {
			branches = [];
		}
	});

	// Auto-populate stack name from selected repo and compose path (only if user hasn't manually edited
	// AND the path wasn't set via the Browse button — Browse already sets the optimal name from parent dir).
	$effect(() => {
		if (formRepoMode === 'existing' && formRepositoryId && !gitStack && !isAdopting && !formStackNameUserModified && !formComposePathBrowsed) {
			const repo = repositories.find(r => r.id === formRepositoryId);
			if (repo) {
				// Normalize repo name: lowercase, spaces/underscores to hyphens, strip invalid chars
				const normalizedName = repo.name
					.toLowerCase()
					.replace(/[\s_]+/g, '-')
					.replace(/[^a-z0-9-]/g, '')
					.replace(/-+/g, '-')
					.replace(/^-|-$/g, '');

				// Extract compose filename without extension for stack name
				const composeName = formComposePath
					.replace(/^.*\//, '') // Remove directory path
					.replace(/\.(yml|yaml)$/i, '') // Remove extension
					.replace(/^docker-compose\.?/, '') // Remove docker-compose prefix
					.replace(/^compose$/, ''); // Remove plain "compose"

				// Combine repo name with compose name if it's not the default
				if (composeName && composeName !== 'docker-compose') {
					formStackName = `${normalizedName}-${composeName}`;
				} else {
					formStackName = normalizedName;
				}
			}
		}
	});

	async function openGitRepoBrowser() {
		gitBrowserError = null;

		if (formRepoMode === 'new') {
			// Validate required fields before creating the repo
			const newErrors: typeof errors = {};
			if (!formNewRepoName.trim()) newErrors.repoName = 'Required before browsing';
			if (!formNewRepoUrl.trim()) newErrors.repoUrl = 'Required before browsing';
			if (newErrors.repoName || newErrors.repoUrl) {
				errors = { ...errors, ...newErrors };
				return;
			}

			try {
				// Check if a repo with this URL+branch already exists to avoid creating duplicates
				const existingRes = await fetch('/api/git/repositories');
				const allRepos: GitRepository[] = existingRes.ok ? await existingRes.json() : [];
				const existingRepo = allRepos.find(
					r => r.url === formNewRepoUrl.trim() && r.branch === (formNewRepoBranch || 'main')
				);

				let repoId: number;
				let cloneJobId: string | undefined;
				if (existingRepo) {
					// Reuse the existing repository — no duplicate created
					repoId = existingRepo.id;
					formNewRepoName = existingRepo.name;
				} else {
					// Create metadata only. Per-stack repositories are cloned into a
					// temporary checkout below and adopted on first deployment.
					const res = await fetch('/api/git/repositories', {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							...(isCentralizedMode ? { 'X-Dockhand-Async': '1' } : {})
						},
						body: JSON.stringify({
							name: formNewRepoName.trim(),
							url: formNewRepoUrl.trim(),
							branch: formNewRepoBranch || 'main',
							credentialId: formNewRepoCredentialId
						})
					});
					const data = await res.json();
					if (!res.ok) {
						gitBrowserError = data.error || 'Failed to save repository';
						toast.error('Failed to save repository', { description: gitBrowserError || undefined });
						return;
					}
					repoId = data.id;
					cloneJobId = data.jobId;
					createdRepositoryId = repoId;
					onRepositoryCreated?.();
				}

				formRepositoryId = repoId;
				formRepoMode = 'existing';
				if (isCentralizedMode && cloneJobId) {
					cloneStatus = 'cloning';
					cloneError = null;
					cloningRepoId = repoId;
					startPolling(cloneJobId, repoId);
					return;
				}
				if (!gitStack && !isCentralizedMode) {
					if (!(await prepareTemporaryClone(repoId, formNewRepoBranch || 'main'))) return;
				}
				configureGitBrowser();
				showGitRepoBrowser = true;
			} catch (e) {
				gitBrowserError = 'Failed to save repository';
				toast.error('Failed to save repository');
			}
		} else {
			if (!formRepositoryId) return;
			if (!gitStack && !isCentralizedMode) {
				if (!(await prepareTemporaryClone(formRepositoryId, formBranch || selectedRepo?.branch))) return;
			}
			configureGitBrowser();
			showGitRepoBrowser = true;
		}
	}


</script>

<Dialog.Root bind:open onOpenChange={(isOpen) => { if (isOpen) focusFirstInput(); }}>
	<Dialog.Content
		class="max-w-none w-[calc(100vw-4rem)] h-[95vh] flex flex-col p-0 gap-0 shadow-xl border-zinc-200 dark:border-zinc-700 max-md:w-[calc(100vw-1rem)]! max-md:h-[calc(100dvh-1rem)]! max-md:max-w-none! max-md:max-h-[calc(100dvh-1rem)]! max-md:rounded-2xl! max-md:border! max-md:border-border! max-md:overflow-y-auto max-md:overscroll-contain"
		showCloseButton={false}
	>
		<Dialog.Header class="min-h-32 px-4 py-3 text-left sm:px-8 sm:py-5 border-b border-zinc-200 dark:border-zinc-700 flex-shrink-0 max-md:min-h-0 max-md:pt-[max(0.75rem,env(safe-area-inset-top))]">
			<div class="flex items-start justify-between gap-4">
				<div class="flex min-w-0 items-start gap-3.5">
					{#if gitStack && !readonly}
						<button
							type="button"
							aria-label="Change stack icon"
							title={m.stacks_git_change_icon()}
							onclick={() => (showIconPicker = true)}
							class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-300 bg-zinc-100 dark:border-zinc-600 dark:bg-zinc-800 hover:ring-2 hover:ring-primary transition-shadow"
						>
							{#if formIcon}
								<StackIcon icon={formIcon} stackName={gitStack.stackName} envId={effectiveEnvId} class="w-4 h-4 text-zinc-600 dark:text-zinc-300" />
							{:else}
								<GitBranch class="w-4 h-4 text-zinc-600 dark:text-zinc-300" />
							{/if}
						</button>
					{:else}
						<div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-300 bg-zinc-100 dark:border-zinc-600 dark:bg-zinc-800">
							<GitBranch class="w-4 h-4 text-zinc-600 dark:text-zinc-300" />
						</div>
					{/if}
					<div class="min-w-0">
						<Dialog.Title class="flex items-center gap-1.5 min-w-0 text-base font-semibold text-zinc-800 dark:text-zinc-100">
							{#if gitStack}
								<span class="truncate">{readonly ? 'Git stack settings' : gitStack.stackName}</span>
								{#if effectiveEnvName}
									<span class="shrink-0 inline-flex items-center gap-1 text-sm">
										{m.modalheader_on_env()}
										{#if effectiveEnvRow}<EnvironmentIcon icon={effectiveEnvRow.icon || 'globe'} envId={effectiveEnvRow.id} class="w-4 h-4 text-amber-600 dark:text-amber-400" />{/if}
										<span class="text-amber-600 dark:text-amber-400">{effectiveEnvName}</span>
									</span>
								{/if}
							{:else}
								{isAdopting ? 'Convert to Git' : isConvertMode ? m.stacks_git_convert_to_git() : m.stacks_git_title_create()}
								{#if pickCreateEnv}
									<HeaderEnvPicker bind:value={pickedCreateEnvId} choices={envChoices} />
								{/if}
							{/if}
						</Dialog.Title>
						<Dialog.Description class="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
							{isAdopting ? (existingComposePath ? 'Reuse the running Compose project without moving its original files' : 'Take over the running Compose project from a Git repository') : readonly ? 'Viewing settings only' : gitStack ? m.stacks_git_description_edit() : isConvertMode ? m.stacks_git_description_convert({ name: convertStackName ?? '' }) : m.stacks_git_description_create()}
						</Dialog.Description>
						<div class="mt-2.5 flex flex-wrap items-center gap-2">
							<Badge variant="outline" class="text-2xs py-0 px-1.5">
								{gitStack
									? (gitStack.engine === 'centralized' ? 'Centralized (shared clone)' : 'Per-stack clone')
									: (isCentralizedMode ? 'Centralized (shared clone)' : 'Per-stack clone')}
							</Badge>
							{#if gitStack && gitStack.engine === 'stack' && !readonly}
								<Button size="sm" variant="outline" class="h-5 px-2 text-2xs" onclick={migrateStack} disabled={migrating}>
									{#if migrating}<Loader2 class="w-3 h-3 animate-spin" />{/if}
									Migrate to centralized
								</Button>
							{/if}
						</div>
					</div>
				</div>

				<div class="flex items-center gap-1">
					{#if gitStack && onConvertToLocal && !readonly}
						<DropdownMenu.Root>
							<DropdownMenu.Trigger>
								<button
									class="p-1.5 rounded-md text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
									aria-label={m.stacks_modal_more_actions()}
								>
									<EllipsisVertical class="w-4 h-4" />
								</button>
							</DropdownMenu.Trigger>
							<DropdownMenu.Content align="end" class="w-44 border-zinc-200 bg-white shadow-lg dark:border-zinc-700 dark:bg-zinc-800">
								<DropdownMenu.Item class="flex items-center gap-2 cursor-pointer text-sm" onSelect={() => (confirmConvertToLocal = true)} disabled={formSaving}>
									<FileText class="w-4 h-4 shrink-0" />
									{m.stacks_git_convert_to_local()}
								</DropdownMenu.Item>
							</DropdownMenu.Content>
						</DropdownMenu.Root>
					{/if}
					<!-- Close button -->
					<button
						type="button"
						aria-label="Close stack editor"
						onclick={onClose}
						class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-zinc-50 text-zinc-500 transition-colors hover:border-zinc-300 hover:text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:text-zinc-300 max-md:h-11 max-md:w-11"
					>
						<X class="w-4 h-4" />
					</button>
				</div>
			</div>
		</Dialog.Header>

		<!-- Stack views. A new Git stack gains Editor only after its first Compose load. -->
		{#if gitStack || draftEditorReady}
			<div class="flex flex-shrink-0 items-center overflow-x-auto border-b border-zinc-200 px-5 py-1.5 max-md:px-3 dark:border-zinc-700">
			<div class={STACK_VIEW_TABLIST_CLASS} role="tablist" aria-label="Stack views">
				{#if gitStack}
				<button
					type="button"
					class={stackViewTabClass(activeTab === 'settings')}
					onclick={() => (activeTab = 'settings')}
				>
					<Settings2 class="h-3.5 w-3.5" /> {m.nav_settings()}
				</button>
				<button
					type="button"
					class={stackViewTabClass(false)}
					onclick={() => openStackView('editor')}
				>
					<Code class="h-3.5 w-3.5" /> Editor
				</button>
				{:else}
				<button
					type="button"
					class={stackViewTabClass(activeTab === 'settings')}
					onclick={() => (activeTab = 'settings')}
				>
					<Settings2 class="h-3.5 w-3.5" /> Settings
				</button>
				<button
					type="button"
					class={stackViewTabClass(activeTab === 'editor')}
					onclick={() => (activeTab = 'editor')}
				>
					<Code class="h-3.5 w-3.5" /> Editor
				</button>
				{/if}
				{#if gitStack}
				<button
					type="button"
					class={stackViewTabClass(false)}
					onclick={() => openStackView('graph')}
				>
					<GitGraph class="h-3.5 w-3.5" /> Graph
				</button>
				<button
					type="button"
					class={stackViewTabClass(activeTab === 'deploys')}
					onclick={() => (activeTab = 'deploys')}
				>
					<History class="h-3.5 w-3.5" /> {m.stacks_git_tab_deploys()}
					{#if deploysTally.ok > 0}
						<span class="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-medium text-emerald-500 max-md:hidden"><Check class="h-2.5 w-2.5" />{deploysTally.ok}</span>
					{/if}
					{#if deploysTally.failed > 0}
						<span class="inline-flex items-center gap-0.5 rounded-full bg-red-500/15 px-1.5 text-[10px] font-semibold text-red-500 max-md:hidden"><X class="h-2.5 w-2.5" />{deploysTally.failed}</span>
					{/if}
					{#if deploysTally.total > 0 && deploysTally.ok === 0 && deploysTally.failed === 0}
						<Badge variant="secondary" class="ml-0.5 h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums max-md:hidden">{deploysTally.total}</Badge>
					{/if}
				</button>
				{#if $page.data.backupsEnabled && !readonly}
					<button
						type="button"
						class={stackViewTabClass(activeTab === 'backups')}
						onclick={() => (activeTab = 'backups')}
					>
						<Archive class="h-3.5 w-3.5" /> {m.nav_backups()}
						{#if backupTally.ok > 0}<span class="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-medium text-emerald-500 max-md:hidden"><Check class="w-2.5 h-2.5" />{backupTally.ok}</span>{/if}
						{#if backupTally.failed > 0}<span class="inline-flex items-center gap-0.5 rounded-full bg-red-500/15 px-1.5 text-[10px] font-semibold text-red-500 max-md:hidden"><X class="w-2.5 h-2.5" />{backupTally.failed}</span>{/if}
					</button>
				{/if}
				{/if}
			</div>
			</div>
		{/if}

		{#if activeTab === 'backups' && gitStack && $page.data.backupsEnabled}
			<div class="min-h-0 flex-1 overflow-auto p-5">
				<BackupPanel
					containerName={formStackName}
					volumes={stackVolumes}
					type="stack"
					environmentId={effectiveEnvId ?? undefined}
					onTally={(t) => (backupTally = t)}
				/>
			</div>
		{:else if activeTab === 'deploys' && gitStack}
			<div class="flex min-h-0 flex-1 flex-col p-5">
				<DeploysPanel stackName={gitStack.stackName} envId={effectiveEnvId} reloadKey={deploysReloadKey} onTally={(t) => (deploysTally = t)} {readonly} />
			</div>
		{:else if activeTab === 'editor' && !gitStack && draftEditorReady}
			<div class="flex min-h-11 items-center justify-end border-b px-4">
				<label class="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs text-muted-foreground max-md:min-h-11 max-md:px-3"><input type="checkbox" class="accent-primary" bind:checked={workspaceEnabled} /> Enable Stack Workspace</label>
			</div>
			{#snippet stackConfigEditor()}
			<div bind:this={containerRef} class="flex min-h-0 flex-1 flex-col {isDraggingSplit ? 'select-none' : ''}">
				{#if !workspaceEnabled}
					<p class="border-b px-4 py-2 text-xs text-muted-foreground">Preview compose here. Enable Stack Workspace to edit files.</p>
				{/if}
				<div class="flex flex-shrink-0 items-center gap-1 border-b border-zinc-200 px-4 dark:border-zinc-700 md:hidden" role="tablist" aria-label="Editor panes">
					<button type="button" role="tab" aria-selected={mobilePane === 'form'} class="relative -mb-px flex min-h-11 flex-1 items-center justify-center gap-1.5 border-b-2 px-2 text-sm transition-colors {mobilePane === 'form' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}" onclick={() => mobilePane = 'form'}><Code class="h-3.5 w-3.5" />Compose</button>
					<button type="button" role="tab" aria-selected={mobilePane === 'vars'} class="relative -mb-px flex min-h-11 flex-1 items-center justify-center gap-1.5 border-b-2 px-2 text-sm transition-colors {mobilePane === 'vars' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}" onclick={() => mobilePane = 'vars'}><FileText class="h-3.5 w-3.5" />Variables</button>
				</div>
				<div class="flex min-h-0 flex-1 max-md:flex-col">
					<div class="flex min-h-0 min-w-0 flex-shrink-0 flex-col max-md:w-full! {mobilePane === 'form' ? 'max-md:flex-1' : 'max-md:hidden'}" style="width: {splitRatio}%">
						<StackFileEditor
							composePaths={formComposePaths}
							composeContents={draftComposeContents}
							readonly
							{variableMarkers}
							lintMarkers={draftValidateMarkers}
							initialPath={draftActiveComposePath}
							onActivePathChange={(path) => (draftActiveComposePath = path)}
							onLintClick={() => (draftValidatePanelOpen = true)}
						>
							{#snippet headerActions()}
								<Button variant="ghost" size="sm" class="h-7 px-2 text-xs text-muted-foreground" onclick={validateGitDraft} disabled={!draftActiveContent} title="Check this compose for problems before deploy">
									{#if draftValidateLoading}<Loader2 class="h-3 w-3 animate-spin" />{:else}<ListChecks class="h-3 w-3" />{/if}
									Validate
								</Button>
								<Button variant="ghost" size="sm" class="h-7 px-2 text-xs text-muted-foreground" onclick={copyDraftCompose} disabled={!draftActiveContent}>
									{#if draftContentCopied === 'ok'}<Check class="h-3 w-3 text-green-500" />{:else if draftContentCopied === 'error'}<XCircle class="h-3 w-3 text-red-500" />{:else}<Copy class="h-3 w-3" />{/if}
									{draftContentCopied === 'ok' ? 'Copied' : draftContentCopied === 'error' ? 'Failed' : 'Copy'}
								</Button>
							{/snippet}
							{#snippet editorOverlay()}
								{#if draftValidatePanelOpen}
									<div class="absolute inset-y-0 right-0 z-20 max-w-full max-md:w-full" style="width: 420px">
										<ComposeValidatePanel report={draftValidateReport} loading={draftValidateLoading} error={draftValidateError} onClose={closeDraftValidatePanel} onRevalidate={validateGitDraft} />
									</div>
								{/if}
							{/snippet}
						</StackFileEditor>
					</div>
					<button type="button" class="w-1 flex-shrink-0 cursor-col-resize bg-zinc-200 transition-colors hover:bg-blue-400 dark:bg-zinc-700 dark:hover:bg-blue-500 max-md:hidden" aria-label="Resize compose and variables panels" onmousedown={startSplitDrag}></button>
					<div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden {mobilePane === 'vars' ? 'max-md:flex-1' : 'max-md:hidden'}">
						<div class="flex min-h-0 flex-1 flex-col px-3 py-3 sm:px-8 sm:py-6">
							<div class="mb-5 flex items-center gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-3 dark:border-zinc-700 dark:bg-zinc-800/40 max-md:mb-3 max-md:py-1.5 max-md:pr-1.5">
								<FileText class="h-4 w-4 shrink-0 text-muted-foreground" />
								<div class="min-w-0 flex-1">
									<div class="text-[11px] text-muted-foreground">Env file</div>
									<div class="truncate font-mono text-xs text-zinc-600 dark:text-zinc-300" title={displayEnvFilePath}>
										{displayEnvFilePath}
									</div>
								</div>
							</div>
							<SecretProviderPicker bind:secretProviderId={formSecretProviderId} bind:envVars providers={secretProviders} onchange={() => (secretProviderChanged = true)} />
							<StackEnvVarsPanel
								bind:variables={envVars}
								{readonly}
								validation={effectiveValidation}
								{existingSecretKeys}
								{injectedSecretKeys}
								providerType={selectedProvider?.type ?? null}
								providerName={selectedProvider?.name ?? null}
								providerBound={selectedProvider !== null}
								{probeError}
								{providerKeySet}
								infoText={populatingEnvVars ? 'Loading variables from the repository...' : 'Repository values are defaults. Changed, new, and secret values are saved as Dockhand overrides.'}
								class="min-h-0 flex-1"
							/>
						</div>
					</div>
				</div>
			</div>
			{/snippet}
			<!-- Phones: keep (almost) a full screen for the editor; the dialog scrolls the
			     header and view tabs away instead of crushing the editor. -->
			<div class="flex min-h-0 flex-1 flex-col max-md:min-h-[calc(100dvh-6.5rem)]">
				{#if workspaceEnabled}
					<StackWorkspace rootName={workspaceRoot.split('/').pop() || formStackName || 'stack'} draft={workspaceDraft} onDraftChange={applyGitWorkspaceDraft} loadDraftPath={isAdopting && existingComposePath ? loadAdoptionDraftPath : undefined} draftGitState={isAdopting && existingComposePath ? adoptionGitState : checkoutGitState} onDraftGitDecision={(path, decision, message) => draftGitDecisions[workspaceRepositoryPath(path)] = { decision: decision === 'push' ? 'commit' : 'local', message }} onStackConfigSelect={() => mobilePane = 'form'}>
						{#snippet stackConfig()}{@render stackConfigEditor()}{/snippet}
					</StackWorkspace>
				{:else}
					{@render stackConfigEditor()}
				{/if}
			</div>
		{:else}

		<div bind:this={containerRef} class="flex-1 min-h-0 flex max-md:flex-col {isDraggingSplit ? 'select-none' : ''}">
			<!-- Left column: Form fields. `inert` belongs on the content, never on the
			     scroller or its ancestors: inert subtrees ignore wheel/touch scrolling. -->
			<div class="flex min-w-0 flex-1 flex-col overflow-y-auto">
				<div inert={readonly} class="space-y-4 py-4 px-4 sm:px-6">
			<!-- Repository selection -->
			{#if !gitStack}
				<div class="space-y-3">
					<Label>{m.stacks_git_repository()}</Label>
					<div class="flex gap-2">
						<Button
							variant={formRepoMode === 'existing' ? 'default' : 'outline'}
							size="sm"
							onclick={() => { clearPreviewState(); formRepoMode = 'existing'; }}
							disabled={repositories.length === 0}
						>
							{m.stacks_git_repo_mode_existing()}
						</Button>
						<Button
							variant={formRepoMode === 'new' ? 'default' : 'outline'}
							size="sm"
							onclick={() => { clearPreviewState(); formRepoMode = 'new'; }}
						>
							{m.stacks_git_repo_mode_new()}
						</Button>
					</div>

					{#if formRepoMode === 'existing'}
						<Select.Root
							type="single"
							value={formRepositoryId?.toString() ?? ''}
							onValueChange={(v) => { clearPreviewState(); formRepositoryId = v ? parseInt(v) : null; errors.repository = undefined; }}
						>
							<Select.Trigger class="w-full {errors.repository ? 'border-destructive' : ''}">
								{#if selectedRepo}
									{@const repoPath = selectedRepo.url.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '')}
									<div class="flex items-center gap-2 text-left">
										{#if selectedRepo.url.includes('github.com')}
											<Github class="w-4 h-4 shrink-0 text-muted-foreground" />
										{:else}
											<FolderGit2 class="w-4 h-4 shrink-0 text-muted-foreground" />
										{/if}
										<span class="truncate">{selectedRepo.name}</span>
										<span class="text-muted-foreground text-xs truncate hidden sm:inline">({repoPath})</span>
									</div>
								{:else}
									<span class="text-muted-foreground">{m.stacks_git_select_repository_placeholder()}</span>
								{/if}
							</Select.Trigger>
							<Select.Content>
								{#each repositories as repo}
									{@const repoPath = repo.url.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '')}
									<Select.Item value={repo.id.toString()} label={repo.name}>
										<div class="flex items-center gap-2">
											{#if repo.url.includes('github.com')}
												<Github class="w-4 h-4 shrink-0 text-muted-foreground" />
											{:else}
												<FolderGit2 class="w-4 h-4 shrink-0 text-muted-foreground" />
											{/if}
											<span>{repo.name}</span>
											<span class="text-muted-foreground text-xs">- {repoPath}</span>
											<span class="text-muted-foreground text-xs flex items-center gap-1">
												<GitBranch class="w-3 h-3" />
												{repo.branch}
											</span>
										</div>
									</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
						{#if errors.repository}
							<p class="text-xs text-destructive">{errors.repository}</p>
						{:else if repositories.length === 0}
							<p class="text-xs text-muted-foreground">
								{m.stacks_git_no_repositories()}
							</p>
						{/if}
						<!-- Branch selection for existing repository -->
						{#if formRepoMode === 'existing' && selectedRepo}
							<div class="space-y-2">
								<Label for="existing-repo-branch">{m.stacks_git_branch()}</Label>
								<BranchCombobox
									id="existing-repo-branch"
									class="max-md:min-h-11"
									value={formBranch ?? ''}
									branches={branches}
									defaultBranch={selectedRepo.branch}
									loading={branchesLoading}
									placeholder={m.stacks_git_branch_repo_default({ branch: selectedRepo.branch })}
									clearLabel={m.stacks_git_branch_repo_default({ branch: selectedRepo.branch })}
									onchange={(v) => { clearPreviewState(); formBranch = v; }}
									onclear={() => { clearPreviewState(); formBranch = null; }}
								/>
								<p class="text-xs text-muted-foreground">{m.stacks_git_branch_hint({ branch: selectedRepo.branch })}</p>
							</div>
						{/if}
					{:else}
						<div class="space-y-3 p-3 border rounded-md bg-muted/30">
							<div class="space-y-2">
								<Label for="new-repo-name">{m.stacks_git_repo_name()}</Label>
								<Input
									id="new-repo-name"
									bind:value={formNewRepoName}
									placeholder={m.stacks_git_repo_name_placeholder()}
									class={errors.repoName ? 'border-destructive focus-visible:ring-destructive' : ''}
									oninput={() => errors.repoName = undefined}
								/>
								{#if errors.repoName}
									<p class="text-xs text-destructive">{errors.repoName}</p>
								{/if}
							</div>
							<div class="space-y-2">
								<Label for="new-repo-url">{m.stacks_git_repo_url()}</Label>
								<Input
									id="new-repo-url"
									bind:value={formNewRepoUrl}
									placeholder="https://github.com/user/repo.git"
									class={errors.repoUrl ? 'border-destructive focus-visible:ring-destructive' : ''}
									oninput={() => { clearPreviewState(); errors.repoUrl = undefined; }}
								/>
								{#if errors.repoUrl}
									<p class="text-xs text-destructive">{errors.repoUrl}</p>
								{/if}
							</div>
						<div class="grid grid-cols-1 sm:grid-cols-2 items-start gap-3">
								<div class="space-y-2">
									<Label for="new-repo-branch">{m.stacks_git_branch()}</Label>
									<!-- Free-text, searchable branch picker. Supports both discovered
									     branches and arbitrary typed names: a new/private repository whose
									     branch enumeration fails must not force the user onto "main" — they
									     can type the known branch name instead. The "main" default is
									     preserved when no branch has been chosen, and a value not returned by
									     enumeration is never silently reset. Server-side Git ref validation
									     remains authoritative. -->
									<BranchCombobox
										id="new-repo-branch"
										class="w-full max-md:min-h-11"
										value={formNewRepoBranch}
										branches={branches}
										loading={branchesLoading}
										placeholder="main"
										onchange={(v) => { clearPreviewState(); formNewRepoBranch = v; }}
										onclear={() => { clearPreviewState(); formNewRepoBranch = 'main'; }}
									/>
									<p class="text-xs text-muted-foreground">{m.stacks_git_branch_type_or_pick()}</p>
								</div>
								<div class="space-y-2">
									<Label for="new-repo-credential">{m.stacks_git_credential()}</Label>
									<Select.Root
										type="single"
										value={formNewRepoCredentialId?.toString() ?? 'none'}
										onValueChange={(v) => { clearPreviewState(); formNewRepoCredentialId = v === 'none' ? null : parseInt(v); }}
									>
										<Select.Trigger class="w-full">
											{@const selectedCred = credentials.find(c => c.id === formNewRepoCredentialId)}
											{#if selectedCred}
												{#if selectedCred.authType === 'ssh'}
													<KeyRound class="w-4 h-4 mr-2 text-muted-foreground" />
												{:else if selectedCred.authType === 'password'}
													<Lock class="w-4 h-4 mr-2 text-muted-foreground" />
												{:else}
													<Key class="w-4 h-4 mr-2 text-muted-foreground" />
												{/if}
												<span>{selectedCred.name} ({getAuthLabel(selectedCred.authType)})</span>
											{:else}
												<Key class="w-4 h-4 mr-2 text-muted-foreground" />
												<span>{m.stacks_git_credential_none()}</span>
											{/if}
										</Select.Trigger>
										<Select.Content>
											<Select.Item value="none">
												<span class="flex items-center gap-2">
													<Key class="w-4 h-4 text-muted-foreground" />
													{m.stacks_git_credential_none()}
												</span>
											</Select.Item>
											{#each credentials as cred}
												<Select.Item value={cred.id.toString()}>
													<span class="flex items-center gap-2">
														{#if cred.authType === 'ssh'}
															<KeyRound class="w-4 h-4 text-muted-foreground" />
														{:else if cred.authType === 'password'}
															<Lock class="w-4 h-4 text-muted-foreground" />
														{:else}
															<Key class="w-4 h-4 text-muted-foreground" />
														{/if}
														{cred.name} ({getAuthLabel(cred.authType)})
													</span>
												</Select.Item>
											{/each}
										</Select.Content>
									</Select.Root>
									<p class="text-xs text-muted-foreground">{m.stacks_git_credential_hint()}</p>
								</div>
							</div>

							{#if isCentralizedMode}
							<div class="space-y-3 mt-4 border-t pt-4 border-muted">
								<p class="text-xs font-medium text-muted-foreground uppercase tracking-wider">Repository Sync</p>

								<!-- Auto-update section -->
								<div class="flex items-center gap-3">
									<div class="flex items-center gap-2 flex-1">
										<RefreshCw class="w-4 h-4 text-muted-foreground" />
										<Label class="text-sm font-normal">{m.stacks_git_scheduled_sync()}</Label>
									</div>
									<TogglePill bind:checked={formNewRepoAutoUpdate} />
								</div>
								{#if formNewRepoAutoUpdate}
									<CronEditor
										value={formNewRepoAutoUpdateCron}
										onchange={(cron) => formNewRepoAutoUpdateCron = cron}
									/>
								{/if}

								<!-- Webhook section -->
								<div class="flex items-center gap-3 pt-2">
									<div class="flex items-center gap-2 flex-1">
										<Webhook class="w-4 h-4 text-muted-foreground" />
										<Label class="text-sm font-normal">{m.stacks_git_webhook_enable()}</Label>
									</div>
									<TogglePill
										bind:checked={formNewRepoWebhookEnabled}
										onchange={(enabled) => { formNewRepoWebhookSecret = ensureWebhookSecret(enabled, formNewRepoWebhookSecret); }}
									/>
								</div>
								{#if formNewRepoWebhookEnabled}
									<WebhookSecretInput
										id="new-repo-webhook-secret"
										bind:value={formNewRepoWebhookSecret}
										error={errors.newRepoWebhookSecret}
										oninput={() => errors.newRepoWebhookSecret = undefined}
									/>
								{/if}
							</div>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			<!-- Stack configuration -->
			<div class="space-y-2">
				<Label for="stack-name">{m.stacks_git_stack_name()}</Label>
				<Input
					id="stack-name"
					bind:value={formStackName}
					placeholder={m.stacks_git_stack_name_placeholder()}
					disabled={usesExistingStackName}
					class="max-md:h-11 {errors.stackName ? 'border-destructive focus-visible:ring-destructive' : ''}"
					oninput={() => { errors.stackName = undefined; formStackNameUserModified = true; }}
				/>
				{#if errors.stackName}
					<p class="text-xs text-destructive">{errors.stackName}</p>
				{:else}
					<p class="text-xs text-muted-foreground">{isAdopting ? 'The existing stack name and Compose project are preserved.' : m.stacks_git_stack_name_hint()}</p>
				{/if}
			</div>
			{#if isAdopting}
				<div class="space-y-2">
					<Label for="existing-compose-path">Existing Compose file <span class="font-normal text-muted-foreground">(optional)</span></Label>
					<div class="flex items-center gap-1">
						<Input
							id="existing-compose-path"
							value={existingComposePath}
							readonly
							placeholder={isHawserAdoption ? 'Select the Compose file on the Hawser host' : 'Select the Compose file on Dockhand\'s filesystem'}
							class="flex-1 max-md:h-11 font-mono text-xs"
						/>
						{#if existingComposePath}
							<Button variant="outline" size="sm" type="button" title="Clear selection" class="shrink-0" onclick={() => { existingComposePath = ''; if (draftEditorReady) void loadGitDraftEditor(); }}>
								<X class="w-4 h-4" />
							</Button>
						{/if}
						<Button variant="outline" size="sm" type="button" title="Browse files" class="shrink-0" onclick={openExistingComposeBrowser}>
							<FolderOpen class="w-4 h-4" />
						</Button>
					</div>
					<p class="text-xs text-muted-foreground">{existingComposePath
						? 'Its directory stays in place: Dockhand keeps the Git checkout separate, publishes tracked files into it, and runs Compose there.'
						: 'Leave empty when the project\'s files are gone: the repository deploys to Dockhand\'s stack directory, like a new Git stack.'}</p>
				</div>
				<div class="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-muted-foreground">
					<p class="font-medium text-foreground">{existingComposePath ? 'Existing services stay running.' : 'Existing services are taken over by the Git deployment.'}</p>
					<p class="mt-1">Compose <code class="rounded bg-muted px-1">up</code> reuses project "{adoptionTarget?.stackName}"{isHawserAdoption ? ' on Hawser' : ''}.</p>
					{#if existingComposePath}
						<p class="mt-1 text-amber-700 dark:text-amber-300">Git-tracked files replace files with matching paths in {existingProjectDir}. Unrelated files and bind-mount data are kept.</p>
					{:else}
						<p class="mt-1 text-amber-700 dark:text-amber-300">Relative bind mounts resolve against Dockhand's stack directory, not the project's old directory.</p>
					{/if}
				</div>
			{/if}

			{#if gitStack?.stackName}
				<div class="space-y-2">
					<Label>{m.stacks_git_tags()}</Label>
					<StackTagsSection stackName={gitStack.stackName} envId={effectiveEnvId} {readonly} />
				</div>
			{/if}

			{#if gitStack && selectedRepo}
				<div class="space-y-2">
					<Label>{m.stacks_git_repository()}</Label>
					<div class="flex h-9 max-md:h-11 items-center gap-2 rounded-md border border-input bg-muted/50 px-3 py-1 text-sm text-muted-foreground">
						<FolderGit2 class="w-4 h-4 shrink-0" />
						<span class="truncate" title={selectedRepo.url}>{selectedRepo.url}</span>
					</div>
				</div>
			{/if}

			{#if gitStack && selectedRepo}
				<div class="space-y-2">
					<Label for="stack-branch">{m.stacks_git_branch()}</Label>
					<BranchCombobox
									id="stack-branch"
									class="max-md:min-h-11"
						value={formBranch ?? ''}
						branches={branches}
						defaultBranch={selectedRepo.branch}
						loading={branchesLoading}
						placeholder={m.stacks_git_branch_repo_default({ branch: selectedRepo.branch })}
						clearLabel={m.stacks_git_branch_repo_default({ branch: selectedRepo.branch })}
						onchange={(v) => { formBranch = v; }}
						onclear={() => { formBranch = null; }}
					/>
					<p class="text-xs text-muted-foreground">{m.stacks_git_branch_hint({ branch: selectedRepo.branch })}</p>
				</div>
			{/if}

			<div class="space-y-2">
				<Label>{m.stacks_git_compose_path()}</Label>
				{#each formComposePaths as path, i}
					{@const total = formComposePaths.length}
					{@const isDragging = gitDragIndex === i}
					<div
						class="flex items-center gap-1 {isDragging ? 'opacity-40' : ''}"
						role="listitem"
						draggable="true"
						ondragstart={(e) => gitDragStart(e, i)}
						ondragover={(e) => gitDragOver(e, i)}
						ondrop={(e) => e.preventDefault()}
						ondragend={gitDragEnd}
					>
						{#if total > 1}
							<div class="flex flex-col shrink-0 -space-y-0.5">
								<button type="button" title="Move up" disabled={i === 0}
									onclick={() => gitMovePathUp(i)} class="p-0 hover:text-muted-foreground disabled:opacity-30 disabled:cursor-default">
									<ArrowUp class="w-3 h-3" />
								</button>
								<button type="button" title="Move down" disabled={i === total - 1}
									onclick={() => gitMovePathDown(i)} class="p-0 hover:text-muted-foreground disabled:opacity-30 disabled:cursor-default">
									<ArrowDown class="w-3 h-3" />
								</button>
							</div>
							<GripVertical class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0 cursor-grab" />
							<span class="text-2xs text-muted-foreground shrink-0 w-4 text-center">{i + 1}</span>
						{/if}
						<Input
							bind:value={formComposePaths[i]}
							placeholder={i === 0 ? 'compose.yaml' : 'compose.override.yaml'}
							class="flex-1 max-md:h-11"
							oninput={() => { clearPreviewState(); if (i === 0) formComposePath = formComposePaths[i]; }}
						/>
						{#if isAdopting || (formRepoMode === 'existing' ? !!formRepositoryId : !!formNewRepoUrl.trim())}
						<Button
							variant="outline" size="sm"
							onclick={() => gitBrowseForRow(i)}
							disabled={formRepoMode === 'existing' ? !formRepositoryId : (!formNewRepoName.trim() || !formNewRepoUrl.trim())}
							title="Browse repository" class="shrink-0">
							<FolderOpen class="w-4 h-4" />
						</Button>
						{/if}
						{#if total > 1}
							<Button variant="outline" size="sm"
									onclick={() => gitRemoveComposePath(i)}
									class="shrink-0 text-muted-foreground hover:text-destructive" title="Remove">
								<X class="w-4 h-4" />
							</Button>
						{/if}
					</div>
				{/each}
				<Button type="button" variant="ghost" size="sm" onclick={gitAddComposePath}
					class="text-xs h-auto py-1">
					+ Add compose file
				</Button>
				{#if gitBrowserError}
					<p class="text-xs text-destructive">{gitBrowserError}</p>
				{:else}
					<p class="text-xs text-muted-foreground">Paths are relative to the repository root. Order matters — files are merged left-to-right.</p>
				{/if}
			</div>

			<!-- Additional env file for variable substitution -->
			<div class="space-y-2">
				<div class="flex items-center gap-1.5">
					<Label for="env-file-path">{m.stacks_git_env_file()}</Label>
					<Tooltip.Root>
						<Tooltip.Trigger>
							<HelpCircle class="w-3.5 h-3.5 text-muted-foreground cursor-help" />
						</Tooltip.Trigger>
						<Tooltip.Content>
							<div class="w-80">
								<p class="text-xs">{m.stacks_git_env_file_tip_default_before()} <code class="bg-muted px-1 rounded">.env</code> {m.stacks_git_env_file_tip_default_after()}</p>
								<p class="text-xs mt-2">{m.stacks_git_env_file_tip_custom_before()} <code class="bg-muted px-1 rounded">.env.production</code>{m.stacks_git_env_file_tip_custom_middle()} <code class="bg-muted px-1 rounded">.env</code>{m.stacks_git_env_file_tip_custom_after()}</p>
								<p class="text-xs mt-2">{m.stacks_git_env_file_tip_precedence()}</p>
							</div>
						</Tooltip.Content>
					</Tooltip.Root>
				</div>
					<Input
						id="env-file-path"
						bind:value={formEnvFilePath}
						placeholder=""
							class="max-md:h-11"
							oninput={clearPreviewState}
					/>
				<p class="text-xs text-muted-foreground">{isAdopting && !formEnvFilePath ? 'Leave empty to preserve the current environment file.' : m.stacks_git_env_file_hint()}</p>
			</div>

			<!-- Context directory -->
			<div class="space-y-2">
				<div class="flex items-center gap-1.5">
					<Label for="context-dir">{m.stacks_git_context_dir()}</Label>
					<Tooltip.Root>
						<Tooltip.Trigger>
							<HelpCircle class="w-3.5 h-3.5 text-muted-foreground cursor-help" />
						</Tooltip.Trigger>
						<Tooltip.Content>
							<div class="w-80">
								<p class="text-xs">{m.stacks_git_context_dir_tip_working_dir()}</p>
								<p class="text-xs mt-2">{m.stacks_git_context_dir_tip_root_before()} <code class="bg-muted px-1 rounded">.</code> {m.stacks_git_context_dir_tip_root_after()}</p>
								<p class="text-xs mt-2">{m.stacks_git_context_dir_tip_default()}</p>
							</div>
						</Tooltip.Content>
					</Tooltip.Root>
				</div>
				<Input
					id="context-dir"
					value={formContextDir ?? ''}
					oninput={(e) => { const v = (e.target as HTMLInputElement).value; formContextDir = v.trim() || null; }}
					placeholder={m.stacks_git_context_dir_placeholder()}
					class="max-md:h-11"
				/>
				<p class="text-xs text-muted-foreground">{m.stacks_git_context_dir_hint_before()} <code class="text-xs bg-muted px-1 rounded">.</code> {m.stacks_git_context_dir_hint_after()}</p>
			</div>


			<!-- Deploy options section -->
			<div class="space-y-3 p-3 bg-muted/50 rounded-md">
				<p class="text-xs font-medium text-muted-foreground uppercase tracking-wider">{m.stacks_git_deploy_options()}</p>
				<div class="flex items-center gap-3">
					<div class="flex items-center gap-2 flex-1">
						<Hammer class="w-4 h-4 text-muted-foreground" />
						<Label class="text-sm font-normal">{m.stacks_git_build_on_deploy()}</Label>
					</div>
					<TogglePill bind:checked={formBuildOnDeploy} />
				</div>
				<p class="text-xs text-muted-foreground">
					{m.stacks_git_build_on_deploy_hint_before()} <code class="text-xs bg-muted px-1 rounded">--build</code> {m.stacks_git_build_on_deploy_hint_after()}
				</p>
				{#if formBuildOnDeploy}
				<div class="flex items-center gap-3 ml-6">
					<div class="flex items-center gap-2 flex-1">
						<Ban class="w-4 h-4 text-muted-foreground" />
						<Label class="text-sm font-normal">{m.stacks_git_no_build_cache()}</Label>
					</div>
					<TogglePill bind:checked={formNoBuildCache} />
				</div>
				<p class="text-xs text-muted-foreground ml-6">
					{m.stacks_git_no_build_cache_hint_before()} <code class="text-xs bg-muted px-1 rounded">--no-cache</code> {m.stacks_git_no_build_cache_hint_after()}
				</p>
				{/if}
				<div class="flex items-center gap-3">
					<div class="flex items-center gap-2 flex-1">
						<ArrowDownToLine class="w-4 h-4 text-muted-foreground" />
						<Label class="text-sm font-normal">{m.stacks_git_repull_images()}</Label>
					</div>
					<TogglePill bind:checked={formRepullImages} />
				</div>
				<p class="text-xs text-muted-foreground">
					{m.stacks_git_repull_images_hint_before()} <code class="text-xs bg-muted px-1 rounded">:latest</code>{m.stacks_git_repull_images_hint_after()}
				</p>
				<div class="flex items-center gap-3">
					<div class="flex items-center gap-2 flex-1">
						<Zap class="w-4 h-4 text-muted-foreground" />
						<Label class="text-sm font-normal">{m.stacks_git_force_redeploy()}</Label>
					</div>
					<TogglePill bind:checked={formForceRedeploy} onchange={() => { if (!formForceRedeploy) { formStackWebhookEnabled = false; formStackWebhookSecret = ''; } }} />
				</div>
				<p class="text-xs text-muted-foreground">
					{m.stacks_git_force_redeploy_hint()}
				</p>
				{#if isCentralizedMode && formForceRedeploy}
				<div class="space-y-3 ml-6 p-3 bg-muted/50 rounded-md">
					<div class="flex items-center gap-3">
						<div class="flex items-center gap-2 flex-1">
							<Webhook class="w-4 h-4 text-muted-foreground" />
							<Label class="text-sm font-normal">Enable stack webhook</Label>
							<span class="text-2xs uppercase tracking-wide text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded">Stack</span>
						</div>
						<TogglePill
							bind:checked={formStackWebhookEnabled}
							onchange={(enabled) => { if (!editHadWebhookSecret) formStackWebhookSecret = ensureWebhookSecret(enabled, formStackWebhookSecret); }}
						/>
					</div>
					<p class="text-xs text-muted-foreground">
						Call this webhook to force redeploy <strong>this stack only</strong>. The repository-level webhook redeploys all linked stacks with force redeployment enabled.
					</p>
					<p class="text-xs text-amber-600 dark:text-amber-400">
						With a stack webhook enabled, the <strong>repository-level webhook skips this stack</strong> — it is only triggered by its own webhook, so one push won't deploy it twice.
					</p>
					{#if formStackWebhookEnabled}
						{@render stackWebhookFields()}
						<p class="text-xs text-muted-foreground">
							{#if gitStack}
								Configure this URL in your Git provider or CI/CD pipeline. Secret is used for signature verification.
							{:else}
								Secret will be saved when you create the stack.
							{/if}
						</p>
					{/if}
				</div>
				{/if}
				{#if !isCentralizedMode}
				<div class="space-y-3 p-3 bg-muted/50 rounded-md mt-3">
					<p class="text-xs font-medium text-muted-foreground uppercase tracking-wider">Scheduled sync</p>
					<div class="flex items-center gap-3">
						<div class="flex items-center gap-2 flex-1">
							<RefreshCw class="w-4 h-4 text-muted-foreground" />
							<Label class="text-sm font-normal">{m.stacks_git_scheduled_sync()}</Label>
						</div>
						<TogglePill bind:checked={formStackAutoUpdate} />
					</div>
					{#if formStackAutoUpdate}
						<CronEditor value={formStackAutoUpdateCron} onchange={(cron) => formStackAutoUpdateCron = cron} />
					{/if}

					<div class="flex items-center gap-3 pt-2">
						<div class="flex items-center gap-2 flex-1">
							<Webhook class="w-4 h-4 text-muted-foreground" />
							<Label class="text-sm font-normal">{m.stacks_git_webhook_enable()}</Label>
						</div>
						<TogglePill
							bind:checked={formStackWebhookEnabled}
							onchange={(enabled) => { if (!editHadWebhookSecret) formStackWebhookSecret = ensureWebhookSecret(enabled, formStackWebhookSecret); }}
						/>
					</div>
					<p class="text-xs text-muted-foreground">
						Deploy this stack when the webhook URL is called. Configure the URL and secret in your Git provider or CI/CD pipeline.
					</p>
					{#if formStackWebhookEnabled}
						{@render stackWebhookFields()}
					{/if}
				</div>
				{/if}
			</div>

			<!-- Deploy now option (only for new stacks) -->
			{#if !gitStack}
				<div class="space-y-3 p-3 bg-muted/50 rounded-md">
					<div class="flex items-center gap-3">
						<div class="flex items-center gap-2 flex-1">
							<Rocket class="w-4 h-4 text-muted-foreground" />
							<div class="flex-1">
								<Label class="text-sm font-normal">{m.stacks_git_deploy_now()}</Label>
								<p class="text-xs text-muted-foreground">{m.stacks_git_deploy_now_hint()}</p>
							</div>
						</div>
						<TogglePill bind:checked={formDeployNow} />
					</div>
				</div>
			{/if}

			{#if formError}
				<p class="text-sm text-destructive">{formError}</p>
			{/if}
				</div>
			</div>


		</div>
		{/if}

		<Dialog.Footer class="px-5 py-2.5 border-t border-zinc-200 dark:border-zinc-700 flex-shrink-0 max-md:sticky max-md:bottom-0 max-md:z-30 max-md:bg-background max-md:grid max-md:w-full max-md:grid-cols-2 max-md:gap-2 max-md:pb-[max(0.625rem,env(safe-area-inset-bottom))]">
			<Button variant="outline" class="max-md:min-h-11 max-md:w-full {readonly || activeTab === 'backups' ? 'max-md:col-span-2' : gitStack ? 'max-md:order-3' : 'max-md:order-1'}" onclick={onClose}>{readonly || activeTab === 'backups' ? m.ui_close() : m.stacks_git_cancel()}</Button>
			<!-- The deploy-form save buttons belong to the Settings tab. On the Backups
			     tab the backup panel manages its own saving, so only Close is shown. -->
			{#if !readonly && activeTab !== 'backups'}
				{#if gitStack}
					<Button variant="outline" class="max-md:order-1 max-md:col-span-2 max-md:min-h-11 max-md:w-full" onclick={() => saveGitStack(true)} disabled={formSaving || isInitializing || !conversionDataReady}>
						{#if formSaving}
							<Loader2 class="w-4 h-4 mr-1 animate-spin" />
							{m.stacks_git_deploying()}
						{:else}
							<Rocket class="w-4 h-4" />
							{m.stacks_git_save_and_deploy()}
						{/if}
					</Button>
					<Button class="max-md:order-2 max-md:min-h-11 max-md:w-full" onclick={() => saveGitStack(false)} disabled={formSaving || isInitializing || !conversionDataReady}>
						{#if formSaving}
							<Loader2 class="w-4 h-4 mr-1 animate-spin" />
							{m.stacks_git_saving()}
						{:else}
							{m.stacks_git_save_changes()}
						{/if}
					</Button>
				{:else if isAdopting}
					<Button class="max-md:order-2 max-md:min-h-11 max-md:w-full" onclick={() => saveGitStack(true)} disabled={formSaving}>
						{#if formSaving}
							<Loader2 class="w-4 h-4 mr-1 animate-spin" />
							Adopting...
						{:else}
							<Rocket class="w-4 h-4" />
							Deploy from Git
						{/if}
					</Button>
				{:else}
					<Button class="max-md:order-2 max-md:min-h-11 max-md:w-full" onclick={() => saveGitStack(formDeployNow)} disabled={formSaving || isInitializing || !conversionDataReady}>
						{#if formSaving}
							<Loader2 class="w-4 h-4 mr-1 animate-spin" />
							{formDeployNow ? m.stacks_git_deploying() : isConvertMode ? m.stacks_git_converting() : m.stacks_git_creating()}
						{:else}
							{formDeployNow ? m.stacks_git_deploy() : isConvertMode ? m.stacks_git_convert() : m.stacks_git_create()}
						{/if}
					</Button>
				{/if}
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<!-- Stack already exists warning dialog -->
<Dialog.Root bind:open={showExistsWarning}>
	<Dialog.Content class="max-w-sm">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				<TriangleAlert class="w-5 h-5 text-amber-500" />
				{m.stacks_git_exists_title()}
			</Dialog.Title>
			<Dialog.Description>
				{m.stacks_git_exists_description({ name: formStackName })}
			</Dialog.Description>
		</Dialog.Header>
		<div class="flex justify-end mt-4">
			<Button size="sm" onclick={() => showExistsWarning = false}>
				{m.stacks_git_ok()}
			</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={confirmConvertToLocal}>
	<Dialog.Content class="max-w-sm">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				<FileText class="w-5 h-5 text-amber-500" />
				{m.stacks_git_convert_to_local()}
			</Dialog.Title>
			<Dialog.Description>
				{m.stacks_git_convert_to_local_confirm({ name: gitStack?.stackName ?? '' })}
			</Dialog.Description>
		</Dialog.Header>
		<div class="flex justify-end gap-2 mt-4">
			<Button size="sm" variant="outline" onclick={() => (confirmConvertToLocal = false)}>{m.stacks_git_cancel()}</Button>
			<Button size="sm" disabled={formSaving} onclick={() => { confirmConvertToLocal = false; onConvertToLocal?.(); }}>
				{m.confirm_action_convert()}
			</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>

<!-- Unsaved settings confirmation when switching to the Editor/Graph view -->
<Dialog.Root open={pendingStackView !== null} onOpenChange={(isOpen) => { if (!isOpen) pendingStackView = null; }}>
	<Dialog.Content class="max-w-sm">
		<Dialog.Header>
			<Dialog.Title>Unsaved changes</Dialog.Title>
			<Dialog.Description>
				You have unsaved settings changes. Discard them and open the {pendingStackView === 'graph' ? 'graph' : 'editor'}?
			</Dialog.Description>
		</Dialog.Header>
		<div class="flex justify-end gap-1.5 mt-4">
			<Button variant="outline" size="sm" onclick={() => pendingStackView = null}>
				Continue editing
			</Button>
			<Button variant="destructive" size="sm" onclick={discardAndOpenStackView}>
				Discard changes
			</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>

<IconPickerModal bind:open={showIconPicker} value={formIcon} onselect={onIconSelect} title={m.stacks_git_choose_icon()} />

<!-- Live compose output for "Save and deploy" (see saveGitStack). -->
<ComposeOutputModal
	bind:open={outputOpen}
	title={outputTitle}
	lines={outputLines}
	running={outputRunning}
	ok={outputOk}
	ms={outputMs}
	exitCode={outputExitCode}
	stackName={formStackName}
	stackIcon={formIcon}
	envId={gitStack ? effectiveEnvId : createEnvId}
/>

{#snippet stackWebhookFields()}
	{#if gitStack}
		<WebhookUrlCopyField
			url={`${typeof window !== 'undefined' ? window.location.origin : ''}/api/git/stacks/${gitStack.id}/webhook`}
			label="Stack webhook URL"
		/>
	{:else}
		<p class="text-xs text-muted-foreground">
			The stack webhook URL will be available after creating the stack.
		</p>
	{/if}
	<WebhookSecretInput
		id="stack-webhook-secret"
		bind:value={formStackWebhookSecret}
		error={errors.stackWebhookSecret}
		showCopy={!!gitStack}
		placeholder={editHadWebhookSecret ? m.stacks_git_webhook_secret_stored_placeholder() : m.stacks_git_webhook_secret_placeholder()}
		oninput={() => errors.stackWebhookSecret = undefined}
	/>
	{#if !errors.stackWebhookSecret && editHadWebhookSecret && formStackWebhookSecret}
		<p class="text-xs text-amber-600 dark:text-amber-500">{m.stacks_git_webhook_secret_replace_hint()}</p>
	{/if}
{/snippet}

<FilesystemBrowser
	bind:open={showExistingComposeBrowser}
	title="Select the existing Compose file"
	icon={FolderOpen}
	description={isHawserAdoption ? 'Browse files the Hawser agent can access' : 'Browse files Dockhand can access'}
	selectFilter={/\.ya?ml$/i}
	selectMode="file"
	apiUrl={appendEnvParam('/api/stacks/host-files', effectiveEnvId)}
	rootPath={existingComposeBrowseRoot.root}
	initialPath={existingComposeBrowseRoot.path}
	onSelect={(path) => { existingComposePath = path; if (draftEditorReady) void loadGitDraftEditor(); }}
	onClose={() => showExistingComposeBrowser = false}
/>
<!-- Git repository filesystem browser -->
<!-- Opens when user clicks Browse next to the compose file path field -->
<FilesystemBrowser
	bind:open={showGitRepoBrowser}
	title="Select compose file"
	icon={FolderGit2}
	description="Select a compose file from the repository"
	initialPath=""
	selectFilter={/\.ya?ml$/i}
	selectMode="file"
	apiUrl={gitBrowserApiUrl}
	onSelect={gitHandleRowBrowseSelect}
	onClose={() => {
		showGitRepoBrowser = false;
		gitBrowseForRowIndex = null;
	}}
/>

<!-- Cloning Progress Dialog for newly added repo inside Stack creation -->
<Dialog.Root open={cloneStatus === 'cloning' || cloneStatus === 'error'} onOpenChange={(v) => { if (!v) { cloneStatus = 'idle'; stopPolling(); } }}>
	<Dialog.Content class="max-w-lg">
		{#if cloneStatus === 'cloning'}
			<!-- ── Cloning state ── -->
			<Dialog.Header>
				<Dialog.Title class="flex items-center gap-2">
					<GitFork class="w-5 h-5" />
					Cloning repository…
				</Dialog.Title>
				<Dialog.Description>
					Please wait while the repository is being cloned. This may take a moment.
				</Dialog.Description>
			</Dialog.Header>
			<div class="flex flex-col items-center justify-center gap-4 py-10">
				<Loader2 class="w-10 h-10 animate-spin text-muted-foreground" />
				<p class="text-sm text-muted-foreground">Cloning from <span class="font-mono text-foreground">{selectedRepo?.url || formNewRepoUrl}</span>…</p>
			</div>
		{:else if cloneStatus === 'error'}
			<!-- ── Error state ── -->
			<Dialog.Header>
				<Dialog.Title class="flex items-center gap-2 text-destructive">
					<XCircle class="w-5 h-5" />
					Clone failed
				</Dialog.Title>
				<Dialog.Description>
					The repository could not be cloned. Check the error below.
				</Dialog.Description>
			</Dialog.Header>
			<div class="rounded-md border border-destructive/40 bg-destructive/5 p-4 my-2">
				<p class="text-sm font-medium text-destructive mb-1">Git error</p>
				<pre class="text-xs text-destructive/90 whitespace-pre-wrap break-all font-mono">{cloneError}</pre>
			</div>
			<p class="text-xs text-muted-foreground">
				You can fix the URL or credentials to retry{createdRepositoryId !== null && createdRepositoryId === formRepositoryId ? ', or delete it to start over' : ''}.
			</p>
			<Dialog.Footer class="gap-2 flex-col sm:flex-row">
				{#if createdRepositoryId !== null && createdRepositoryId === formRepositoryId}
					<Button variant="destructive" onclick={deleteRepositoryAndClose}>
						Delete repository
					</Button>
				{/if}
				<Button variant="outline" onclick={() => { cloneStatus = 'idle'; stopPolling(); }}>Close</Button>
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
