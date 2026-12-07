// Loopback lab only: no production sessions, credentials, executables or databases.
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const issuer = 'esteria-launcher-disposable-v1';
const audience = 'battleforge';
const identities = new Map([['new', 101], ['veteran', 102], ['other', 103]]);
const random = () => randomBytes(32).toString('hex');
const fixtureHtml = new URL('battleforge-sso-pilot.html', import.meta.url);

export function makeIssuer(now = Date.now) {
  const sessions = new Map();
  const codes = new Map();
  function prune() {
    for (const [token, session] of sessions) if (session.expires <= now()) sessions.delete(token);
    for (const [code, ticket] of codes) {
      if (ticket.expires <= now() || !sessions.has(ticket.session)) codes.delete(code);
    }
  }
  return {
    signIn(user, password) {
      prune();
      if (password !== 'pilot-only' || !identities.has(user) || sessions.size >= 32) return null;
      const token = random();
      sessions.set(token, { subject: identities.get(user), user, expires: now() + 30 * 60_000 });
      return token;
    },
    signOut(token) {
      sessions.delete(token);
      prune();
    },
    profile(token) {
      prune();
      return sessions.get(token)?.user;
    },
    issue(session) {
      prune();
      const profile = sessions.get(session);
      if (!profile || codes.size >= 64) return null;
      const code = random();
      codes.set(code, { session, subject: profile.subject, expires: now() + 60_000 });
      return code;
    },
    redeem(code, session, requestedAudience) {
      prune();
      const ticket = codes.get(code);
      if (!ticket || ticket.session !== session || requestedAudience !== audience) return null;
      codes.delete(code);
      return { issuer, subject: ticket.subject };
    },
  };
}

async function startWorker(exe) {
  if (!isAbsolute(exe) || !/^battleforge-sso-pilot(?:\.exe)?$/i.test(basename(exe))) {
    throw new Error('Set BF_SSO_PILOT_EXE to the absolute path of the debug pilot worker.');
  }
  // A dedicated inherited pipe is the only authority channel. No other
  // client can request that the worker mint a session.
  const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  child.stdin.on('error', () => {});
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  let failed;
  child.on('error', (error) => { failed = error; output.close(); });
  async function reply() {
    let timer;
    try {
      const item = await Promise.race([
        lines.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Pilot worker did not respond.')), 5000);
        }),
      ]);
      if (item.done) throw failed || new Error('Pilot worker stopped.');
      if (item.value.length > 4096) throw new Error('Unexpected pilot reply.');
      return JSON.parse(item.value);
    } catch (error) {
      child.kill();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const fixture = await reply();
  if (fixture.ready !== true) {
    child.kill();
    throw new Error('Unexpected pilot worker.');
  }
  let previous = Promise.resolve();
  return {
    fixture,
    request(data) {
      const next = previous.then(async () => {
        if (!child.stdin.writable) throw new Error('Pilot worker is not available.');
        child.stdin.write(JSON.stringify(data) + '\n');
        return await reply();
      });
      previous = next.catch(() => {});
      return next;
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      try { await done; } finally { clearTimeout(timer); }
    },
  };
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk.toString('utf8');
    if (body.length > 2048) throw new Error('Request too large.');
  }
  return JSON.parse(body);
}

function respond(response, status, body, extra = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
  response.end(JSON.stringify(body));
}

export async function startPilot(exe) {
  const html = await readFile(fixtureHtml);
  const worker = await startWorker(exe);
  const auth = makeIssuer();
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.headers.host !== new URL(origin).host) {
      return respond(res, 403, { error: 'wrong_origin' });
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      });
      return res.end(html);
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')) {
      return respond(res, 403, { error: 'wrong_origin' });
    }
    try {
      const session = /^bf_pilot_session=([a-f0-9]{64})$/.exec(req.headers.cookie || '')?.[1];
      const body = await readJson(req);
      if (req.url === '/login') {
        const token = auth.signIn(body.user, body.password);
        if (!token) return respond(res, 401, { error: 'wrong_fixture_login' });
        auth.signOut(session);
        const result = { user: auth.profile(token) };
        // This is a disposable proof to let a tester exercise the veteran path.
        if (result.user === 'veteran') {
          result.fixtureProof = worker.fixture.veteranProof;
          result.existingBattleforgeId = worker.fixture.veteranId;
        }
        return respond(res, 200, result, {
          'Set-Cookie': `bf_pilot_session=${token}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }
      if (req.url === '/logout') {
        auth.signOut(session);
        return respond(res, 200, { ok: true }, {
          'Set-Cookie': 'bf_pilot_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/',
        });
      }
      if (req.url === '/play') {
        const action = body.action || 'play';
        const proof = typeof body.proof === 'string' ? body.proof : '';
        if (!['play', 'create', 'link'].includes(action) || proof.length > 64) {
          return respond(res, 400, { error: 'invalid_request' });
        }
        const code = auth.issue(session);
        if (!code) return respond(res, 401, { error: 'sign_in_first' });
        // In this lab the private parent-to-worker boundary stands in for the
        // future issuer redemption endpoint. No code or session reaches the browser.
        const claim = auth.redeem(code, session, audience);
        const result = await worker.request({ ...claim, action, proof });
        return respond(res, result.error ? 409 : 200, result);
      }
      return respond(res, 404, { error: 'unknown_path' });
    } catch {
      return respond(res, 503, { error: 'pilot_request_failed' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await worker.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pilot = await startPilot(process.env.BF_SSO_PILOT_EXE || '');
  console.log(`Battleforge unified sign-in lab: ${pilot.origin}`);
  console.log('Use the disposable fixtures only. Close this terminal to discard the test accounts.');
  process.once('SIGINT', () => { void pilot.close(); });
}
