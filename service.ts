// A separate launch agent owns exactly one Stream consumer. Secrets remain in the private runtime directory.
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { bridgeHome, install } from "./home.ts";

if (process.platform !== "darwin") throw new Error("此服务安装命令仅用于 macOS");
const action = process.argv[2];
if (!["install", "stop", "start", "status", "remove"].includes(action))
  throw new Error("用法：node service.ts install|stop|start|status|remove");
const home = bridgeHome;
const label = "com.agent-autoloop.dingtalk";
const domain = `gui/${process.getuid!()}`;
const agent = join(homedir(), "Library/LaunchAgents", `${label}.plist`);
const run = (...args: string[]) => spawnSync("launchctl", args, { encoding: "utf8" });
const check = (args: string[]) => {
  const result = run(...args);
  if (result.status !== 0) throw new Error(`launchctl ${args[0]} 失败（${result.status}）`);
};
const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
if (action === "status") {
  console.log(
    run("print", `${domain}/${label}`).status === 0 ? "服务已加载；请结合日志及真实投递核对连接" : "服务未加载",
  );
} else if (action === "stop" || action === "remove") {
  if (run("print", `${domain}/${label}`).status === 0) check(["bootout", `${domain}/${label}`]);
  // bootout may return before launchd finishes unloading; a following start must not mistake that for loaded.
  const deadline = Date.now() + 30000;
  while (run("print", `${domain}/${label}`).status === 0) {
    if (Date.now() >= deadline) throw new Error("服务尚未停止，请稍后检查状态");
    await sleep(100);
  }
  if (action === "remove" && existsSync(agent)) unlinkSync(agent);
  console.log(action === "remove" ? "已移除服务；配置与回答记录保留" : "已停止服务");
} else {
  if (action === "install") {
    const pidFile = join(home, "bridge.pid");
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), 0);
        throw new Error("先停止当前适配程序，再安装服务");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    for (const name of ["config.json", "binding.json", "credentials.json"]) {
      if (!existsSync(join(home, name))) throw new Error(`缺少 ${name}`);
    }
    mkdirSync(dirname(agent), { recursive: true });
    for (const name of ["stdout.log", "stderr.log"]) {
      writeFileSync(join(home, name), "", { flag: "a", mode: 0o600 });
      chmodSync(join(home, name), 0o600);
    }
    // The bridge writes attachment paths relative to the installation the agents know as $AGENT_AUTOLOOP_HOME.
    const installation = process.env.AGENT_AUTOLOOP_HOME
      ? `
      <key>AGENT_AUTOLOOP_HOME</key>
      <string>${xml(install)}</string>`
      : "";
    writeFileSync(
      agent,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${label}</string>

    <key>ProgramArguments</key>
    <array>
      <string>${xml(process.execPath)}</string>
      <string>${xml(join(import.meta.dirname, "run.ts"))}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(import.meta.dirname)}</string>

    <key>EnvironmentVariables</key>
    <dict>
      <key>DINGTALK_BRIDGE_HOME</key>
      <string>${xml(home)}</string>${installation}
    </dict>

    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>

    <key>StandardOutPath</key>
    <string>${xml(join(home, "stdout.log"))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(join(home, "stderr.log"))}</string>
  </dict>
</plist>\n`,
      { mode: 0o600 },
    );
  }
  if (run("print", `${domain}/${label}`).status !== 0) check(["bootstrap", domain, agent]);
  console.log("已加载钉钉适配服务");
}
