// Opt-in field capture (`"capture": true` in the private config.json) for confirming the real shape of robot
// callbacks. Records keep the structure, enum-like values and short text prefixes (to match test markers);
// identifiers, download codes and URLs are reduced to their length, file names to their extension.
// Quoted interactive cards (`cardContent`) keep their element types and nesting; each run's `value` is text like any
// other, since a card can carry a private task's body and links.
// Each download code is probed once against the download API; only status, type and size are recorded.
import { appendFileSync, chmodSync } from "node:fs";

const KEEP = new Set([
  "msgtype",
  "msgType",
  "conversationType",
  "type",
  "videoType",
  "isInAtList",
  "isAdmin",
  "isReplyMsg",
  "duration",
  "createAt",
  "createdAt",
  "sessionWebhookExpiredTime",
  "unknownMsgType",
  "elementType",
]);
const TEXT = new Set(["content", "text", "recognition"]);
const TEXT_LIMIT = 60;

const isCode = (key: string) => /downloadcode$/i.test(key);
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'）)\]】]+/giu;

// Returns a redacted copy and collects every download code found (with its JSON path) for probing.
// `card`: inside a quoted card, where `value` holds the card's text.
export function redact(
  value: unknown,
  codes: { path: string; code: string }[] = [],
  path = "$",
  key = "",
  card = false,
): unknown {
  card ||= key === "cardContent";
  if (Array.isArray(value)) return value.map((item, i) => redact(item, codes, `${path}[${i}]`, key, card));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, codes, `${path}.${k}`, k, card)]));
  if (typeof value !== "string") return value;
  if (isCode(key)) {
    codes.push({ path, code: value });
    return `<code len=${value.length}>`;
  }
  if (KEEP.has(key)) return value;
  if (key === "fileName") {
    const ext = /\.([A-Za-z0-9]{1,10})$/.exec(value)?.[1];
    return `<name len=${[...value].length}${ext ? ` ext=${ext.toLowerCase()}` : ""}>`;
  }
  if (TEXT.has(key) || (card && key === "value")) {
    // Mentions are written into rich text as <@dingtalkId>.
    const chars = [...value.replace(/<@[^>\s]+>/g, "<@id>").replace(URL_TEXT, (url) => `<url len=${[...url].length}>`)];
    return chars.length > TEXT_LIMIT ? `${chars.slice(0, TEXT_LIMIT).join("")}…<len=${chars.length}>` : chars.join("");
  }
  return `<str len=${[...value].length}>`;
}

export interface Probe {
  path: string;
  status?: number;
  error?: string;
  // Where the temporary URL points (scheme and host only) and which scheme actually served the range request.
  url?: string;
  via?: string;
  contentType?: string | null;
  size?: string | null;
}

// `download(code)` returns the temporary URL from /v1.0/robot/messageFiles/download.
export async function probe(
  codes: { path: string; code: string }[],
  download: (code: string) => Promise<string>,
): Promise<Probe[]> {
  const results: Probe[] = [];
  const seen = new Map<string, Probe>();
  for (const { path, code } of codes) {
    const known = seen.get(code);
    if (known) {
      results.push({ ...known, path });
      continue;
    }
    let result: Probe;
    try {
      const url = new URL(await download(code));
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`下载链接协议不支持：${url.protocol}`);
      // DingTalk has returned http:// links; try the same link over https first and record which one worked.
      const tries = url.protocol === "http:" ? [new URL(url.href.replace(/^http:/, "https:")), url] : [url];
      let res: Response | undefined, used: URL | undefined, last: unknown;
      for (const target of tries) {
        try {
          used = target;
          res = await fetch(target, { headers: { range: "bytes=0-0" }, signal: AbortSignal.timeout(15000) });
          await res.body?.cancel();
          if (res.ok) break;
        } catch (error) {
          last = error;
        }
      }
      if (!res) throw last instanceof Error ? last : new Error("下载失败");
      const range = res.headers.get("content-range");
      result = {
        path,
        url: `${url.protocol}//${url.hostname}`,
        via: used!.protocol.replace(":", ""),
        status: res.status,
        contentType: res.headers.get("content-type"),
        size: range ? (range.split("/")[1] ?? null) : res.headers.get("content-length"),
      };
    } catch (error) {
      result = { path, error: error instanceof Error ? error.message.slice(0, 200) : "下载失败" };
    }
    seen.set(code, result);
    results.push(result);
  }
  return results;
}

export async function capture(file: string, data: unknown, download: (code: string) => Promise<string>) {
  const codes: { path: string; code: string }[] = [];
  const record: Record<string, unknown> = { receivedAt: new Date().toISOString(), data: redact(data, codes) };
  if (codes.length) record.downloads = await probe(codes, download);
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
