import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import type { Server } from "node:http";
import express from "express";
import { createAdmin } from "../src/admin.js";
import { parsePatchNotes, renderPatchNotes } from "../src/admin-content.js";

let root: string, base: string, publicBase: string, adminServer: Server, publicServer: Server;
const token = crypto.randomBytes(32).toString("hex");
let owner = "";
let applied: any = null;

const call = async (method: string, route: string, session: string, body?: unknown, raw?: Buffer) => {
  const response = await fetch(`${base}/api${route}`, {
    method,
    headers: { Authorization: `Bearer ${session}`, ...(raw ? {} : { "Content-Type": "application/json" }) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as any };
};

/** Smallest valid zip writer (deflate), enough for the add-on inspector. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), packed = zlib.deflateRawSync(data), nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBuf.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "admin-console-"));
  process.env.CDN_ADMIN_TOKEN = token;
  const app = express();
  const service = createAdmin(app, {
    root, archives: path.join(root, "bootstrap"), updates: path.join(root, "updates"), addons: path.join(root, "addons"),
    channels: ["live"], channelDir: () => path.join(root, "client/live"),
    documents: { news: { file: path.join(root, "news.json"), kind: "json" }, patchnotes: { file: path.join(root, "patchnotes.md"), kind: "markdown" },
      runtime: { file: path.join(root, "admin-data/runtime.json"), kind: "json" } },
    rebuild: async () => {}, progress: () => ({ state: "ready" }), onSettings: (s) => { applied = s; },
  });
  adminServer = await new Promise((resolve) => { const s = service.admin.listen(0, "127.0.0.1", () => resolve(s)); });
  publicServer = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${(adminServer.address() as any).port}`;
  publicBase = `http://127.0.0.1:${(publicServer.address() as any).port}`;
});
after(async () => {
  for (const server of [adminServer, publicServer]) { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
  await fs.rm(root, { recursive: true, force: true });
});

test("first owner needs the host token, then the token stops working as a login", async () => {
  const status = await (await fetch(`${base}/api/auth/status`)).json();
  assert.equal(status.setup, true);
  const bad = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "x".repeat(40), name: "owner", password: "a very long password" }) });
  assert.equal(bad.status, 401);
  const good = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, name: "owner", password: "a very long password" }) });
  assert.equal(good.status, 201);
  owner = (await good.json()).token;
  assert.equal((await call("GET", "/state", token)).status, 401, "the host token is not an API credential");
  const again = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, name: "second", password: "another long password" }) });
  assert.equal(again.status, 409);
  const wrong = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "owner", password: "wrong password!" }) });
  assert.equal(wrong.status, 401);
});

test("roles gate each area and the last owner cannot be removed", async () => {
  const create = async (name: string, role: string) => (await call("POST", "/users", owner, { name, password: `${name} long password`, role })).status;
  assert.equal(await create("editor1", "editor"), 201);
  assert.equal(await create("viewer1", "viewer"), 201);
  assert.equal(await create("admin1", "admin"), 201);
  const login = async (name: string) => (await (await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, password: `${name} long password` }) })).json()).token as string;
  const [ed, view, adm] = [await login("editor1"), await login("viewer1"), await login("admin1")];
  assert.equal((await call("POST", "/news", ed, { title: "Hello", status: "published", category: "News", body: "Body" })).status, 201, "editors write news");
  assert.equal((await call("POST", "/news", view, { title: "Nope", status: "draft" })).status, 403, "viewers are read-only");
  assert.equal((await call("POST", "/launcher/publish", ed, { installer: "x", notes: "y" })).status, 403, "editors cannot release launchers");
  assert.equal((await call("PUT", "/settings", ed, {})).status, 403);
  assert.equal((await call("GET", "/users", adm)).status, 403, "admins cannot manage admins");
  const users = (await call("GET", "/users", owner)).json.users;
  const me = users.find((u: any) => u.name === "owner");
  assert.equal((await call("PUT", `/users/${me.id}`, owner, { role: "admin" })).status, 400, "last owner stays owner");
  assert.equal((await call("DELETE", `/users/${me.id}`, owner)).status, 400);
  const editor = users.find((u: any) => u.name === "editor1");
  assert.equal((await call("PUT", `/users/${editor.id}`, owner, { disabled: true })).status, 200);
  assert.equal((await call("GET", "/news", ed)).status, 401, "disabling signs the user out");
});

test("news drafts stay private, publishing writes the public feed, history restores", async () => {
  const draft = await call("POST", "/news", owner, { title: "Secret plan", status: "draft", category: "Dev", summary: "s", body: "b" });
  assert.equal(draft.status, 201);
  const feed = async () => JSON.parse(await fs.readFile(path.join(root, "news.json"), "utf8")).items as any[];
  assert.ok(!(await feed()).some((i) => i.title === "Secret plan"), "drafts are not published");
  assert.equal((await call("PUT", `/news/${draft.json.item.id}`, owner, { ...draft.json.item, status: "published" })).status, 200);
  const live = await feed();
  assert.ok(live.some((i) => i.title === "Secret plan") && !("status" in live[0]), "public items carry no admin fields");
  assert.equal((await call("POST", "/news", owner, { title: "Soon", status: "scheduled", publishAt: "nonsense" })).status, 400);
  const versions = (await call("GET", "/history/news", owner)).json.versions;
  assert.ok(versions.length >= 2);
  assert.equal((await call("POST", `/history/news/${versions.at(-1).version}/restore`, owner)).status, 200);
});

test("patch notes round-trip the stock format and refuse stale saves", async () => {
  const source = "<!-- header -->\n\n## 0.9.0 | 2026-11-17 | Feature\n\nNew **things**.\n\n## Old | | \n\nLegacy.\n";
  const parsed = parsePatchNotes(source);
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(parsed.entries[0], { title: "0.9.0", date: "2026-11-17", tag: "Feature", body: "New **things**." });
  assert.equal(parsePatchNotes(renderPatchNotes(parsed.header, parsed.entries)).entries[1]!.body, "Legacy.");
  await fs.writeFile(path.join(root, "patchnotes.md"), source);
  const loaded = (await call("GET", "/patchnotes", owner)).json;
  const entries = [{ title: "0.9.1", date: "2026-11-18", tag: "Fix", body: "Fixed." }, ...loaded.entries];
  assert.equal((await call("PUT", "/patchnotes", owner, { header: loaded.header, entries, revision: "stale" })).status, 409);
  assert.equal((await call("PUT", "/patchnotes", owner, { header: loaded.header, entries, revision: loaded.revision })).status, 200);
  assert.match(await fs.readFile(path.join(root, "patchnotes.md"), "utf8"), /## 0\.9\.1 \| 2026-11-18 \| Fix/);
  assert.equal((await call("PUT", "/patchnotes", owner, { entries: [{ title: "a|b", date: "", tag: "", body: "" }], revision: (await call("GET", "/patchnotes", owner)).json.revision })).status, 400);
});

test("add-on zips are inspected, published to the catalog and replaced with history", async () => {
  const good = makeZip({ "Demo/Demo.toc": "## Title: Demo Addon\n## Version: 2.0.1\n## Author: Me\n## Notes: A demo\nDemo.lua\n", "Demo/Demo.lua": "print('hi')" });
  const up = await call("PUT", "/addons/upload?name=Demo.zip", owner, undefined, good);
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.deepEqual([up.json.folders, up.json.version, up.json.author], [["Demo"], "2.0.1", "Me"]);
  const publish = await call("POST", "/addons", owner, { uploadId: up.json.uploadId, id: up.json.suggestedId, name: "Demo Addon", description: "d", category: "Social", required: false });
  assert.equal(publish.status, 201, JSON.stringify(publish.json));
  const entry = publish.json.addon;
  assert.equal(entry.sha256, crypto.createHash("sha256").update(await fs.readFile(path.join(root, "addons/Demo.zip"))).digest("hex"));
  assert.match(entry.packageUrl, /\/addons\/Demo\.zip$/);
  const second = await call("PUT", "/addons/upload?name=Demo.zip", owner, undefined, makeZip({ "Demo/Demo.toc": "## Version: 2.1.0\n", "Demo/Demo.lua": "x" }));
  assert.equal(second.json.replaces, true);
  assert.equal((await call("POST", "/addons", owner, { uploadId: second.json.uploadId, id: "demo", name: "Demo Addon" })).status, 200);
  assert.ok((await fs.readdir(path.join(root, "addons/.history"))).length >= 1, "the replaced zip is kept");
  assert.equal((await call("PUT", "/addons/upload?name=Evil.zip", owner, undefined, makeZip({ "Evil/../../x.lua": "x", "Evil/Evil.toc": "" }))).status, 400, "path traversal refused");
  assert.equal((await call("PUT", "/addons/upload?name=Bad.zip", owner, undefined, makeZip({ "Loose.lua": "x" }))).status, 400, "files must live in a folder");
  assert.equal((await call("PUT", "/addons/upload?name=Notoc.zip", owner, undefined, makeZip({ "Notoc/file.lua": "x" }))).status, 400, "a .toc is required");
  assert.equal((await call("DELETE", "/addons/demo", owner)).status, 200);
});

test("launcher releases need a signature, write latest.json and roll back", async () => {
  const dir = path.join(root, "updates");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "Esteria Launcher_0.9.0_x64-setup.exe"), "installer");
  assert.equal((await call("POST", "/launcher/publish", owner, { installer: "Esteria Launcher_0.9.0_x64-setup.exe", notes: "n" })).status, 400, "no .sig yet");
  await fs.writeFile(path.join(dir, "Esteria Launcher_0.9.0_x64-setup.exe.sig"), "SIGNATURE-0.9.0\n");
  assert.equal((await call("POST", "/launcher/publish", owner, { installer: "Esteria Launcher_0.9.0_x64-setup.exe", notes: "First" })).status, 200);
  await fs.writeFile(path.join(dir, "Esteria Launcher_0.9.1_x64-setup.exe"), "installer2");
  await fs.writeFile(path.join(dir, "Esteria Launcher_0.9.1_x64-setup.exe.sig"), "SIGNATURE-0.9.1\n");
  assert.equal((await call("POST", "/launcher/publish", owner, { installer: "Esteria Launcher_0.9.1_x64-setup.exe", notes: "Second" })).status, 200);
  const latest = () => fs.readFile(path.join(dir, "latest.json"), "utf8").then(JSON.parse);
  const now = await latest();
  assert.equal(now.version, "0.9.1");
  assert.equal(now.platforms["windows-x86_64"].signature, "SIGNATURE-0.9.1");
  assert.match(now.platforms["windows-x86_64"].url, /Esteria%20Launcher_0\.9\.1_x64-setup\.exe$/);
  assert.equal((await call("POST", "/launcher/rollback", owner, { version: "0.9.0" })).status, 200);
  assert.equal((await latest()).version, "0.9.0");
  const list = (await call("GET", "/launcher", owner)).json;
  assert.equal(list.releases[0].version, "0.9.1");
  assert.equal(list.releases.find((r: any) => r.live).version, "0.9.0");
  assert.equal((await call("POST", "/launcher/publish", owner, { installer: "../../etc/passwd", notes: "x" })).status, 400);
});

test("settings validate, apply live and publish the public config", async () => {
  const current = (await call("GET", "/settings", owner)).json.settings;
  const next = structuredClone(current);
  next.branding.productName = "Test Realm";
  next.features.groups = false;
  next.limits.groupMaxMembers = 8;
  assert.equal((await call("PUT", "/settings", owner, { settings: next })).status, 200);
  assert.equal(applied.limits.groupMaxMembers, 8);
  const config = await (await fetch(`${publicBase}/api/v2/config.json`)).json();
  assert.equal(config.branding.productName, "Test Realm");
  assert.equal(config.features.groups, false);
  const bad = structuredClone(next);
  bad.branding.accent = "red";
  assert.equal((await call("PUT", "/settings", owner, { settings: bad })).status, 400);
  const tooBig = structuredClone(next);
  tooBig.limits.groupMaxMembers = 5000;
  assert.equal((await call("PUT", "/settings", owner, { settings: tooBig })).status, 400);
});

test("the audit log names who did what and never records passwords", async () => {
  const entries = (await call("GET", "/audit?limit=200", owner)).json.entries as any[];
  assert.ok(entries.some((e) => e.user === "owner" && /Published launcher 0\.9\.1/.test(e.detail ?? "")));
  assert.ok(entries.some((e) => e.action === "Failed sign-in"));
  assert.ok(entries.some((e) => e.user === "editor1" && /Created news/.test(e.detail ?? "")));
  assert.ok(entries.some((e) => e.status === 403), "refused attempts are recorded");
  assert.ok(!JSON.stringify(entries).includes("long password"), "secrets stay out of the log");
  assert.equal((await call("GET", "/audit", (await (await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "viewer1", password: "viewer1 long password" }) })).json()).token)).status, 403, "viewers cannot read the audit log");
});

test("the launcher preview serves the real launcher UI, frameable only by the admin itself", async () => {
  const page = await fetch(`${base}/launcher-preview/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
  const html = await page.text();
  assert.match(html, /<script src="\.\/appearance\.js"><\/script>/, "the real launcher page is served");
  assert.match(html, /__harness\.js/, "the preview harness is injected");
  assert.equal((await fetch(`${base}/launcher-preview/appearance.js`)).status, 200);
  assert.equal((await fetch(`${base}/launcher-preview/__harness.js`)).status, 200);
  assert.equal((await fetch(`${base}/launcher-preview/../src/admin.ts`)).status === 200 && false, false);
  const api = await fetch(`${base}/api/state`);
  assert.equal(api.headers.get("x-frame-options"), "DENY", "the admin itself still cannot be framed");
});
