import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import express from "express";
import { AdminAuth, roles, type Capability } from "./admin-auth.js";
import { inspectAddonZip } from "./zip-info.js";

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;

export interface Settings {
  publicBaseUrl: string;
  branding: {
    productName: string;
    tagline: string;
    accent: string;
    background: string;
    panel: string;
    text: string;
    logoUrl: string;
    wordmarkUrl: string;
    websiteUrl: string;
    discordUrl: string;
    supportUrl: string;
  };
  announcement: { enabled: boolean; level: "info" | "warning" | "critical"; text: string };
  features: {
    direct: boolean;
    friends: boolean;
    groups: boolean;
    attachments: boolean;
    characterPresence: boolean;
  };
  limits: {
    maxLinks: number;
    groupMaxMembers: number;
    messageRetentionDays: number;
    attachmentRetentionHours: number;
    maxUploadMB: number;
    communityMaxMembers: number;
    communityMaxChannels: number;
    communityMaxOwned: number;
    communityMaxJoined: number;
  };
}

export const defaultSettings = (): Settings => ({
  publicBaseUrl: "",
  branding: {
    productName: "Esteria",
    tagline: "",
    accent: "#b88a44",
    background: "#14171c",
    panel: "#1a1e24",
    text: "#eef1f5",
    logoUrl: "",
    wordmarkUrl: "",
    websiteUrl: "",
    discordUrl: "",
    supportUrl: "",
  },
  announcement: { enabled: false, level: "info", text: "" },
  features: { direct: true, friends: true, groups: true, attachments: true, characterPresence: true },
  limits: { maxLinks: 1, groupMaxMembers: 20, messageRetentionDays: 365, attachmentRetentionHours: 168, maxUploadMB: 10, communityMaxMembers: 200, communityMaxChannels: 20, communityMaxOwned: 3, communityMaxJoined: 10 },
});

export interface ContentContext {
  admin: express.Express;
  publicApp: express.Express;
  auth: AdminAuth;
  control: string;
  need: (capability: Capability) => express.RequestHandler;
  wrap: (fn: Handler) => express.RequestHandler;
  files: { news: string; patchnotes: string; addonsDir: string; updatesDir: string };
  onSettings: (settings: Settings) => void;
}

const text = (value: unknown, max: number, label: string, required = false) => {
  const clean = typeof value === "string" ? value.trim() : "";
  if (required && !clean) throw new Error(`${label} is required.`);
  if (clean.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return clean;
};
const link = (value: unknown, label: string) => {
  const clean = text(value, 500, label);
  if (clean && !/^(https?:\/\/[^\s]+|\/[^\s]*)$/.test(clean)) throw new Error(`${label} must be an http(s) address or a /path.`);
  return clean;
};
const color = (value: unknown, label: string) => {
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`${label} must be a #rrggbb color.`);
  return value.toLowerCase();
};
const integer = (value: unknown, min: number, max: number, label: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  return n;
};
const sha = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

async function atomicWrite(file: string, content: string) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, content);
    await fsp.rename(temp, file);
  } finally {
    await fsp.rm(temp, { force: true });
  }
}
async function readOptional(file: string) {
  try {
    return await fsp.readFile(file, "utf8");
  } catch (error: any) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

export interface PatchEntry { title: string; date: string; tag: string; body: string }

export function parsePatchNotes(source: string): { header: string; entries: PatchEntry[] } {
  const parts = source.replace(/\r\n/g, "\n").split(/^(?=## )/m);
  const header = parts[0]!.startsWith("## ") ? "" : parts.shift()!.trimEnd();
  const entries = parts.map((part) => {
    const [heading = "", ...rest] = part.split("\n");
    const [title = "", date = "", tag = ""] = heading.slice(3).split("|").map((s) => s.trim());
    return { title, date, tag, body: rest.join("\n").trim() };
  });
  return { header, entries };
}
export function renderPatchNotes(header: string, entries: PatchEntry[]): string {
  const sections = entries.map((e) => {
    const fields = [e.title, e.date, e.tag];
    while (fields.length > 1 && !fields[fields.length - 1]) fields.pop();
    return `## ${fields.join(" | ")}\n\n${e.body.trim()}`.trimEnd();
  });
  return `${[header.trim(), ...sections].filter(Boolean).join("\n\n")}\n`;
}

export function registerContentRoutes(ctx: ContentContext) {
  const { admin, auth, control, need, wrap, files } = ctx;
  const note = (res: express.Response, detail: string) => {
    res.locals.audit = detail;
  };

  // ---- version history for every managed document ------------------------
  const historyDir = (kind: string) => path.join(control, "history", kind);
  async function snapshot(kind: string, content: string) {
    if (!content) return;
    const dir = historyDir(kind);
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fsp.writeFile(path.join(dir, `${stamp}.txt`), content, { mode: 0o600 });
    const names = (await fsp.readdir(dir)).sort();
    for (const stale of names.slice(0, Math.max(0, names.length - 100))) await fsp.rm(path.join(dir, stale), { force: true });
  }
  const kinds: Record<string, { cap: Capability; read: () => Promise<string>; write: (content: string) => Promise<void> }> = {};

  // ---- settings -----------------------------------------------------------
  const settingsFile = path.join(control, "settings.json");
  let settings = defaultSettings();
  try {
    const stored = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings = { ...defaultSettings(), ...stored, branding: { ...defaultSettings().branding, ...stored.branding },
      announcement: { ...defaultSettings().announcement, ...stored.announcement }, features: { ...defaultSettings().features, ...stored.features },
      limits: { ...defaultSettings().limits, ...stored.limits } };
  } catch (error: any) {
    if (error.code !== "ENOENT") console.warn("Ignoring unreadable admin settings:", error.message);
  }
  function validateSettings(input: any): Settings {
    if (!input || typeof input !== "object") throw new Error("Settings are required.");
    const b = input.branding ?? {};
    const a = input.announcement ?? {};
    const f = input.features ?? {};
    const l = input.limits ?? {};
    const base = text(input.publicBaseUrl, 300, "Public address");
    if (base && !/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(base)) throw new Error("Public address must look like http://host:7384");
    if (!["info", "warning", "critical"].includes(a.level)) throw new Error("Choose an announcement level.");
    const flag = (value: unknown) => value === true;
    return {
      publicBaseUrl: base.replace(/\/$/, ""),
      branding: {
        productName: text(b.productName, 40, "Product name", true),
        tagline: text(b.tagline, 120, "Tagline"),
        accent: color(b.accent, "Accent color"),
        background: color(b.background, "Background color"),
        panel: color(b.panel, "Panel color"),
        text: color(b.text, "Text color"),
        logoUrl: link(b.logoUrl, "Logo address"),
        wordmarkUrl: link(b.wordmarkUrl, "Wordmark address"),
        websiteUrl: link(b.websiteUrl, "Website"),
        discordUrl: link(b.discordUrl, "Discord"),
        supportUrl: link(b.supportUrl, "Support"),
      },
      announcement: { enabled: flag(a.enabled), level: a.level, text: text(a.text, 300, "Announcement") },
      features: { direct: flag(f.direct), friends: flag(f.friends), groups: flag(f.groups), attachments: flag(f.attachments), characterPresence: flag(f.characterPresence) },
      limits: {
        maxLinks: integer(l.maxLinks, 1, 8, "Linked accounts"),
        groupMaxMembers: integer(l.groupMaxMembers, 2, 200, "Group size"),
        messageRetentionDays: integer(l.messageRetentionDays, 1, 3650, "Message retention"),
        attachmentRetentionHours: integer(l.attachmentRetentionHours, 1, 8760, "Attachment retention"),
        maxUploadMB: integer(l.maxUploadMB, 1, 64, "Upload size"),
        communityMaxMembers: integer(l.communityMaxMembers ?? defaultSettings().limits.communityMaxMembers, 2, 5000, "Community size"),
        communityMaxChannels: integer(l.communityMaxChannels ?? defaultSettings().limits.communityMaxChannels, 1, 100, "Channels per community"),
        communityMaxOwned: integer(l.communityMaxOwned ?? defaultSettings().limits.communityMaxOwned, 1, 50, "Communities per owner"),
        communityMaxJoined: integer(l.communityMaxJoined ?? defaultSettings().limits.communityMaxJoined, 1, 100, "Communities per player"),
      },
    };
  }
  ctx.onSettings(settings);
  admin.get("/api/settings", wrap(async (_req, res) => res.json({ settings, defaults: defaultSettings() })));
  admin.put("/api/settings", need("settings.write"), wrap(async (req, res) => {
    const next = validateSettings(req.body?.settings);
    await snapshot("settings", JSON.stringify(settings, null, 2));
    await atomicWrite(settingsFile, JSON.stringify(next, null, 2));
    settings = next;
    ctx.onSettings(settings);
    note(res, "Updated launcher settings");
    res.json({ saved: true, settings });
  }));
  kinds.settings = { cap: "settings.write", read: async () => JSON.stringify(settings, null, 2),
    write: async (content) => { const next = validateSettings(JSON.parse(content)); await atomicWrite(settingsFile, JSON.stringify(next, null, 2)); settings = next; ctx.onSettings(settings); } };
  // The launcher reads this on start to pick up branding, links and announcements without a rebuild.
  ctx.publicApp.get("/api/v2/config.json", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Access-Control-Allow-Origin", "*"); // read-only and public, like the rest of the launcher's CDN reads
    res.json({ schemaVersion: 1, branding: settings.branding, announcement: settings.announcement, features: settings.features });
  });
  const baseUrl = async () => {
    if (settings.publicBaseUrl) return settings.publicBaseUrl;
    try {
      const url = JSON.parse(await readOptional(path.join(files.updatesDir, "latest.json")))?.platforms?.["windows-x86_64"]?.url as string;
      if (url) return new URL(url).origin;
    } catch {}
    return "http://127.0.0.1:7384";
  };

  // ---- news ---------------------------------------------------------------
  interface NewsItem {
    id: string; title: string; category: string; summary: string; body: string; imageUrl?: string; url?: string;
    publishedAt: string; status: "draft" | "published" | "scheduled"; publishAt?: string; pinned?: boolean;
  }
  const newsSource = path.join(control, "content", "news.json");
  async function loadNews(): Promise<NewsItem[]> {
    const stored = await readOptional(newsSource);
    if (stored) return JSON.parse(stored).items;
    // First use: adopt what is already published.
    let items: NewsItem[] = [];
    try {
      const live = JSON.parse(await readOptional(files.news) || "{}");
      items = (Array.isArray(live) ? live : live.items ?? []).map((i: any) => ({ ...i, status: "published" }));
    } catch {}
    await atomicWrite(newsSource, JSON.stringify({ items }, null, 2));
    return items;
  }
  async function publishNews(items: NewsItem[]) {
    const now = Date.now();
    let changed = false;
    for (const item of items)
      if (item.status === "scheduled" && item.publishAt && Date.parse(item.publishAt) <= now) {
        item.status = "published"; item.publishedAt = item.publishAt; changed = true;
      }
    const live = items.filter((i) => i.status === "published")
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .map(({ status: _s, publishAt: _p, pinned: _n, ...rest }) => rest);
    await atomicWrite(files.news, JSON.stringify({ schemaVersion: 1, items: live }, null, 2));
    return changed;
  }
  async function saveNews(items: NewsItem[]) {
    await snapshot("news", await readOptional(newsSource));
    await publishNews(items);
    await atomicWrite(newsSource, JSON.stringify({ items }, null, 2));
  }
  function cleanNews(body: any, id?: string): NewsItem {
    const status = body.status;
    if (!["draft", "published", "scheduled"].includes(status)) throw new Error("Choose draft, published or scheduled.");
    const title = text(body.title, 200, "Title", true);
    let publishAt: string | undefined;
    if (status === "scheduled") {
      const when = Date.parse(body.publishAt);
      if (!Number.isFinite(when)) throw new Error("Choose when the story should publish.");
      publishAt = new Date(when).toISOString();
    }
    const publishedAt = Number.isFinite(Date.parse(body.publishedAt)) ? new Date(body.publishedAt).toISOString() : new Date().toISOString();
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "story";
    return {
      id: id ?? `${slug}-${publishedAt.slice(0, 10).replace(/-/g, "")}`,
      title, category: text(body.category, 40, "Category") || "News", summary: text(body.summary, 400, "Summary"),
      body: text(body.body, 20000, "Body"), imageUrl: link(body.imageUrl ?? body.image, "Image") || undefined, url: link(body.url, "Link") || undefined,
      publishedAt, status, publishAt, pinned: body.pinned === true,
    };
  }
  admin.get("/api/news", wrap(async (_req, res) => res.json({ items: await loadNews() })));
  admin.post("/api/news", need("content.write"), wrap(async (req, res) => {
    const items = await loadNews();
    const item = cleanNews(req.body);
    let id = item.id, n = 2;
    while (items.some((i) => i.id === id)) id = `${item.id}-${n++}`;
    item.id = id;
    await saveNews([item, ...items]);
    note(res, `Created news "${item.title}" (${item.status})`);
    res.status(201).json({ item });
  }));
  admin.put("/api/news/:id", need("content.write"), wrap(async (req, res) => {
    const items = await loadNews();
    const index = items.findIndex((i) => i.id === req.params.id);
    if (index < 0) return res.status(404).json({ error: "That story no longer exists." });
    const item = cleanNews(req.body, items[index]!.id);
    items[index] = item;
    await saveNews(items);
    note(res, `Edited news "${item.title}" (${item.status})`);
    res.json({ item });
  }));
  admin.delete("/api/news/:id", need("content.write"), wrap(async (req, res) => {
    const items = await loadNews();
    const item = items.find((i) => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: "That story no longer exists." });
    await saveNews(items.filter((i) => i !== item));
    note(res, `Deleted news "${item.title}"`);
    res.json({ deleted: true });
  }));
  kinds.news = { cap: "content.write", read: async () => readOptional(newsSource),
    write: async (content) => { await atomicWrite(newsSource, content); await publishNews(JSON.parse(content).items); } };
  setInterval(() => {
    void loadNews().then(async (items) => {
      if (items.some((i) => i.status === "scheduled" && i.publishAt && Date.parse(i.publishAt) <= Date.now())) {
        await publishNews(items);
        await atomicWrite(newsSource, JSON.stringify({ items }, null, 2));
        await auth.audit({ user: "system", role: "system", action: "Published scheduled news", status: 200, ip: "" });
      }
    }).catch((error) => console.warn("Scheduled news check failed:", error.message));
  }, 60000).unref();

  // ---- patch notes --------------------------------------------------------
  admin.get("/api/patchnotes", wrap(async (_req, res) => {
    const source = await readOptional(files.patchnotes);
    res.json({ ...parsePatchNotes(source), revision: sha(source) });
  }));
  admin.put("/api/patchnotes", need("content.write"), wrap(async (req, res) => {
    const old = await readOptional(files.patchnotes);
    if (req.body?.revision !== sha(old)) return res.status(409).json({ error: "Patch notes changed. Reload before saving." });
    const entries: PatchEntry[] = (Array.isArray(req.body.entries) ? req.body.entries : []).slice(0, 500).map((e: any) => {
      const date = text(e.date, 10, "Date");
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Dates look like 2026-11-17.");
      const title = text(e.title, 120, "Title", true);
      const tag = text(e.tag, 24, "Tag");
      if (/[|\n]/.test(title + tag)) throw new Error("Titles and tags cannot contain | or line breaks.");
      return { title, date, tag, body: text(e.body, 50000, "Notes") };
    });
    await snapshot("patchnotes", old);
    await atomicWrite(files.patchnotes, renderPatchNotes(typeof req.body.header === "string" ? req.body.header : parsePatchNotes(old).header, entries));
    note(res, `Saved patch notes (${entries.length} releases)`);
    res.json({ saved: true });
  }));
  kinds.patchnotes = { cap: "content.write", read: () => readOptional(files.patchnotes), write: (c) => atomicWrite(files.patchnotes, c) };

  // ---- add-ons ------------------------------------------------------------
  const catalogFile = path.join(files.addonsDir, "catalog.json");
  const staging = path.join(files.addonsDir, ".staging");
  const addonId = /^[a-z0-9][a-z0-9-]{1,40}$/;
  async function loadCatalog(): Promise<{ schemaVersion: number; addons: any[] }> {
    const raw = await readOptional(catalogFile);
    return raw ? JSON.parse(raw) : { schemaVersion: 1, addons: [] };
  }
  async function saveCatalog(catalog: { schemaVersion: number; addons: any[] }) {
    await snapshot("addons-catalog", await readOptional(catalogFile));
    await atomicWrite(catalogFile, JSON.stringify(catalog, null, 2));
  }
  admin.get("/api/addons", wrap(async (_req, res) => {
    const catalog = await loadCatalog();
    const addons = await Promise.all(catalog.addons.map(async (a) => {
      const name = decodeURIComponent(String(a.packageUrl).split("/").pop() ?? "");
      return { ...a, fileName: name, fileExists: fs.existsSync(path.join(files.addonsDir, name)) };
    }));
    res.json({ addons });
  }));
  admin.put("/api/addons/upload", need("addons.write"), wrap(async (req, res) => {
    const name = text(req.query.name, 100, "File name", true);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/.test(name)) throw new Error("Upload a .zip with a simple file name.");
    await fsp.mkdir(staging, { recursive: true });
    const uploadId = crypto.randomUUID();
    const target = path.join(staging, `${uploadId}.zip`);
    let bytes = 0;
    try {
      await pipeline(req, new Transform({ transform(chunk, _e, cb) {
        bytes += chunk.length;
        cb(bytes > 512 * 1024 ** 2 ? new Error("Add-on zips are limited to 512 MiB.") : null, chunk);
      } }), fs.createWriteStream(target, { flags: "wx" }));
      if (!bytes) throw new Error("Empty upload.");
      const inspection = await inspectAddonZip(target);
      const hash = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(target)) hash.update(chunk);
      const catalog = await loadCatalog();
      const suggestedId = inspection.folders[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
      res.json({ uploadId, fileName: name, size: bytes, sha256: hash.digest("hex"), ...inspection, suggestedId,
        replaces: catalog.addons.some((a) => a.id === suggestedId) });
    } catch (error) {
      await fsp.rm(target, { force: true });
      throw error;
    }
  }));
  admin.post("/api/addons", need("addons.write"), wrap(async (req, res) => {
    const b = req.body ?? {};
    const uploadId = text(b.uploadId, 64, "Upload", true);
    if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new Error("Unknown upload.");
    const staged = path.join(staging, `${uploadId}.zip`);
    if (!fs.existsSync(staged)) throw new Error("That upload expired. Upload the zip again.");
    const inspection = await inspectAddonZip(staged);
    const id = text(b.id, 41, "Add-on ID", true);
    if (!addonId.test(id)) throw new Error("Add-on IDs use lowercase letters, numbers and dashes.");
    const catalog = await loadCatalog();
    const existing = catalog.addons.find((a) => a.id === id);
    const fileName = existing ? decodeURIComponent(String(existing.packageUrl).split("/").pop()!) : `${inspection.folders[0]}.zip`;
    if (!existing && catalog.addons.some((a) => String(a.packageUrl).endsWith(`/${encodeURIComponent(fileName)}`)))
      throw new Error(`${fileName} already belongs to another add-on.`);
    const destination = path.join(files.addonsDir, fileName);
    if (fs.existsSync(destination)) {
      const old = path.join(files.addonsDir, ".history");
      await fsp.mkdir(old, { recursive: true });
      await fsp.copyFile(destination, path.join(old, `${Date.now()}-${fileName}`));
    }
    await fsp.rename(staged, destination);
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(destination)) hash.update(chunk);
    const entry = {
      id, name: text(b.name, 80, "Name", true), version: text(b.version, 40, "Version") || inspection.version || "1.0.0",
      description: text(b.description, 400, "Description"), author: text(b.author, 80, "Author") || inspection.author,
      category: text(b.category, 40, "Category") || "Add-ons", homepage: link(b.homepage, "Homepage"), changelog: text(b.changelog, 2000, "Changelog"),
      packageUrl: `${await baseUrl()}/addons/${encodeURIComponent(fileName)}`, sha256: hash.digest("hex"),
      size: (await fsp.stat(destination)).size, folders: inspection.folders, required: b.required === true,
    };
    catalog.addons = existing ? catalog.addons.map((a) => (a.id === id ? entry : a)) : [...catalog.addons, entry];
    await saveCatalog(catalog);
    note(res, `${existing ? "Updated" : "Added"} add-on ${id} ${entry.version}`);
    res.status(existing ? 200 : 201).json({ addon: entry });
  }));
  admin.put("/api/addons/:id", need("addons.write"), wrap(async (req, res) => {
    const catalog = await loadCatalog();
    const entry = catalog.addons.find((a) => a.id === req.params.id);
    if (!entry) return res.status(404).json({ error: "Unknown add-on." });
    const b = req.body ?? {};
    Object.assign(entry, {
      name: text(b.name, 80, "Name", true), version: text(b.version, 40, "Version", true), description: text(b.description, 400, "Description"),
      author: text(b.author, 80, "Author"), category: text(b.category, 40, "Category") || "Add-ons", homepage: link(b.homepage, "Homepage"),
      changelog: text(b.changelog, 2000, "Changelog"), required: b.required === true,
    });
    await saveCatalog(catalog);
    note(res, `Edited add-on ${entry.id}`);
    res.json({ addon: entry });
  }));
  admin.delete("/api/addons/:id", need("addons.write"), wrap(async (req, res) => {
    const catalog = await loadCatalog();
    const entry = catalog.addons.find((a) => a.id === req.params.id);
    if (!entry) return res.status(404).json({ error: "Unknown add-on." });
    catalog.addons = catalog.addons.filter((a) => a !== entry);
    await saveCatalog(catalog);
    note(res, `Removed add-on ${entry.id} from the catalog (zip kept)`);
    res.json({ deleted: true });
  }));
  kinds["addons-catalog"] = { cap: "addons.write", read: () => readOptional(catalogFile), write: (c) => atomicWrite(catalogFile, c) };

  // ---- launcher releases --------------------------------------------------
  const installerName = /^(.+)_(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)_x64-setup\.exe$/;
  const latestFile = path.join(files.updatesDir, "latest.json");
  const versionCompare = (a: string, b: string) => {
    const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0]!.split(".").map(Number));
    for (let i = 0; i < 3; i++) if (x![i]! !== y![i]!) return x![i]! - y![i]!;
    return 0;
  };
  admin.get("/api/launcher", wrap(async (_req, res) => {
    let current: any = null;
    try { current = JSON.parse(await readOptional(latestFile)); } catch {}
    const names = await fsp.readdir(files.updatesDir).catch(() => [] as string[]);
    const releases = await Promise.all(names.map((n) => installerName.exec(n) && n).filter((n): n is string => !!n).map(async (n) => {
      const version = installerName.exec(n)![2]!;
      const stat = await fsp.stat(path.join(files.updatesDir, n));
      return { installer: n, version, size: stat.size, modified: stat.mtime.toISOString(), signed: names.includes(`${n}.sig`),
        manifest: names.includes(`latest-${version}.json`), live: current?.version === version };
    }));
    releases.sort((a, b) => versionCompare(b.version, a.version));
    res.json({ current, releases });
  }));
  admin.post("/api/launcher/publish", need("launcher.publish"), wrap(async (req, res) => {
    const installer = text(req.body?.installer, 200, "Installer", true);
    const match = installerName.exec(installer);
    if (!match || installer.includes("/") || installer.includes("\\")) throw new Error("Pick an uploaded *_x64-setup.exe installer.");
    const file = path.join(files.updatesDir, installer);
    const sigFile = `${file}.sig`;
    if (!fs.existsSync(file)) throw new Error("That installer is not in the launcher releases folder.");
    if (!fs.existsSync(sigFile)) throw new Error("Upload the matching .sig file first; unsigned releases cannot update players.");
    const version = match[2]!;
    const notes = text(req.body?.notes, 2000, "Release notes", true);
    const manifest = {
      version, notes, pub_date: new Date().toISOString(),
      platforms: { "windows-x86_64": { signature: (await fsp.readFile(sigFile, "utf8")).trim(),
        url: `${await baseUrl()}/launcher-updates/${encodeURIComponent(installer)}` } },
    };
    await snapshot("launcher", await readOptional(latestFile));
    const body = JSON.stringify(manifest, null, 2);
    await atomicWrite(path.join(files.updatesDir, `latest-${version}.json`), body);
    await atomicWrite(latestFile, body);
    note(res, `Published launcher ${version}`);
    res.json({ published: manifest });
  }));
  admin.post("/api/launcher/rollback", need("launcher.publish"), wrap(async (req, res) => {
    const version = text(req.body?.version, 40, "Version", true);
    if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Invalid version.");
    const source = path.join(files.updatesDir, `latest-${version}.json`);
    const content = await readOptional(source);
    if (!content) throw new Error(`No saved manifest for ${version}.`);
    await snapshot("launcher", await readOptional(latestFile));
    await atomicWrite(latestFile, content);
    note(res, `Rolled launcher updates back to ${version}`);
    res.json({ live: version });
  }));
  kinds.launcher = { cap: "launcher.publish", read: () => readOptional(latestFile), write: (c) => atomicWrite(latestFile, c) };

  // ---- history ------------------------------------------------------------
  admin.get("/api/history/:kind", wrap(async (req, res) => {
    if (!kinds[req.params.kind!]) return res.sendStatus(404);
    const names = (await fsp.readdir(historyDir(req.params.kind!)).catch(() => [] as string[])).sort().reverse();
    res.json({ versions: await Promise.all(names.slice(0, 50).map(async (n) => ({
      version: n.replace(/\.txt$/, ""), size: (await fsp.stat(path.join(historyDir(req.params.kind!), n))).size })) ) });
  }));
  admin.get("/api/history/:kind/:version", wrap(async (req, res) => {
    if (!kinds[req.params.kind!] || !/^[0-9T-]+Z?$/.test(req.params.version!)) return res.sendStatus(404);
    res.json({ text: await readOptional(path.join(historyDir(req.params.kind!), `${req.params.version}.txt`)) });
  }));
  admin.post("/api/history/:kind/:version/restore", wrap(async (req, res) => {
    const kind = kinds[req.params.kind!];
    if (!kind || !/^[0-9T-]+Z?$/.test(req.params.version!)) return res.sendStatus(404);
    if (!auth.can(res.locals.admin, kind.cap)) return res.status(403).json({ error: "Your role cannot restore this." });
    const content = await readOptional(path.join(historyDir(req.params.kind!), `${req.params.version}.txt`));
    if (!content) return res.sendStatus(404);
    await snapshot(req.params.kind!, await kind.read());
    await kind.write(content);
    note(res, `Restored ${req.params.kind} from ${req.params.version}`);
    res.json({ restored: true });
  }));

  // ---- users and audit ----------------------------------------------------
  admin.get("/api/users", need("users.manage"), wrap(async (_req, res) => res.json({ users: auth.list(), roles })));
  admin.post("/api/users", need("users.manage"), wrap(async (req, res) => {
    const user = await auth.createUser(req.body?.name, req.body?.password, req.body?.role);
    note(res, `Created admin ${user.name} (${user.role})`);
    res.status(201).json({ user });
  }));
  admin.put("/api/users/:id", need("users.manage"), wrap(async (req, res) => {
    const user = await auth.update(req.params.id!, req.body ?? {});
    note(res, `Changed admin ${user.name}: ${user.role}${user.disabled ? ", disabled" : ""}`);
    res.json({ user });
  }));
  admin.post("/api/users/:id/password", need("users.manage"), wrap(async (req, res) => {
    await auth.setPassword(req.params.id!, req.body?.password);
    note(res, `Reset password for admin ${auth.list().find((u) => u.id === req.params.id)?.name}`);
    res.json({ saved: true });
  }));
  admin.delete("/api/users/:id", need("users.manage"), wrap(async (req, res) => {
    const name = auth.list().find((u) => u.id === req.params.id)?.name;
    if (req.params.id === res.locals.admin.id) throw new Error("You cannot delete your own account.");
    await auth.remove(req.params.id!);
    note(res, `Deleted admin ${name}`);
    res.json({ deleted: true });
  }));
  admin.get("/api/audit", need("audit.read"), wrap(async (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    res.json({ entries: await auth.readAudit(limit, { user: typeof req.query.user === "string" ? req.query.user : undefined,
      q: typeof req.query.q === "string" ? req.query.q : undefined }) });
  }));
}
