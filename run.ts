import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from "dingtalk-stream";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { hubClient } from "./client.ts";
import { Bridge, Store, checkGroups, type Binding } from "./bridge.ts";
import { DingTalk, type Credentials } from "./api.ts";
import { bridgeHome, install } from "./home.ts";
import { checkTags, taskSettings } from "./tasks.ts";
import { checkIntents, runsOf } from "./autoloop.ts";
import { capture } from "./capture.ts";
import { Attachments } from "./attachments.ts";

const home = bridgeHome;
mkdirSync(home, { recursive: true, mode: 0o700 });
chmodSync(home, 0o700);
const read = (name: string) => JSON.parse(readFileSync(join(home, name), "utf8"));
const save = (name: string, value: unknown) => {
  const path = join(home, name);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  chmodSync(path, 0o600);
};
const credentials: Credentials = read("credentials.json");
// The SDK logs Axios errors internally. Never serialize their credential-bearing request objects.
for (const method of ["warn", "error"] as const) {
  const original = console[method].bind(console);
  console[method] = (...values: unknown[]) =>
    original(
      ...values.map((value) => {
        let text = typeof value === "string" ? value : value instanceof Error ? value.name : "[接口错误详情已隐藏]";
        for (const secret of [credentials.clientId, credentials.clientSecret])
          if (secret) text = text.replaceAll(secret, "[隐藏]");
        return text;
      }),
    );
}

const lock = join(home, "bridge.pid");
if (existsSync(lock)) {
  const pid = Number(readFileSync(lock, "utf8"));
  try {
    process.kill(pid, 0);
    throw new Error("钉钉适配程序已运行，请先停止原进程");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  unlinkSync(lock);
}
writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
process.on("exit", () => {
  try {
    unlinkSync(lock);
  } catch {}
});
const client = new DWClient({
  clientId: credentials.clientId,
  clientSecret: credentials.clientSecret,
  debug: false,
  keepAlive: true,
});
client.config.subscriptions = [];
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stop.abort();
    client.disconnect();
  });
const api = new DingTalk(credentials);
await api.accessToken();
console.log("钉钉应用凭据验证通过");

if (process.argv.includes("--bind")) {
  const corpId = process.env.DINGTALK_CORP_ID;
  if (!corpId) throw new Error("绑定时必须设置从开放平台核对的 DINGTALK_CORP_ID");
  const request = existsSync(join(home, "binding-request.json")) ? read("binding-request.json") : null;
  const nonce = request?.expiresAt > Date.now() ? request.nonce : randomBytes(8).toString("hex");
  save("binding-request.json", { nonce, expiresAt: Date.now() + 3600_000 });
  console.log(`请由指定回答者在目标群 @机器人 发送：绑定 ${nonce}`);
  let bound = false;
  client.registerCallbackListener(TOPIC_ROBOT, async (event) => {
    try {
      const d = JSON.parse(event.data);
      save("binding-diagnostic.json", {
        receivedAt: new Date().toISOString(),
        matchesNonce: d.text?.content?.trim() === `绑定 ${nonce}`,
        senderCorpMatches: d.senderCorpId === corpId,
        botCorpMatches: d.chatbotCorpId === corpId,
        robotMatches: d.robotCode === credentials.robotCode,
        conversationType: d.conversationType,
        hasStaffId: Boolean(d.senderStaffId),
        hasConversationId: Boolean(d.conversationId),
      });
      if (
        !bound &&
        d.text?.content?.trim() === `绑定 ${nonce}` &&
        d.senderCorpId === corpId &&
        d.chatbotCorpId === corpId &&
        d.robotCode === credentials.robotCode &&
        d.conversationType === "2" &&
        typeof d.senderStaffId === "string" &&
        d.senderStaffId &&
        typeof d.conversationId === "string"
      ) {
        save("binding.json", {
          corpId,
          conversationId: d.conversationId,
          answerers: [d.senderStaffId],
          owner: d.senderStaffId,
          robotCode: credentials.robotCode,
        });
        bound = true;
        console.log("目标群与允许回答者已保存；尚未切换日常通道");
      }
      client.socketCallBackResponse(event.headers.messageId, {});
    } catch {
      console.error("绑定回调未处理，等待平台重投");
    }
  });
  await client.connect();
  while (!stop.signal.aborted) await sleep(1000, undefined, { signal: stop.signal }).catch(() => {});
} else {
  const config: Binding & {
    hubUrl: string;
    channelKey: string;
    sourceKey?: string;
    templateId: string;
    capture?: boolean;
  } = {
    ...read("config.json"),
    ...read("binding.json"),
  };
  config.tasks = taskSettings(
    read("config.json"),
    read("binding.json"),
    existsSync(join(home, "tasks.json")) ? read("tasks.json") : undefined,
  );
  // Agents of different rules run in different directories, so attachments live at one absolute path.
  if (
    config.attachmentsDir !== undefined &&
    (typeof config.attachmentsDir !== "string" || !isAbsolute(config.attachmentsDir))
  )
    throw new Error("attachmentsDir 应为绝对路径");
  // The installation the agents see as $AGENT_AUTOLOOP_HOME. A launch agent installed before that variable was written
  // into it sets only DINGTALK_BRIDGE_HOME, whose default place is `<installation>/dingtalk-bridge`.
  config.installDir = process.env.AGENT_AUTOLOOP_HOME ? install : dirname(bridgeHome);
  config.attachmentsDir = resolve(config.attachmentsDir ?? join(config.installDir, "dingtalk-attachments"));
  if (
    !config.installation ||
    !config.channelKey ||
    !config.templateId ||
    !config.answerers?.length ||
    !config.conversationId ||
    !config.corpId
  )
    throw new Error("适配程序配置不完整");
  if (
    config.tasks?.enabled &&
    (!config.sourceKey ||
      !Array.isArray(config.tasks.submitters) ||
      !config.tasks.submitters.length ||
      config.tasks.submitters.some((id) => typeof id !== "string" || !id.trim()))
  )
    throw new Error("群内派单需要独立来源密钥和发起者名单（binding.json 的 submitters）");
  checkTags(config.tasks?.tags);
  checkIntents(config.tasks?.tags);
  checkGroups(config.groups);
  if (config.owner !== undefined && (typeof config.owner !== "string" || !config.owner.trim()))
    throw new Error("owner 应为管理员的钉钉员工 ID");
  if ((config.groups ?? "confirm") === "confirm" && !config.owner)
    console.log(
      `binding.json 没有 owner：其他群申请使用时会直接拒绝。要由你确认新群，在 binding.json 加 "owner": "你的员工ID"（绑定时的回答者是 ${config.answerers[0]}）并重启`,
    );
  if (config.capture === true) console.log("已开启消息字段记录（captures.jsonl），验证完成后请关闭");
  const hub = hubClient(config.hubUrl, config.channelKey);
  const source = config.tasks?.enabled ? hubClient(config.hubUrl, config.sourceKey!) : null;
  const store = new Store(join(home, "state.db"));
  const bridge = new Bridge(config, store, {
    prepare: () => api.accessToken(),
    create: (ref, data, user) => api.create(config, ref, data, user),
    update: (ref, data) => api.update(ref, data),
    delivered: hub.delivered,
    answer: hub.answer,
    ...(source && {
      event: source.event,
      runs: async (event: number) => runsOf(await source.eventStatus(event)),
      download: (code: string, dest: string, limit: number) => api.download(code, dest, limit),
    }),
    feedback: (incoming, text) => api.feedback(config, incoming, text),
  });
  let serial = Promise.resolve();
  const queue = (action: () => Promise<void>) => {
    const next = serial.then(action);
    serial = next.catch(() => {
      console.error("适配程序操作失败，等待恢复");
    });
    return next;
  };
  let draining = false;
  const drain = () => {
    if (draining) return;
    draining = true;
    void queue(() => bridge.drain())
      .catch(() => {})
      .finally(() => {
        draining = false;
      });
  };
  for (const [topic, kind] of [
    [TOPIC_CARD, "card"],
    [TOPIC_ROBOT, "robot"],
  ] as const) {
    client.registerCallbackListener(topic, async (event) => {
      try {
        const data = JSON.parse(event.data);
        bridge.receive(event.headers.messageId, kind, data);
        client.socketCallBackResponse(event.headers.messageId, {});
        drain();
        if (config.capture === true && kind === "robot")
          void capture(join(home, "captures.jsonl"), data, (code) => api.downloadUrl(code)).catch(() =>
            console.error("消息字段记录失败"),
          );
      } catch {
        console.error("回调保存失败，未确认接收");
      }
    });
  }
  await client.connect();
  const recovery = setInterval(() => {
    drain();
  }, 5000);
  // Hourly, and once at start: remove attachment directories whose task can no longer need them.
  const files = new Attachments(config.attachmentsDir);
  const sweep = () =>
    void queue(async () => {
      const removed = await files.sweep(source && ((event) => source.eventStatus(event)));
      if (removed.length) console.log(`已清理 ${removed.length} 个过期附件目录`);
    }).catch(() => {});
  sweep();
  const cleanup = setInterval(sweep, 3600_000);
  try {
    while (!stop.signal.aborted) {
      try {
        const { card } = await hub.nextCard(10);
        if (!card) continue;
        await queue(async () => {
          try {
            await bridge.deliver(card);
          } catch (error) {
            console.error(`卡片 #${card.id} 投递失败`);
            await hub.failed(card.id, card.version, error instanceof Error ? error.message : "钉钉投递失败");
          }
          await bridge.drain();
        });
      } catch {
        console.error("暂时无法连接中台");
        await sleep(5000, undefined, { signal: stop.signal }).catch(() => {});
      }
    }
  } finally {
    clearInterval(recovery);
    clearInterval(cleanup);
    await serial;
    store.close();
  }
}
client.disconnect();
