import fsp from "node:fs/promises";
import zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  size: number;
  compressed: number;
  method: number;
  offset: number;
}

/** Reads a zip central directory without extracting anything. Zip64 and encrypted archives are refused. */
export async function listZip(file: string): Promise<ZipEntry[]> {
  const handle = await fsp.open(file, "r");
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    let end = -1;
    for (let i = tailLength - 22; i >= 0; i--)
      if (tail.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    if (end < 0) throw new Error("That file is not a valid zip archive.");
    const count = tail.readUInt16LE(end + 10);
    const cdSize = tail.readUInt32LE(end + 12);
    const cdOffset = tail.readUInt32LE(end + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
      throw new Error("Zip64 archives are not supported for add-ons.");
    if (cdSize > 32 * 1024 * 1024) throw new Error("Zip directory is too large.");
    const directory = Buffer.alloc(cdSize);
    await handle.read(directory, 0, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
      if (directory.readUInt32LE(at) !== 0x02014b50)
        throw new Error("The zip directory is damaged.");
      const flags = directory.readUInt16LE(at + 8);
      if (flags & 1) throw new Error("Encrypted zip archives are not allowed.");
      const nameLength = directory.readUInt16LE(at + 28);
      const extraLength = directory.readUInt16LE(at + 30);
      const commentLength = directory.readUInt16LE(at + 32);
      entries.push({
        method: directory.readUInt16LE(at + 10),
        compressed: directory.readUInt32LE(at + 20),
        size: directory.readUInt32LE(at + 24),
        offset: directory.readUInt32LE(at + 42),
        name: directory.toString("utf8", at + 46, at + 46 + nameLength).replace(/\\/g, "/"),
      });
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

/** Reads one small text entry (stored or deflated), capped at 256 KiB. */
export async function readZipText(file: string, entry: ZipEntry): Promise<string> {
  if (entry.size > 256 * 1024) throw new Error("Entry is too large to read.");
  const handle = await fsp.open(file, "r");
  try {
    const header = Buffer.alloc(30);
    await handle.read(header, 0, 30, entry.offset);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("Zip entry is damaged.");
    const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const data = Buffer.alloc(entry.compressed);
    await handle.read(data, 0, entry.compressed, start);
    if (entry.method === 0) return data.toString("utf8");
    if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 256 * 1024 }).toString("utf8");
    throw new Error("Unsupported zip compression.");
  } finally {
    await handle.close();
  }
}

export interface AddonInspection {
  folders: string[];
  files: number;
  uncompressed: number;
  title: string;
  version: string;
  author: string;
  notes: string;
}

/** Validates the layout the launcher installs: each top-level folder is an add-on with a matching .toc. */
export async function inspectAddonZip(file: string): Promise<AddonInspection> {
  const entries = (await listZip(file)).filter((e) => !e.name.endsWith("/"));
  if (!entries.length) throw new Error("The zip is empty.");
  if (entries.length > 20000) throw new Error("The zip has too many files.");
  let uncompressed = 0;
  const folders = new Set<string>();
  for (const entry of entries) {
    const parts = entry.name.split("/");
    if (
      entry.name.startsWith("/") ||
      /^[A-Za-z]:/.test(entry.name) ||
      parts.some((p) => p === ".." || p === "" || p === ".") ||
      /[\x00-\x1f]/.test(entry.name)
    )
      throw new Error(`Unsafe path in zip: ${entry.name}`);
    if (parts.length < 2) throw new Error(`Put every file inside an add-on folder: ${entry.name}`);
    folders.add(parts[0]!);
    uncompressed += entry.size;
  }
  if (uncompressed > 2 * 1024 ** 3) throw new Error("The add-on expands to more than 2 GiB.");
  for (const folder of folders)
    if (!entries.some((e) => e.name.toLowerCase() === `${folder}/${folder}.toc`.toLowerCase()))
      throw new Error(`Folder "${folder}" needs a ${folder}.toc file.`);
  const first = [...folders][0]!;
  const toc = entries.find((e) => e.name.toLowerCase() === `${first}/${first}.toc`.toLowerCase())!;
  const text = await readZipText(file, toc);
  const field = (key: string) => text.match(new RegExp(`^##\\s*${key}:\\s*(.*?)\\s*$`, "im"))?.[1] ?? "";
  return {
    folders: [...folders],
    files: entries.length,
    uncompressed,
    title: field("Title").replace(/\|c[0-9a-f]{8}|\|r/gi, ""),
    version: field("Version"),
    author: field("Author"),
    notes: field("Notes"),
  };
}
