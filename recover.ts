// Delivery itself is not idempotent. Only an operator who checked the group may resolve an uncertain send.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hubClient } from "./client.ts";
import { DingTalk, DingTalkError, space } from "./api.ts";
import { Store, render } from "./bridge.ts";
import { bridgeHome } from "./home.ts";

const home = bridgeHome;
const [action, value] = process.argv.slice(2);
if (!["confirm-visible", "retry-absent"].includes(action) || !/^[1-9]\d*$/.test(value ?? ""))
  throw new Error("先核对群或单聊消息并停止服务，再运行：node recover.ts confirm-visible|retry-absent 问题编号");
const pidFile = join(home, "bridge.pid");
if (existsSync(pidFile)) {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), 0);
    throw new Error("请先停止适配程序，避免同时恢复同一卡片");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
const read = (name: string) => JSON.parse(readFileSync(join(home, name), "utf8"));
const config = { ...read("config.json"), ...read("binding.json") };
const store = new Store(join(home, "state.db"));
try {
  const mapped = store.card(Number(value));
  if (!mapped?.uncertain) throw new Error("此编号没有待核对的投递，不执行操作");
  const api = new DingTalk(read("credentials.json"));
  // The card's destination was fixed at its first delivery: the bound group or one answerer's one-to-one chat.
  const to = mapped.space;
  const data = render(mapped.card, config.botName, to?.kind === "robot");
  const where = to?.kind === "robot" ? "单聊" : "群";
  console.log(
    `卡片 #${value} 的投递位置：${to?.kind === "robot" ? `与 ${to.id} 的单聊` : to ? `群 ${to.id}` : "绑定的群"}`,
  );
  if (action === "confirm-visible") await api.update(mapped.ref, data);
  else {
    try {
      await api.create(config, mapped.ref, data, to);
    } catch (error) {
      if (!(error instanceof DingTalkError) || error.code !== "param.cardAlreadyExist") throw error;
      await api.update(mapped.ref, data);
      const target = space(config, to);
      const result = await api.call("POST", "/v1.0/card/instances/deliver", {
        outTrackId: mapped.ref,
        openSpaceId: target.openSpaceId,
        ...target.deliver,
        userIdType: 1,
      });
      if (result.success !== true || result.result?.outTrackId !== mapped.ref || !target.confirmed(result.result))
        throw new Error(`投放仍未确认，请重新核对${where}消息`);
    }
  }
  store.save(mapped.card, mapped.ref, true);
  await hubClient(config.hubUrl, config.channelKey).delivered(mapped.card.id, mapped.card.version, mapped.ref);
  console.log(`卡片 #${value} 已恢复送达登记，可以启动服务`);
} finally {
  store.close();
}
