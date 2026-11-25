// One-off check: can the bot open a one-to-one chat with a staff member who never wrote to it? Sends a single
// read-only card to that person; touches neither the hub nor state.db, so it may run beside the service.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DingTalk, DingTalkError } from "./api.ts";
import { render } from "./bridge.ts";
import { bridgeHome } from "./home.ts";

const user = process.argv[2];
if (!user || !/^[\w-]+$/.test(user)) throw new Error("用法：node probe-dm.ts 钉钉员工ID（staffId）");
const read = (name: string) => JSON.parse(readFileSync(join(bridgeHome, name), "utf8"));
const config = { ...read("config.json"), ...read("binding.json") };
const ref = `autoloop-${config.installation}-probe-${randomBytes(6).toString("hex")}`;
const card = {
  id: 0,
  version: 1,
  ref: null,
  kind: "notice" as const,
  state: "closed",
  title: "Autoloop 单聊测试",
  text: "这是一条测试消息，用来确认机器人能主动单聊你。无需操作。",
  options: [],
};
try {
  await new DingTalk(read("credentials.json")).create(config, ref, render(card, config.botName, true), {
    kind: "robot",
    id: user,
  });
  console.log(`已送达：钉钉确认卡片投递到与 ${user} 的单聊（${ref}）。请对方确认在单聊里看到了卡片。`);
} catch (error) {
  const detail = error instanceof DingTalkError ? `${error.status} ${error.code}` : String(error);
  console.error(`未送达：${detail}`);
  process.exitCode = 1;
}
