// Failure modes: modules start depending on each other in a circle, the hub's protocol details (event types, the source
// name, /v1 paths) spread beyond the files AGENTS.md names for them, another file starts reading the installation from
// the environment, DingTalk's HTTP API, the state database or the Stream SDK get a second user, or a test file loses
// the note saying which failure it guards against, or package-lock.json records a private registry's address from
// whoever last ran npm install.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const modules = readdirSync(root).filter((name) => name.endsWith(".ts"));
const source = (name: string) => readFileSync(join(root, name), "utf8");
// Code without line comments, so explaining a rule in a comment does not break it. A `//` inside a URL is kept: it
// follows a colon, not whitespace.
const code = (name: string) => source(name).replace(/(^|\s)\/\/.*$/gm, "$1");
const imports = (name: string) =>
  [...source(name).matchAll(/^(?:import|export)\b[^;]*?from "\.\/([\w-]+\.ts)"/gms)].map((match) => match[1]);

// Each rule: what may appear, and the only files where it may.
function only(pattern: RegExp, allowed: string[]) {
  const found = modules.filter((name) => pattern.test(code(name)));
  assert.deepEqual(
    found.filter((name) => !allowed.includes(name)),
    [],
    `${pattern} 只应出现在 ${allowed.join("、")}`,
  );
}

test("modules depend on each other in one direction only, type imports included", () => {
  const graph = new Map(modules.map((name) => [name, imports(name)]));
  const cycles: string[] = [];
  const visit = (name: string, path: string[]) => {
    if (path.includes(name)) {
      // Reported once, starting from its first module in name order.
      const cycle = path.slice(path.indexOf(name));
      const start = cycle.indexOf([...cycle].sort()[0]);
      return void cycles.push([...cycle.slice(start), ...cycle.slice(0, start), cycle[start]].join(" → "));
    }
    for (const next of graph.get(name) ?? []) visit(next, [...path, name]);
  };
  for (const name of modules) visit(name, []);
  assert.deepEqual([...new Set(cycles)], []);
});

test("the hub's protocol details stay in the files that own them", () => {
  only(/\.requested\b|"dingtalk-tasks"/, ["autoloop.ts", "configure.ts"]);
  only(/["`]\/v1\//, ["client.ts"]);
  only(/from "\.\/client\.ts"/, ["run.ts", "recover.ts"]);
});

test("the installation, DingTalk's API, the state database and the Stream SDK each have one owner", () => {
  only(/process\.env\.(AGENT_AUTOLOOP_HOME|DINGTALK_BRIDGE_HOME)/, ["home.ts"]);
  only(/https:\/\/(api|oapi)\.dingtalk\.com/, ["api.ts"]);
  only(/["`]\/v1\.0\//, ["api.ts"]);
  only(/from "node:sqlite"/, ["store.ts"]);
  only(/from "dingtalk-stream"/, ["run.ts"]);
});

test("every test file starts by naming the failures it guards against", () => {
  const tests = readdirSync(join(root, "tests")).filter((name) => name.endsWith(".test.ts"));
  const missing = tests.filter((name) => !source(join("tests", name)).startsWith("// Failure modes:"));
  assert.deepEqual(missing, []);
});

test("package-lock.json only points at the public npm registry", () => {
  const lock = JSON.parse(source("package-lock.json")) as { packages: Record<string, { resolved?: string }> };
  const elsewhere = Object.values(lock.packages)
    .map((entry) => entry.resolved)
    .filter((url) => url !== undefined && !url.startsWith("https://registry.npmjs.org/"));
  assert.deepEqual(
    elsewhere,
    [],
    "package-lock.json 里有非 npm 官方源的下载地址，换成 https://registry.npmjs.org/ 后重新生成",
  );
});
