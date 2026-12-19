import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fs from 'fs-extra';
import { buildCache } from '../src/cache.js';
import { buildV2Manifest } from '../src/v2-manifest.js';
import { isExcludedClientPath } from '../src/client-exclusions.js';

test('both manifests exclude runtime files and blocked dotfiles at every depth', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-exclusions-'));
	try {
		const excluded = ['debug.log', 'Extensions/trace.LOG', 'Logs/state.txt',
			'Errors/crash.txt', 'Cache/data.bin', 'Extensions/lOgS/state.txt',
			'Extensions/ERRORS/crash.txt', 'Extensions/cache/data.bin',
			'Screenshots/image.jpg', 'Extensions/sCrEeNsHoTs/image.jpg',
			'WTF/Config.wtf', 'WTF/Account/private.txt', 'Extensions/wTf/Config.wtf',
			'Interface/AddOns/Battlemon/.gitattributes', '.git/config',
			'Interface/AddOns/.metadata/state.json'];
		for (const file of ['Wow.exe', 'Extensions/keep.dll', ...excluded]) {
			await fs.outputFile(path.join(root, file), 'fixture');
		}
		const v2 = await buildV2Manifest(root, 'live');
		assert.deepEqual(v2.files.map(file => file.path), ['Extensions/keep.dll', 'Wow.exe']);
		await buildCache(root);
		const legacy = await fs.readJSON(path.join(root, 'manifest.json'));
		const walk = (node: any, prefix = ''): string[] => (node.files || []).flatMap((child: any) => {
			const relative = prefix ? `${prefix}/${child.name}` : child.name;
			return child.type === 'file' ? [relative] : walk(child, relative);
		});
		assert.deepEqual(walk(legacy.root), ['Extensions/keep.dll', 'Wow.exe']);
		assert.equal(isExcludedClientPath('Extensions\\CACHE\\state.bin'), true);
		assert.equal(isExcludedClientPath('Extensions\\SCREENSHOTS\\image.jpg'), true);
		assert.equal(isExcludedClientPath('Extensions\\WTF\\Config.wtf'), true);
		assert.equal(isExcludedClientPath('Data/wtf-index.bin'), false);
		assert.equal(isExcludedClientPath('Data/screenshots-index.bin'), false);
		assert.equal(isExcludedClientPath('catalog.json'), false);
		assert.equal(isExcludedClientPath('Data/cache-index.bin'), false);
	} finally {
		await fs.remove(root);
	}
});

test('both manifests include every Retail file but only the decoded table caches under Data/Retail/Cache', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-retail-'));
	const tables = 'Data/Retail/Cache/Retail/wow-0123/decoded/2/tables/id-1.bin';
	const foreverTables = 'Data/Retail/Cache/ForeverDecoded/wowf-0123/2/tables/id-2.bin';
	const cacheOnly = [
		'Data/Retail/Cache/Forever/data.bin',
		'Data/Retail/Cache/Retail/wow-0123/versions',
		'Data/Retail/Cache/Retail/wow-0123/data/00/encoded',
		'Data/Retail/Cache/Retail/wow-0123/decoded/2/strict/id-3.bin',
		'Data/Retail/Cache/ForeverDecoded/wow_classic_beta-0123/2/tables/id-4.bin'
	];
	const retail = [
		tables,
		foreverTables,
		'Data/Retail/Logs/download.log',
		'Data/Retail/Errors/state.txt',
		'Data/Retail/Packs/example/manifest.json',
		'Data/Retail/Packs/example/.gitkeep',
		'Data/Retail/patch-assets/manifest-v2.json',
		'Data/Retail/backup.bak',
		'Data/Retail/download.torrent'
	];
	try {
		for (const file of ['Wow.exe', 'Data/RetailOther/Cache/private.bin', 'Logs/private.log', ...retail, ...cacheOnly]) {
			await fs.outputFile(path.join(root, file), 'fixture');
		}
		const expected = [...retail, 'Wow.exe'].sort();
		const v2 = await buildV2Manifest(root, 'live');
		assert.deepEqual(v2.files.map(file => file.path).sort(), expected);
		await buildCache(root);
		const legacy = await fs.readJSON(path.join(root, 'manifest.json'));
		const walk = (node: any, prefix = ''): string[] => (node.files || []).flatMap((child: any) => {
			const relative = prefix ? `${prefix}/${child.name}` : child.name;
			return child.type === 'file' ? [relative] : walk(child, relative);
		});
		assert.deepEqual(walk(legacy.root).sort(), expected);
		assert.equal(isExcludedClientPath('data\\RETAIL\\Cache\\data.bin'), true);
		assert.equal(isExcludedClientPath(tables.replace(/\//g, '\\').toUpperCase()), false);
		assert.equal(isExcludedClientPath('Data/Retail/../../Logs/private.log'), true);
	} finally {
		await fs.remove(root);
	}
});
