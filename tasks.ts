import { createHash } from "node:crypto";
import type { Normalized } from "./message.ts";
import type { SavedAttachment } from "./attachments.ts";

// Commands are registered agent IDs; lowercase only, because matching ignores case and the ID becomes an event type.
export const COMMAND = /^[a-z0-9][a-z0-9_-]*$/;
export const BOT = "机器人";
export interface TaskSettings {
  enabled: boolean;
  submitters: string[];
  commands?: string[];
  // `#标签` shortcuts: tag text (as typed after #) → command word that names the event type.
  tags?: Record<string, string>;
  // Commands that may be sent alone (`/status`) or with a bare number (`/why 64`). Listed here, not in `commands`, so
  // configure.ts never rewrites them.
  standalone?: string[];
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
    if (typeof command !== "string" || !COMMAND.test(command))
      throw new Error(`标签 #${tag} 的命令只能用小写字母、数字、- 和 _`);
  }
}

// Throws unless every standalone command is a valid command word.
export function checkStandalone(list: unknown) {
  if (list === undefined) return;
  if (!Array.isArray(list)) throw new Error("tasks.standalone 应为命令数组");
  for (const command of list)
    if (typeof command !== "string" || !COMMAND.test(command))
      throw new Error(`单独命令 /${command} 只能用小写字母、数字、- 和 _`);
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
  if (routing !== undefined) {
    if (!routing || typeof routing !== "object" || Array.isArray(routing)) throw new Error("tasks.json 应为对象");
    if ("submitters" in routing) throw new Error("submitters 是员工 ID，应写在 binding.json，不写在 tasks.json");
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
export interface TaskEvent {
  id: string;
  type: "task.requested" | `task.${string}.requested`;
  subject: string;
  summary: string;
  detail: string;
}
export interface TaskAck {
  event: number;
  duplicate?: boolean;
  routed: readonly string[];
  paused?: readonly string[];
  // Autoloop run numbers now holding the event, looked up right after submission (same numbers as `agent-autoloop why`).
  runs?: readonly number[];
}
export class Rejected extends Error {}
// A 4xx other than timeout or rate limit: retrying cannot help.
export function isRefusal(error: unknown) {
  const status = Number((error as any)?.status);
  return status >= 400 && status < 500 && ![408, 429].includes(status);
}

export interface TaskPlan {
  digest: string;
  type: TaskEvent["type"];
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
  let type: TaskEvent["type"] = "task.requested";
  let alone = false;
  if (request.startsWith("/")) {
    const command = /^\/(\S+)(?:\s+|$)/u.exec(request)?.[1].toLowerCase() ?? "";
    alone = settings.standalone?.includes(command) ?? false;
    if (!alone && !settings.commands?.includes(command))
      throw new Rejected(
        settings.commands?.length
          ? `未启用 /${command} 派单，可用：${[...settings.commands, ...(settings.standalone ?? [])].map((c) => `/${c}`).join("、")}`
          : "未启用命令派单，请直接写需求",
      );
    type = `task.${command}.requested`;
    request = request.slice(command.length + 1).trim();
  } else if (settings.tags && TAG.test(request) && !ANSWER.test(request)) {
    const [whole, tag] = TAG.exec(request)!;
    const command = Object.hasOwn(settings.tags, tag) ? settings.tags[tag] : undefined;
    if (!command)
      throw new Rejected(
        `未知标签 #${tag}，可用：${Object.keys(settings.tags)
          .map((t) => `#${t}`)
          .join("、")}；回答已有问题请用 #问题编号 答案`,
      );
    type = `task.${command}.requested`;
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
    type,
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

export function eventId(plan: Pick<TaskPlan, "digest">) {
  return `dt-message:${plan.digest}`;
}

export function taskEvent(plan: TaskPlan, attachments: readonly SavedAttachment[] = []): TaskEvent {
  const detail = JSON.stringify({
    request: plan.request,
    ...plan.base,
    ...(attachments.length && { attachments }),
    ...(plan.quoted && { quoted: plan.quoted }),
  });
  if ([...detail].length > 4000) throw new Rejected("任务文字和消息资料合计超过 4000 字，请缩短后再发");
  return {
    id: eventId(plan),
    type: plan.type,
    subject: `dt-task:${plan.digest}`,
    summary: "钉钉群内新任务",
    detail,
  };
}

// Run numbers from `GET /v1/events/<id>`, ascending; anything malformed is dropped.
export function runsOf(status: any): number[] {
  return (Array.isArray(status?.runs) ? status.runs : [])
    .map((run: any) => run?.run)
    .filter((run: unknown): run is number => Number.isSafeInteger(run) && (run as number) > 0)
    .sort((a: number, b: number) => a - b);
}

export function taskFeedback(event: TaskEvent, accepted: TaskAck, settings?: TaskSettings) {
  const runs = accepted.runs ?? [];
  const tag = runs.length ? runs.join("、") : `T-${event.subject.slice("dt-task:".length, "dt-task:".length + 12)}`;
  const why = runs.length && settings?.standalone?.includes("why") ? `；查看进展：/why ${runs[0]}` : "";
  const command = /^task\.(.+)\.requested$/.exec(event.type)?.[1];
  const label = command && Object.entries(settings?.tags ?? {}).find(([, c]) => c === command)?.[0];
  const target = label ? `（#${label}）` : command ? `（/${command}）` : "";
  if (accepted.routed.length) return `任务 ${tag} 已交给 Autoloop${target}，正在排队；需要你决定时会发送问题卡片${why}`;
  if (accepted.paused?.length) return `任务 ${tag} 已记录，但执行规则暂停，当前不会执行；恢复后需本人决定是否补跑`;
  return `任务 ${tag} 已记录，但没有执行规则，请检查来源配置`;
}

export const TASK_SOURCE = "dingtalk-tasks";
const COMMAND_RULE = "钉钉群任务 /";

// Expands `--commands`: `all` lists every registered agent (hub agent IDs are always valid command words), `name=agentId`
// gives an agent a shorter or different command word, and a bare ID maps to itself. Explicit entries override `all`.
export function parseCommands(spec: string, agents: Record<string, unknown>) {
  const commands = new Map<string, string>();
  const explicit = new Set<string>();
  for (const token of spec.split(",").map((part) => part.trim())) {
    if (!token) continue;
    if (token === "all") {
      for (const id of Object.keys(agents)) if (!explicit.has(id)) commands.set(id, id);
      continue;
    }
    const [command, agent = command, extra] = token.split("=").map((part) => part.trim());
    if (extra !== undefined || !agent) throw new Error(`命令写法不对：${token}，应为 ID 或 命令=AgentID`);
    if (!Object.hasOwn(agents, agent)) throw new Error(`命令 /${command} 对应的 Agent ${agent} 尚未登记`);
    if (explicit.has(command) && commands.get(command) !== agent)
      throw new Error(`命令 /${command} 同时指向了 ${commands.get(command)} 和 ${agent}`);
    explicit.add(command);
    commands.set(command, agent);
  }
  if (!commands.size) throw new Error("--commands 没有得到任何可用命令");
  for (const command of commands.keys())
    if (!COMMAND.test(command)) throw new Error(`命令 /${command} 只能用小写字母、数字、- 和 _`);
  return commands;
}

export function isCommandRule(rule: any) {
  return typeof rule?.name === "string" && rule.name.startsWith(COMMAND_RULE) && rule.when?.source === TASK_SOURCE;
}

export function taskRule(agent: string, cwd: string, skill: string, command?: string) {
  return {
    name: command ? `${COMMAND_RULE}${command}` : "钉钉群任务",
    when: { source: TASK_SOURCE, types: [command ? `task.${command}.requested` : "task.requested"] },
    to: agent,
    cwd,
    skill,
    group: "dingtalk-tasks",
    parallel: 1,
    resume: false,
    // Results arrive as the agent's own notice cards (task/SKILL.md); "always" would add a duplicate summary card.
    tell: "needed",
    channels: ["dingtalk-interactive"],
  };
}
