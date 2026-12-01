// The bridge's settings and every check of them. They come from three private files: config.json (keys, installation,
// local options), binding.json (the organization, the bound group and the people) and tasks.json (task intake, free of
// secrets and staff IDs so it can be versioned). Each setting has one place; a mistake, an unknown setting or one in the
// wrong file stops the bridge at startup with what to fix.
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

// Lists are matched with `includes`, which on a string would match any part of an ID.
const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string" && !!id.trim());

// The routing half of TaskSettings: what tasks.json holds.
export type TaskRouting = Omit<TaskSettings, "submitters">;
// Task settings: routing from tasks.json, submitters (staff IDs) from binding.json next to the other people.
export function taskSettings(
  binding: { submitters?: unknown },
  routing?: Partial<TaskRouting> & { submitters?: unknown },
): TaskSettings | undefined {
  if (routing !== undefined) {
    if (!routing || typeof routing !== "object" || Array.isArray(routing)) throw new Error("tasks.json 应为对象");
    if ("submitters" in routing) throw new Error("submitters 是员工 ID，应写在 binding.json，不写在 tasks.json");
    checkKeys(routing, "tasks.json", ["enabled", "tags"]);
  }
  if (!routing && binding.submitters === undefined) return undefined;
  if (binding.submitters !== undefined && !isIdList(binding.submitters))
    throw new Error("binding.json 的 submitters 应为员工 ID 数组");
  return { enabled: false, ...routing, submitters: (binding.submitters as string[] | undefined) ?? [] };
}

// Which file holds which setting; each setting has exactly one place.
const PLACES = {
  "config.json": [
    "installation",
    "hubUrl",
    "channelKey",
    "sourceKey",
    "templateId",
    "capture",
    "botName",
    "groups",
    "attachmentsDir",
  ],
  "binding.json": ["corpId", "conversationId", "answerers", "robotCode", "owner", "submitters"],
} as const;
type Place = keyof typeof PLACES;
function readPlace(home: string, name: Place): any {
  const value = readJson(join(home, name));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} 应为对象`);
  if (name === "config.json" && "tasks" in value)
    throw new Error(
      "config.json 里的 tasks 已不再使用：派单设置在 tasks.json，发起者名单在 binding.json 的 submitters；重跑 configure.ts --tasks 会自动迁过去",
    );
  for (const key of Object.keys(value)) {
    if ((PLACES[name] as readonly string[]).includes(key)) continue;
    const other = (Object.keys(PLACES) as Place[]).find((place) => (PLACES[place] as readonly string[]).includes(key));
    if (other) throw new Error(`${key} 应写在 ${other}，不写在 ${name}`);
    throw new Error(`${name} 里有认不出的设置 ${key}，只认 ${PLACES[name].join("、")}`);
  }
  return value;
}

// Reads and checks the private directory `home` of a bound and configured bridge.
export function loadSettings(home: string): Settings {
  const binding = readPlace(home, "binding.json");
  const tasksFile = join(home, "tasks.json");
  const { submitters: _submitters, ...people } = binding;
  const merged = { ...readPlace(home, "config.json"), ...people };
  // Agents of different rules run in different directories, so attachments live at one absolute path.
  const { attachmentsDir } = merged;
  if (attachmentsDir !== undefined && (typeof attachmentsDir !== "string" || !isAbsolute(attachmentsDir)))
    throw new Error("attachmentsDir 应为绝对路径");
  const settings: Settings = {
    ...merged,
    botName: merged.botName ?? BOT,
    tasks: taskSettings(binding, existsSync(tasksFile) ? readJson(tasksFile) : undefined),
    installDir: agentHome,
    attachmentsDir: resolve(attachmentsDir ?? join(agentHome, "dingtalk-attachments")),
  };
  if (
    !settings.installation ||
    !settings.channelKey ||
    !settings.templateId ||
    !settings.answerers ||
    !settings.conversationId ||
    !settings.corpId
  )
    throw new Error("适配程序配置不完整");
  if (!isIdList(settings.answerers) || !settings.answerers.length)
    throw new Error("binding.json 的 answerers 应为非空的员工 ID 数组");
  const tasks = settings.tasks;
  if (tasks?.enabled && (!settings.sourceKey || !tasks.submitters.length))
    throw new Error("群内派单需要独立来源密钥和发起者名单（binding.json 的 submitters）");
  checkTags(tasks?.tags);
  checkIntents(tasks?.tags);
  checkGroups(settings.groups);
  if (settings.owner !== undefined && (typeof settings.owner !== "string" || !settings.owner.trim()))
    throw new Error("owner 应为管理员的钉钉员工 ID");
  return settings;
}
