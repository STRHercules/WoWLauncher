import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import express from "express";
import { validateRuntime } from "./runtime-settings.js";
import { AdminAuth, type Capability } from "./admin-auth.js";
import { registerContentRoutes, type Settings } from "./admin-content.js";

type Part = { name: string; url: string; size: number; sha256: string };
export type Bootstrap = {
  version: string;
  parallelDownloads: number;
  archives: { entry: string; parts: Part[] }[];
};
type Options = {
  root: string;
  archives: string;
  updates: string;
  addons: string;
  channels: string[];
  channelDir: (channel: string) => string | null;
  documents: Record<string, { file: string; kind: "json" | "markdown" }>;
  rebuild: (channel: string) => Promise<void>;
  progress: (channel: string) => unknown;
  onSettings?: (settings: Settings) => void;
};
const wrap =
  (
    fn: (req: express.Request, res: express.Response) => Promise<unknown>,
  ): express.RequestHandler =>
  (req, res, next) => {
    void fn(req, res).catch(next);
  };
const archiveName = /\.(7z|zip)(\.\d{3,})?$|\.z\d{2,}$/i;
const encode = (name: string) =>
  name.split("/").map(encodeURIComponent).join("/");

export function safeRelative(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\\") ||
    value.includes(":") ||
    value.startsWith("/") ||
    value
      .split("/")
      .some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          p.startsWith(".") ||
          /[\x00-\x1f]/.test(p) ||
          /[. ]$/.test(p),
      )
  ) {
    throw new Error(
      "Choose a normal relative asset path without links or hidden files.",
    );
  }
  return value;
}

export async function confined(
  root: string,
  relative: string,
  create = false,
): Promise<string> {
  safeRelative(relative);
  const canonical = await fsp.realpath(root);
  let current = canonical;
  const parts = relative.split("/");
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink())
        throw new Error("Linked paths are not allowed.");
      if (i < parts.length - 1 && !stat.isDirectory())
        throw new Error("Parent is not a folder.");
    } catch (error: any) {
      if (error.code !== "ENOENT" || !create) throw error;
      if (i < parts.length - 1) await fsp.mkdir(current);
    }
  }
  return current;
}

async function atomicJson(file: string, value: unknown) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fsp.rename(temp, file);
  } finally {
    await fsp.rm(temp, { force: true });
  }
}

async function hashFile(file: string) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Resolve numbered volume families; independent archives remain separate extraction groups. */
export function archiveGroups(
  selected: string[],
): { entry: string; names: string[] }[] {
  const names = [...new Set(selected.map(safeRelative))].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  if (!names.length || names.length > 4096)
    throw new Error("Select between 1 and 4096 prepared files.");
  const grouped = new Map<string, string[]>();
  for (const name of names) {
    if (!archiveName.test(name))
      throw new Error(`Unsupported archive: ${name}`);
    const key = name
      .replace(/\.(7z|zip)\.\d+$/i, ".$1")
      .replace(/\.z\d+$/i, ".zip");
    const group = grouped.get(key) || [];
    group.push(name);
    grouped.set(key, group);
  }
  return [...grouped].map(([key, group]) => {
    const numbered = group.filter((n) => /\.\d{3,}$/.test(n));
    const zipVolumes = group.filter((n) => /\.z\d+$/i.test(n));
    if (numbered.length && numbered.length !== group.length)
      throw new Error(
        `Do not mix a full archive with its split volumes: ${key}`,
      );
    if (numbered.length) {
      numbered.forEach((n, i) => {
        if (Number(n.match(/\.(\d+)$/)![1]) !== i + 1)
          throw new Error(`Missing numbered volume in ${key}`);
      });
    }
    if (zipVolumes.length) {
      zipVolumes.forEach((n, i) => {
        if (Number(n.match(/\.z(\d+)$/i)![1]) !== i + 1)
          throw new Error(`Missing ZIP volume in ${key}`);
      });
      if (!group.includes(key))
        throw new Error(`Split ZIP needs its final ${key} file.`);
    }
    const entry = numbered[0] || key;
    if (!group.includes(entry))
      throw new Error(`Missing archive entry: ${entry}`);
    return { entry, names: group };
  });
}

export function createAdmin(publicApp: express.Express, options: Options) {
  const control = path.join(options.root, "admin-data");
  const published = path.join(options.archives, "published");
  const incoming = path.join(options.archives, "prepared");
  fs.mkdirSync(control, { recursive: true });
  fs.mkdirSync(published, { recursive: true });
  fs.mkdirSync(incoming, { recursive: true });
  const configFile = (channel: string) => {
    if (!options.channels.includes(channel))
      throw new Error("Unknown channel.");
    return path.join(control, `bootstrap-${channel}.json`);
  };
  const getBootstrap = async (channel: string): Promise<Bootstrap | null> => {
    if (!options.channels.includes(channel)) return null;
    try {
      return JSON.parse(await fsp.readFile(configFile(channel), "utf8"));
    } catch (e: any) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  // Public downloads expose only immutable files explicitly published by an administrator.
  publicApp.get(
    "/bootstrap/:hash/:name",
    wrap(async (req, res) => {
      const { hash, name } = req.params;
      if (!/^[a-f0-9]{64}$/.test(hash!) || !archiveName.test(name!))
        return res.sendStatus(404);
      let file: string;
      try {
        file = await confined(published, `${hash}/${name}`);
      } catch {
        return res.sendStatus(404);
      }
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.sendFile(file);
    }),
  );

  const admin = express();
  admin.disable("x-powered-by");
  admin.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: http: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    next();
  });
  // Bootstrap/recovery credential from the CDN host. After the first owner exists it can only
  // create the first owner (never) or reset an owner's password, so day-to-day actions have a named user.
  const token = process.env.CDN_ADMIN_TOKEN || "";
  const auth = new AdminAuth(control);
  const tokenMatches = (value: string) => {
    const expected = Buffer.from(token);
    const actual = Buffer.from(value);
    return expected.length >= 32 && actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  };
  const bearer = (req: express.Request) => (req.headers.authorization || "").replace(/^Bearer /, "");
  const ipOf = (req: express.Request) => req.socket.remoteAddress || "";
  const need =
    (capability: Capability): express.RequestHandler =>
    (_req, res, next) => {
      if (!auth.can(res.locals.admin, capability))
        return void res.status(403).json({ error: "Your role cannot do this." });
      next();
    };
  const guard = (capability: Capability) => need(capability);
  // Browser writes need both a credential and a same-origin request.
  admin.use("/api", (req, res, next) => {
    if (
      !["GET", "HEAD"].includes(req.method) &&
      req.headers.origin &&
      req.headers.origin !== `http://${req.headers.host}`
    )
      return void res.status(403).json({ error: "Cross-origin admin writes are forbidden." });
    next();
  });
  admin.use(express.json({ limit: "2mb" }));
  admin.get("/api/auth/status", (_req, res) => res.json({ setup: !auth.hasUsers(), tokenRequired: token.length >= 32 }));
  admin.post(
    "/api/auth/setup",
    wrap(async (req, res) => {
      if (auth.hasUsers()) return res.status(409).json({ error: "An owner already exists. Sign in instead." });
      if (!tokenMatches(String(req.body?.token ?? "")))
        return res.status(401).json({ error: "Enter the setup token from the CDN host (admin-token.txt)." });
      const user = await auth.createUser(req.body?.name, req.body?.password, "owner");
      await auth.audit({ user: user.name, role: "owner", action: "Created the first owner", status: 201, ip: ipOf(req) });
      const session = await auth.login(user.name, req.body.password, ipOf(req));
      res.status(201).json(session);
    }),
  );
  admin.post(
    "/api/auth/login",
    wrap(async (req, res) => {
      try {
        const session = await auth.login(req.body?.name, req.body?.password, ipOf(req));
        await auth.audit({ user: session.user.name, role: session.user.role, action: "Signed in", status: 200, ip: ipOf(req) });
        res.json(session);
      } catch (error: any) {
        await auth.audit({ user: String(req.body?.name ?? "").slice(0, 32), role: "", action: "Failed sign-in", status: error.status ?? 400, ip: ipOf(req) });
        res.status(error.status ?? 400).json({ error: error.message });
      }
    }),
  );
  // Recovery: the host token resets an owner's password when everyone is locked out.
  admin.post(
    "/api/auth/recover",
    wrap(async (req, res) => {
      if (!tokenMatches(String(req.body?.token ?? ""))) return res.status(401).json({ error: "Wrong recovery token." });
      const owner = auth.list().find((u) => u.role === "owner" && u.name.toLowerCase() === String(req.body?.name ?? "").toLowerCase());
      if (!owner) return res.status(404).json({ error: "No owner with that name." });
      await auth.setPassword(owner.id, req.body?.password);
      if (owner.disabled) await auth.update(owner.id, { disabled: false });
      await auth.audit({ user: owner.name, role: "owner", action: "Owner password reset with the host token", status: 200, ip: ipOf(req) });
      res.json({ saved: true });
    }),
  );
  admin.use("/api", (req, res, next) => {
    const user = auth.authenticate(bearer(req));
    if (!user) return void res.status(401).json({ error: "Sign in to continue." });
    res.locals.admin = user;
    // Every change is recorded once the response is known.
    if (!["GET", "HEAD"].includes(req.method))
      res.on("finish", () => {
        const route = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`.replace(/\/api\//, "/");
        void auth
          .audit({ user: user.name, role: user.role, action: route, status: res.statusCode, ip: ipOf(req), detail: res.locals.audit })
          .catch((e) => console.warn("Audit write failed:", e.message));
      });
    next();
  });
  admin.get("/api/auth/me", (_req, res) => res.json({ user: auth.publicUser(res.locals.admin) }));
  admin.post("/api/auth/logout", (req, res) => {
    auth.logout(bearer(req));
    res.json({ ok: true });
  });
  admin.post(
    "/api/auth/password",
    wrap(async (req, res) => {
      const me = res.locals.admin;
      await auth.login(me.name, req.body?.current, ipOf(req)).catch(() => {
        throw new Error("Your current password is wrong.");
      });
      await auth.setPassword(me.id, req.body?.next);
      res.locals.audit = "Changed own password";
      res.json({ saved: true, signOut: true });
    }),
  );
  const areas: Record<string, string> = {
    archives: incoming,
    updates: options.updates,
    addons: options.addons,
    media: path.join(options.root, "media"),
  };
  for (const channel of options.channels) {
    const dir = options.channelDir(channel);
    if (dir) areas[`client-${channel}`] = dir;
  }
  for (const dir of Object.values(areas))
    fs.mkdirSync(dir, { recursive: true });
  publicApp.use(
    "/media",
    express.static(areas.media!, {
      dotfiles: "deny",
      setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
    }),
  );
  const area = (name: string) => {
    const dir = areas[name];
    if (!dir) throw new Error("Unknown asset area.");
    return dir;
  };
  let job: { state: string; message: string; done: number; total: number } = {
    state: "idle",
    message: "",
    done: 0,
    total: 0,
  };
  let busy = false;
  let uploads = 0;
  const documentWrites = new Set<string>();
  function runJob(total: number, work: () => Promise<void>) {
    if (busy || uploads)
      throw new Error(
        "Wait for the active upload or publishing job to finish.",
      );
    busy = true;
    job = { state: "running", message: "Starting…", done: 0, total };
    void work()
      .then(() => {
        job.state = "complete";
        job.message = "Published successfully.";
      })
      .catch((e) => {
        job.state = "failed";
        job.message = String(e.message || e);
      })
      .finally(() => {
        busy = false;
      });
  }
  admin.get(
    "/api/state",
    wrap(async (_req, res) => {
      const channels = await Promise.all(
        options.channels.map(async (channel) => ({
          channel,
          bootstrap: await getBootstrap(channel),
          progress: options.progress(channel),
        })),
      );
      res.json({
        channels,
        areas,
        documents: Object.entries(options.documents).map(([id, d]) => ({
          id,
          kind: d.kind,
        })),
        job,
        activeSettings: {
          PORT: process.env.PORT || "7384",
          REALM_HOST: process.env.REALM_HOST || "127.0.0.1",
          REALM_PORT: process.env.REALM_PORT || "3724",
          CLIENT_CHANNEL: process.env.CLIENT_CHANNEL || "live",
          CLIENT_CHANNELS: options.channels.join(","),
        },
      });
    }),
  );
  admin.get(
    "/api/assets/:area",
    wrap(async (req, res) => {
      const root = area(req.params.area!);
      const files: { path: string; size: number; modified: string }[] = [];
      const walk = async (relative = "") => {
        for (const entry of await fsp.readdir(path.join(root, relative), {
          withFileTypes: true,
        })) {
          if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
          if (files.length >= 5000) return;
          const name = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) await walk(name);
          else if (entry.isFile()) {
            const stat = await fsp.stat(path.join(root, name));
            files.push({
              path: name,
              size: stat.size,
              modified: stat.mtime.toISOString(),
            });
          }
        }
      };
      await walk();
      res.json({ files, truncated: files.length >= 5000 });
    }),
  );
  admin.put(
    "/api/assets/:area",
    wrap(async (req, res) => {
      const areaName = req.params.area!;
      const required: Capability =
        areaName === "updates" ? "launcher.publish" : areaName === "addons" ? "addons.write" : areaName === "media" ? "content.write" : "client.publish";
      if (!auth.can(res.locals.admin, required))
        return res.status(403).json({ error: "Your role cannot upload to this area." });
      if (busy)
        throw new Error("Wait for the publishing job before changing assets.");
      uploads++;
      let released = false;
      const release = () => {
        if (!released) {
          uploads--;
          released = true;
        }
      };
      res.once("finish", release);
      res.once("close", release);
      const relative = safeRelative(req.query.path);
      if (req.params.area === "archives" && !archiveName.test(relative))
        throw new Error("Prepared archives must be 7z, ZIP or split volumes.");
      if (
        req.params.area === "media" &&
        !/\.(png|jpe?g|webp|gif|ico)$/i.test(relative)
      )
        throw new Error("Media accepts PNG, JPEG, WebP, GIF and ICO.");
      const root = area(req.params.area!);
      const destination = await confined(root, relative, true);
      if (fs.existsSync(destination) && req.query.replace !== "true")
        return res
          .status(409)
          .json({ error: "Asset exists. Enable replacement to overwrite it." });
      const temp = path.join(root, `.${crypto.randomUUID()}.upload`);
      let bytes = 0;
      try {
        await pipeline(
          req,
          new Transform({
            transform(chunk, _encoding, cb) {
              bytes += chunk.length;
              cb(
                bytes > 300 * 1024 ** 3
                  ? new Error("Upload exceeds 300 GiB.")
                  : null,
                chunk,
              );
            },
          }),
          fs.createWriteStream(temp, { flags: "wx" }),
        );
        if (!bytes) throw new Error("Empty upload.");
        // Recheck containment immediately before promotion.
        await confined(root, relative, true);
        if (req.query.replace === "true") await fsp.rename(temp, destination);
        else {
          await fsp.link(temp, destination);
          await fsp.unlink(temp);
        }
        res.json({ bytes });
      } finally {
        await fsp.rm(temp, { force: true });
      }
    }),
  );
  admin.post(
    "/api/bootstrap/:channel",
    guard("client.publish"),
    wrap(async (req, res) => {
      const file = configFile(req.params.channel!);
      const parallelDownloads = Number(req.body.parallelDownloads);
      if (
        !Number.isInteger(parallelDownloads) ||
        parallelDownloads < 1 ||
        parallelDownloads > 8
      )
        throw new Error("Parallel downloads must be 1–8.");
      if (!Array.isArray(req.body.files))
        throw new Error("Select archive files.");
      const groups = archiveGroups(req.body.files);
      runJob(req.body.files.length, async () => {
        const archives: Bootstrap["archives"] = [];
        for (const group of groups) {
          const parts: Part[] = [];
          for (const name of group.names) {
            job.message = `Verifying ${name}`;
            const source = await confined(incoming, name);
            const stat = await fsp.stat(source);
            if (!stat.isFile() || !stat.size)
              throw new Error(`Empty or invalid archive: ${name}`);
            // Copy before hashing so the advertised bytes cannot change beneath an active download.
            const temp = path.join(published, `.${crypto.randomUUID()}.tmp`);
            try {
              await fsp.copyFile(source, temp, fs.constants.COPYFILE_FICLONE);
              const sha256 = await hashFile(temp);
              const leaf = path.basename(name);
              const destination = path.join(published, sha256, leaf);
              await fsp.mkdir(path.dirname(destination), { recursive: true });
              if (!fs.existsSync(destination))
                await fsp.rename(temp, destination);
              parts.push({
                name: leaf,
                size: (await fsp.stat(destination)).size,
                sha256,
                url: `/bootstrap/${sha256}/${encode(leaf)}`,
              });
            } finally {
              await fsp.rm(temp, { force: true });
            }
            job.done++;
          }
          archives.push({ entry: path.basename(group.entry), parts });
        }
        await atomicJson(file, {
          version: new Date().toISOString(),
          parallelDownloads,
          archives,
        });
      });
      res.status(202).json({ accepted: true });
    }),
  );
  admin.delete(
    "/api/bootstrap/:channel",
    guard("client.publish"),
    wrap(async (req, res) => {
      if (busy) throw new Error("Wait for publishing to finish.");
      await fsp.rm(configFile(req.params.channel!), { force: true });
      res.json({ disabled: true });
    }),
  );
  admin.post(
    "/api/rebuild/:channel",
    guard("client.publish"),
    wrap(async (req, res) => {
      configFile(req.params.channel!);
      runJob(1, async () => {
        job.message = "Rebuilding SHA-256 manifest…";
        await options.rebuild(req.params.channel!);
        job.done = 1;
      });
      res.status(202).json({ accepted: true });
    }),
  );
  admin.get(
    "/api/documents/:id",
    wrap(async (req, res) => {
      const document = options.documents[req.params.id!];
      if (!document) return res.sendStatus(404);
      let text = "";
      try {
        text = await fsp.readFile(document.file, "utf8");
      } catch (e: any) {
        if (e.code !== "ENOENT") throw e;
      }
      res.json({
        text,
        kind: document.kind,
        revision: crypto.createHash("sha256").update(text).digest("hex"),
      });
    }),
  );
  admin.put(
    "/api/documents/:id",
    wrap(async (req, res) => {
      const document = options.documents[req.params.id!];
      if (!document) return res.sendStatus(404);
      const required: Capability =
        req.params.id === "runtime" ? "settings.write" : req.params.id === "updater" ? "launcher.publish" : req.params.id === "addons" ? "addons.write" : "content.write";
      if (!auth.can(res.locals.admin, required))
        return res.status(403).json({ error: "Your role cannot edit this document." });
      res.locals.audit = `Edited raw ${req.params.id} document`;
      if (documentWrites.has(req.params.id!))
        throw new Error("This document is being saved. Try again.");
      documentWrites.add(req.params.id!);
      try {
        if (typeof req.body.text !== "string")
          throw new Error("Document text is required.");
        let old = "";
        try {
          old = await fsp.readFile(document.file, "utf8");
        } catch (e: any) {
          if (e.code !== "ENOENT") throw e;
        }
        if (
          req.body.revision !==
          crypto.createHash("sha256").update(old).digest("hex")
        )
          return res
            .status(409)
            .json({ error: "This document changed. Reload before saving." });
        if (document.kind === "json") {
          const value = JSON.parse(req.body.text);
          if (req.params.id === "runtime") validateRuntime(value);
        }
        await fsp.mkdir(path.join(control, "backups"), { recursive: true });
        if (old)
          await fsp.writeFile(
            path.join(control, "backups", `${req.params.id}-${Date.now()}.txt`),
            old,
            { mode: 0o600 },
          );
        await fsp.mkdir(path.dirname(document.file), { recursive: true });
        const temp = `${document.file}.${crypto.randomUUID()}.tmp`;
        try {
          await fsp.writeFile(temp, req.body.text);
          await fsp.rename(temp, document.file);
        } finally {
          await fsp.rm(temp, { force: true });
        }
        res.json({ saved: true });
      } finally {
        documentWrites.delete(req.params.id!);
      }
    }),
  );
  // Launcher preview: the real launcher UI, served read-only so admins can see appearance changes 1:1.
  const uiCandidates = [
    process.env.LAUNCHER_UI_DIR,
    path.join(options.root, "launcher-ui"),
    fileURLToPath(new URL("../../ui/", import.meta.url)),
  ].filter((d): d is string => !!d);
  const uiDir = uiCandidates.find((d) => fs.existsSync(path.join(d, "index.html")));
  const previewHeaders = (res: express.Response) => {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: http: https:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
  };
  admin.get("/launcher-preview/__harness.js", (_req, res) => {
    previewHeaders(res);
    res.sendFile(fileURLToPath(new URL("../admin/preview-harness.js", import.meta.url)));
  });
  admin.get(["/launcher-preview", "/launcher-preview/", "/launcher-preview/index.html"], (req, res) => {
    previewHeaders(res);
    if (!uiDir) return void res.status(404).type("text/plain").send("Launcher UI files not found. Copy the launcher's ui folder to <CDN root>/launcher-ui or set LAUNCHER_UI_DIR.");
    if (!req.path.endsWith("/") && !req.path.endsWith(".html")) return void res.redirect("/launcher-preview/");
    const html = fs.readFileSync(path.join(uiDir, "index.html"), "utf8");
    res.type("html").send(html.replace("</body>", '<script src="./__harness.js"></script></body>'));
  });
  if (uiDir)
    admin.use("/launcher-preview", (_req, res, next) => { previewHeaders(res); next(); }, express.static(uiDir, { index: false, dotfiles: "deny" }));
  // Artwork a preview points at as /media/... resolves here exactly as it does on the public CDN.
  admin.use("/media", express.static(areas.media!, { dotfiles: "deny", index: false }));
  admin.get("/api/preview-status", (_req, res) => res.json({ available: !!uiDir, dir: uiDir ?? null }));
  registerContentRoutes({
    admin,
    publicApp,
    auth,
    control,
    need,
    wrap,
    files: {
      news: options.documents.news?.file ?? path.join(options.root, "news.json"),
      patchnotes: options.documents.patchnotes?.file ?? path.join(options.root, "patchnotes.md"),
      addonsDir: options.addons,
      updatesDir: options.updates,
    },
    onSettings: options.onSettings ?? (() => {}),
  });
  admin.use(
    express.static(fileURLToPath(new URL("../admin/", import.meta.url))),
  );
  admin.use(
    (
      error: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(400).json({ error: error.message });
    },
  );
  const start = () => {
    if (token.length < 32 && !auth.hasUsers()) {
      console.log(
        "Admin UI disabled. Set CDN_ADMIN_TOKEN to at least 32 characters to create the first owner.",
      );
      return;
    }
    const adminPort = Number(process.env.CDN_ADMIN_PORT || 7385);
    const host = process.env.CDN_ADMIN_HOST || "127.0.0.1";
    if (!["127.0.0.1", "::1"].includes(host))
      throw new Error(
        "The admin UI must bind to loopback. Use an SSH tunnel for remote access.",
      );
    const server = admin.listen(adminPort, host, () =>
      console.log(
        `CDN admin: http://${host === "::1" ? "[::1]" : host}:${adminPort}`,
      ),
    );
    server.requestTimeout = 0; // Large prepared archive uploads may take hours.
    return server;
  };
  return { getBootstrap, admin, start, auth };
}
