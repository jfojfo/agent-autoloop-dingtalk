import { createHash } from "node:crypto";
import type { Normalized } from "./message.ts";
import { Rejected } from "./errors.ts";

// A `/command` or a tag's target names an intent; which agent (if any) takes it is the harness's routing, not the
// bridge's, so any well-formed word goes through. Lowercase only: matching ignores case and harnesses use it in IDs.
// A leading digit is refused so a mistyped answer (`/56 2` for `#56 2`) is not sent as a command.
export const COMMAND = /^[a-z][a-z0-9_-]*$/;
const COMMAND_RULE = "须以小写字母开头，只用小写字母、数字、- 和 _";
export interface TaskSettings {
  enabled: boolean;
  submitters: string[];
  // `#标签` shortcuts: tag text (as typed after #) → intent. Tags are how people type here; intents are ASCII words.
  tags?: Record<string, string>;
}
// `#` followed by a digit is always an answer to an existing question; any other `#word` may be a task tag. A full-width
// ＃ (common with Chinese input) counts as #.
const ANSWER = /^[#＃]\d/u;
const TAG = /^[#＃](\S+)(?:\s+|$)/u;
// A `#word` that is not an answer: a task tag, known or not.
const tagged = (text: string, tags?: Record<string, string>) => !!tags && TAG.test(text) && !ANSWER.test(text);

// Throws when a configured tag could be mistaken for an answer or cannot become an event type.
export function checkTags(tags: unknown) {
  if (tags === undefined) return;
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) throw new Error("tasks.tags 应为 { 标签: 命令 }");
  for (const [tag, command] of Object.entries(tags)) {
    if (!tag || /[\s#＃]/u.test(tag) || /^\d/.test(tag))
      throw new Error(`标签 #${tag} 不能为空、以数字开头或含空白和 #`);
    if (typeof command !== "string" || !COMMAND.test(command)) throw new Error(`标签 #${tag} 的命令${COMMAND_RULE}`);
  }
}

// Whether a message goes to the answer parser rather than task intake: it starts with # and is not a tag (known or
// not) of enabled intake. A malformed answer still goes there, so the sender learns the answer format.
export function isAnswer(text: string, settings?: TaskSettings) {
  return /^[#＃]/u.test(text) && !(settings?.enabled && tagged(text, settings.tags));
}
// `#56 2` picks option 2 (0-based 1) of question 56, `#56 改成明天` answers it in words.
export function answerOf(text: string): { id: number; value: { choice: number } | { text: string } } | undefined {
  const match = /^[#＃]([1-9]\d*)\s+([\s\S]+)$/u.exec(text);
  if (!match) return undefined;
  const value = /^\d+$/.test(match[2]) ? { choice: Number(match[2]) - 1 } : { text: match[2].trim() };
  return { id: Number(match[1]), value };
}

export interface TaskPlan {
  digest: string;
  // The `/command` or tag target, and how the sender wrote it (`/claude`, `#素材`); both absent for a plain request.
  intent?: string;
  via?: string;
  request: string;
  base: Record<string, unknown>;
  quoted?: { msgType: string; text?: string };
}
export const QUOTE_LIMIT = 1000;
const QUOTE_CUT = "（引用原文过长，已截断）";
export const ATTACHMENT_LIMIT = 10;

// Everything decided from the message alone, before any attachment is downloaded.
export function taskPlan(data: any, message: Normalized, settings: TaskSettings, bot: string): TaskPlan {
  // Group messages must @ the bot; a one-to-one chat with the bot is addressed to it already.
  if (data.conversationType !== "1" && data.isInAtList !== true) throw new Rejected(`创建任务需要在群里 @${bot}`);
  if (!settings.submitters.includes(data.senderStaffId)) throw new Rejected("你不在允许发起任务的名单中");
  if (typeof data.msgId !== "string" || !data.msgId.trim()) throw new Rejected("消息缺少业务编号，未创建任务");
  const files = message.attachments.length;
  if (message.unsupported && !files && !message.text) throw new Rejected("暂不支持这种消息类型，请发文字、图片或文件");
  if (files > ATTACHMENT_LIMIT)
    throw new Rejected(`一条消息最多 ${ATTACHMENT_LIMIT} 个附件，这条有 ${files} 个，请分开发送`);
  let request = message.text.replace(/^新任务(?:\s+|$)/u, "").trim();
  // No intent: the harness's default task. `/command` may stand alone or carry a bare number (`/status`, `/why 64`);
  // a tag files content, and a plain message is the request itself, so both need text or files.
  let intent: string | undefined;
  let via: string | undefined;
  let alone = false;
  // A full-width ／ (common with Chinese input) counts as /, as ＃ already does for tags and answers.
  if (/^[/／]/u.test(request)) {
    const command = /^[/／](\S*)/u.exec(request)![1].toLowerCase();
    if (!command) throw new Rejected(`请在 / 后写命令，或直接 @${bot} 发送任务需求`);
    if (/^\d/.test(command)) throw new Rejected("回答已有问题请用 #问题编号 答案；命令以字母开头");
    if (!COMMAND.test(command)) throw new Rejected(`认不出命令 /${command}：命令${COMMAND_RULE}`);
    intent = command;
    via = `/${command}`;
    alone = true;
    request = request.slice(command.length + 1).trim();
  } else if (settings.tags && tagged(request, settings.tags)) {
    const [whole, tag] = TAG.exec(request)!;
    intent = Object.hasOwn(settings.tags, tag) ? settings.tags[tag] : undefined;
    if (!intent)
      throw new Rejected(
        `未知标签 #${tag}，可用：${Object.keys(settings.tags)
          .map((t) => `#${t}`)
          .join("、")}；回答已有问题请用 #问题编号 答案`,
      );
    via = `#${tag}`;
    request = request.slice(whole.length).trim();
  }
  // With attachments the files are the request, so empty text is fine (the agent decides or asks).
  if ((!alone && !files && (!request || /^\d+$/.test(request))) || /^(?:[#＃]\d|绑定(?:\s|$))/u.test(request))
    throw new Rejected(`请 @${bot} 发送任务需求；回答已有问题请用 #问题编号 答案`);
  const digest = createHash("sha256")
    .update(JSON.stringify([data.senderCorpId, data.robotCode, data.conversationId, data.msgId]))
    .digest("hex");
  let quoted = message.quoted;
  if (quoted?.text !== undefined && [...quoted.text].length > QUOTE_LIMIT)
    quoted = { ...quoted, text: [...quoted.text].slice(0, QUOTE_LIMIT).join("") + QUOTE_CUT };
  return {
    digest,
    ...(intent && { intent, via }),
    request,
    base: {
      by: data.senderStaffId,
      conversationId: data.conversationId,
      messageId: data.msgId,
      ...(typeof data.createAt === "number" && Number.isFinite(data.createAt) && { sentAt: data.createAt }),
    },
    ...(quoted && { quoted }),
  };
}
