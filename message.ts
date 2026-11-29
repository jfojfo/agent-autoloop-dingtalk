// Robot callbacks in every shape confirmed on a real app (agent-autoloop-dingtalk-message-capture.md in the deployment docs/plans, section C), reduced to the text
// used for routing and the attachments still to download.
import { Rejected } from "./errors.ts";

// A callback as received: a card action or a robot message.
export interface Incoming {
  kind: "card" | "robot";
  data: any;
}
// A conversation a card can go to: one-to-one chat between the bot and a staff ID, or a group. `null` wherever a
// Space is taken means the bound group.
export interface Space {
  kind: "robot" | "group";
  id: string;
}
export const sameSpace = (a: Space, b: Space) => a.kind === b.kind && a.id === b.id;
// The conversation an allowed robot message came from: the sender's one-to-one chat with the bot, or its group.
export const spaceOf = (d: any): Space =>
  d.conversationType === "1" ? { kind: "robot", id: d.senderStaffId } : { kind: "group", id: d.conversationId };

// A robot message from this organization and robot, sent in a group the bot is in or in a one-to-one chat with it.
// Whether that group may use the bot is the bridge's call; the sender is checked separately against
// submitters/answerers.
export function fromOurBot(d: any, ours: { corpId: string; robotCode: string }) {
  return (
    !!d &&
    typeof d === "object" &&
    d.senderCorpId === ours.corpId &&
    d.chatbotCorpId === ours.corpId &&
    d.robotCode === ours.robotCode &&
    typeof d.conversationId === "string" &&
    !!d.conversationId &&
    (d.conversationType === "2" || d.conversationType === "1")
  );
}
// A card action by a staff ID (`userId`) of this organization on a card instance (`outTrackId`).
export function fromOurCorp(d: any, corpId: string) {
  return !!d && d.corpId === corpId && d.userIdType === 1 && typeof d.outTrackId === "string";
}
// What a card action chose: an option (0-based, written as the card sends it, without leading zeros) or submitted text.
export function cardAction(d: any): { choice: number } | { text: string } {
  let params;
  try {
    params = JSON.parse(d.content).cardPrivateData?.params;
  } catch {}
  if (params?.action === "choice" && /^(?:0|[1-9]\d*)$/.test(String(params.choice)))
    return { choice: Number(params.choice) };
  if (params?.action === "text" && typeof params.text === "string") return { text: params.text.trim() };
  throw new Rejected("无法识别卡片操作");
}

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
// DingTalk sends the rendered card, not its Markdown: the title is a
// top-level `TEXT`, the body a `RICHTEXT` whose children are
// - `TEXT` runs: headings, paragraphs, bold and code alike, with no block boundaries; a soft line break is already
//   a space, runs split by inline formatting keep their own spaces, and a list item starts with a lone `"•"` run;
// - `LINK` runs: the URL only, right after the `TEXT` run holding the link text;
// - `MARKDOWN`: a table, every punctuation character backslash-escaped (links inside it are already gone);
// - `UNKNOWN`: a block quote, as JSON whose `content[].data.text` holds the text.
// The quote is handed to the agent as Markdown: list items become `- `, links `[text](url)`, block quotes `> `,
// tables stay tables. Two `TEXT` runs share a line when the text shows they continue each other (a space at the
// seam, or punctuation that cannot end or start a line there); otherwise the next run starts a new line, so a run
// glued without either (`中文**粗体**中文`) is split onto its own line rather than ever merging two sentences.
// Exact formatting is not the goal: the cards we send carry their source in visible text, so the agent can look up
// the original when it needs more than the quote.
const JOIN_AFTER = /[\s：:，,、；;（(「『“‘《【\[]$/u;
const JOIN_BEFORE = /^[\s：:，,、；;。.！!？?）)」』”’》】\]（(…]/u;
const BULLET = "•";

function cardBlock(node: unknown): string {
  if (Array.isArray(node)) return node.map(cardBlock).filter(Boolean).join("\n");
  if (!node || typeof node !== "object") return "";
  const { children } = node as { children?: unknown };
  return cardRuns(Array.isArray(children) ? children : [node]);
}

function cardRuns(children: unknown[]): string {
  const lines: string[] = [];
  // The line still open for inline runs, where its last run starts (for wrapping it in a link), and whether it is a
  // list item with no text yet.
  let line: string | undefined;
  let runStart = 0;
  let fresh = false;
  const close = () => {
    if (line !== undefined) lines.push(line);
    line = undefined;
  };
  const block = (text: string) => {
    close();
    if (text) lines.push(text);
  };
  for (const child of children) {
    const { elementType, value, children: nested } = (child ?? {}) as Record<string, unknown>;
    if (Array.isArray(nested)) block(cardRuns(nested));
    else if (typeof value !== "string") continue;
    else if (elementType === "MARKDOWN") block(unescapeMarkdown(value).trim());
    else if (elementType === "UNKNOWN") {
      const text = unknownText(value);
      block(
        text &&
          text
            .split("\n")
            .map((part) => `> ${part}`)
            .join("\n"),
      );
    } else if (elementType === "LINK") {
      const url = value.trim();
      if (!url) continue;
      const run = line?.slice(runStart) ?? "";
      if (line !== undefined && run.trim()) {
        const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(run)!;
        line = `${line.slice(0, runStart)}${lead}[${body}](${url})${trail}`;
      } else if (line !== undefined) line += `<${url}>`;
      else line = `<${url}>`;
      runStart = line.length;
      fresh = false;
    } else if (value.trim() === BULLET) {
      close();
      line = "- ";
      runStart = line.length;
      fresh = true;
    } else if (line !== undefined && (fresh || JOIN_AFTER.test(line) || JOIN_BEFORE.test(value))) {
      runStart = line.length;
      line += fresh ? value.trimStart() : value;
      fresh = false;
    } else {
      close();
      line = value;
      runStart = 0;
      fresh = false;
    }
  }
  close();
  return lines
    .map((text) => text.replace(/[ \t]{2,}/gu, " ").trim())
    .filter((text) => text && text !== "-")
    .join("\n");
}

// DingTalk returns table Markdown with every punctuation character backslash-escaped (`1\\.226`, `\\-1\\.45\\%`).
const unescapeMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, "$1");

// `UNKNOWN` elements hold JSON (seen: a block quote, `{"content":[{"data":{"text":"…"},"type":"text"}]}`); every
// `text` string in it is kept, anything that is not such JSON is kept as plain text, and other JSON is dropped.
function unknownText(value: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return /^\s*[[{]/u.test(value) ? "" : value.trim();
  }
  const texts: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object")
      for (const [key, item] of Object.entries(node)) {
        if (key === "text" && typeof item === "string") texts.push(item);
        else walk(item);
      }
  };
  walk(parsed);
  return texts.join("").trim();
}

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
  // Rich text replies carry the quote in `content`, plain text replies in `text` (both confirmed by capture); other
  // adapters have also seen it under an empty top-level key (open-dingtalk/dingtalk-stream-sdk-go#22).
  const replied = content.repliedMsg ?? data?.text?.repliedMsg ?? data?.[""]?.repliedMsg;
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
    let text: string | undefined;
    switch (replied.msgType) {
      case "text":
        text = str(inner.text) ?? str(inner.content);
        break;
      case "markdown":
        text = str(inner.text) ?? str(inner.content);
        break;
      case "richText": {
        // Not yet captured; segments as other adapters report them: `{ text }` / `{ type: "picture", downloadCode }`
        // like a direct message, or `{ msgType, content }`.
        const parts: string[] = [];
        for (const part of Array.isArray(inner.richText) ? inner.richText : []) {
          if (!part || typeof part !== "object") continue;
          const type = part.type ?? part.msgType;
          const body = part.content && typeof part.content === "object" ? part.content : {};
          if (type === "picture") add({ kind: "image", code: part.downloadCode ?? body.downloadCode, from: "quote" });
          else parts.push(str(part.text) ?? str(part.content) ?? str(body.text) ?? "");
        }
        text = parts.join("");
        break;
      }
      case "interactiveCard":
        // Cards seen elsewhere with only a short text or title when the body is missing.
        text = cardBlock(inner.cardContent) || str(inner.text) || str(inner.title);
        break;
    }
    if (text?.trim()) quoted.text = text.trim();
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
