// Social-only service for the staging realm: no CDN, own data dir, loopback only.
// Env: SOCIAL_DATA_DIR, GAME_API_URL, CHAT_BRIDGE_SECRET (same value as EsteriaChat.BridgeSecret on the realm), PORT.
import express from 'express';
import { attachSocial } from './routes.js';

const port = Number(process.env.PORT ?? 17384);
const dataDir = process.env.SOCIAL_DATA_DIR;
if (!dataDir || !process.env.CHAT_BRIDGE_SECRET) throw new Error('Set SOCIAL_DATA_DIR and CHAT_BRIDGE_SECRET.');
const app = express();
await attachSocial(app, { dataDir });
app.listen(port, '127.0.0.1', () => console.log(`stage social service on 127.0.0.1:${port}`));
