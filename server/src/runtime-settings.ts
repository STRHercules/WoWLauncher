import fs from "node:fs";
import path from "node:path";

export function validateRuntime(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Service settings must be a JSON object.");
  const allowed = new Set([
    "PORT",
    "REALM_HOST",
    "REALM_PORT",
    "CLIENT_CHANNEL",
    "CLIENT_CHANNELS",
  ]);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      !allowed.has(key) ||
      typeof item !== "string" ||
      !item.trim() ||
      /[\r\n\0]/.test(item)
    )
      throw new Error(`Invalid service setting: ${key}`);
    if (
      key.endsWith("PORT") &&
      (!/^\d+$/.test(item) || Number(item) < 1 || Number(item) > 65535)
    )
      throw new Error(`Invalid port: ${key}`);
    if (
      key.startsWith("CLIENT_CHANNEL") &&
      !item.split(",").every((c) => /^[A-Za-z0-9_-]+$/.test(c.trim()))
    )
      throw new Error("Channel names may contain letters, numbers, _ and -.");
    result[key] = item;
  }
  return result;
}

export function applyRuntimeSettings(root: string) {
  const file = path.join(root, "admin-data/runtime.json");
  if (fs.existsSync(file))
    Object.assign(
      process.env,
      validateRuntime(JSON.parse(fs.readFileSync(file, "utf8"))),
    );
}
