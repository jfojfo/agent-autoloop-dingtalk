import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Follow the hub's own home so the bridge's private files sit next to whichever installation it serves.
export const install = resolve(process.env.AGENT_AUTOLOOP_HOME ?? join(homedir(), ".agent-autoloop"));
export const bridgeHome = resolve(process.env.DINGTALK_BRIDGE_HOME ?? join(install, "dingtalk-bridge"));
