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
  ];
  for (const [change, error] of cases) assert.throws(() => loadSettings(home(t, change)), error);
});

test("task settings: routing from tasks.json, submitters from binding.json, the old config.json place still read", () => {
  const routing = { enabled: true, tags: { 素材: "material" } };
  assert.deepEqual(taskSettings({}, { submitters: ["a"] }, routing), { ...routing, submitters: ["a"] });
  // Before the split everything sat in config.json's `tasks`.
  const legacy = { ...routing, submitters: ["a"] };
  assert.deepEqual(taskSettings({ tasks: legacy }, {}), legacy);
  // Half moved: submitters already in binding.json, routing still in config.json.
  assert.deepEqual(taskSettings({ tasks: routing }, { submitters: ["a"] }), legacy);
  assert.equal(taskSettings({}, {}), undefined);
  assert.deepEqual(taskSettings({}, {}, { tags: {} }), { enabled: false, tags: {}, submitters: undefined });
  // Two copies of either half, or staff IDs in the versioned file, are refused.
  assert.throws(() => taskSettings({ tasks: routing }, {}, routing), /只能保留一处/);
  assert.throws(() => taskSettings({ tasks: { submitters: ["b"] } }, { submitters: ["a"] }), /binding\.json/);
  assert.throws(() => taskSettings({}, {}, { ...routing, submitters: ["a"] } as any), /binding\.json/);
  assert.throws(() => taskSettings({}, {}, [] as any), /对象/);
  // Command lists are the hub's business now; leaving one behind is refused rather than silently ignored.
  assert.throws(() => taskSettings({}, {}, { ...routing, commands: ["claude"] } as any), /commands 已不再使用/);
  assert.throws(() => taskSettings({ tasks: { standalone: ["why"] } as any }, {}), /standalone 已不再使用/);
  // Typos and wrong types fail instead of quietly changing behaviour.
  assert.throws(() => taskSettings({}, {}, { enabled: true, tag: {} } as any), /认不出的设置 tag/);
  assert.throws(() => taskSettings({}, {}, { enabled: "false" } as any), /enabled 应为 true 或 false/);
  assert.throws(() => taskSettings({ tasks: { enabled: 1 } as any }, {}), /enabled 应为/);
  // Submitters left in config.json while routing moved to tasks.json is still one copy of each half.
  assert.deepEqual(taskSettings({ tasks: { submitters: ["a"] } }, {}, routing), legacy);
});
