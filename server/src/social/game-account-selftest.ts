import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store, formatTag } from './store.js';
import { SocialService } from './service.js';
import { createSocialRouter } from './routes.js';
import { startGameFixture } from './game-account-fixture.js';

const game = startGameFixture();
await game.ready;
process.env.GAME_API_URL = game.url();
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'esteria-identity-'));
const store = new Store(dir); await store.load();
const service = new SocialService(store);
const app = express(); app.use(createSocialRouter(service, store));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = async (route: string, body: unknown, token = '') => {
  const res = await fetch(`${origin}/api/v2/account/${route}`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
try {
  const input = { username: 'NewPlayer', password: 'gamepass1', email: 'player@example.test' };
  let result = await call('register', input);
  assert.equal(result.status, 201);
  assert.equal(game.accounts.size, 1, 'registration creates a game account');
  assert.equal(game.clientAddresses[0], '127.0.0.1', 'the CDN forwards its observed client address for realm quotas');
  assert.equal(result.body.account.gameAccount, 'NEWPLAYER');
  assert.ok(result.body.game.token);
  assert.equal(service.findByUsername('newplayer')!.passwordHash, '', 'no second password is stored');
  assert.equal((await call('register', input)).status, 409);
  assert.equal((await call('login', { ...input, password: 'wrong' })).status, 401);
  assert.equal((await call('login', { ...input, username: 'newplayer' })).status, 200, 'game names ignore case');
  assert.equal((await call('register', { ...input, username: 'bad.name' })).status, 400);
  assert.equal(game.accounts.size, 1, 'invalid registration creates nothing');
  const account = service.findByUsername('newplayer')!;
  const oldId = account.id;
  await service.updateProfile(account, { bio: 'Keep my history', displayName: 'My hero' });
  game.accounts.get('NEWPLAYER')!.password = 'changedingame';
  assert.equal((await call('login', input)).status, 401, 'the old password cannot bypass game auth');
  result = await call('login', { ...input, password: 'changedingame' });
  assert.equal(result.status, 200);
  assert.equal(result.body.account.bio, 'Keep my history');
  assert.equal(service.findByUsername('newplayer')!.id, oldId);
  const token = result.body.token;
  assert.equal((await call('password', { current: 'wrong', new: 'newpass2' }, token)).status, 401);
  assert.equal((await call('password', { current: 'changedingame', new: 'newpass2' }, token)).status, 200);
  assert.equal(await service.authenticate(token), null, 'password changes revoke launcher sessions');
  assert.equal((await call('login', { ...input, password: 'newpass2' })).status, 200);

  // Tags: unique Name#123456, rename keeps the number, lookup by tag, legacy accounts get tags on load.
  const tagOf = service.findByUsername('newplayer')!;
  assert.match(tagOf.tagName! + '#' + tagOf.tagNumber, /^[A-Za-z][A-Za-z0-9]{2,11}#\d{6}$/);
  const number = tagOf.tagNumber;
  await service.updateProfile(tagOf, { tagName: 'Kalibros' });
  assert.equal(tagOf.tagNumber, number, 'renaming never changes the number');
  assert.equal(service.findByUsername(`kalibros#${number}`)!.id, tagOf.id, 'lookup by tag is case-insensitive');
  await assert.rejects(service.updateProfile(tagOf, { tagName: 'x' }), /Tag names/);
  const legacyRaw = structuredClone(store.accountData.accounts[0]) as any;
  delete legacyRaw.tagName; delete legacyRaw.tagNumber; legacyRaw.id = 999; legacyRaw.username = 'untagged'; legacyRaw.gameAccount = null;
  store.accountData.accounts.push(legacyRaw); await store.saveAccounts(); store.close();
  const reloaded = new Store(dir); await reloaded.load();
  assert.ok(reloaded.accountData.accounts.every(entry => entry.tagName && entry.tagNumber), 'existing accounts are tagged on load');
  assert.equal(reloaded.accountData.accounts.find(entry => entry.id === tagOf.id)!.tagNumber, number, 'existing tags are kept');
  reloaded.close();
  await store.load();

  // Immutable game ID: bound at first login, and a reused name with a different ID is refused.
  const bound = service.findByUsername('newplayer')!;
  assert.equal(typeof bound.gameAccountId, 'number', 'game account ID is bound at login');
  await assert.rejects(service.signInGameProfile('NEWPLAYER', 'x', '', '', bound.gameAccountId! + 100), /different game account/);

  const legacy = await service.register('OldSocial', 'launcherpass', 'Original identity');
  const old = service.findByUsername('oldsocial')!;
  old.gameAccount = 'VETERAN'; await store.saveAccounts();
  game.accounts.set('VETERAN', { password: 'gamepass1', email: '' });
  result = await call('login', { username: 'veteran', password: 'gamepass1' });
  assert.equal(result.status, 200);
  assert.equal(result.body.account.username, 'oldsocial', 'a differently named linked profile is preserved');
  assert.equal(await service.authenticate(legacy.token), null, 'migration revokes old launcher sessions');
  assert.equal(old.passwordHash, '');
  assert.equal((await call('login', { username: 'OldSocial', password: 'launcherpass' })).status, 401, 'legacy launcher credentials cannot bypass the game login');

  await service.register('Collision', 'differentpass', 'Do not overwrite');
  game.accounts.set('COLLISION', { password: 'gamepass1', email: '' });
  result = await call('login', { username: 'collision', password: 'gamepass1' });
  assert.equal(result.status, 409, 'a matching name alone never claims an unlinked profile');
  assert.equal(result.body.error, 'legacy_profile');
  result = await call('login', { username: 'collision', password: 'gamepass1', legacyUsername: 'collision', legacyPassword: 'differentpass' });
  assert.equal(result.status, 200, 'both credentials migrate an unlinked identity');
  assert.equal(result.body.account.displayName, 'Do not overwrite');
  assert.equal((await call('game-link', { gameToken: 'anything' }, result.body.token)).status, 409, 'old clients cannot reassign identities');

  await service.register('LauncherOnly', 'sharedpass1', 'My original profile');
  const launcherId = service.findByUsername('LauncherOnly')!.id;
  result = await call('register', { username: 'LauncherOnly', password: 'sharedpass1', email: 'old@example.test' });
  assert.equal(result.status, 201, 'a standalone launcher account can create its game account');
  assert.equal(service.findByUsername('LauncherOnly')!.id, launcherId);
  await service.register('OldHandle', 'old-launcher-password', 'Keep this too');
  result = await call('register', { username: 'FreshGame', password: 'gamepass1', email: 'old@example.test', legacyUsername: 'OldHandle', legacyPassword: 'old-launcher-password' });
  assert.equal(result.status, 201, 'registration can preserve a differently named launcher profile');
  assert.equal(result.body.account.username, 'oldhandle');

  // Distributed provisioning can fail after game creation; a regular sign-in finishes it safely.
  const provision = service.signInGameProfile.bind(service);
  service.signInGameProfile = async () => { throw new Error('simulated profile failure'); };
  result = await call('register', { username: 'Recover', password: 'gamepass1', email: 'recover@example.test' });
  assert.equal(result.status, 503);
  assert.equal(result.body.error, 'registration_incomplete');
  assert.ok(game.accounts.has('RECOVER'));
  service.signInGameProfile = provision;
  result = await call('login', { username: 'recover', password: 'gamepass1' });
  assert.equal(result.status, 200);
  assert.equal(result.body.account.gameAccount, 'RECOVER');
  const count = store.accountData.accounts.length;
  game.offline(true);
  result = await call('login', { username: 'newplayer', password: 'newpass2' });
  assert.equal(result.status, 503);
  assert.equal(store.accountData.accounts.length, count, 'outages do not create launcher-only identities');
  game.offline(false);
  // The outage above counted as one failed request from this IP.
  for (let i = 0; i < 7; i++) assert.equal((await call('login', { username: 'newplayer', password: 'wrong' })).status, 401);
  assert.equal((await call('login', { username: 'newplayer', password: 'wrong' })).status, 429, 'failed requests are throttled before reaching the shared game API');
  // Stage 2: events, per-viewer friend notes, friends-only character details.
  const alice = service.findByUsername('newplayer')!, bob = service.findByUsername('recover')!;
  const seen: any[] = [];
  const stop = service.events.subscribe(bob.id, event => seen.push(event));
  await service.requestFriend(alice, formatTag(bob));
  assert.equal(seen.at(-1).type, 'friend_request', 'friend request by tag notifies the target');
  assert.equal(seen.at(-1).data.from, formatTag(alice), 'events carry the public tag, never the login');
  await service.acceptFriend(bob, formatTag(alice));
  await service.sendMessage(alice, formatTag(bob), 'hello');
  assert.deepEqual(seen.map(e => e.type), ['friend_request', 'message']);
  assert.equal(service.events.since(bob.id, 0).events.length, 2, 'cursor 0 replays the retained log');
  assert.equal(service.events.since(bob.id, service.events.head() + 5).reset, true, 'a cursor from a previous run asks for a reset');
  stop();
  await service.setFriendMeta(alice, formatTag(bob), { nickname: 'Buddy', favorite: true });
  assert.equal((await service.feed(alice)).friends.find(f => f.username === formatTag(bob))!.note, 'Buddy');
  assert.equal((await service.feed(bob)).friends.find(f => f.username === formatTag(alice))!.note, '', 'notes are personal to each viewer');
  const chatSvc = service.chat!;
  game.accounts.set('RECOVER', { password: 'gamepass1', email: '' });
  assert.ok(bob.gameAccountId, 'recover has a bound game ID');
  const acct = chatSvc.gameAccount(bob.gameAccountId!, 'Thrall');
  assert.equal(acct.id, bob.id, 'a bound game ID reaches the bridge without a link code');
  chatSvc.setActivity(bob.gameAccountId!, { level: 80, zone: 'Orgrimmar', secret: 'ignored' });
  const details = (await service.feed(alice)).friends.find(f => f.username === formatTag(bob))!.gamePresence as any;
  if (chatSvc.config.features.characterPresence) assert.equal(details.level, 80, 'friends see level and zone');
  assert.equal((await service.discover(alice, 'recover')).find(p => p.username === formatTag(bob))?.gamePresence, undefined, 'strangers never see character details');
  // Presence: friends are told when someone's visible status changes, never strangers.
  const presenceSeen: any[] = [];
  const stopPresence = service.events.subscribe(alice.id, e => presenceSeen.push(e));
  service.announcePresence(bob); // baseline
  await service.updateProfile(bob, { presence: 'dnd' });
  const change = presenceSeen.at(-1);
  assert.deepEqual([change?.type, change?.data.presence, change?.data.from], ['presence', 'dnd', formatTag(bob)], 'a friend gets a presence event with the tag');
  const stranger = service.findByUsername('oldsocial')!;
  const strangerSeen: any[] = [];
  const stopStranger = service.events.subscribe(stranger.id, e => strangerSeen.push(e));
  await service.updateProfile(bob, { presence: 'online' });
  assert.equal(strangerSeen.length, 0, 'non-friends never get presence events');
  stopPresence(); stopStranger();

  // Privacy: a login never doubles as a public handle, name, or search term.
  const carol = await service.register('carolthelogin', 'longpassword1', '');
  assert.equal(carol.account.displayName, 'Adventurer', 'new profiles get a neutral public name');
  assert.ok(!carol.account.tag.toLowerCase().startsWith('carolthelogin'), 'the default tag name is not the login');
  await assert.rejects(service.requestFriend(alice, 'carolthelogin'), /No Esteria account/, 'friend requests need a tag, not a login');
  assert.equal((await service.discover(alice, 'carolthelogin')).length, 0, 'search never matches logins');
  const carolAccount = service.findByUsername('carolthelogin')!;
  const aliceView = (await service.discover(alice, 'adventurer')).find(p => p.tag === carolAccount.tagName + '#' + carolAccount.tagNumber)!;
  assert.equal(aliceView.username, aliceView.tag, 'other players are identified by tag only');
  const renamed = await service.updateProfile(carolAccount, { tagName: 'Wanderer' });
  assert.equal(service.findByHandle(`oldname#${carolAccount.tagNumber}`)!.id, carolAccount.id, 'a renamed player still resolves by number');
  assert.equal(renamed.username, 'carolthelogin', 'a player still sees their own login');
  // Existing accounts whose names were derived from the login are neutralized once.
  const legacyLogin = structuredClone(store.accountData.accounts[0]) as any;
  Object.assign(legacyLogin, { id: 1234, username: 'legacylogin', displayName: 'legacylogin', tagName: 'legacylogin', tagNumber: 777777, gameAccount: null, gameAccountId: undefined });
  store.accountData.accounts.push(legacyLogin);
  store.accountData.privacyMigrated = false;
  await store.saveAccounts(); store.close();
  const migrated = new Store(dir); await migrated.load();
  const fixed = migrated.accountData.accounts.find(a => a.id === 1234)!;
  assert.deepEqual([fixed.displayName, fixed.tagName], ['Adventurer', 'Adventurer'], 'login-derived names are replaced');
  assert.equal(migrated.accountData.accounts.find(a => a.tagName === 'Wanderer')?.id, carolAccount.id, 'chosen names are kept');
  migrated.close();
  await store.load();
  console.log('unified account selftest passed: registration, game authority, migration, conflicts, password, revocation, outage recovery');
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await game.close(); store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
