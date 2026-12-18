import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('stacks service cards multi-env wiring', () => {
	const page = readFileSync(
		new URL('../src/routes/stacks/+page.svelte', import.meta.url),
		'utf-8'
	);

	function extractSnippet(source: string, name: string): string {
		const start = source.indexOf(`{#snippet ${name}(`);
		if (start < 0) return '';
		let depth = 0;
		const re = /\{#snippet\b|\{\/snippet\}/g;
		re.lastIndex = start;
		let match: RegExpExecArray | null;
		while ((match = re.exec(source)) !== null) {
			if (match[0] === '{#snippet') depth++;
			else depth--;
			if (depth === 0) return source.slice(start, match.index + match[0].length);
		}
		return '';
	}

	const snippet = extractSnippet(page, 'stackServiceCards');

	it('resolves the stack environment inside stackServiceCards', () => {
		expect(snippet.length).toBeGreaterThan(0);
		expect(snippet).toContain('const stackEnv = envOf(stack)');
		expect(snippet).toContain('const ck = cardKey(stackEnv, container.id)');
	});

	it('passes stackEnv to inline logs and full-view navigation actions', () => {
		expect(snippet).toContain('showContainerLogs(container, stackEnv)');
		expect(snippet).toContain('openOnEnv(`/logs?container=${container.id}`, stackEnv)');
		expect(snippet).toContain('openOnEnv(`/terminal?container=${container.id}`, stackEnv)');
		expect(snippet).toContain('browseFiles(container.id, container.name, stackEnv)');
		expect(snippet).toContain('inspectContainer(container.id, container.name, stackEnv)');
	});

	it('passes stackEnv to container lifecycle and service actions', () => {
		expect(snippet).toContain('updateSingleContainer(container.id, container.name, stackEnv)');
		expect(snippet).toContain('startContainer(container.id, e, stackEnv)');
		expect(snippet).toContain('unpauseContainer(container.id, e, stackEnv)');
		expect(snippet).toContain('restartContainer(container.id, stackEnv)');
		expect(snippet).toContain('pauseContainer(container.id, stackEnv)');
		expect(snippet).toContain('stopContainer(container.id, stackEnv)');
		expect(snippet).toContain('removeContainer(container.id, stackEnv)');
		expect(snippet).toContain('startStackService(stack.name, service.name, stackEnv)');
	});

	it('keys inline logs active state and confirmation popovers by cardKey', () => {
		expect(snippet).toContain('currentLogsContainerId === ck');
		expect(snippet).toContain('containerActionLoading === ck');
		expect(snippet).toContain('operationError?.id === ck');
	});
});
