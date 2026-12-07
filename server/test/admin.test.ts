import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import {
  archiveGroups,
  confined,
  createAdmin,
  safeRelative,
} from "../src/admin.js";
import { validateRuntime } from "../src/runtime-settings.js";

let root: string,
  base: string,
  publicBase: string,
  adminServer: Server,
  publicServer: Server;
const token = crypto.randomBytes(32).toString("hex");
// Sign in as an owner during setup; the host token only bootstraps the first owner.
let session = "";
const headers: Record<string, string> = {
  Authorization: "",
  "Content-Type": "application/json",
};
let service: ReturnType<typeof createAdmin>;
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "launcher-admin-"));
  process.env.CDN_ADMIN_TOKEN = token;
  const app = express();
  service = createAdmin(app, {
    root,
    archives: path.join(root, "bootstrap"),
    updates: path.join(root, "updates"),
    addons: path.join(root, "addons"),
    channels: ["live"],
    channelDir: () => path.join(root, "client/live"),
    documents: {
      news: { file: path.join(root, "news.json"), kind: "json" },
      runtime: {
        file: path.join(root, "admin-data/runtime.json"),
        kind: "json",
      },
    },
    rebuild: async () => {},
    progress: () => ({ state: "ready" }),
  });
  adminServer = await new Promise((resolve) => {
    const server = service.admin.listen(0, "127.0.0.1", () => resolve(server));
  });
  publicServer = await new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
  base = `http://127.0.0.1:${(adminServer.address() as any).port}`;
  publicBase = `http://127.0.0.1:${(publicServer.address() as any).port}`;
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, name: "owner", password: "correct horse battery" }),
  });
  session = (await setup.json()).token;
  headers.Authorization = `Bearer ${session}`;
});
after(async () => {
  for (const server of [adminServer, publicServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await fs.rm(root, { recursive: true, force: true });
});
test("groups independent archives, numeric 7z / ZIP volumes and PKWARE split ZIP", () => {
  assert.deepEqual(
    archiveGroups(["client.7z.002", "client.7z.001", "extras.zip"]).map(
      (g) => g.entry,
    ),
    ["client.7z.001", "extras.zip"],
  );
  assert.equal(
    archiveGroups(["client.zip.001", "client.zip.002"])[0]!.names.length,
    2,
  );
  assert.equal(
    archiveGroups(["client.z01", "client.z02", "client.zip"])[0]!.entry,
    "client.zip",
  );
  for (const files of [
    ["client.7z.002"],
    ["client.7z.001", "client.7z.003"],
    ["client.z01"],
    ["client.z02", "client.zip"],
    ["client.7z", "client.7z.001"],
    ["bad.exe"],
  ])
    assert.throws(() => archiveGroups(files));
});
test("rejects traversal, hidden names, streams, links and unapproved service settings", async () => {
  for (const name of [
    "../secret",
    "/secret",
    "a\\secret",
    "C:secret",
    ".env",
    "a/../secret",
    "a./b",
  ])
    assert.throws(() => safeRelative(name));
  const link = path.join(root, "bootstrap/prepared/linked");
  await fs.symlink(
    path.join(root, "admin-data"),
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    confined(path.join(root, "bootstrap/prepared"), "linked/secret", true),
  );
  assert.throws(() => validateRuntime({ SOURCE_DIR: "social" }));
  assert.throws(() => validateRuntime({ PORT: "999999" }));
});
test("requires admin authentication and refuses cross-origin writes", async () => {
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers })).status, 200);
  assert.equal(
    (
      await fetch(`${base}/api/bootstrap/live`, {
        method: "DELETE",
        headers: { ...headers, Origin: "https://evil.invalid" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${publicBase}/api/state`, { headers })).status,
    404,
  );
});
test("uploads atomically, refuses overwrite and never exposes prepared files", async () => {
  const put = (payload: string, replace = false) =>
    fetch(`${base}/api/assets/archives?path=client.7z&replace=${replace}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session}`,
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    });
  assert.equal((await put("fixture archive")).status, 200);
  assert.equal((await put("changed")).status, 409);
  assert.equal(
    await fs.readFile(path.join(root, "bootstrap/prepared/client.7z"), "utf8"),
    "fixture archive",
  );
  assert.equal(
    (await fetch(`${publicBase}/bootstrap/prepared/client.7z`)).status,
    404,
  );
});
test("publishes hash-addressed immutable downloads with range requests and atomic channel switch", async () => {
  assert.equal(await service.getBootstrap("live"), null);
  const response = await fetch(`${base}/api/bootstrap/live`, {
    method: "POST",
    headers,
    body: JSON.stringify({ files: ["client.7z"], parallelDownloads: 4 }),
  });
  assert.equal(response.status, 202);
  let config = await service.getBootstrap("live");
  for (let attempt = 0; !config && attempt < 100; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    config = await service.getBootstrap("live");
  }
  assert.ok(config);
  const part = config.archives[0]!.parts[0]!;
  assert.equal(
    part.sha256,
    crypto.createHash("sha256").update("fixture archive").digest("hex"),
  );
  const download = await fetch(publicBase + part.url, {
    headers: { Range: "bytes=0-6" },
  });
  assert.equal(download.status, 206);
  assert.equal(await download.text(), "fixture");
  await fs.writeFile(
    path.join(root, "bootstrap/prepared/client.7z"),
    "modified by admin",
  );
  assert.equal(
    await (await fetch(publicBase + part.url)).text(),
    "fixture archive",
  );
  assert.equal(
    (
      await fetch(`${base}/api/bootstrap/live`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          files: ["missing.7z.002"],
          parallelDownloads: 4,
        }),
      })
    ).status,
    400,
  );
  assert.deepEqual(await service.getBootstrap("live"), config);
  assert.equal(
    (await fetch(`${base}/api/bootstrap/live`, { method: "DELETE", headers }))
      .status,
    200,
  );
  assert.equal(await service.getBootstrap("live"), null);
  assert.equal((await fetch(publicBase + part.url)).status, 200);
});
test("content saves validate JSON, keep backups and detect stale edits", async () => {
  const original = (await (
    await fetch(`${base}/api/documents/news`, { headers })
  ).json()) as any;
  const put = (text: string, revision: string) =>
    fetch(`${base}/api/documents/news`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ text, revision }),
    });
  assert.equal((await put("{broken", original.revision)).status, 400);
  assert.equal((await put('{"items":[]}', original.revision)).status, 200);
  assert.equal((await put('{"items":[1]}', original.revision)).status, 409);
  const updated = (await (
    await fetch(`${base}/api/documents/news`, { headers })
  ).json()) as any;
  assert.equal(
    (await put('{"items":[{"title":"News"}]}', updated.revision)).status,
    200,
  );
  assert.equal(
    (await fs.readdir(path.join(root, "admin-data/backups"))).length,
    1,
  );
});
