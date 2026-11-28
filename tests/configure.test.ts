// Failure modes: enabling task intake writes or rewrites routes the operator owns, rotates keys on a second invocation,
// or keeps command lists that no longer mean anything; the legacy answer-only configuration must stay usable.
// Configuration must use the same private directory the bridge runs from, including one moved with DINGTALK_BRIDGE_HOME.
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
    rules: [] as any[],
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

test("task setup registers the source once, keeps its key and never writes routes", (t) => {
  const { home, bridge, rules, save } = installation(t);
  const args = [configure, home, "--tasks"];
  const first = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /还没有接 dingtalk-tasks 普通需求/);
  const configured = JSON.parse(readFileSync(join(home, "rules.json"), "utf8"));
  assert.deepEqual(configured, { ...rules, sources: { ...rules.sources, "dingtalk-tasks": { name: "钉钉群任务" } } });
  const config = JSON.parse(readFileSync(join(bridge, "config.json"), "utf8"));
  assert.equal(config.channelKey, "keep-channel-key");
  assert.equal(config.installation, "keep-installation");
  assert.equal(config.sourceKey, "stable-source-key");
  assert.equal(config.tasks, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), { enabled: true });
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "binding.json"), "utf8")).submitters, ["me"]);
  assert.ok(existsSync(join(bridge, "rules.before-tasks.json")));

  // Hand-written routes and tags survive a second run untouched; no second key. A command route alone still leaves
  // plain requests unhandled, so the hint stays until something takes task.requested.
  configured.sources["dingtalk-tasks"].name = "我的钉钉";
  configured.rules.push({
    name: "我的派单",
    when: { source: "dingtalk-tasks", types: ["task.codex.requested"] },
    to: "codex",
    cwd: home,
    prompt: "做事",
  });
  save(join(home, "rules.json"), configured);
  const routes = readFileSync(join(home, "rules.json"), "utf8");
  // An install from before this change: running setup again drops the command lists and turns intake on.
  save(join(bridge, "tasks.json"), {
    enabled: false,
    commands: ["codex"],
    standalone: ["status"],
    tags: { 素材: "material" },
  });
  const second = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /还没有接/);
  assert.equal(readFileSync(join(home, "rules.json"), "utf8"), routes);
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), {
    enabled: true,
    tags: { 素材: "material" },
  });
  assert.equal(readFileSync(join(home, "created-keys"), "utf8"), "source\n");
  configured.rules[0].when.types = ["task.*"];
  save(join(home, "rules.json"), configured);
  assert.doesNotMatch(execFileSync(process.execPath, args, { encoding: "utf8" }), /还没有接/);
});

test("the old route options are refused before anything is written", (t) => {
  const { home, bridge } = installation(t);
  const before = readFileSync(join(home, "rules.json"), "utf8");
  for (const option of [
    ["--cwd", home],
    ["--agent", "codex"],
    ["--commands", "all"],
  ]) {
    const run = spawnSync(process.execPath, [configure, home, "--tasks", ...option], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /已不再使用/);
  }
  assert.equal(readFileSync(join(home, "rules.json"), "utf8"), before);
  assert.equal(existsSync(join(bridge, "tasks.json")), false);
});

test("configuration writes to the bridge directory named by DINGTALK_BRIDGE_HOME", (t) => {
  const elsewhere = mkdtempSync(join(tmpdir(), "dingtalk-bridge-home-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const { home } = installation(t, elsewhere);
  execFileSync(process.execPath, [configure, home, "--tasks"], {
    stdio: "pipe",
    env: { ...process.env, DINGTALK_BRIDGE_HOME: elsewhere },
  });
  assert.equal(JSON.parse(readFileSync(join(elsewhere, "config.json"), "utf8")).sourceKey, "stable-source-key");
});

test("an older config.json `tasks` moves to tasks.json and binding.json, dropping only the retired command lists", (t) => {
  const { home, bridge, save } = installation(t);
  const tags = { 素材: "material" };
  save(join(bridge, "config.json"), {
    channelKey: "keep-channel-key",
    installation: "keep-installation",
    sourceKey: "old-source-key",
    tasks: { enabled: true, submitters: ["a", "b"], commands: ["codex"], tags, standalone: ["status"] },
  });
  execFileSync(process.execPath, [configure, home, "--tasks"], { stdio: "pipe" });
  const config = JSON.parse(readFileSync(join(bridge, "config.json"), "utf8"));
  assert.equal(config.tasks, undefined);
  assert.equal(config.sourceKey, "old-source-key");
  assert.deepEqual(JSON.parse(readFileSync(join(bridge, "tasks.json"), "utf8")), { enabled: true, tags });
  const binding = JSON.parse(readFileSync(join(bridge, "binding.json"), "utf8"));
  assert.deepEqual(binding, { answerers: ["me"], conversationId: "group", submitters: ["a", "b"] });
  assert.equal(existsSync(join(home, "created-keys")), false);
});
