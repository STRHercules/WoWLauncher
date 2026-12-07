// Isolated UI fixture; never reads or writes a live CDN root.
import express from "express";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAdmin } from "../src/admin.js";
const root = await fs.mkdtemp(
  path.join(os.tmpdir(), "launcher-admin-preview-"),
);
process.env.CDN_ADMIN_TOKEN = "local-ui-fixture-token-not-a-production-secret";
const app = express();
const administration = createAdmin(app, {
  root,
  archives: path.join(root, "bootstrap"),
  updates: path.join(root, "launcher-updates"),
  addons: path.join(root, "addons"),
  channels: ["live", "ptr"],
  channelDir: (channel) => path.join(root, "client", channel),
  documents: {
    news: { file: path.join(root, "news.json"), kind: "json" },
    patchnotes: { file: path.join(root, "patchnotes.md"), kind: "markdown" },
    updater: {
      file: path.join(root, "launcher-updates/latest.json"),
      kind: "json",
    },
    runtime: { file: path.join(root, "admin-data/runtime.json"), kind: "json" },
  },
  rebuild: async () => {},
  progress: () => ({ state: "ready" }),
});
for (const name of [
  "Esteria-client.7z.001",
  "Esteria-client.7z.002",
  "Esteria-client.7z.003",
  "Optional-artwork.zip",
]) {
  await fs.writeFile(
    path.join(root, "bootstrap/prepared", name),
    `UI fixture: ${name}`,
  );
}
await fs.writeFile(
  path.join(root, "news.json"),
  JSON.stringify(
    {
      items: [
        {
          id: "release",
          title: "A faster start in Esteria",
          date: "2026-11-17",
          body: "The launcher now downloads the initial client in parallel, then keeps it current with verified updates.",
        },
      ],
    },
    null,
    2,
  ),
);
await fs.writeFile(
  path.join(root, "patchnotes.md"),
  "## Launcher update | 2026-11-17 | Feature\n\nInitial archive downloads and CDN administration.",
);
const adminServer = administration.admin.listen(0, "127.0.0.1", () =>
  console.log(
    `ADMIN_PREVIEW=http://127.0.0.1:${(adminServer.address() as any).port}`,
  ),
);
const publicServer = app.listen(0, "127.0.0.1");
async function stop() {
  for (const server of [adminServer, publicServer]) {
    server.closeAllConnections();
    server.close();
  }
  await fs.rm(root, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
