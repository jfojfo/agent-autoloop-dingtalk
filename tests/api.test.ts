// Failure modes: the instant group reply is silently dropped for the webhook shape DingTalk Stream actually sends, or a
// reply goes to a host or path other than DingTalk's robot endpoints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DingTalk } from "../api.ts";

const binding: any = { corpId: "corp", conversationId: "group", robotCode: "robot" };
const message = (
  sessionWebhook: string,
  sessionWebhookExpiredTime = Date.now() + 60_000,
  conversationId = "group",
  conversationType = "2",
) => ({
  kind: "robot" as const,
  data: {
    chatbotCorpId: "corp",
    senderCorpId: "corp",
    conversationId,
    conversationType,
    robotCode: "robot",
    sessionWebhook,
    sessionWebhookExpiredTime,
  },
});

test("instant replies reach Stream session webhooks and skip anything else with a logged reason", async (t) => {
  const posted: string[] = [];
  const logged: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: any) => {
    posted.push(`${url.pathname} ${JSON.parse(init.body).text.content}`);
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  });
  t.mock.method(console, "error", (text: string) => logged.push(text));
  const api = new DingTalk({ clientId: "id", clientSecret: "secret", robotCode: "robot" });
  await api.feedback(binding, message("https://oapi.dingtalk.com/robot/sendBySession?session=s1"), "任务 67 已交给");
  await api.feedback(binding, message("https://oapi.dingtalk.com/robot/send?access_token=x"), "旧形式");
  const direct = message("https://oapi.dingtalk.com/robot/sendBySession?session=d1", undefined, "cid-direct", "1");
  await api.feedback(binding, direct, "单聊回复");
  // Another group of the same bot gets its reply too (e.g. "waiting for the owner"); whether it may use the bot is
  // decided before the reply.
  const other = message("https://oapi.dingtalk.com/robot/sendBySession?session=g2", undefined, "other-group");
  await api.feedback(binding, other, "等待确认");
  assert.deepEqual(posted, [
    "/robot/sendBySession 任务 67 已交给",
    "/robot/send 旧形式",
    "/robot/sendBySession 单聊回复",
    "/robot/sendBySession 等待确认",
  ]);
  for (const bad of [
    message("https://evil.example.com/robot/sendBySession?session=s"),
    message("http://oapi.dingtalk.com/robot/sendBySession?session=s"),
    message("https://oapi.dingtalk.com/other?session=s"),
    message("https://oapi.dingtalk.com/robot/sendBySession?session=s", Date.now() - 1),
    message("not a url"),
    message("https://oapi.dingtalk.com/robot/sendBySession?session=s", undefined, "group", "3"),
  ])
    await api.feedback(binding, bad, "不应发出");
  assert.equal(posted.length, 4);
  assert.equal(logged.length, 6);
  assert.ok(logged.every((text) => text.startsWith("钉钉即时回复已跳过：")));
  assert.ok(!logged.some((text) => text.includes("session=")), "日志不含会话令牌");
});
