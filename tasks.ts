import { createHash } from "node:crypto";
import type { Normalized } from "./message.ts";

// A `/command` or a tag's target names an intent; which agent (if any) takes it is the harness's routing, not the
// bridge's, so any well-formed word goes through. Lowercase only: matching ignores case and harnesses use it in IDs.
// A leading digit is refused so a mistyped answer (`/56 2` for `#56 2`) is not sent as a command.
export const COMMAND = /^[a-z][a-z0-9_-]*$/;
const COMMAND_RULE = "须以小写字母开头，只用小写字母、数字、- 和 _";
export const BOT = "机器人";
export interface TaskSettings {
  enabled: boolean;
  submitters: string[];
  // `#标签` shortcuts: tag text (as typed after #) → intent. Tags are how people type here; intents are ASCII words.
  tags?: Record<string, string>;
}
// `#` followed by a digit is always an answer to an existing question; any other `#word` may be a task tag.
export const ANSWER = /^[#＃]\d/u;
const TAG = /^[#＃](\S+)(?:\s+|$)/u;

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

// Only known settings are accepted, so a typo (`tag` for `tags`, `"false"` for false) fails at startup instead of
// silently changing what the bridge does. `commands` and `standalone` get their own hint: older setups had them.
function checkKeys(settings: object, where: string, allowed: string[]) {
  const old = ["commands", "standalone"].filter((key) => key in settings);
  if (old.length)
    throw new Error(
      `${where} 里的 ${old.join("、")} 已不再使用：任何 /命令 都原样转交，有没有人接、能否不带内容由执行端的规则决定；请删除这些项，或重跑 configure.ts --tasks`,
    );
  const unknown = Object.keys(settings).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${where} 里有认不出的设置 ${unknown.join("、")}，只认 ${allowed.join("、")}`);
  if ("enabled" in settings && typeof settings.enabled !== "boolean")
    throw new Error(`${where} 的 enabled 应为 true 或 false`);
}

// The routing half of TaskSettings: what tasks.json holds. It contains no secrets or staff IDs, so it can be versioned.
export type TaskRouting = Omit<TaskSettings, "submitters">;
// Task settings come from two private files: routing from tasks.json, submitters (staff IDs) from binding.json next to
// the other people. Older setups kept both in config.json's `tasks`; that is still read while the new places are
// unused. Each half may be in only one place, so it is never unclear which copy is in effect.
export function taskSettings(
  config: { tasks?: Partial<TaskSettings> },
  binding: { submitters?: unknown },
  routing?: Partial<TaskRouting> & { submitters?: unknown },
): TaskSettings | undefined {
  const legacy = config.tasks;
  if (legacy) checkKeys(legacy, "config.json 的 tasks", ["enabled", "tags", "submitters"]);
  if (routing !== undefined) {
    if (!routing || typeof routing !== "object" || Array.isArray(routing)) throw new Error("tasks.json 应为对象");
    if ("submitters" in routing) throw new Error("submitters 是员工 ID，应写在 binding.json，不写在 tasks.json");
    checkKeys(routing, "tasks.json", ["enabled", "tags"]);
    if (legacy && Object.keys(legacy).some((key) => key !== "submitters"))
      throw new Error("config.json 的 tasks 与 tasks.json 只能保留一处，请把派单设置并入 tasks.json");
  }
  if (binding.submitters !== undefined && legacy?.submitters !== undefined)
    throw new Error("submitters 同时写在 binding.json 和 config.json 的 tasks 里，请只保留 binding.json");
  const { submitters: legacySubmitters, ...legacyRouting } = legacy ?? {};
  const submitters = binding.submitters ?? legacySubmitters;
  const settings = routing ?? (legacy ? legacyRouting : undefined);
  if (!settings && submitters === undefined) return undefined;
  return { enabled: false, ...settings, submitters: submitters as string[] };
}

// True when the message should go to task intake as a tag (known or not) instead of the answer parser.
export function isTagged(content: string, settings?: TaskSettings) {
  return !!settings?.enabled && !!settings.tags && TAG.test(content) && !ANSWER.test(content);
}
export class Rejected extends Error {}
// A 4xx other than timeout or rate limit: retrying cannot help.
export function isRefusal(error: unknown) {
  const status = Number((error as any)?.status);
  return status >= 400 && status < 500 && ![408, 429].includes(status);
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
export function taskPlan(data: any, message: Normalized, settings: TaskSettings, bot = BOT): TaskPlan {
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
  } else if (settings.tags && TAG.test(request) && !ANSWER.test(request)) {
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
