// Register an isolated acceptance channel through the installed CLI; never write the hub database.
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isCommandRule, parseCommands, TASK_SOURCE, taskRule } from "./tasks.ts";
import { bridgeHomeFor, install as defaultInstall } from "./home.ts";

const target = process.argv[2];
const install = target && !target.startsWith("--") ? resolve(target) : defaultInstall;
const home = bridgeHomeFor(install);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const save = (path: string, value: unknown) => {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  chmodSync(path, 0o600);
};
const binding = read(join(home, "binding.json"));
const template = read(join(home, "template.json"));
if (!binding.answerers?.length || !binding.conversationId || !template.templateId || template.status !== "published")
  throw new Error("先完成群绑定和模板发布");
const rulesPath = join(install, "rules.json");
const rules = read(rulesPath);
const channel = "dingtalk-interactive";
const cli = join(install, "app/bin/agent-autoloop.ts");
const env = { ...process.env, AGENT_AUTOLOOP_HOME: install };
const configPath = join(home, "config.json");
if (process.argv.includes("--tasks")) {
  const option = (name: string) => {
    const index = process.argv.indexOf(name);
    const value = index < 0 ? "" : process.argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`启用群内派单必须指定 ${name}`);
    return value;
  };
  const cwd = option("--cwd");
  const agent = option("--agent");
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("任务目录必须是存在的绝对目录");
  if (!Object.hasOwn(rules.agents, agent)) throw new Error("任务 Agent 尚未登记");
  const routes = process.argv.includes("--commands") ? parseCommands(option("--commands"), rules.agents) : null;
  const commands = [...(routes?.keys() ?? [])];
  if (!rules.channels?.[channel] || !existsSync(configPath)) throw new Error("先配置现有互动卡片通道");
  const config = read(configPath);
  if (!config.channelKey) throw new Error("现有互动卡片通道缺少密钥");
  const source = TASK_SOURCE;
  rules.sources[source] = { name: "钉钉群任务" };
  const skill = join(import.meta.dirname, "task", "SKILL.md");
  for (const rule of [
    taskRule(agent, cwd, skill),
    ...[...(routes ?? [])].map(([command, to]) => taskRule(to, cwd, skill, command)),
  ]) {
    const index = rules.rules.findIndex((entry: any) => entry.name === rule.name);
    if (index < 0) rules.rules.push(rule);
    else rules.rules[index] = rule;
  }
  // A listed command set is the whole set: drop command routes the operator no longer lists.
  const removed = routes
    ? rules.rules.filter(
        (rule: any) => isCommandRule(rule) && !commands.includes(rule.name.slice(rule.name.indexOf("/") + 1)),
      )
    : [];
  rules.rules = rules.rules.filter((rule: any) => !removed.includes(rule));
  const draft = join(home, "rules.tasks.draft.json");
  save(draft, rules);
  execFileSync(process.execPath, [cli, "check", draft], { env, stdio: "pipe" });
  if (!existsSync(join(home, "rules.before-tasks.json"))) {
    copyFileSync(rulesPath, join(home, "rules.before-tasks.json"));
    chmodSync(join(home, "rules.before-tasks.json"), 0o600);
  }
  config.sourceKey ??= execFileSync(process.execPath, [cli, "key", "new", "source", source], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // Routing goes to tasks.json, submitters to binding.json; an older config.json `tasks` is moved there. config.json is
  // written last, so a run cut short leaves the old copy in place and running this again finishes the move.
  const tasksPath = join(home, "tasks.json");
  const { submitters: legacySubmitters, ...legacy } = config.tasks ?? {};
  const routing = existsSync(tasksPath) ? read(tasksPath) : legacy;
  save(tasksPath, { ...routing, enabled: true, ...(commands.length && { commands }) });
  if (binding.submitters === undefined)
    save(join(home, "binding.json"), { ...binding, submitters: legacySubmitters ?? binding.answerers });
  delete config.tasks;
  save(configPath, config);
  if (removed.length) {
    copyFileSync(rulesPath, join(home, "rules.before-commands.json"));
    chmodSync(join(home, "rules.before-commands.json"), 0o600);
  }
  save(rulesPath, rules);
  console.log(
    commands.length
      ? `已启用 ${[...routes!].map(([c, to]) => (c === to ? `/${c}` : `/${c}→${to}`)).join("、")} 和原有群内派单；默认通道和已有问答保持原设置`
      : "已启用固定项目的群内派单；默认通道和已有问答保持原设置",
  );
  if (removed.length)
    console.log(
      `已移除不再列出的命令规则：${removed.map((rule: any) => rule.name).join("、")}；原规则备份在 rules.before-commands.json`,
    );
  process.exit(0);
}
const testRule = "钉钉接入验收";
if (!existsSync(join(home, "rules.before-interactive.json"))) {
  copyFileSync(rulesPath, join(home, "rules.before-interactive.json"));
  chmodSync(join(home, "rules.before-interactive.json"), 0o600);
}
if (!rules.defaultChannels) rules.defaultChannels = Object.keys(rules.channels).filter((id) => id !== channel);
rules.channels[channel] = { name: "钉钉互动卡片", answerers: binding.answerers, links: false };
const original = rules.rules.find((rule: any) => rule.name === "试一下");
if (!original) throw new Error("找不到已有试跑规则；请手工指定隔离验收规则");
if (!rules.rules.some((rule: any) => rule.name === testRule))
  rules.rules.push({
    ...original,
    name: testRule,
    when: { source: "local", types: ["dingtalk.acceptance.*"] },
    channels: [channel],
    prompt:
      '这是钉钉互动卡片接入验收，不要修改文件或执行其他任务。如果 answers 为空，结论写“问了一个问题”，回执 ask 一个问题：key=dingtalk-color，title=钉钉接入验收：选一个颜色，text=请点击选项，或填写文字后提交。选项=["蓝色","绿色"]，recommend=0。如果 answers 非空，结论写“已收到你的回答：”加上 answers 中的 chosen 或 text；不再提问，不附回执。',
  });
const chatRule = "钉钉群聊验收";
if (!rules.rules.some((rule: any) => rule.name === chatRule)) {
  const acceptance = rules.rules.find((rule: any) => rule.name === testRule);
  rules.rules.push({
    ...acceptance,
    name: chatRule,
    when: { source: "local", types: ["dingtalk.chat.*"] },
    prompt: acceptance.prompt
      .replace("key=dingtalk-color", "key=dingtalk-chat")
      .replace("title=钉钉接入验收", "title=钉钉群聊验收"),
  });
}
const draft = join(home, "rules.draft.json");
save(draft, rules);
execFileSync(process.execPath, [cli, "check", draft], { env, stdio: "pipe" });
const installed = read(join(install, "config.json"));
const config = existsSync(configPath)
  ? read(configPath)
  : {
      installation: randomUUID(),
      hubUrl: installed.url,
      channelKey: execFileSync(process.execPath, [cli, "key", "new", "channel", channel], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    };
config.templateId = template.templateId;
save(configPath, config);
save(rulesPath, rules);
console.log("已登记隔离验收通道和规则；日常默认通道保持原设置");
