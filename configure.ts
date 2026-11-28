// Register an isolated acceptance channel through the installed CLI; never write the hub database.
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { TASK_SOURCE } from "./autoloop.ts";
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
  // Rules belong to whoever runs the hub: this sets up the source and the bridge side, and never writes routes.
  for (const retired of ["--cwd", "--agent", "--commands"])
    if (process.argv.includes(retired))
      throw new Error(`${retired} 已不再使用：派单规则请直接写在 rules.json，见 README「群内主动派单」`);
  if (!rules.channels?.[channel] || !existsSync(configPath)) throw new Error("先配置现有互动卡片通道");
  const config = read(configPath);
  if (!config.channelKey) throw new Error("现有互动卡片通道缺少密钥");
  const source = TASK_SOURCE;
  const register = !rules.sources?.[source];
  if (register) {
    rules.sources = { ...rules.sources, [source]: { name: "钉钉群任务" } };
    const draft = join(home, "rules.tasks.draft.json");
    save(draft, rules);
    execFileSync(process.execPath, [cli, "check", draft], { env, stdio: "pipe" });
    if (!existsSync(join(home, "rules.before-tasks.json"))) {
      copyFileSync(rulesPath, join(home, "rules.before-tasks.json"));
      chmodSync(join(home, "rules.before-tasks.json"), 0o600);
    }
  }
  config.sourceKey ??= execFileSync(process.execPath, [cli, "key", "new", "source", source], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // Routing goes to tasks.json, submitters to binding.json; an older config.json `tasks` is moved there. config.json is
  // written after both, so a run cut short leaves the old copy in place and running this again finishes the move; the
  // source entry in rules.json comes last and is likewise added again. Lists of commands are dropped on the way: the
  // hub's rules decide what each command does. Running this means enabling intake, so `enabled` becomes true.
  const tasksPath = join(home, "tasks.json");
  const { submitters: legacySubmitters, ...legacy } = config.tasks ?? {};
  const { commands: _commands, standalone: _standalone, ...routing } = existsSync(tasksPath) ? read(tasksPath) : legacy;
  save(tasksPath, { ...routing, enabled: true });
  if (binding.submitters === undefined)
    save(join(home, "binding.json"), { ...binding, submitters: legacySubmitters ?? binding.answerers });
  delete config.tasks;
  save(configPath, config);
  if (register) save(rulesPath, rules);
  console.log("已启用群内派单；默认通道和已有问答保持原设置");
  // The hub's own type matching: exact, `*`, or `prefix.*`.
  const takes = (pattern: string, type: string) =>
    pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));
  const plain = rules.rules.some(
    (rule: any) =>
      rule.when?.source === source &&
      Array.isArray(rule.when.types) &&
      rule.when.types.some((pattern: string) => takes(pattern, "task.requested")),
  );
  if (!plain)
    console.log(
      `rules.json 里还没有接 ${source} 普通需求（task.requested）的规则，不带命令和标签的需求会被记录但没人执行。按需添加，例如：\n` +
        JSON.stringify(
          {
            name: "钉钉群任务",
            when: { source, types: ["task.requested"] },
            to: "已登记的AgentID",
            cwd: "/绝对路径/项目",
            skill: join(import.meta.dirname, "task", "SKILL.md"),
            group: "dingtalk-tasks",
            parallel: 1,
            resume: false,
            tell: "needed",
            channels: [channel],
          },
          null,
          2,
        ) +
        "\n`/命令` 和 `#标签` 对应类型 task.<命令>.requested，各配一条规则",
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
