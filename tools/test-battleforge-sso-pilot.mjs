import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { makeIssuer, startPilot } from './battleforge-sso-pilot.mjs';

test('launch codes expire, are bound to their session/audience, and are single-use', () => {
  let time = 0;
  const issuer = makeIssuer(() => time);
  assert.equal(issuer.signIn('veteran', 'invalid'), null);
  const first = issuer.signIn('veteran', 'pilot-only');
  const other = issuer.signIn('other', 'pilot-only');
  const code = issuer.issue(first);
  assert.equal(issuer.redeem(code, other, 'battleforge'), null);
  assert.equal(issuer.redeem(code, first, 'esteria'), null);
  assert.deepEqual(issuer.redeem(code, first, 'battleforge'), {
    issuer: 'esteria-launcher-disposable-v1', subject: 102,
  });
  assert.equal(issuer.redeem(code, first, 'battleforge'), null);
  const expired = issuer.issue(first);
  time += 60_000;
  assert.equal(issuer.redeem(expired, first, 'battleforge'), null);
  const signedOut = issuer.issue(first);
  issuer.signOut(first);
  assert.equal(issuer.redeem(signedOut, first, 'battleforge'), null);
});

test('Launcher sign-in opens normal Battleforge sessions with stable, isolated profiles', async (ctx) => {
  assert.ok(process.env.BF_SSO_PILOT_EXE, 'set BF_SSO_PILOT_EXE to the built Rust worker');
  const lab = await startPilot(process.env.BF_SSO_PILOT_EXE);
  ctx.after(() => lab.close());
  const page = await fetch(lab.origin);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Battleforge unified sign-in/);
  assert.doesNotThrow(() => new Script(html.split('<script>')[1].split('</script>')[0]));

  const post = async (path, body, cookie, origin = lab.origin) => {
    const response = await fetch(lab.origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('Set-Cookie')?.split(';')[0] };
  };

  assert.equal((await post('/play', {})).status, 401);
  assert.equal((await post('/login', { user: 'veteran', password: 'pilot-only' }, null, 'http://other.test')).status, 403);
  const veteran = await post('/login', { user: 'veteran', password: 'pilot-only' });
  assert.equal(veteran.status, 200);
  assert.equal((await post('/play', { action: 'play' }, veteran.cookie)).data.state, 'choose_profile');
  assert.equal((await post('/play', { action: 'link', proof: '0'.repeat(64) }, veteran.cookie)).data.error, 'invalid_proof');
  const link = await post('/play', { action: 'link', proof: veteran.data.fixtureProof }, veteran.cookie);
  assert.equal(link.status, 200, JSON.stringify(link));
  assert.equal(link.data.state, 'authenticated');
  assert.equal(link.data.battleforgeId, veteran.data.existingBattleforgeId);
  assert.equal(link.data.wins, 1);
  assert.equal(link.data.matches, 1);
  assert.equal(link.data.veteranReward, true);
  assert.equal((await post('/play', { action: 'create' }, veteran.cookie)).data.error, 'profile_already_linked');

  const other = await post('/login', { user: 'other', password: 'pilot-only' });
  assert.equal((await post('/play', { subject: 102 }, other.cookie)).data.state, 'choose_profile');
  assert.equal((await post('/play', { action: 'link', proof: veteran.data.fixtureProof }, other.cookie)).data.error, 'profile_linked_elsewhere');

  const newcomer = await post('/login', { user: 'new', password: 'pilot-only' });
  const fresh = await post('/play', { action: 'create' }, newcomer.cookie);
  assert.equal(fresh.status, 200, JSON.stringify(fresh));
  assert.notEqual(fresh.data.battleforgeId, link.data.battleforgeId);
  assert.equal(fresh.data.wins, 0);
  assert.equal(fresh.data.veteranReward, false);
  assert.equal((await post('/logout', {}, newcomer.cookie)).status, 200);
  assert.equal((await post('/play', {}, newcomer.cookie)).status, 401);
  const returning = await post('/login', { user: 'new', password: 'pilot-only' });
  assert.deepEqual((await post('/play', {}, returning.cookie)).data, fresh.data);
});
