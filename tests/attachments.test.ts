// Failure modes: a task arrives without the files it was sent with, a failed or oversized download still creates a task
// or leaves files behind, a retry or redelivery downloads again or creates a second task, a file name escapes its
// directory, a download follows a link outside DingTalk's storage, or the sweep deletes files a run may still read; a
// task nothing takes keeps its files for a week.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../config.ts";
import { Bridge, type Ports } from "../bridge.ts";
import { Store } from "../store.ts";
import { Attachments, DownloadRefused, FILE_LIMIT, cleanName, shown, sniff } from "../attachments.ts";
import { DingTalk, DingTalkError } from "../api.ts";
import { eventEnd, type Card } from "../autoloop.ts";

const PDF = Buffer.from("%PDF-1.4 test");
const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\u001a\n"), Buffer.alloc(8)]);
const OGG = Buffer.from("OggS\u0000rest");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom")]);

const card: Card = {
  id: 56,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "问题",
  text: "选一个",
  options: ["是", "否"],
};
const sender = (conversationType: "1" | "2", msgId: string) => ({
  senderCorpId: "corp",
  chatbotCorpId: "corp",
  robotCode: "robot",
  conversationId: conversationType === "2" ? "group" : "cid-direct",
  conversationType,
  senderStaffId: "me",
  ...(conversationType === "2" && { isInAtList: true }),
  msgId,
  createAt: Date.now(),
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=s",
});
const file = (msgId: string, code: string, fileName = "报告.pdf") => ({
  ...sender("1", msgId),
  msgtype: "file",
  content: { spaceId: "x", fileName, downloadCode: code, fileId: "f" },
});
const rich = (msgId: string, parts: object[], extra: object = {}, type: "1" | "2" = "1") => ({
  ...sender(type, msgId),
  msgtype: "richText",
  content: { richText: parts, ...extra },
});
const picture = (code: string) => ({ downloadCode: code, type: "picture" });
const quote = (msgType: string, content: object) => ({
  isReplyMsg: true,
  repliedMsg: { createdAt: 1, senderId: "s", msgType, msgId: "m", content },
});

function fixture(t: any, extra: Partial<Config> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-attachments-"));
  const root = join(dir, "dingtalk-attachments");
  const config: Config = {
    installation: "test",
    corpId: "corp",
    conversationId: "group",
    robotCode: "robot",
    answerers: ["me"],
    tasks: { enabled: true, submitters: ["me"], tags: { 素材: "material" } },
    attachmentsDir: root,
    ...extra,
  };
  let store = new Store(join(dir, "state.db"));
  const files: Record<string, Buffer | Error> = {};
  const downloads: string[] = [],
    sent: any[] = [],
    feedback: string[] = [],
    answers: any[] = [];
  const ports: Ports = {
    create: async () => {},
    update: async () => {},
    delivered: async () => {},
    answer: async (id, value) => {
      answers.push({ id, ...value });
      return { changed: true, state: "decided" };
    },
    event: async (event) => {
      sent.push(event);
      return { event: 34, routed: ["钉钉群任务"] };
    },
    download: async (code, dest, limit) => {
      downloads.push(code);
      const value = files[code] ?? new DingTalkError(404, "notFound");
      if (value instanceof Error) throw value;
      if (value.length > limit) throw new DownloadRefused("超过 50 MiB");
      writeFileSync(dest, value, { mode: 0o600 });
      return { size: value.length, sha256: createHash("sha256").update(value).digest("hex") };
    },
    feedback: async (_, text) => {
      feedback.push(text);
    },
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    root,
    config,
    files,
    downloads,
    sent,
    feedback,
    answers,
    ports,
    store: () => store,
    bridge: () => new Bridge(config, store, ports),
    reopen: () => {
      store.close();
      store = new Store(join(dir, "state.db"));
    },
    detail: (index = -1) => JSON.parse(sent.at(index).detail),
  };
}

test("files of a task no rule takes are removed at once; a paused rule's are kept for a replay", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  f.files.c2 = PDF;
  f.ports.event = async (event) => {
    f.sent.push(event);
    return event.type === "task.cladue.requested"
      ? { event: 7, routed: [] }
      : { event: 8, routed: [], paused: ["规则"] };
  };
  const folder = (index: number) => join(f.detail(index).attachments[0].path, "..");
  f.bridge().receive(
    "typo",
    "robot",
    rich("typo", [{ text: "/cladue 总结" }], quote("file", { fileName: "a.pdf", downloadCode: "c1" })),
  );
  f.bridge().receive(
    "held",
    "robot",
    rich("held", [{ text: "/claude 总结" }], quote("file", { fileName: "b.pdf", downloadCode: "c2" })),
  );
  await f.bridge().drain();
  assert.equal(existsSync(folder(0)), false);
  assert.equal(existsSync(folder(1)), true);
  assert.match(f.feedback[0], /没有处理 \/cladue 的任务/);
});

test("a failed removal of an untaken task's files never holds up the messages behind it", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  f.ports.event = async (event) => {
    f.sent.push(event);
    // The files are on disk by now; make their removal fail.
    if (f.sent.length === 1) chmodSync(f.root, 0o500);
    return { event: f.sent.length, routed: event.type === "task.cladue.requested" ? [] : ["钉钉群任务"] };
  };
  const typo = rich("typo", [{ text: "/cladue 总结" }], quote("file", { fileName: "a.pdf", downloadCode: "c1" }));
  f.bridge().receive("typo", "robot", typo);
  f.bridge().receive("next", "robot", rich("next", [{ text: "下一件事" }]));
  await f.bridge().drain();
  chmodSync(f.root, 0o700);
  assert.equal(f.sent.length, 2);
  assert.match(f.feedback[0], /没有处理 \/cladue 的任务/);
  assert.match(f.feedback[1], /已交给 Autoloop/);
});

test("a file with a request becomes one task whose detail names private local copies", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  f.bridge().receive("p1", "robot", {
    ...rich("m1", [{ text: "总结这份" }], quote("file", { fileName: "报告.pdf", downloadCode: "c1" })),
  });
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  const detail = f.detail();
  assert.equal(detail.request, "总结这份");
  assert.equal(detail.attachments.length, 1);
  const [item] = detail.attachments;
  assert.equal(item.name, "报告.pdf");
  assert.equal(item.kind, "file");
  assert.equal(item.from, "quote");
  assert.equal(item.type, "application/pdf");
  assert.equal(item.size, PDF.length);
  assert.equal(item.sha256, createHash("sha256").update(PDF).digest("hex"));
  assert.ok(item.path.startsWith(f.root + "/"));
  assert.match(item.path, /\/[0-9a-f]{16}\/01-报告\.pdf$/);
  assert.deepEqual(readFileSync(item.path), PDF);
  assert.equal(statSync(item.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(item.path, "..")).mode & 0o777, 0o700);
  assert.equal(statSync(f.root).mode & 0o777, 0o700);
  const meta = JSON.parse(readFileSync(join(item.path, "..", "meta.json"), "utf8"));
  assert.equal(meta.event, 34);
  assert.equal(meta.task, f.sent[0].id);
  assert.match(f.feedback.at(-1)!, /已交给 Autoloop/);
});

test("attachments alone, voice, video and pictures create tasks; tags and commands still route", async (t) => {
  const f = fixture(t);
  Object.assign(f.files, { pdf: PDF, png: PNG, png2: PNG, ogg: OGG, mp4: MP4 });
  f.bridge().receive("alone", "robot", file("alone", "pdf"));
  f.bridge().receive("voice", "robot", {
    ...sender("1", "voice"),
    msgtype: "audio",
    content: { downloadCode: "ogg", recognition: "帮我记一下" },
  });
  f.bridge().receive("video", "robot", {
    ...sender("1", "video"),
    msgtype: "video",
    content: { downloadCode: "mp4", duration: "4", videoType: "mp4" },
  });
  f.bridge().receive("tag", "robot", rich("tag", [picture("png"), { text: "\n" }, { text: "#素材 收进去" }]));
  f.bridge().receive(
    "group",
    "robot",
    rich("group", [{ text: "@小助手" }, picture("png2"), { text: " 描述这张图" }], {}, "2"),
  );
  f.bridge().receive(
    "command",
    "robot",
    rich("command", [{ text: "/claude 总结这份" }], quote("file", { fileName: "x.pdf", downloadCode: "pdf" })),
  );
  await f.bridge().drain();
  const details = f.sent.map((event) => [event.type, JSON.parse(event.detail)]);
  assert.equal(details.length, 6);
  const [alone, voice, video, tag, group, command] = details;
  assert.equal(alone[1].request, "");
  assert.equal(alone[0], "task.requested");
  assert.deepEqual(
    [voice[1].request, voice[1].attachments[0].transcript, voice[1].attachments[0].type],
    ["", "帮我记一下", "audio/ogg"],
  );
  assert.match(voice[1].attachments[0].path, /01-audio\.ogg$/);
  assert.match(video[1].attachments[0].path, /01-video\.mp4$/);
  assert.equal(video[1].attachments[0].duration, 4);
  assert.equal(tag[0], "task.material.requested");
  assert.equal(tag[1].request, "收进去");
  assert.match(tag[1].attachments[0].path, /01-image\.png$/);
  assert.equal(group[1].request, "描述这张图");
  assert.equal(command[0], "task.claude.requested");
  assert.equal(command[1].attachments[0].from, "quote");
  assert.ok(!JSON.stringify(details).includes("downloadCode"));
});

test("quoted text travels as context, truncated past 1000 characters, and oversized details are refused", async (t) => {
  const f = fixture(t);
  f.bridge().receive("q", "robot", rich("q", [{ text: "按这个改" }], quote("text", { text: "原文".repeat(600) })));
  await f.bridge().drain();
  const quoted = f.detail().quoted;
  assert.equal(quoted.msgType, "text");
  assert.equal([...quoted.text].length, 1000 + "（引用原文过长，已截断）".length);
  assert.ok(quoted.text.endsWith("（引用原文过长，已截断）"));
  f.files.c1 = PDF;
  f.bridge().receive(
    "long",
    "robot",
    rich("long", [{ text: "长".repeat(3800) }], quote("file", { fileName: "a.pdf", downloadCode: "c1" })),
  );
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  assert.match(f.feedback.at(-1)!, /超过 4000 字/);
  assert.ok(!existsSync(f.root), "refused before anything was downloaded");
  assert.equal(f.downloads.length, 0);
});

test("unsupported types, too many files, oversized files, foreign hosts and 4xx refuse the whole message", async (t) => {
  const f = fixture(t);
  f.bridge().receive("unknown", "robot", { ...sender("1", "unknown"), msgtype: "unknownMsgType", content: {} });
  const eleven = Array.from({ length: 11 }, (_, i) => picture(`p${i}`));
  f.bridge().receive("eleven", "robot", rich("eleven", eleven));
  f.files.ok = PDF;
  f.files.big = new DownloadRefused("超过 50 MiB");
  f.files.foreign = new DownloadRefused("下载地址不在允许范围");
  f.bridge().receive("big", "robot", rich("big", [picture("ok"), picture("big"), { text: "看看" }]));
  f.bridge().receive("foreign", "robot", rich("foreign", [picture("ok"), picture("foreign")]));
  f.bridge().receive("gone", "robot", file("gone", "missing"));
  await f.bridge().drain();
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.feedback, [
    "暂不支持这种消息类型，请发文字、图片或文件",
    "一条消息最多 10 个附件，这条有 11 个，请分开发送",
    "附件下载失败（第 2 个：超过 50 MiB），请重新发送",
    "附件下载失败（第 2 个：下载地址不在允许范围），请重新发送",
    "附件下载失败（第 1 个：下载码无效或已过期），请重新发送",
  ]);
  assert.ok(!f.downloads.some((code) => code.startsWith("p")), "count is checked before downloading");
  assert.deepEqual(existsSync(f.root) ? readdirSync(f.root) : [], []);
});

test("temporary failures retry without a task, then expire into a refusal an hour after sending", async (t) => {
  const f = fixture(t);
  f.files.a = PDF;
  f.files.b = new TypeError("fetch failed");
  f.bridge().receive("flaky", "robot", rich("flaky", [picture("a"), picture("b")]));
  await f.bridge().drain();
  assert.deepEqual([f.sent.length, f.feedback.length], [0, 0]);
  f.files.b = PNG;
  f.reopen();
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  const names = readdirSync(join(f.detail().attachments[0].path, "..")).sort();
  assert.deepEqual(names, ["01-image.pdf", "02-image.png", "meta.json"].sort());
  assert.deepEqual(f.downloads, ["a", "b", "b"], "the finished first file is not downloaded again");
  f.files.c = new DingTalkError(503, "busy");
  f.bridge().receive("old", "robot", { ...file("old", "c"), createAt: Date.now() - 61 * 60_000 });
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  assert.match(f.feedback.at(-1)!, /第 1 个：多次重试仍未成功/);
});

test("lost hub responses and redelivered messages reuse the stored event and downloaded files", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  let lose = true;
  const bodies: any[] = [];
  f.ports.event = async (event) => {
    bodies.push(event);
    if (lose) {
      lose = false;
      throw new Error("response lost");
    }
    return { event: 35, duplicate: true, routed: ["钉钉群任务"] };
  };
  f.bridge().receive("push-1", "robot", file("m1", "c1"));
  await f.bridge().drain();
  f.reopen();
  await f.bridge().drain();
  f.bridge().receive("push-2", "robot", file("m1", "c1"));
  await f.bridge().drain();
  assert.deepEqual(f.downloads, ["c1"]);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(
    JSON.parse(readFileSync(join(JSON.parse(bodies[0].detail).attachments[0].path, "..", "meta.json"), "utf8")).event,
    35,
  );
  // A complete earlier download (crash before the event was stored) is reused as well.
  const files = new Attachments(f.root);
  const digest = bodies[0].id.slice("dt-message:".length);
  const again = await files.fetch(bodies[0].id, digest, [{ kind: "file", code: "c1", from: "message" }], async () => {
    throw new Error("must not download");
  });
  assert.equal(again[0].path, JSON.parse(bodies[0].detail).attachments[0].path);
});

test("a hub refusal discards the downloaded files", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  f.ports.event = async () => {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  };
  f.bridge().receive("refused", "robot", file("refused", "c1"));
  await f.bridge().drain();
  assert.match(f.feedback[0], /拒绝/);
  assert.deepEqual(readdirSync(f.root), []);
});

test("quoted or mentioned #number replies answer the card, and attachments are not submitted with the answer", async (t) => {
  const f = fixture(t);
  await f.bridge().deliver(card);
  await f.bridge().deliver({ ...card, id: 57 });
  await f.bridge().deliver({ ...card, id: 58 });
  f.bridge().receive(
    "quoted",
    "robot",
    rich("quoted", [{ text: "<@bot> #56 2" }], quote("text", { text: "原卡片" }), "2"),
  );
  f.bridge().receive(
    "named",
    "robot",
    rich("named", [{ text: "@小助手" }, picture("x"), { text: " #57 改成明天" }], {}, "2"),
  );
  // A quoted file was not sent with this answer, so there is nothing to point out.
  f.bridge().receive(
    "quotedFile",
    "robot",
    rich("quotedFile", [{ text: "<@bot> #58 1" }], quote("file", { downloadCode: "q", fileName: "a.pdf" }), "2"),
  );
  await f.bridge().drain();
  assert.deepEqual(
    f.answers.map((a) => [a.id, a.choice ?? a.text]),
    [
      [56, 1],
      [57, "改成明天"],
      [58, 0],
    ],
  );
  assert.deepEqual(f.feedback, ["回答已记录", "回答已记录（附件未随回答提交，需要的话请单独发送）", "回答已记录"]);
  assert.deepEqual(f.downloads, []);
  assert.equal(f.sent.length, 0);
});

test("attachments are refused when the bridge has no download port or directory", async (t) => {
  const f = fixture(t, { attachmentsDir: undefined });
  f.files.c1 = PDF;
  f.bridge().receive("off", "robot", file("off", "c1"));
  await f.bridge().drain();
  assert.match(f.feedback[0], /未启用附件接收/);
  assert.equal(f.sent.length, 0);
});

test("file names stay one safe segment and types come from the header first", () => {
  assert.equal(cleanName("../../etc/passwd", "file"), "passwd");
  assert.equal(cleanName("..\\..\\a:b*c?.pdf", "file"), "abc.pdf");
  assert.equal(cleanName("\u0000\u001f<>|", "file"), "file");
  assert.equal(cleanName("..", "file"), "file");
  const long = cleanName("长".repeat(200) + ".docx", "file");
  assert.ok([...long].length <= 80 && Buffer.byteLength(long) <= 200 && [...long].length > 60);
  assert.ok(long.endsWith(".docx"));
  assert.equal([...cleanName("x".repeat(200), "file")].length, 80);
  assert.equal(cleanName("无扩展名", "file"), "无扩展名");
  const emoji = cleanName("😀".repeat(80) + ".pdf", "file");
  assert.ok(Buffer.byteLength(emoji) <= 200 && emoji.endsWith(".pdf"));
  assert.equal(cleanName("\u202egpj.exe", "file"), "gpj.exe");
  assert.equal(sniff(PDF, "a.bin"), "application/pdf");
  assert.equal(sniff(PNG, "a"), "image/png");
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0]), "a"), "image/jpeg");
  assert.equal(sniff(Buffer.from("GIF89a"), "a"), "image/gif");
  assert.equal(sniff(Buffer.from("RIFF\0\0\0\0WEBP"), "a"), "image/webp");
  assert.equal(sniff(OGG, "a"), "audio/ogg");
  assert.equal(sniff(MP4, "a.mp4"), "video/mp4");
  assert.equal(sniff(Buffer.from("\0\0\0 ftypM4A "), "a"), "audio/mp4");
  assert.equal(sniff(Buffer.from("\0\0\0 ftypheic"), "IMG_1.HEIC"), "image/heic");
  assert.equal(sniff(Buffer.from("\0\0\0 ftypavif"), "a"), "image/avif");
  assert.equal(sniff(Buffer.from("\0\0\0 ftypqt  "), "a"), "video/quicktime");
  assert.equal(sniff(Buffer.from("PK\u0003\u0004"), "a.docx"), BY("docx"));
  assert.equal(sniff(Buffer.from("PK\u0003\u0004"), "a.zip"), "application/zip");
  assert.equal(sniff(Buffer.from("hello"), "notes.md"), "text/markdown");
  assert.equal(sniff(Buffer.from("hello"), "a.weird"), "application/octet-stream");
});
const BY = (ext: string) =>
  ({ docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })[ext as "docx"];

test("downloads go only to aliyuncs.com over https without redirects and stop at the size limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-download-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let link = "http://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/a?sig=1";
  let body: () => Response = () => new Response(PDF);
  const fetched: { url: string; redirect?: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any = {}) => {
    const text = String(url);
    if (text.includes("accessToken")) return Response.json({ accessToken: "t", expireIn: 7200 });
    if (text.includes("messageFiles/download")) {
      assert.deepEqual(JSON.parse(init.body), { downloadCode: "code", robotCode: "robot" });
      return Response.json({ downloadUrl: link });
    }
    fetched.push({ url: text, redirect: init.redirect });
    return body();
  });
  const api = new DingTalk({ clientId: "id", clientSecret: "secret", robotCode: "robot" });
  const dest = join(dir, "one");
  const result = await api.download("code", dest, FILE_LIMIT);
  assert.deepEqual(fetched, [
    { url: "https://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/a?sig=1", redirect: "error" },
  ]);
  assert.deepEqual(readFileSync(dest), PDF);
  assert.equal(statSync(dest).mode & 0o777, 0o600);
  assert.deepEqual(result, { size: PDF.length, sha256: createHash("sha256").update(PDF).digest("hex") });
  for (const bad of ["http://evil.example.com/a", "https://aliyuncs.com.evil.com/a", "ftp://x.aliyuncs.com/a"]) {
    link = bad;
    await assert.rejects(api.download("code", join(dir, "bad"), FILE_LIMIT), DownloadRefused);
  }
  assert.equal(fetched.length, 1);
  link = "http://x.oss-cn-shanghai.aliyuncs.com/a";
  body = () => new Response(Buffer.alloc(10), { headers: { "content-length": "10" } });
  await assert.rejects(api.download("code", join(dir, "declared"), 9), /超过/);
  body = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(6));
          controller.enqueue(new Uint8Array(6));
          controller.close();
        },
      }),
    );
  await assert.rejects(api.download("code", join(dir, "streamed"), 9), DownloadRefused);
  body = () => new Response("denied", { status: 403 });
  await assert.rejects(api.download("code", join(dir, "denied"), 9), (error: any) => error.status === 403);
  assert.deepEqual(readdirSync(dir), ["one"], "no partial or refused file is left");
});

test("the sweep keeps directories of unfinished runs and removes them seven days after the last run ends", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-sweep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = Date.parse("2026-12-01T00:00:00Z");
  const day = 24 * 3600_000;
  const iso = (ago: number) => new Date(now - ago).toISOString();
  const make = (name: string, meta?: object) => {
    mkdirSync(join(root, name));
    if (meta) writeFileSync(join(root, name, "meta.json"), JSON.stringify({ task: name, attachments: [], ...meta }));
  };
  const statuses: Record<number, any> = {
    1: {
      runs: [
        { state: "done", finishedAt: iso(8 * day) },
        { state: "cancelled", finishedAt: iso(9 * day) },
      ],
    },
    2: {
      runs: [
        { state: "done", finishedAt: iso(8 * day) },
        { state: "nothing", finishedAt: iso(6 * day) },
      ],
    },
    3: {
      runs: [
        { state: "done", finishedAt: iso(30 * day) },
        { state: "queued", finishedAt: null },
      ],
    },
    4: { runs: [{ state: "claimed" }] },
    5: { runs: [{ state: "unknown" }] },
    6: { runs: [] },
    7: { runs: [] },
    9: { event: 9 },
  };
  make("ended", { downloadedAt: now - 20 * day, event: 1 });
  make("recent", { downloadedAt: now - 20 * day, event: 2 });
  make("queued", { downloadedAt: now - 40 * day, event: 3 });
  make("claimed", { downloadedAt: now - 40 * day, event: 4 });
  make("unknown", { downloadedAt: now - 40 * day, event: 5 });
  make("norun-old", { downloadedAt: now - 8 * day, event: 6 });
  make("norun-new", { downloadedAt: now - 6 * day, event: 7 });
  make("lookup-fails", { downloadedAt: now - 40 * day, event: 8 });
  make("incomplete", { downloadedAt: now - 40 * day, event: 9 });
  make("unaccepted-old", { downloadedAt: now - 8 * day });
  // Directories without meta.json: interrupted downloads (named after the message digest) and anything else that
  // shares the root, which is never touched however old.
  const orphanOld = "0123456789abcdef";
  const orphanNew = "fedcba9876543210";
  make(orphanOld);
  make(orphanNew);
  make("someone-elses");
  make("0123456789abcdeg");
  const old = new Date(now - 2 * day);
  for (const name of [orphanOld, "someone-elses", "0123456789abcdeg"]) utimesSync(join(root, name), old, old);
  utimesSync(join(root, orphanNew), new Date(now - 3600_000), new Date(now - 3600_000));
  const files = new Attachments(root);
  const removed = await files.sweep(async (event) => {
    if (!(event in statuses)) throw new Error("lookup down");
    return eventEnd(statuses[event]);
  }, now);
  assert.deepEqual(removed.sort(), [orphanOld, "ended", "norun-old", "unaccepted-old"]);
  assert.deepEqual(readdirSync(root).sort(), [
    "0123456789abcdeg",
    "claimed",
    orphanNew,
    "incomplete",
    "lookup-fails",
    "norun-new",
    "queued",
    "recent",
    "someone-elses",
    "unknown",
  ]);
  // Without a source key the runs cannot be checked, so accepted directories stay; only the orphan goes.
  assert.deepEqual(await new Attachments(root).sweep(null, now + 365 * day), [orphanNew]);
});

test("token expiry and network errors before the link stay temporary; oversized details are refused before downloading", async (t) => {
  const f = fixture(t);
  f.files.c1 = new DingTalkError(401, "InvalidAuthentication");
  f.bridge().receive("token", "robot", file("token", "c1"));
  await f.bridge().drain();
  assert.deepEqual([f.sent.length, f.feedback], [0, []]);
  f.files.c1 = PDF;
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  const before = f.downloads.length;
  // 3700 characters fit alone, but not with even the smallest attachment entry.
  f.bridge().receive("wide", "robot", rich("wide", [{ text: "长".repeat(3700) }, picture("w")]));
  f.bridge().receive("names", "robot", file("names", "c1", `${"名".repeat(70)}.pdf`));
  await f.bridge().drain();
  assert.match(f.feedback.at(-2)!, /超过 4000 字/);
  assert.equal(f.downloads.length, before + 1, "only the message that fits was downloaded");
});

test("network failures of the link request are retried rather than refused", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async (url: any) => {
    if (String(url).includes("accessToken")) return Response.json({ accessToken: "t", expireIn: 7200 });
    throw new TypeError("fetch failed");
  });
  const api = new DingTalk({ clientId: "id", clientSecret: "secret", robotCode: "robot" });
  await assert.rejects(api.download("code", join(dir, "x"), 9), (error: any) => !(error instanceof DownloadRefused));
});

test("a hub refusal forgets the stored event so a later push of the same message starts afresh", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  let refuse = true;
  f.ports.event = async (event) => {
    if (refuse) throw Object.assign(new Error("forbidden"), { status: 403 });
    f.sent.push(event);
    return { event: 40, routed: ["钉钉群任务"] };
  };
  f.bridge().receive("first", "robot", file("same", "c1"));
  await f.bridge().drain();
  refuse = false;
  f.bridge().receive("second", "robot", file("same", "c1"));
  await f.bridge().drain();
  assert.equal(f.sent.length, 1);
  assert.ok(existsSync(JSON.parse(f.sent[0].detail).attachments[0].path));
});

test("paths inside the installation reach agents relative to it; anything else stays absolute", () => {
  const install = "/Users/someone/work/tools/agent-autoloop";
  const path = `${install}/dingtalk-attachments/0123456789abcdef/01-报告.pdf`;
  assert.equal(shown(path, install), "dingtalk-attachments/0123456789abcdef/01-报告.pdf");
  assert.equal(shown(path, install + "/"), "dingtalk-attachments/0123456789abcdef/01-报告.pdf");
  assert.equal(shown(path), path);
  assert.equal(
    shown("/Users/someone/work/tools/agent-autoloop-other/a.pdf", install),
    "/Users/someone/work/tools/agent-autoloop-other/a.pdf",
  );
  assert.equal(shown("/srv/attachments/a.pdf", install), "/srv/attachments/a.pdf");
});

test("the task detail gives attachment paths relative to the installation directory", async (t) => {
  const f = fixture(t);
  const install = join(f.root, "..");
  f.files.c1 = PDF;
  new Bridge({ ...f.config, installDir: install }, f.store(), f.ports).receive("rel", "robot", file("rel", "c1"));
  await new Bridge({ ...f.config, installDir: install }, f.store(), f.ports).drain();
  const [entry] = f.detail().attachments;
  assert.match(entry.path, /^dingtalk-attachments\/[0-9a-f]{16}\/01-报告\.pdf$/);
  assert.deepEqual(readFileSync(join(install, entry.path)), PDF);
});

test("local file errors retry like network errors, then expire into a refusal without blocking later messages", async (t) => {
  const f = fixture(t);
  // The attachment root is a regular file, so creating the message directory fails.
  writeFileSync(f.root, "not a directory");
  f.files.c1 = PDF;
  f.bridge().receive("disk", "robot", file("disk", "c1"));
  await f.bridge().drain();
  assert.deepEqual([f.sent.length, f.feedback.length], [0, 0], "retried, not refused, inside the hour");
  const f2 = fixture(t);
  writeFileSync(f2.root, "not a directory");
  f2.files.c1 = PDF;
  await f2.bridge().deliver(card);
  f2.bridge().receive("disk", "robot", { ...file("disk", "c1"), createAt: Date.now() - 61 * 60_000 });
  f2.bridge().receive("answer", "robot", rich("answer", [{ text: "#56 1" }], {}, "2"));
  await f2.bridge().drain();
  assert.equal(f2.sent.length, 0);
  assert.deepEqual(f2.feedback, ["附件下载失败（多次重试仍未成功），请重新发送", "回答已记录"]);
});

test("a message without createAt still retries temporary failures", async (t) => {
  const f = fixture(t);
  f.files.c1 = new TypeError("fetch failed");
  const { createAt: _, ...data } = file("nodate", "c1");
  f.bridge().receive("nodate", "robot", data);
  const bridge = f.bridge();
  await bridge.drain();
  assert.deepEqual([f.sent.length, f.feedback.length], [0, 0]);
  f.files.c1 = PDF;
  await bridge.drain();
  assert.equal(f.sent.length, 1);
});

test("failing to note the event number after the hub accepted does not hold up the queue", async (t) => {
  const f = fixture(t);
  f.files.c1 = PDF;
  const event = f.ports.event!;
  f.ports.event = async (task) => {
    // meta.json cannot be rewritten: its temporary file name is taken by a directory.
    const path = JSON.parse(task.detail).attachments?.[0].path;
    if (path) mkdirSync(join(path, "..", "meta.json.tmp"));
    return event(task);
  };
  const errors = t.mock.method(console, "error", () => {});
  f.bridge().receive("noted", "robot", file("noted", "c1"));
  f.bridge().receive("next", "robot", { ...sender("1", "next"), msgtype: "text", text: { content: "下一件事" } });
  await f.bridge().drain();
  assert.equal(f.sent.length, 2);
  assert.equal(f.feedback.length, 2);
  assert.equal(errors.mock.callCount(), 1);
});

test("an existing attachment root keeps its permissions; created directories are private", async (t) => {
  const f = fixture(t);
  mkdirSync(f.root, { mode: 0o755 });
  chmodSync(f.root, 0o755);
  f.files.c1 = PDF;
  f.bridge().receive("perm", "robot", file("perm", "c1"));
  await f.bridge().drain();
  assert.equal(statSync(f.root).mode & 0o777, 0o755);
  assert.equal(statSync(join(f.detail().attachments[0].path, "..")).mode & 0o777, 0o700);
});
