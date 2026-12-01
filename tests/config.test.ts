// Failure modes: a setting written wrong or in two places is silently ignored or changes what the bridge does, the
// service and the recovery scripts read the private files differently, or a default (bot name, attachment directory)
// differs between them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSettings, taskSettings } from "../config.ts";
import { agentHome } from "../home.ts";

const files = {
  "config.json": { installation: "i", hubUrl: "http://hub", channelKey: "c", templateId: "t", sourceKey: "s" },
  "binding.json": { corpId: "corp", conversationId: "group", answerers: ["me"], robotCode: "r", submitters: ["me"] },
};
function home(t: any, change: Record<string, object | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dingtalk-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries({ ...files, ...change }))
    if (value) writeFileSync(join(dir, name), JSON.stringify(value));
  return dir;
}

test("a complete private directory loads with its defaults filled in", (t) => {
  const settings = loadSettings(home(t, { "tasks.json": { enabled: true, tags: { 素材: "material" } } }));
  assert.equal(settings.botName, "机器人");
  assert.equal(settings.attachmentsDir, join(agentHome, "dingtalk-attachments"));
  assert.deepEqual(settings.tasks, { enabled: true, tags: { 素材: "material" }, submitters: ["me"] });
  assert.equal("submitters" in settings, false);
});

test("settings that cannot work stop the bridge at startup", (t) => {
  const config = files["config.json"];
  const cases: [Record<string, object>, RegExp][] = [
    [{ "config.json": { ...config, channelKey: "" } }, /配置不完整/],
    [{ "config.json": { ...config, attachmentsDir: "relative" } }, /attachmentsDir 应为绝对路径/],
    [{ "config.json": { ...config, sourceKey: undefined! }, "tasks.json": { enabled: true } }, /来源密钥/],
    [{ "config.json": { ...config, groups: "some" } }, /groups 应为/],
    [{ "binding.json": { ...files["binding.json"], owner: " " } }, /owner 应为/],
    [{ "tasks.json": { enabled: true, tags: { 素材: "Bad" } } }, /标签 #素材/],
    // Lists are matched with includes: a string would match any part of an ID.
    [{ "binding.json": { ...files["binding.json"], answerers: "me-and-you" } }, /answerers 应为/],
    [{ "binding.json": { ...files["binding.json"], answerers: ["me", 1] } }, /answerers 应为/],
    [{ "binding.json": { ...files["binding.json"], answerers: ["me", " "] } }, /answerers 应为/],
    [{ "binding.json": { ...files["binding.json"], submitters: "me" } }, /submitters 应为/],
  ];
  for (const [change, error] of cases) assert.throws(() => loadSettings(home(t, change)), error);
});

test("task settings: routing from tasks.json, submitters from binding.json", () => {
  const routing = { enabled: true, tags: { 素材: "material" } };
  assert.deepEqual(taskSettings({ submitters: ["a"] }, routing), { ...routing, submitters: ["a"] });
  assert.equal(taskSettings({}), undefined);
  assert.deepEqual(taskSettings({}, { tags: {} }), { enabled: false, tags: {}, submitters: [] });
  // Staff IDs in the versioned file are refused.
  assert.throws(() => taskSettings({}, { ...routing, submitters: ["a"] } as any), /binding\.json/);
  assert.throws(() => taskSettings({}, [] as any), /对象/);
  // Command lists are the hub's business now; leaving one behind is refused rather than silently ignored.
  assert.throws(() => taskSettings({}, { ...routing, commands: ["claude"] } as any), /commands 已不再使用/);
  // Typos and wrong types fail instead of quietly changing behaviour.
  assert.throws(() => taskSettings({}, { enabled: true, tag: {} } as any), /认不出的设置 tag/);
  assert.throws(() => taskSettings({}, { enabled: "false" } as any), /enabled 应为 true 或 false/);
});

test("each setting is read from its one file; unknown, misplaced or retired settings stop the bridge", (t) => {
  const config = files["config.json"];
  const binding = files["binding.json"];
  const cases: [Record<string, object>, RegExp][] = [
    [{ "config.json": { ...config, tasks: { enabled: true } } }, /tasks 已不再使用.*configure\.ts --tasks/],
    [{ "config.json": { ...config, botname: "x" } }, /config\.json 里有认不出的设置 botname/],
    [{ "config.json": { ...config, owner: "me" } }, /owner 应写在 binding\.json/],
    [{ "binding.json": { ...binding, botName: "x" } }, /botName 应写在 config\.json/],
    [{ "binding.json": [] }, /binding\.json 应为对象/],
  ];
  for (const [change, error] of cases) assert.throws(() => loadSettings(home(t, change)), error);
  const named = loadSettings(home(t, { "config.json": { ...config, botName: "小助手", groups: "any" } }));
  assert.deepEqual([named.botName, named.groups, named.owner], ["小助手", "any", undefined]);
});
