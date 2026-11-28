// Failure modes: enabling task intake replaces existing routes, rotates keys on a second invocation, or binds an
// arbitrary agent/directory without validation; the legacy answer-only configuration must stay usable. Command entries
// are whatever registered agent IDs the operator lists, never a fixed pair. Configuration must use the same private
// directory the bridge runs from, including one moved with DINGTALK_BRIDGE_HOME.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const configure = join(import.meta.dirname, "../configure.ts");
// An installation with a fake CLI and a bridge directory that has finished binding and template publishing.
function installation(t: any, bridge?: string) {
  const home = mkdtempSync(join(tmpdir(), "dingtalk-task-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  bridge ??= join(home, "dingtalk-bridge");
  mkdirSync(bridge, { recursive: true });
  mkdirSync(join(home, "app/bin"), { recursive: true });
  const save = (path: string, data: object) => writeFileSync(path, JSON.stringify(data));
  const rules = {
    agents: { codex: { name: "Codex", worker: "local", use: "codex", access: "edit" } },
    sources: { local: { name: "本地" } },
    channels: { "dingtalk-interactive": { name: "钉钉", answerers: ["me"] } },
    defaultChannels: ["dingtalk-interactive"],
    rules: [],
  };
  save(join(home, "rules.json"), rules);
  save(join(home, "config.json"), { url: "http://127.0.0.1:1" });
  save(join(bridge, "binding.json"), { answerers: ["me"], conversationId: "group" });
  save(join(bridge, "template.json"), { templateId: "template", status: "published" });
  save(join(bridge, "config.json"), { channelKey: "keep-channel-key", installation: "keep-installation" });
  const parser = pathToFileURL(join(import.meta.dirname, "../.hub/protocol/rules.ts")).href;
  writeFileSync(
    join(home, "app/bin/agent-autoloop.ts"),
    `
    import { readFileSync, appendFileSync } from 'node:fs';
    import { parseRules } from ${JSON.stringify(parser)};
    const args = process.argv.slice(2);
    if(args[0] === 'check') parseRules(readFileSync(args[1], 'utf8'), Date.now(), 'UTC');
    else if(args.join(' ') === 'key new source dingtalk-tasks') {
      appendFileSync(${JSON.stringify(join(home, "created-keys"))}, 'source\\n');
      console.log('stable-source-key');
    } else throw new Error('unexpected CLI call');
  `,
  );
  return { home, bridge, rules, save };
}

test("explicit task setup preserves routes and its source key across repeated configuration", (t) => {
  const { home, bridge, rules, save } = installation(t);
  const args = [configure, home, "--tasks", "--cwd", home, "--agent", "codex"];
  execFileSync(process.execPath, args, { stdio: "pipe" });
  execFileSync(process.execPath, args, { stdio: "pipe" });
  const config = JSON.parse(readFileSync(join(bridge, "config.json"), "utf8"));
  const configured = JSON.parse(readFileSync(join(home, "rules.json"), "utf8"));
  assert.equal(config.channelKey, "keep-channel-key");
  assert.equal(config.installation, "keep-installation");
  assert.equal(config.sourceKey, "stable-source-key");
  assert.equal(config.tasks, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), { enabled: true });
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "binding.json"), "utf8")).submitters, ["me"]);
  assert.equal(readFileSync(join(home, "created-keys"), "utf8"), "source\n");
  assert.deepEqual(configured.defaultChannels, rules.defaultChannels);
  assert.equal(configured.rules.length, 1);
  assert.equal(configured.rules[0].parallel, 1);
  assert.equal(configured.rules[0].cwd, home);
  const before = readFileSync(join(home, "rules.json"), "utf8");
  assert.notEqual(
    spawnSync(process.execPath, [configure, home, "--tasks", "--cwd", home, "--agent", "unknown"]).status,
    0,
  );
  assert.equal(readFileSync(join(home, "rules.json"), "utf8"), before);

  assert.notEqual(spawnSync(process.execPath, [...args, "--commands"], { stdio: "pipe" }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [...args, "--commands", "Bad.Id"], { stdio: "pipe" }).status, 0);
  const commandArgs = [...args, "--commands", "claude,codex"];
  assert.notEqual(spawnSync(process.execPath, commandArgs, { stdio: "pipe" }).status, 0);
  assert.equal(readFileSync(join(home, "rules.json"), "utf8"), before);
  configured.agents.claude = { name: "Claude", worker: "remote", use: "claude", access: "edit" };
  save(join(home, "rules.json"), configured);
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, commandArgs, { stdio: "pipe" });
  const commands = JSON.parse(readFileSync(join(home, "rules.json"), "utf8"));
  assert.equal(commands.rules.length, 3);
  assert.deepEqual(
    commands.rules.map((r: any) => [r.when.types[0], r.to]),
    [
      ["task.requested", "codex"],
      ["task.claude.requested", "claude"],
      ["task.codex.requested", "codex"],
    ],
  );
  assert.ok(commands.rules.every((r: any) => r.group === "dingtalk-tasks" && r.parallel === 1 && r.cwd === home));
  const withCommands = JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8"));
  assert.deepEqual(withCommands.commands, ["claude", "codex"]);
  execFileSync(process.execPath, args, { stdio: "pipe" });
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), withCommands);
  assert.equal(readFileSync(join(home, "created-keys"), "utf8"), "source\n");
});

test("--commands all and aliases follow registered agents and drop routes no longer listed", (t) => {
  const { home, bridge, rules, save } = installation(t);
  rules.agents = {
    ...rules.agents,
    claude: { name: "Claude", worker: "local", use: "claude", access: "edit" },
    pi: { name: "Pi", worker: "local", use: "command", command: ["pi", "--print", "{prompt}"] },
    "kimi-k2": { name: "Kimi", worker: "local", use: "command", command: ["kimi", "{prompt}"] },
  } as any;
  save(join(home, "rules.json"), rules);
  const args = [configure, home, "--tasks", "--cwd", home, "--agent", "codex", "--commands"];
  const routes = () =>
    JSON.parse(readFileSync(join(home, "rules.json"), "utf8")).rules.map((r: any) => [r.name, r.when.types[0], r.to]);
  const commands = () => JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")).commands;

  const run = spawnSync(process.execPath, [...args, "all,kimi=kimi-k2"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\/kimi→kimi-k2/);
  assert.deepEqual(commands(), ["codex", "claude", "pi", "kimi-k2", "kimi"]);
  assert.deepEqual(routes(), [
    ["钉钉群任务", "task.requested", "codex"],
    ["钉钉群任务 /codex", "task.codex.requested", "codex"],
    ["钉钉群任务 /claude", "task.claude.requested", "claude"],
    ["钉钉群任务 /pi", "task.pi.requested", "pi"],
    ["钉钉群任务 /kimi-k2", "task.kimi-k2.requested", "kimi-k2"],
    ["钉钉群任务 /kimi", "task.kimi.requested", "kimi-k2"],
  ]);
  assert.equal(existsSync(join(bridge, "rules.before-commands.json")), false);

  // An unrelated rule that merely looks like a command route is never removed.
  const current = JSON.parse(readFileSync(join(home, "rules.json"), "utf8"));
  current.rules.push({ ...current.rules[1], name: "钉钉群任务 /manual", when: { source: "local", types: ["x"] } });
  save(join(home, "rules.json"), current);
  const before = readFileSync(join(home, "rules.json"), "utf8");
  const trimmed = spawnSync(process.execPath, [...args, "pi,kimi=kimi-k2"], { encoding: "utf8" });
  assert.equal(trimmed.status, 0, trimmed.stderr);
  assert.match(trimmed.stdout, /钉钉群任务 \/codex、钉钉群任务 \/claude、钉钉群任务 \/kimi-k2；/);
  assert.deepEqual(commands(), ["pi", "kimi"]);
  assert.deepEqual(
    routes().map((r: any) => r[0]),
    ["钉钉群任务", "钉钉群任务 /pi", "钉钉群任务 /kimi", "钉钉群任务 /manual"],
  );
  assert.equal(readFileSync(join(bridge, "rules.before-commands.json"), "utf8"), before);

  // Without --commands nothing is added or removed.
  execFileSync(process.execPath, args.slice(0, -1), { stdio: "pipe" });
  assert.deepEqual(commands(), ["pi", "kimi"]);
  assert.equal(routes().length, 4);
});

test("configuration writes to the bridge directory named by DINGTALK_BRIDGE_HOME", (t) => {
  const elsewhere = mkdtempSync(join(tmpdir(), "dingtalk-bridge-home-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const { home } = installation(t, elsewhere);
  execFileSync(process.execPath, [configure, home, "--tasks", "--cwd", home, "--agent", "codex"], {
    stdio: "pipe",
    env: { ...process.env, DINGTALK_BRIDGE_HOME: elsewhere },
  });
  assert.equal(JSON.parse(readFileSync(join(elsewhere, "config.json"), "utf8")).sourceKey, "stable-source-key");
});

test("an older config.json `tasks` moves to tasks.json and binding.json without losing hand-written settings", (t) => {
  const { home, bridge, save } = installation(t);
  const tags = { 素材: "material" };
  save(join(bridge, "config.json"), {
    channelKey: "keep-channel-key",
    installation: "keep-installation",
    sourceKey: "old-source-key",
    tasks: { enabled: true, submitters: ["a", "b"], commands: ["codex"], tags, standalone: ["status"] },
  });
  execFileSync(process.execPath, [configure, home, "--tasks", "--cwd", home, "--agent", "codex"], { stdio: "pipe" });
  const config = JSON.parse(readFileSync(join(bridge, "config.json"), "utf8"));
  assert.equal(config.tasks, undefined);
  assert.equal(config.sourceKey, "old-source-key");
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), {
    enabled: true,
    commands: ["codex"],
    tags,
    standalone: ["status"],
  });
  const binding = JSON.parse(readFileSync(join(bridge, "binding.json"), "utf8"));
  assert.deepEqual(binding, { answerers: ["me"], conversationId: "group", submitters: ["a", "b"] });
  assert.equal(existsSync(join(home, "created-keys")), false);
});
