// Robot callbacks in every shape confirmed on a real app (agent-autoloop-dingtalk-message-capture.md in the deployment docs/plans, section C), reduced to the text
// used for routing and the attachments still to download.
export type AttachmentKind = "image" | "file" | "audio" | "video";
export interface PendingAttachment {
  kind: AttachmentKind;
  code: string;
  name?: string;
  from: "message" | "quote";
  duration?: number;
  transcript?: string;
  videoType?: string;
}
export interface Normalized {
  // Routing and request text: trimmed, with the leading bot mention removed.
  text: string;
  attachments: PendingAttachment[];
  quoted?: { msgType: string; text?: string };
  // A message type this bridge does not read, kept for the refusal.
  unsupported?: string;
}

const QUOTED: Record<string, AttachmentKind> = { file: "file", picture: "image", audio: "audio", video: "video" };

// Interactive card quotes carry `content.cardContent`.
// The card title is a top-level `TEXT`; the Markdown body is a
// `RICHTEXT` whose children are `TEXT` runs plus `MARKDOWN` tables. The runs carry no block information:
// headings, paragraphs, bold and code all arrive as `TEXT`, a list item starts with a lone `"•"` run, a soft line
// break has already become a space, and runs split by inline formatting keep their own spaces. So:
// - top-level elements, `"•"` runs and `MARKDOWN` tables start a new line; tables lose DingTalk's `\` escapes;
// - two `TEXT` runs share a line when the text shows they continue each other (a space at the seam, or punctuation
//   that cannot end or start a line there), otherwise the next run starts a new line. A run glued without either
//   (`中文**粗体**中文`) is split onto its own line rather than ever merging two sentences.
const JOIN_AFTER = /[\s：:，,、；;（(「『“‘《【\[]$/u;
const JOIN_BEFORE = /^[\s：:，,、；;。.！!？?）)」』”’》】\]（(…]/u;
const BULLET = "•";

function cardBlock(node: unknown): string {
  if (Array.isArray(node)) return node.map(cardBlock).filter(Boolean).join("\n");
  if (!node || typeof node !== "object") return "";
  const { elementType, value, children } = node as { elementType?: unknown; value?: unknown; children?: unknown };
  if (Array.isArray(children)) return cardRuns(children);
  if (typeof value !== "string") return "";
  return (elementType === "MARKDOWN" ? unescapeMarkdown(value) : value).trim();
}

function cardRuns(children: unknown[]): string {
  const lines: string[] = [];
  // The last run was a TEXT run that later TEXT runs may continue on the same line.
  let open = false;
  for (const child of children) {
    const { elementType, value, children: nested } = (child ?? {}) as Record<string, unknown>;
    if (Array.isArray(nested) || elementType === "MARKDOWN" || typeof value !== "string") {
      const block = cardBlock(child);
      if (block) lines.push(block);
      open = false;
      continue;
    }
    if (value.trim() === BULLET) {
      lines.push(`${BULLET} `);
      open = true;
      continue;
    }
    const last = lines.length - 1;
    if (open && (lines[last].endsWith(`${BULLET} `) || JOIN_AFTER.test(lines[last]) || JOIN_BEFORE.test(value)))
      lines[last] += lines[last].endsWith(`${BULLET} `) ? value.trimStart() : value;
    else lines.push(value);
    open = true;
  }
  return lines
    .map((line) => line.replace(/[ \t]+/gu, (m) => (m.length > 1 ? " " : m)).trim())
    .filter((line) => line && line !== BULLET)
    .join("\n");
}

// DingTalk returns table Markdown with every punctuation character backslash-escaped (`1\\.226`, `\\-1\\.45\\%`).
const unescapeMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, "$1");

const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const seconds = (value: unknown) => {
  const n = Number(value);
  return value !== undefined && value !== null && value !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
};

export function normalize(data: any): Normalized {
  const content = data?.content && typeof data.content === "object" ? data.content : {};
  const group = data?.conversationType === "2";
  const attachments: PendingAttachment[] = [];
  const add = (item: Omit<PendingAttachment, "code"> & { code: unknown }) => {
    const code = str(item.code);
    if (!code || attachments.some((a) => a.code === code)) return;
    attachments.push(
      Object.fromEntries(
        Object.entries({ ...item, code }).filter(([, v]) => v !== undefined),
      ) as unknown as PendingAttachment,
    );
  };
  let text = "";
  let unsupported: string | undefined;
  // Whether a leading `@名字` may still be the bot mention (group rich text whose mention segment was not seen).
  let named = false;
  switch (data?.msgtype) {
    case "text":
      text = str(data.text?.content) ?? "";
      break;
    case "richText": {
      named = group;
      const parts = Array.isArray(content.richText) ? content.richText : [];
      let first = true;
      let skipped = false;
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "picture") add({ kind: "image", code: part.downloadCode, from: "message" });
        else if (typeof part.text === "string") {
          // Group pictures with text start with a segment holding only `@机器人名`, possibly glued to the next one.
          if (first && group && /^\s*@\S+\s*$/u.test(part.text)) {
            first = false;
            skipped = true;
            continue;
          }
          text += part.text;
        }
        first = false;
      }
      if (skipped) named = false;
      break;
    }
    case "picture":
      add({ kind: "image", code: content.downloadCode, from: "message" });
      break;
    case "file":
      add({ kind: "file", code: content.downloadCode, name: str(content.fileName), from: "message" });
      break;
    case "audio":
      add({
        kind: "audio",
        code: content.downloadCode,
        from: "message",
        transcript: str(content.recognition)?.trim() || undefined,
        duration: seconds(content.duration),
      });
      break;
    case "video":
      add({
        kind: "video",
        code: content.downloadCode,
        from: "message",
        duration: seconds(content.duration),
        videoType: str(content.videoType),
      });
      break;
    default:
      // Without a msgtype, plain text is still text; anything else is a type this bridge does not read.
      if (data?.msgtype === undefined && typeof data?.text?.content === "string") text = data.text.content;
      else unsupported = str(data?.msgtype) ?? "unknown";
  }
  let quoted: Normalized["quoted"];
  // Rich text replies carry the quote in `content`, plain text replies in `text` (both confirmed by capture).
  const replied = content.repliedMsg ?? data?.text?.repliedMsg;
  if (replied && typeof replied === "object" && typeof replied.msgType === "string") {
    const inner = replied.content && typeof replied.content === "object" ? replied.content : {};
    const kind = Object.hasOwn(QUOTED, replied.msgType) ? QUOTED[replied.msgType] : undefined;
    if (kind && str(inner.downloadCode))
      add({
        kind,
        code: inner.downloadCode,
        name: str(inner.fileName),
        from: "quote",
        duration: seconds(inner.duration),
        transcript: str(inner.recognition)?.trim() || undefined,
        videoType: str(inner.videoType),
      });
    quoted = { msgType: replied.msgType };
    if (replied.msgType === "text" && typeof inner.text === "string") quoted.text = inner.text.trim();
    else if (replied.msgType === "interactiveCard") {
      const text = cardBlock(inner.cardContent);
      if (text) quoted.text = text;
    }
  }
  return {
    // Plain group text arrives with the mention already removed; a leading `@` there is the sender's own text.
    text: stripMention(text, named),
    attachments,
    ...(quoted && { quoted }),
    ...(unsupported && { unsupported }),
  };
}

// Only the very start: `<@dingtalkId>` (reply text), or else for group rich text one `@名字` followed by whitespace.
// A reply's `<@dingtalkId>` is the bot mention itself, so a following `@名字` is the sender's own text.
export function stripMention(text: string, named: boolean) {
  const value = text.trim();
  const reply = /^<@[^>\s]*>\s*/u.exec(value);
  if (reply) return value.slice(reply[0].length).trim();
  return (named ? value.replace(/^@\S+\s+/u, "").replace(/^@\S+$/u, "") : value).trim();
}
