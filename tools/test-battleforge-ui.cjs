// Runs with Node's built-in test runner; no browser dependency or real setup.
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const code = readFileSync(require('node:path').join(__dirname, '../ui/battleforge.js'), 'utf8');

async function boot(offer, doInstall, existing = null) {
  const nodes = new Map();
  const stages = [];
  let emit;
  const byId = (id) => {
    if (!nodes.has(id)) {
      const handlers = {};
      nodes.set(id, {
        handlers,
        click() { this.clicks = (this.clicks ?? 0) + 1; return handlers.click?.(); },
        showModal() { this.open = true; },
        close() { this.open = false; },
        removeAttribute(name) { delete this[name]; },
        addEventListener(name, callback) { handlers[name] = callback; },
      });
    }
    return nodes.get(id);
  };
  runInNewContext(code, {
    console,
    document: { getElementById: byId },
    window: {
      __TAURI__: {
        core: {
          async invoke(name) {
            if (name === 'battleforge_installed') return existing;
            if (name === 'battleforge_offer') {
              if (offer instanceof Error) throw offer;
              return offer;
            }
            if (name === 'play_battleforge') return stages.push(name);
            assert.equal(name, 'install_battleforge');
            stages.push(name);
            return doInstall((payload) => emit({ payload }));
          },
        },
        event: { async listen(name, handler) { assert.equal(name, 'battleforge-stage-progress'); emit = handler; } },
      },
    },
  });
  await new Promise(setImmediate);
  return { byId, stages };
}

test('without a configured offer All Games still opens Esteria', async () => {
  const { byId } = await boot(null);
  byId('allGamesButton').click();
  assert.equal(byId('esteriaTabButton').clicks, 1);
  assert.equal(byId('gameLibraryDialog').open, undefined);
});

test('Install retries and becomes Play only after Setup succeeds', async () => {
  let tries = 0;
  const { byId, stages } = await boot({ version: '0.1.22', bytes: 2 ** 30 }, async (emit) => {
    emit({ phase: 'downloading', done: 100, total: 200 });
    if (++tries === 1) throw 'Connection interrupted';
    emit({ phase: 'installing', done: 0, total: 0 });
    return '0.1.22';
  });
  byId('allGamesButton').click();
  assert.equal(byId('gameLibraryDialog').open, true);
  assert.match(byId('battleforgeDownloadStatus').textContent, /0\.1\.22/);
  await byId('battleforgeDownloadButton').click();
  assert.equal(byId('battleforgeDownloadButton').textContent, 'Retry Install');
  await byId('battleforgeDownloadButton').click();
  assert.equal(stages.length, 2);
  assert.equal(byId('battleforgeDownloadButton').textContent, 'Play');
  assert.match(byId('battleforgeDownloadStatus').textContent, /0\.1\.22 installed/);
  await byId('battleforgeDownloadButton').click();
  assert.equal(stages.at(-1), 'play_battleforge');
  assert.equal(byId('gameLibraryDialog').open, false);
});

test('a temporary feed failure does not hide Install', async () => {
  const { byId } = await boot(new Error('feed temporarily unavailable'), async () => '0.1.22');
  byId('allGamesButton').click();
  assert.equal(byId('gameLibraryDialog').open, true);
  assert.match(byId('battleforgeDownloadStatus').textContent, /Try Install/);
  await byId('battleforgeDownloadButton').click();
  assert.equal(byId('battleforgeDownloadButton').textContent, 'Play');
});

test('the sign-in screen opens Battleforge without an Esteria session', async () => {
  const { byId, stages } = await boot(null, null, '0.1.22');
  assert.equal(byId('authBattleforge').hidden, false);
  byId('authBattleforgeButton').click();
  assert.equal(byId('gameLibraryDialog').open, true);
  await byId('battleforgeDownloadButton').click();
  assert.deepEqual(stages, ['play_battleforge']);
});

test('an installed copy can Play without a feed', async () => {
  const { byId, stages } = await boot(null, null, '0.1.22');
  byId('allGamesButton').click();
  assert.equal(byId('gameLibraryDialog').open, true);
  assert.equal(byId('battleforgeDownloadButton').textContent, 'Play');
  await byId('battleforgeDownloadButton').click();
  assert.deepEqual(stages, ['play_battleforge']);
});
