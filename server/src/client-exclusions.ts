import path from 'node:path';

export const isRetailClientPath = (relativePath: string): boolean => {
	const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/')).toLowerCase();
	return normalized === 'data/retail' || normalized.startsWith('data/retail/');
};

// The decoded DB2 table caches are the only Data/Retail/Cache content players need: the client reads tables
// only from there (never from MPQs), and a fresh install otherwise has to fetch them from Blizzard's CDN.
// Paths along these templates (or their parent folders) are published; '*x' matches names starting with x.
const PUBLISHED_CACHE = [
	['data', 'retail', 'cache', 'retail', '*wow-', 'decoded', '#', 'tables', '*'],
	['data', 'retail', 'cache', 'foreverdecoded', '*wowf-', '#', 'tables', '*']
];
const segmentMatches = (part: string, want: string) =>
	want === '#' ? /^\d+$/.test(part) : want.startsWith('*') ? part.startsWith(want.slice(1)) : part === want;
const isPublishedCachePath = (parts: string[]) =>
	PUBLISHED_CACHE.some(template => parts.length <= template.length && parts.every((part, i) => segmentMatches(part, template[i]!)));

/** Preserve Retail assets; exclude other runtime files and dotfiles blocked by HTTP serving. */
export const isExcludedClientPath = (relativePath: string): boolean => {
	// Data/Retail/Cache is the local CASC download cache; only its decoded table folders are published.
	if (isRetailClientPath(relativePath)) {
		const parts = path.posix.normalize(relativePath.replace(/\\/g, '/')).toLowerCase().split('/');
		return parts[2] === 'cache' && !isPublishedCachePath(parts);
	}
	const parts = relativePath.replace(/\\/g, '/').toLowerCase().split('/');
	return parts.some(part => part.startsWith('.') || part === 'logs' || part === 'errors' || part === 'cache' || part === 'screenshots' || part === 'wtf') ||
		parts.at(-1)!.endsWith('.log');
};
