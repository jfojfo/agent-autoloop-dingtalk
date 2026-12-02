// Failure modes: a callback answers another card or tenant, a crash loses an acknowledged answer, a lost delivery
// response creates another instance, and retries resume a matter more than once or display success before hub acceptance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bridge, render, type Ports } from "../bridge.ts";
import { Store } from "../store.ts";
import type { Card } from "../autoloop.ts";
import { DingTalk } from "../api.ts";
import { setup } from "../.hub/tests/helpers.ts";
import { hubClient } from "../client.ts";

const hubHome = setup("dingtalk-http");
const rules = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES!, "utf8"));
rules.rules = rules.rules.filter(({ when }: { when: object }) => "source" in when);
process.env.AGENT_AUTOLOOP_RULES = join(hubHome, "rules.json");
writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify(rules));
const hub = await import("../.hub/tests/hub.ts");
const { serve } = await import("../.hub/host/http.ts");

const config = { installation: "test", corpId: "corp", conversationId: "group", answerers: ["me"], robotCode: "robot" };
const card = (id = 56): Card => ({
  id,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "选一个",
  text: "问题全文",
  options: ["甲", "乙"],
  recommend: 1,
  rule: "试一下",
  answer: null,
  choice: null,
  result: null,
});
const callback = (track: string, params: object, userId = "me") => ({
  outTrackId: track,
  userId,
  userIdType: 1,
  corpId: "corp",
  content: JSON.stringify({ cardPrivateData: { params } }),
});
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-dingtalk-"));
  let store = new Store(join(dir, "state.db"));
  const sent: string[] = [],
    answers: any[] = [],
    feedback: string[] = [];
  let failSend = false,
    failAnswer = false,
    failFeedback = false;
  const ports: Ports = {
    create: async (ref) => {
      sent.push(ref);
      if (failSend) throw new Error("response lost");
    },
    update: async () => {},
    delivered: async () => {},
    answer: async (id, value) => {
      answers.push({ id, ...value });
      if (failAnswer) throw new Error("offline");
      return { changed: true, state: "decided" };
    },
    feedback: async (_, text) => {
      if (failFeedback) throw new Error("offline");
      feedback.push(text);
    },
  };
  const bridge = () => new Bridge(config, store, ports);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    bridge,
    store: () => store,
    sent,
    answers,
    feedback,
    ports,
    failSend: (value: boolean) => {
      failSend = value;
    },
    failAnswer: (value: boolean) => {
      failAnswer = value;
    },
    failFeedback: (value: boolean) => {
      failFeedback = value;
    },
    reopen: () => {
      store.close();
      store = new Store(join(dir, "state.db"));
    },
  };
}

test("a lost delivery response never sends another group message after restart", async (t) => {
  const f = fixture(t);
  f.failSend(true);
  await assert.rejects(f.bridge().deliver(card()));
  f.reopen();
  f.failSend(false);
  await assert.rejects(f.bridge().deliver(card()), /待核对/);
  assert.equal(f.sent.length, 1);
  f.store().save(card(), "autoloop-test-56", true);
  await f.bridge().deliver({ ...card(), version: 2, state: "decided" });
  assert.deepEqual(f.sent, ["autoloop-test-56"]);
  assert.equal(f.store().card(56)?.card.version, 2);
});

test("button identity and association come from the callback and durable mapping", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card());
  await f.bridge().deliver(card(57));
  f.bridge().receive("button", "card", callback("autoloop-test-56", { action: "choice", choice: "1", cardId: 57 }));
  await f.bridge().drain();
  assert.deepEqual(f.answers, [{ id: 56, choice: 1, by: "me", ref: "autoloop-test-56" }]);
  assert.equal(f.store().card(57)?.card.state, "open");
});

test("foreign tenant, stranger, unknown instance and out of range choices never reach the hub", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card());
  const values = [
    { ...callback("autoloop-test-56", { action: "choice", choice: "0" }), corpId: "other" },
    callback("autoloop-test-56", { action: "choice", choice: "0" }, "stranger"),
    callback("unknown", { action: "choice", choice: "0" }),
    callback("autoloop-test-56", { action: "choice", choice: "2" }),
    { ...callback("autoloop-test-56", { action: "choice", choice: "0" }), userIdType: 2 },
  ];
  values.forEach((v, i) => f.bridge().receive(`bad-${i}`, "card", v));
  await f.bridge().drain();
  assert.equal(f.answers.length, 0);
});

test("acknowledged callbacks survive restart, deduplicate and wait for hub acceptance", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card());
  const value = callback("autoloop-test-56", { action: "text", text: "改成明天" });
  f.bridge().receive("text", "card", value);
  f.reopen();
  f.failAnswer(true);
  await f.bridge().drain();
  assert.equal(f.feedback.length, 0);
  f.failAnswer(false);
  f.failFeedback(true);
  await f.bridge().drain();
  const acceptedCalls = f.answers.length;
  f.reopen();
  f.failFeedback(false);
  f.bridge().receive("text", "card", value);
  await f.bridge().drain();
  assert.equal(f.answers.length, acceptedCalls);
  assert.match(f.feedback.at(-1)!, /已记录/);
});

test("a receipt DingTalk refuses for good does not hold up later messages or resubmit the answer", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card(56));
  await f.bridge().deliver(card(57));
  const refused = Object.assign(new Error("card removed"), { status: 404 });
  const feedback = f.ports.feedback;
  f.ports.feedback = async (incoming, text) => {
    if (incoming.data.outTrackId === "autoloop-test-56") throw refused;
    return feedback(incoming, text);
  };
  f.bridge().receive("first", "card", callback("autoloop-test-56", { action: "choice", choice: "0" }));
  f.bridge().receive("second", "card", callback("autoloop-test-57", { action: "choice", choice: "1" }));
  await f.bridge().drain();
  await f.bridge().drain();
  assert.deepEqual(
    f.answers.map((a) => a.id),
    [56, 57],
  );
  assert.deepEqual(f.feedback, ["回答已记录"]);
});

test("an expired DingTalk token does not drop the receipt: it is sent again with a new token, the answer only once", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card(56));
  const expired = Object.assign(new Error("token expired"), { status: 401 });
  const feedback = f.ports.feedback;
  let fail = true;
  f.ports.feedback = async (incoming, text) => {
    if (fail) throw expired;
    return feedback(incoming, text);
  };
  f.bridge().receive("first", "card", callback("autoloop-test-56", { action: "choice", choice: "0" }));
  await f.bridge().drain();
  assert.deepEqual(f.feedback, []);
  fail = false;
  await f.bridge().drain();
  assert.equal(f.answers.length, 1);
  assert.deepEqual(f.feedback, ["回答已记录"]);
});

test("a receipt that fails for now waits on its own: later messages go on, it is retried later and the answer goes once", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card(56));
  await f.bridge().deliver(card(57));
  // DingTalk reports a rate limit as HTTP 200 with a nonzero errcode, which is neither a refusal nor a network error.
  const busy = Object.assign(new Error("send too fast"), { status: 200 });
  const feedback = f.ports.feedback;
  let fail = true;
  f.ports.feedback = async (incoming, text) => {
    if (fail && incoming.data.outTrackId === "autoloop-test-56") throw busy;
    return feedback(incoming, text);
  };
  const bridge = f.bridge();
  bridge.receive("first", "card", callback("autoloop-test-56", { action: "choice", choice: "0" }));
  bridge.receive("second", "card", callback("autoloop-test-57", { action: "choice", choice: "1" }));
  const start = Date.now();
  await bridge.drain(start);
  assert.deepEqual(
    f.answers.map((a) => a.id),
    [56, 57],
  );
  assert.deepEqual(f.feedback, ["回答已记录"]);
  fail = false;
  // Not before its retry time, then sent once it is due; the answer is not handed to the hub again.
  await bridge.drain(start + 1000);
  assert.deepEqual(f.feedback, ["回答已记录"]);
  await bridge.drain(start + 10_000);
  assert.deepEqual(f.feedback, ["回答已记录", "回答已记录"]);
  assert.equal(f.answers.length, 2);
  assert.equal(f.store().pending().length, 0);
});

test("a receipt that keeps failing is given up 90 minutes after its first failure, even without a webhook expiry", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card(56));
  f.ports.feedback = async () => {
    throw Object.assign(new Error("unsuccessful"), { status: 200 });
  };
  t.mock.method(console, "error", () => {});
  const bridge = f.bridge();
  bridge.receive("first", "card", callback("autoloop-test-56", { action: "choice", choice: "0" }));
  const start = Date.now();
  for (let at = start; at < start + 89 * 60_000; at += 60_000) await bridge.drain(at);
  assert.equal(f.store().pending().length, 1);
  await bridge.drain(start + 91 * 60_000);
  assert.equal(f.store().pending().length, 0);
  assert.equal(f.answers.length, 1);
});

test("chat commands bind explicit number, reject another group and preserve free text", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card());
  const message = (content: string, conversationId = "group") => ({
    senderCorpId: "corp",
    chatbotCorpId: "corp",
    senderStaffId: "me",
    robotCode: "robot",
    conversationId,
    conversationType: "2",
    text: { content },
  });
  f.bridge().receive("wrong-group", "robot", message("#56 2", "other"));
  f.bridge().receive("bare", "robot", message("2"));
  f.bridge().receive("answer", "robot", message("#56 改成明天上午执行"));
  await f.bridge().drain();
  assert.deepEqual(f.answers, [{ id: 56, text: "改成明天上午执行", by: "me", ref: "autoloop-test-56" }]);
});

test("hub refusal remains a refusal and cannot be shown as a successful answer", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card());
  f.ports.answer = async () => {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  };
  f.bridge().receive("refused", "card", callback("autoloop-test-56", { action: "text", text: "回答" }));
  await f.bridge().drain();
  assert.match(f.feedback[0], /拒绝/);
  assert.equal(f.store().card(56)?.card.state, "open");
});

test("rendering preserves source and long choices, and closed/fyi cards expose no actions", () => {
  const c = card();
  c.options[1] = "长选项".repeat(100);
  const data = render(c);
  assert.match(data.body, /来源：试一下/);
  assert.match(JSON.parse(data.options)[1].label, /推荐/);
  assert.ok(JSON.parse(data.options)[1].label.includes(c.options[1]));
  assert.deepEqual(JSON.parse(render({ ...c, kind: "notice", state: "closed" }).options), []);
  assert.equal(render({ ...c, state: "decided" }).interactive, "false");
});

test("platform partial delivery failure is not a delivery acknowledgement", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("accessToken")
            ? { accessToken: "fake-token", expireIn: 7200 }
            : {
                success: true,
                result: {
                  outTrackId: "ref",
                  deliverResults: [{ spaceId: "group", spaceType: "IM_GROUP", success: false }],
                },
              },
        ),
        { status: 200 },
      ),
  );
  const api = new DingTalk({ clientId: "fake", clientSecret: "fake", robotCode: "robot" });
  await assert.rejects(
    api.create({ ...config, templateId: "template" }, "ref", render(card()), null),
    /deliveryNotConfirmed/,
  );
});

test("a private card is delivered into the answerer's chat and confirmed only for that chat", async (t) => {
  const bodies: any[] = [];
  let spaceId = "me";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("accessToken")) return Response.json({ accessToken: "fake-token", expireIn: 7200 });
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      success: true,
      result: { outTrackId: "ref", deliverResults: [{ spaceId, spaceType: "IM_ROBOT", success: true }] },
    });
  });
  const api = new DingTalk({ clientId: "fake", clientSecret: "fake", robotCode: "robot" });
  await api.create({ ...config, templateId: "template" }, "ref", render(card()), { kind: "robot", id: "me" });
  assert.equal(bodies[0].openSpaceId, "dtv1.card//IM_ROBOT.me");
  assert.deepEqual(bodies[0].imRobotOpenDeliverModel, { spaceType: "IM_ROBOT", robotCode: "robot" });
  assert.equal(bodies[0].imGroupOpenDeliverModel, undefined);
  spaceId = "someone-else";
  await assert.rejects(
    api.create({ ...config, templateId: "template" }, "ref", render(card()), { kind: "robot", id: "me" }),
    /deliveryNotConfirmed/,
  );
});

test("a state database in a layout this version no longer migrates stops the bridge instead of losing destinations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-dingtalk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(join(dir, "state.db"));
  old.exec("CREATE TABLE cards (id INTEGER PRIMARY KEY, ref TEXT UNIQUE, body TEXT, delivered INTEGER, user TEXT)");
  old.close();
  assert.throws(() => new Store(join(dir, "state.db")), /旧版本的格式/);
});

test("an existing instance is not automatically delivered again because delivery creates a new group message", async (t) => {
  const calls: { path: string; body: any }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ path: url, body: JSON.parse(String(init.body)) });
    if (url.includes("accessToken")) return Response.json({ accessToken: "fake-token", expireIn: 7200 });
    if (url.endsWith("createAndDeliver")) return Response.json({ code: "param.cardAlreadyExist" }, { status: 400 });
    if (init.method === "PUT") return Response.json({ success: true, result: true });
    return Response.json({
      success: true,
      result: { outTrackId: "ref", deliverResults: [{ spaceId: "group", spaceType: "IM_GROUP", success: true }] },
    });
  });
  const api = new DingTalk({ clientId: "fake", clientSecret: "fake", robotCode: "robot" });
  await assert.rejects(
    api.create({ ...config, templateId: "template" }, "ref", render(card()), null),
    /cardAlreadyExist/,
  );
  assert.equal(calls.length, 2);
});

test("real HTTP hub accepts one answer, resumes the originating matter once and updates the original card", async (t) => {
  const server = serve(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const client = hubClient(`http://127.0.0.1:${(server.address() as any).port}`, hub.addKey("channel", "chat"));
  hub.ingest("app", { id: "dingtalk-loop", type: "feedback.new", subject: "dingtalk-loop" });
  const job = hub.claimNext("w1", "initial")!;
  hub.started(job.run, job.token, { session: "same-session" });
  hub.finish(job.run, job.token, {
    outcome: "done",
    summary: "问了",
    ask: [{ title: "选一个", text: "测试", options: ["甲", "乙"] }],
  });
  const f = fixture(t);
  let updates = 0;
  f.ports.delivered = client.delivered;
  let loseAnswerResponse = true;
  f.ports.answer = async (id, answer) => {
    const accepted = await client.answer(id, answer);
    if (loseAnswerResponse) {
      loseAnswerResponse = false;
      throw new Error("response lost after hub commit");
    }
    return accepted;
  };
  f.ports.update = async () => {
    updates++;
  };
  const initial = (await client.nextCard(0)).card;
  await f.bridge().deliver(initial);
  f.bridge().receive("real-1", "card", callback(`autoloop-test-${initial.id}`, { action: "choice", choice: "1" }));
  f.bridge().receive("real-2", "card", callback(`autoloop-test-${initial.id}`, { action: "text", text: "重复点击" }));
  await f.bridge().drain();
  f.reopen();
  await f.bridge().drain();
  await f.bridge().deliver((await client.nextCard(0)).card);
  const resumed = hub.claimNext("w1", "resumed")!;
  assert.equal(resumed.rule.name, job.rule.name);
  assert.equal(resumed.context.answers.length, 1);
  assert.equal(resumed.context.answers[0].choice, 1);
  assert.equal(hub.claimNext("w1", "must-not-repeat"), null);
  hub.started(resumed.run, resumed.token, {});
  hub.finish(resumed.run, resumed.token, { outcome: "done", summary: "根据回答完成" });
  const finished = (await client.nextCard(0)).card;
  assert.equal(finished.id, initial.id);
  assert.equal(finished.state, "done");
  await f.bridge().deliver(finished);
  assert.equal(f.sent.length, 1);
  assert.equal(updates, 2);
  assert.match(render(finished).status, /已执行/);
});
