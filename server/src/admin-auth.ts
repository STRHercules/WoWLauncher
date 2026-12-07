import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt) as (
  password: string,
  salt: string,
  keylen: number,
) => Promise<Buffer>;

export type Role = "owner" | "admin" | "editor" | "viewer";
export type Capability =
  | "content.write"
  | "addons.write"
  | "launcher.publish"
  | "client.publish"
  | "assets.write"
  | "settings.write"
  | "audit.read"
  | "users.manage";

const all: Capability[] = [
  "content.write",
  "addons.write",
  "launcher.publish",
  "client.publish",
  "assets.write",
  "settings.write",
  "audit.read",
  "users.manage",
];
export const roleCapabilities: Record<Role, Capability[]> = {
  owner: all,
  admin: all.filter((c) => c !== "users.manage"),
  editor: ["content.write", "addons.write"],
  viewer: [],
};
export const roles = Object.keys(roleCapabilities) as Role[];

export interface AdminUser {
  id: string;
  name: string;
  role: Role;
  salt: string;
  hash: string;
  disabled: boolean;
  createdAt: string;
  lastLogin?: string;
}
export type PublicUser = Omit<AdminUser, "salt" | "hash"> & {
  capabilities: Capability[];
};
export interface AuditEntry {
  at: string;
  user: string;
  role: string;
  action: string;
  status: number;
  ip: string;
  detail?: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const SESSION_MS = 12 * 60 * 60 * 1000;

export class AdminAuth {
  private users: AdminUser[] = [];
  private readonly sessions = new Map<
    string,
    { userId: string; expires: number }
  >();
  private readonly failures = new Map<string, { count: number; until: number }>();
  private readonly usersFile: string;
  private readonly auditFile: string;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.usersFile = path.join(dir, "admin-users.json");
    this.auditFile = path.join(dir, "audit.jsonl");
    try {
      this.users = JSON.parse(fs.readFileSync(this.usersFile, "utf8")).users;
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  hasUsers(): boolean {
    return this.users.length > 0;
  }

  can(user: AdminUser | undefined, capability: Capability): boolean {
    return !!user && !user.disabled && roleCapabilities[user.role].includes(capability);
  }

  publicUser(user: AdminUser): PublicUser {
    const { salt: _salt, hash: _hash, ...rest } = user;
    return { ...rest, capabilities: roleCapabilities[user.role] };
  }

  list(): PublicUser[] {
    return this.users.map((u) => this.publicUser(u));
  }

  private async save() {
    const temp = `${this.usersFile}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(temp, JSON.stringify({ users: this.users }, null, 2), {
      mode: 0o600,
    });
    await fsp.rename(temp, this.usersFile);
  }

  private async derive(password: string, salt: string) {
    return (await scrypt(password, salt, 64)).toString("hex");
  }

  private checkPassword(password: unknown): string {
    if (typeof password !== "string" || password.length < 10 || password.length > 200)
      throw new Error("Passwords must be 10 to 200 characters.");
    return password;
  }

  async createUser(name: unknown, password: unknown, role: unknown): Promise<PublicUser> {
    if (typeof name !== "string" || !NAME.test(name))
      throw new Error(
        "User names are 3-32 letters, numbers, dots, dashes or underscores.",
      );
    if (!roles.includes(role as Role)) throw new Error("Choose a valid role.");
    if (this.users.some((u) => u.name.toLowerCase() === name.toLowerCase()))
      throw new Error("That user name is already used.");
    const salt = crypto.randomBytes(16).toString("hex");
    const user: AdminUser = {
      id: crypto.randomUUID(),
      name,
      role: role as Role,
      salt,
      hash: await this.derive(this.checkPassword(password), salt),
      disabled: false,
      createdAt: new Date().toISOString(),
    };
    this.users.push(user);
    await this.save();
    return this.publicUser(user);
  }

  /** Counts owners that can still sign in, so the last one is never demoted or disabled. */
  private activeOwners(except?: string) {
    return this.users.filter((u) => u.role === "owner" && !u.disabled && u.id !== except).length;
  }

  async update(id: string, patch: { role?: unknown; disabled?: unknown }): Promise<PublicUser> {
    const user = this.users.find((u) => u.id === id);
    if (!user) throw new Error("Unknown user.");
    const role = patch.role === undefined ? user.role : (patch.role as Role);
    const disabled = patch.disabled === undefined ? user.disabled : patch.disabled === true;
    if (!roles.includes(role)) throw new Error("Choose a valid role.");
    if (user.role === "owner" && (role !== "owner" || disabled) && !this.activeOwners(id))
      throw new Error("Keep at least one active owner.");
    user.role = role;
    user.disabled = disabled;
    if (disabled) this.revoke(id);
    await this.save();
    return this.publicUser(user);
  }

  async setPassword(id: string, password: unknown): Promise<void> {
    const user = this.users.find((u) => u.id === id);
    if (!user) throw new Error("Unknown user.");
    user.salt = crypto.randomBytes(16).toString("hex");
    user.hash = await this.derive(this.checkPassword(password), user.salt);
    this.revoke(id);
    await this.save();
  }

  async remove(id: string): Promise<void> {
    const user = this.users.find((u) => u.id === id);
    if (!user) throw new Error("Unknown user.");
    if (user.role === "owner" && !this.activeOwners(id))
      throw new Error("Keep at least one active owner.");
    this.users = this.users.filter((u) => u.id !== id);
    this.revoke(id);
    await this.save();
  }

  private revoke(userId: string) {
    for (const [token, session] of this.sessions)
      if (session.userId === userId) this.sessions.delete(token);
  }

  async login(name: unknown, password: unknown, ip: string) {
    const key = `${ip}|${String(name).toLowerCase()}`;
    const gate = this.failures.get(key);
    if (gate && gate.until > Date.now() && gate.count >= 5)
      throw Object.assign(new Error("Too many failed sign-ins. Try again in a few minutes."), { status: 429 });
    const user = this.users.find(
      (u) => typeof name === "string" && u.name.toLowerCase() === name.toLowerCase(),
    );
    // Always run the hash so a missing user takes as long as a wrong password.
    const candidate = await this.derive(
      typeof password === "string" ? password.slice(0, 200) : "",
      user?.salt ?? "0".repeat(32),
    );
    const good =
      !!user &&
      !user.disabled &&
      Buffer.from(candidate).length === Buffer.from(user.hash).length &&
      crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(user.hash));
    if (!good) {
      this.failures.set(key, {
        count: gate && gate.until > Date.now() ? gate.count + 1 : 1,
        until: Date.now() + 5 * 60 * 1000,
      });
      throw Object.assign(new Error("Wrong user name or password."), { status: 401 });
    }
    this.failures.delete(key);
    user.lastLogin = new Date().toISOString();
    await this.save();
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { userId: user.id, expires: Date.now() + SESSION_MS });
    return { token, user: this.publicUser(user) };
  }

  authenticate(token: string): AdminUser | undefined {
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.expires <= Date.now()) {
      this.sessions.delete(token);
      return undefined;
    }
    const user = this.users.find((u) => u.id === session.userId);
    return user && !user.disabled ? user : undefined;
  }

  logout(token: string) {
    this.sessions.delete(token);
  }

  async audit(entry: Omit<AuditEntry, "at">) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    await fsp.appendFile(this.auditFile, `${line}\n`, { mode: 0o600 });
  }

  async readAudit(limit: number, filter: { user?: string; q?: string }): Promise<AuditEntry[]> {
    let text = "";
    try {
      text = await fsp.readFile(this.auditFile, "utf8");
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    const q = filter.q?.toLowerCase();
    const entries: AuditEntry[] = [];
    for (const line of text.split("\n").reverse()) {
      if (!line) continue;
      let entry: AuditEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (filter.user && entry.user !== filter.user) continue;
      if (q && !`${entry.action} ${entry.detail ?? ""} ${entry.user}`.toLowerCase().includes(q)) continue;
      entries.push(entry);
      if (entries.length >= limit) break;
    }
    return entries;
  }
}
