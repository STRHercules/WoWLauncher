// Isolated HTTP fixture for self-tests; never points at a running realm.
import express from 'express';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

export const startGameFixture = () => {
  const accounts = new Map<string, { password: string; email: string }>();
  const tokens = new Map<string, string>();
  const clientAddresses: string[] = [];
  const app = express();
  let unavailable = false;
  app.use(express.json());
  app.post('/launcher/v1/:route', (req, res) => {
    clientAddresses.push(req.get('X-Launcher-Client-IP') || '');
    if (unavailable) { res.status(503).json({ message: 'Game account service unavailable.' }); return; }
    const name = String(req.body.username || '').toUpperCase();
    const password = String(req.body.password || '');
    const route = req.params.route;
    if (route === 'register') {
      if (accounts.has(name)) { res.status(409).json({ message: 'Account name is taken.' }); return; }
      accounts.set(name, { password, email: req.body.email });
      res.status(201).json({ ok: true }); return;
    }
    if (route === 'login') {
      if (!accounts.has(name) || accounts.get(name)?.password !== password) {
        res.status(401).json({ error: 'bad_credentials', message: 'Wrong game account name or password.' }); return;
      }
      const token = randomUUID(); tokens.set(token, name);
      res.json({ token, username: name, accountId: [...accounts.keys()].indexOf(name) + 1 }); return;
    }
    const token = (req.get('authorization') || '').slice(7);
    const account = accounts.get(tokens.get(token) || '');
    if (!account) { res.status(401).json({ message: 'Session expired.' }); return; }
    if (route === 'password') {
      if (req.body.current !== account.password) { res.status(401).json({ message: 'Wrong password.' }); return; }
      if (!/^[\x20-\x7e]{6,16}$/.test(req.body.new)) { res.status(400).json({ message: 'Invalid password.' }); return; }
      account.password = req.body.new;
    }
    if (route === 'logout') tokens.delete(token);
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  const ready = new Promise<void>(resolve => server.once('listening', resolve));
  return { accounts, tokens, clientAddresses, ready,
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    offline: (value: boolean) => { unavailable = value; },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
};
