// The bridge's settings and every check of them. They come from three private files: config.json (keys, installation,
// local options), binding.json (the organization, the bound group and the people) and tasks.json (task intake, free of
// secrets and staff IDs so it can be versioned). A mistake stops the bridge at startup with what to fix.
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { checkIntents } from "./autoloop.ts";
import { agentHome, readJson } from "./home.ts";
import { checkTags, type TaskSettings } from "./tasks.ts";

export const BOT = "机器人";

// Groups besides the bound one. "confirm" (default): a new group asks the owner first; "any": every group the bot is
// in; a list: only these conversation IDs.
export type GroupPolicy = "confirm" | "any" | string[];

// What the bridge works from.
export interface Config {
  installation: string;
  corpId: string;
  conversationId: string;
  answerers: string[];
  robotCode: string;
  // The bot's name in its groups, shown in hints; BOT when not set.
  botName?: string;
  tasks?: TaskSettings;
  // Absolute directory for downloaded attachments; without it (or without the download port) attachments are refused.
  attachmentsDir?: string;
  // The installation directory: attachment paths inside it reach agents relative to it ($AGENT_AUTOLOOP_HOME).
  installDir?: string;
  // The staff ID of whoever owns this installation: decides which other groups may use the bot.
  owner?: string;
  groups?: GroupPolicy;
}
// Everything the service needs besides: how it reaches the hub and DingTalk.
export interface Settings extends Config {
  botName: string;
  attachmentsDir: string;
  installDir: string;
  hubUrl: string;
  channelKey: string;
  sourceKey?: string;
  templateId: string;
  capture?: boolean;
}

export function checkGroups(policy: unknown) {
  if (policy === undefined || policy === "confirm" || policy === "any") return;
  if (!Array.isArray(policy) || policy.some((id) => typeof id !== "string" || !id.trim()))
    throw new Error('groups 应为 "confirm"、"any" 或群 conversationId 数组');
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

// The routing half of TaskSettings: what tasks.json holds.
export type TaskRouting = Omit<TaskSettings, "submitters">;
// Task settings: routing from tasks.json, submitters (staff IDs) from binding.json next to the other people. Older
// setups kept both in config.json's `tasks`; that is still read while the new places are unused. Each half may be in
// only one place, so it is never unclear which copy is in effect.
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

// Reads and checks the private directory `home` of a bound and configured bridge.
export function loadSettings(home: string): Settings {
  const file = readJson(join(home, "config.json"));
  const binding = readJson(join(home, "binding.json"));
  const tasksFile = join(home, "tasks.json");
  // binding.json wins over config.json for a setting written in both, as it always has.
  const { tasks: _legacy, submitters: _submitters, ...merged } = { ...file, ...binding };
  // Agents of different rules run in different directories, so attachments live at one absolute path.
  const { attachmentsDir } = merged;
  if (attachmentsDir !== undefined && (typeof attachmentsDir !== "string" || !isAbsolute(attachmentsDir)))
    throw new Error("attachmentsDir 应为绝对路径");
  const settings: Settings = {
    ...merged,
    botName: merged.botName ?? BOT,
    tasks: taskSettings(file, binding, existsSync(tasksFile) ? readJson(tasksFile) : undefined),
    installDir: agentHome,
    attachmentsDir: resolve(attachmentsDir ?? join(agentHome, "dingtalk-attachments")),
  };
  if (
    !settings.installation ||
    !settings.channelKey ||
    !settings.templateId ||
    !settings.answerers?.length ||
    !settings.conversationId ||
    !settings.corpId
  )
    throw new Error("适配程序配置不完整");
  const tasks = settings.tasks;
  if (
    tasks?.enabled &&
    (!settings.sourceKey ||
      !Array.isArray(tasks.submitters) ||
      !tasks.submitters.length ||
      tasks.submitters.some((id) => typeof id !== "string" || !id.trim()))
  )
    throw new Error("群内派单需要独立来源密钥和发起者名单（binding.json 的 submitters）");
  checkTags(tasks?.tags);
  checkIntents(tasks?.tags);
  checkGroups(settings.groups);
  if (settings.owner !== undefined && (typeof settings.owner !== "string" || !settings.owner.trim()))
    throw new Error("owner 应为管理员的钉钉员工 ID");
  return settings;
}
