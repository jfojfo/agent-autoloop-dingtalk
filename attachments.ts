// Attachments of a task message, downloaded next to the installation so every rule's agent can read them by absolute
// path. One directory per message (`<digest prefix>/`), a meta.json written once every file is in place, and an hourly
// sweep that removes a directory seven days after all runs of its event have ended.
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync } from "node:fs";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Rejected, isRefusal } from "./errors.ts";
import type { PendingAttachment } from "./message.ts";

export const MiB = 1024 * 1024;
export const FILE_LIMIT = 50 * MiB;
const DAY = 24 * 3600_000;
export const KEEP = 7 * DAY;
const ORPHAN = DAY;
// A temporary failure retried this long after the message was sent becomes a refusal.
export const RETRY_WINDOW = 60 * 60_000;
const ENDED = new Set(["done", "nothing", "cancelled"]);

// A download that can never succeed (wrong host, too large); temporary failures are any other error.
export class DownloadRefused extends Error {}

export type Download = (code: string, dest: string, limit: number) => Promise<{ size: number; sha256: string }>;
export interface SavedAttachment {
  path: string;
  name: string;
  kind: PendingAttachment["kind"];
  type: string;
  size: number;
  sha256: string;
  from: PendingAttachment["from"];
  transcript?: string;
  duration?: number;
}
export interface Meta {
  task: string;
  downloadedAt: number;
  event?: number;
  attachments: SavedAttachment[];
}

const FORBIDDEN = /[\p{Cc}\p{Cf}/\\:*?"<>|]/gu;
const NAME_CHARS = 80;
// File systems limit a name to 255 bytes; leave room for the `NN-` prefix and temporary suffixes.
const NAME_BYTES = 200;

// A safe single path segment: basename only, no control, format (bidi) or reserved characters, at most 80 characters
// and 200 UTF-8 bytes, with the extension kept.
export function cleanName(name: string | undefined, fallback: string) {
  const base = (name ?? "").split(/[/\\]/).pop() ?? "";
  let value = base.replace(FORBIDDEN, "").trim();
  if (!value || /^\.+$/.test(value)) value = fallback;
  const fits = (text: string) => [...text].length <= NAME_CHARS && Buffer.byteLength(text) <= NAME_BYTES;
  if (fits(value)) return value;
  const ext = extname(value);
  const keep = [...ext].length <= 16 ? ext : "";
  const chars = [...value.slice(0, value.length - keep.length)];
  while (chars.length && !fits(chars.join("") + keep)) chars.pop();
  return chars.join("") + keep;
}
// Text shown to the agent: control and format characters removed.
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();

const BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  amr: "audio/amr",
  mp4: "video/mp4",
  mov: "video/quicktime",
  zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
};
const OFFICE = new Set(["docx", "xlsx", "pptx"]);
const EXT_OF: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "image/heic": "heic",
  "image/avif": "avif",
  "video/quicktime": "mov",
  "application/zip": "zip",
};

// Content type from the file header first (DingTalk mostly answers application/octet-stream), then the extension.
export function sniff(head: Uint8Array, name: string) {
  const ext = extname(name).slice(1).toLowerCase();
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (ascii(0, 4) === "%PDF") return "application/pdf";
  if (head[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (["heic", "heix", "heim", "heis", "mif1", "msf1"].includes(brand)) return "image/heic";
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "qt  ") return "video/quicktime";
    return brand.startsWith("M4A") || ext === "m4a" ? "audio/mp4" : "video/mp4";
  }
  if (ascii(0, 4) === "PK\u0003\u0004") return OFFICE.has(ext) ? BY_EXT[ext] : "application/zip";
  return (Object.hasOwn(BY_EXT, ext) && BY_EXT[ext]) || "application/octet-stream";
}

function head(path: string) {
  const buffer = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, 16, 0));
  } finally {
    closeSync(fd);
  }
}

function fallbackName(item: PendingAttachment, type: string) {
  const ext = EXT_OF[type];
  if (item.kind === "image") return ext ? `image.${ext}` : "image";
  if (item.kind === "audio") return "audio.ogg";
  if (item.kind === "video") return `video.${/^[a-z0-9]{1,8}$/i.test(item.videoType ?? "") ? item.videoType : "mp4"}`;
  return ext ? `file.${ext}` : "file";
}

// The path as given to agents: inside the installation it is relative to it, and every agent resolves it against its
// own $AGENT_AUTOLOOP_HOME (set by the worker; a container gets its own mount point), so it does not depend on where
// that machine keeps the installation. Anything outside the installation stays absolute.
export function shown(path: string, install?: string) {
  if (!install) return path;
  const rest = relative(resolve(install), path);
  return rest && !rest.startsWith(`..${sep}`) && rest !== ".." && !isAbsolute(rest) ? rest.split(sep).join("/") : path;
}
export const forAgent = (files: readonly SavedAttachment[], install?: string) =>
  files.map((file) => ({ ...file, path: shown(file.path, install) }));

export class Attachments {
  readonly root: string;
  // First attempt of a message without `createAt`, so its temporary failures still end within the retry window.
  private firstTry = new Map<string, number>();
  constructor(root: string) {
    this.root = resolve(root);
  }
  dir(digest: string) {
    return join(this.root, digest.slice(0, 16));
  }
  meta(digest: string): Meta | null {
    return readMeta(this.dir(digest));
  }
  private writeMeta(digest: string, meta: Meta) {
    const path = join(this.dir(digest), "meta.json");
    writeFileSync(`${path}.tmp`, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    chmodSync(path, 0o600);
  }
  discard(digest: string) {
    rmSync(this.dir(digest), { recursive: true, force: true });
  }

  // Lower bound of each attachment's entry in the task detail: when even this is too long, the message is refused
  // before anything is downloaded (the real detail is checked again afterwards).
  estimate(digest: string, pending: PendingAttachment[]): SavedAttachment[] {
    return pending.map((item, index) => ({
      path: join(this.dir(digest), `${String(index + 1).padStart(2, "0")}-${cleanName(item.name, "image")}`),
      name: (item.name && plain(item.name)) || "image",
      kind: item.kind,
      type: "",
      size: 0,
      sha256: "0".repeat(64),
      from: item.from,
      ...(item.transcript && { transcript: item.transcript }),
      ...(item.duration !== undefined && { duration: item.duration }),
    }));
  }

  // Downloads every attachment, or reuses an earlier complete download of the same message. Files finished by an
  // interrupted attempt are kept and not downloaded again. A permanent failure, or any failure (local file errors
  // included) an hour after the message was sent, removes whatever was written and refuses the whole message; a
  // temporary one is thrown as a plain error so drain() retries it.
  async fetch(task: string, digest: string, pending: PendingAttachment[], download: Download, sentAt?: number) {
    const done = this.meta(digest);
    if (done) return done.attachments;
    if (typeof sentAt !== "number" && !this.firstTry.has(digest)) this.firstTry.set(digest, Date.now());
    const at = { index: -1 };
    try {
      const saved = await this.fill(task, digest, pending, download, at);
      this.firstTry.delete(digest);
      return saved;
    } catch (error) {
      // 401 means DingTalk's access token expired: the next attempt fetches a new one.
      const refused = error instanceof DownloadRefused || (isRefusal(error) && Number((error as any).status) !== 401);
      const expired = Date.now() - (typeof sentAt === "number" ? sentAt : this.firstTry.get(digest)!) > RETRY_WINDOW;
      // Without its status, so drain() retries it instead of reporting a hub refusal.
      if (!refused && !expired) throw new Error("附件暂时无法下载，稍后重试", { cause: error });
      this.firstTry.delete(digest);
      try {
        this.discard(digest);
      } catch {
        // Left for the sweep, which removes a directory without meta.json after a day.
      }
      const reason =
        error instanceof DownloadRefused ? error.message : refused ? "下载码无效或已过期" : "多次重试仍未成功";
      throw new Rejected(`附件下载失败（${at.index >= 0 ? `第 ${at.index + 1} 个：` : ""}${reason}），请重新发送`);
    }
  }

  private async fill(
    task: string,
    digest: string,
    pending: PendingAttachment[],
    download: Download,
    at: { index: number },
  ) {
    const dir = this.dir(digest);
    // A root that already exists keeps its permissions; only directories created here are made private.
    if (!existsSync(this.root)) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      chmodSync(this.root, 0o700);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const progressFile = join(dir, "progress.json");
    let progress: (SavedAttachment & { code: string })[] = [];
    try {
      progress = JSON.parse(readFileSync(progressFile, "utf8"));
      if (!Array.isArray(progress)) progress = [];
    } catch {}
    const saved: SavedAttachment[] = [];
    for (const [index, item] of pending.entries()) {
      const earlier = progress[index];
      if (earlier?.code === item.code && typeof earlier.path === "string" && existsSync(earlier.path)) {
        const { code: _, ...entry } = earlier;
        saved.push(entry);
        continue;
      }
      at.index = index;
      const entry = await this.one(dir, index, item, download);
      saved.push(entry);
      progress[index] = { ...entry, code: item.code };
      progress.length = index + 1;
      writeFileSync(progressFile, JSON.stringify(progress), { mode: 0o600 });
    }
    at.index = -1;
    this.writeMeta(digest, { task, downloadedAt: Date.now(), attachments: saved });
    rmSync(progressFile, { force: true });
    return saved;
  }

  private async one(dir: string, index: number, item: PendingAttachment, download: Download) {
    const number = String(index + 1).padStart(2, "0");
    const temp = join(dir, `.${number}.download`);
    const result = await download(item.code, temp, FILE_LIMIT);
    const type = sniff(head(temp), item.name ?? fallbackName(item, "application/octet-stream"));
    const name = item.name ? cleanName(item.name, fallbackName(item, type)) : fallbackName(item, type);
    const path = join(dir, `${number}-${name}`);
    renameSync(temp, path);
    chmodSync(path, 0o600);
    return {
      path,
      name: (item.name && plain(item.name)) || name,
      kind: item.kind,
      type,
      size: result.size,
      sha256: result.sha256,
      from: item.from,
      ...(item.transcript && { transcript: item.transcript }),
      ...(item.duration !== undefined && { duration: item.duration }),
    } satisfies SavedAttachment;
  }

  // Records the hub's event number once it accepted the task, so the sweep can follow its runs.
  accepted(digest: string, event: number) {
    const meta = this.meta(digest);
    if (meta && meta.event !== event) this.writeMeta(digest, { ...meta, event });
  }

  // Removes directories whose task can no longer need them; anything uncertain is kept for the next sweep.
  async sweep(lookup: ((event: number) => Promise<any>) | null, now = Date.now()) {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const name of names) {
      const dir = join(this.root, name);
      try {
        if (!statSync(dir).isDirectory()) continue;
        const meta = readMeta(dir);
        let remove = false;
        if (!meta) remove = now - statSync(dir).mtimeMs > ORPHAN;
        else if (!Number.isSafeInteger(meta.event)) remove = now - meta.downloadedAt > KEEP;
        else if (lookup) {
          const runs = (await lookup(meta.event!))?.runs;
          if (!Array.isArray(runs)) continue;
          if (!runs.length) remove = now - meta.downloadedAt > KEEP;
          else {
            const finished = runs.map((run: any) =>
              !ENDED.has(run?.state)
                ? NaN
                : typeof run.finishedAt === "number"
                  ? run.finishedAt
                  : Date.parse(String(run.finishedAt ?? "")),
            );
            remove = finished.every(Number.isFinite) && now - Math.max(...finished) > KEEP;
          }
        }
        if (remove) {
          rmSync(dir, { recursive: true, force: true });
          removed.push(name);
        }
      } catch {
        // A failed lookup or unreadable directory waits for the next sweep.
      }
    }
    return removed;
  }
}

function readMeta(dir: string): Meta | null {
  const path = join(dir, "meta.json");
  if (!existsSync(path)) return null;
  try {
    const meta = JSON.parse(readFileSync(path, "utf8"));
    return meta && Array.isArray(meta.attachments) && Number.isFinite(meta.downloadedAt) ? meta : null;
  } catch {
    return null;
  }
}
