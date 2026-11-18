import { createHash } from "node:crypto";

// Commands are registered agent IDs; lowercase only, because matching ignores case and the ID becomes an event type.
export const COMMAND = /^[a-z0-9][a-z0-9_-]*$/;
export const BOT = "机器人";
export interface TaskSettings {
  enabled: boolean;
  submitters: string[];
  commands?: string[];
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
}
export class Rejected extends Error {}

export function taskEvent(data: any, settings: TaskSettings, bot = BOT): TaskEvent {
  if (data.isInAtList !== true) throw new Rejected(`创建任务需要在群里 @${bot}`);
  if (!settings.submitters.includes(data.senderStaffId)) throw new Rejected("你不在允许发起任务的名单中");
  if (data.msgtype !== "text") throw new Rejected(`目前只支持纯文字任务，请 @${bot} 发送文字需求`);
  if (typeof data.msgId !== "string" || !data.msgId.trim()) throw new Rejected("消息缺少业务编号，未创建任务");
  let request = typeof data.text?.content === "string" ? data.text.content.trim() : "";
  request = request.replace(/^新任务(?:\s+|$)/u, "").trim();
  let type: TaskEvent["type"] = "task.requested";
  if (request.startsWith("/")) {
    const command = /^\/(\S+)(?:\s+|$)/u.exec(request)?.[1].toLowerCase() ?? "";
    if (!settings.commands?.includes(command))
      throw new Rejected(
        settings.commands?.length
          ? `未启用 /${command} 派单，可用：${settings.commands.map((c) => `/${c}`).join("、")}`
          : "未启用命令派单，请直接写需求",
      );
    type = `task.${command}.requested`;
    request = request.slice(command.length + 1).trim();
  }
  if (!request || /^\d+$/.test(request) || /^(?:#|绑定(?:\s|$))/.test(request))
    throw new Rejected(`请 @${bot} 发送任务需求；回答已有问题请用 #问题编号 答案`);
  const digest = createHash("sha256")
    .update(JSON.stringify([data.senderCorpId, data.robotCode, data.conversationId, data.msgId]))
    .digest("hex");
  const detail = JSON.stringify({
    request,
    by: data.senderStaffId,
    conversationId: data.conversationId,
    messageId: data.msgId,
    ...(typeof data.createAt === "number" && Number.isFinite(data.createAt) && { sentAt: data.createAt }),
  });
  if ([...detail].length > 4000) throw new Rejected("任务文字和消息资料合计超过 4000 字，请缩短后再发");
  return {
    id: `dt-message:${digest}`,
    type,
    subject: `dt-task:${digest}`,
    summary: "钉钉群内新任务",
    detail,
  };
}

export function taskFeedback(event: TaskEvent, accepted: TaskAck) {
  const tag = `T-${event.subject.slice("dt-task:".length, "dt-task:".length + 12)}`;
  const command = /^task\.(.+)\.requested$/.exec(event.type)?.[1];
  const target = command ? `（/${command}）` : "";
  if (accepted.routed.length) return `任务 ${tag} 已交给 Autoloop${target}，正在排队；需要你决定时会发送问题卡片`;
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
    tell: "always",
    channels: ["dingtalk-interactive"],
  };
}
