// The bridge's private directory: where it is, how its files are read and written, and whether the bridge is running.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Follow the hub's own home so the bridge's private files sit next to whichever installation it serves.
export const install = resolve(process.env.AGENT_AUTOLOOP_HOME ?? join(homedir(), ".agent-autoloop"));
// Whether the installation was named explicitly; the launch agent keeps the variable only then.
export const installNamed = Boolean(process.env.AGENT_AUTOLOOP_HOME);
export const bridgeHomeFor = (installation: string) =>
  resolve(process.env.DINGTALK_BRIDGE_HOME ?? join(installation, "dingtalk-bridge"));
export const bridgeHome = bridgeHomeFor(install);
// The installation the agents see as $AGENT_AUTOLOOP_HOME. A launch agent installed before that variable was written
// into it sets only DINGTALK_BRIDGE_HOME, whose default place is `<installation>/dingtalk-bridge`.
export const agentHome = installNamed ? install : dirname(bridgeHome);

export const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
// Private files are replaced whole (a crash leaves the old or the new copy) and readable by the owner only.
export function writeJson(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  chmodSync(path, 0o600);
}

export const pidFile = (home: string) => join(home, "bridge.pid");
// Whether the process recorded in bridge.pid is still alive; a stale file counts as stopped.
export function running(home: string) {
  if (!existsSync(pidFile(home))) return false;
  try {
    process.kill(Number(readFileSync(pidFile(home), "utf8")), 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}
