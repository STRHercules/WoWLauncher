import path from 'node:path';

export const isRetailClientPath = (relativePath: string): boolean => {
	const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/')).toLowerCase();
	return normalized === 'data/retail' || normalized.startsWith('data/retail/');
};

/** Preserve Retail assets; exclude other runtime files and dotfiles blocked by HTTP serving. */
export const isExcludedClientPath = (relativePath: string): boolean => {
	if (isRetailClientPath(relativePath)) return false;
	const parts = relativePath.replace(/\\/g, '/').toLowerCase().split('/');
	return parts.some(part => part.startsWith('.') || part === 'logs' || part === 'errors' || part === 'cache' || part === 'screenshots' || part === 'wtf') ||
		parts.at(-1)!.endsWith('.log');
};
