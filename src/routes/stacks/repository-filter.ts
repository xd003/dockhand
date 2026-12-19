export interface FilterableGitRepository {
	id: number;
	name: string;
	url: string;
	branch: string;
}

/**
 * Strip scheme + host and trailing `.git` suffix for compact repository path display.
 */
export function formatRepositoryPath(url: string): string {
	return url.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '');
}

/**
 * Filter repositories by a case-insensitive whitespace-tokenized query.
 * Every token must match at least one of the repository's name, URL, or branch.
 */
export function filterRepositories<T extends FilterableGitRepository>(
	repositories: readonly T[],
	query: string
): T[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [...repositories];

	return repositories.filter((repo) => {
		const haystack = `${repo.name} ${repo.url} ${repo.branch}`.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}
