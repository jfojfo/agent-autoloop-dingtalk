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

export function taskRule(agent: string, cwd: string, skill: string, command?: string) {
  return {
    name: command ? `钉钉群任务 /${command}` : "钉钉群任务",
    when: { source: "dingtalk-tasks", types: [command ? `task.${command}.requested` : "task.requested"] },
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
