// Failure modes: an attachment in one of the confirmed callback shapes is missed, a quoted file is taken from the wrong
// place, the bot mention stays in front of `#56 2` so the answer becomes a task, or text in the middle of a message is
// rewritten. Shapes follow the redacted records in captures.jsonl (agent-autoloop-dingtalk-message-capture.md in the deployment docs/plans, section C).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { normalize } from "../message.ts";

const base = (conversationType: "1" | "2", msgtype: string, extra: object) => ({
  conversationType,
  msgtype,
  ...(conversationType === "2" && { isInAtList: true }),
  ...extra,
});
const picture = (code: string) => ({ pictureDownloadCode: `p-${code}`, downloadCode: code, type: "picture" });
const replied = (msgType: string, content: object) => ({
  isReplyMsg: true,
  repliedMsg: { createdAt: 1, senderId: "s", msgType, msgId: "m", content },
});

test("every confirmed message shape yields its text and attachments", () => {
  const cases: [string, any, any][] = [
    ["direct text", base("1", "text", { text: { content: " 检查一下 " } }), { text: "检查一下", attachments: [] }],
    ["group text", base("2", "text", { text: { content: "  #999 [G01] 群文字" } }), { text: "#999 [G01] 群文字" }],
    [
      "direct picture",
      base("1", "picture", { content: picture("c1") }),
      { text: "", attachments: [{ kind: "image", code: "c1", from: "message" }] },
    ],
    [
      "direct picture with text",
      base("1", "richText", {
        content: { richText: [picture("c1"), { text: "\n" }, picture("c2"), { text: "\n" }, { text: "[D05] " }] },
      }),
      {
        text: "[D05]",
        attachments: [
          { kind: "image", code: "c1", from: "message" },
          { kind: "image", code: "c2", from: "message" },
        ],
      },
    ],
    [
      "group picture with text",
      base("2", "richText", { content: { richText: [{ text: "@小助手" }, picture("c1"), { text: "[R03] 群图文" }] } }),
      { text: "[R03] 群图文", attachments: [{ kind: "image", code: "c1", from: "message" }] },
    ],
    [
      "direct file",
      base("1", "file", { content: { spaceId: "x", fileName: "报告.pdf", downloadCode: "c1", fileId: "f" } }),
      { text: "", attachments: [{ kind: "file", code: "c1", name: "报告.pdf", from: "message" }] },
    ],
    [
      "direct voice",
      base("1", "audio", { content: { downloadCode: "c1", recognition: "123123，测试一下" } }),
      { attachments: [{ kind: "audio", code: "c1", from: "message", transcript: "123123，测试一下" }] },
    ],
    [
      "direct video",
      base("1", "video", { content: { duration: "4", videoType: "mp4", downloadCode: "c1" } }),
      { attachments: [{ kind: "video", code: "c1", from: "message", duration: 4, videoType: "mp4" }] },
    ],
    [
      "group quoted file",
      base("2", "richText", {
        content: {
          ...replied("file", { spaceId: "x", fileName: "a.pdf", downloadCode: "q1", fileId: "f" }),
          richText: [{ text: "<@$:LWCP_v1:$abc> #999 [G06] 群引用PDF" }],
        },
      }),
      { text: "#999 [G06] 群引用PDF", attachments: [{ kind: "file", code: "q1", name: "a.pdf", from: "quote" }] },
    ],
    [
      "direct quoted file",
      base("1", "richText", {
        content: { ...replied("file", { fileName: "b.pdf", downloadCode: "q1" }), richText: [{ text: "总结一下" }] },
      }),
      { text: "总结一下", attachments: [{ kind: "file", code: "q1", name: "b.pdf", from: "quote" }] },
    ],
    [
      "direct quoted picture",
      base("1", "richText", {
        content: { ...replied("picture", { downloadCode: "q1" }), richText: [{ text: "这是什么" }] },
      }),
      { text: "这是什么", attachments: [{ kind: "image", code: "q1", from: "quote" }] },
    ],
    [
      "quoted text",
      base("2", "richText", {
        content: { ...replied("text", { text: "  原来的话 " }), richText: [{ text: "<@id> 接着说" }] },
      }),
      { text: "接着说", attachments: [], quoted: { msgType: "text", text: "原来的话" } },
    ],
    [
      "group quoted picture (nothing pushed)",
      base("2", "richText", { content: { richText: [{ text: "<@id> #999 [G07] 群引用图片" }] } }),
      { text: "#999 [G07] 群引用图片", attachments: [] },
    ],
    [
      "quoted card",
      base("2", "richText", { content: { ...replied("interactiveCard", {}), richText: [{ text: "<@id> #56 2" }] } }),
      { text: "#56 2", attachments: [], quoted: { msgType: "interactiveCard" } },
    ],
    [
      "direct text reply quoting text",
      base("1", "text", { text: { content: "接着说", ...replied("text", { text: "原来的话" }) } }),
      { text: "接着说", attachments: [], quoted: { msgType: "text", text: "原来的话" } },
    ],
  ];
  for (const [name, data, expected] of cases) {
    const result = normalize(data);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual((result as any)[key], value, name);
    assert.equal(result.unsupported, undefined, name);
  }
});

test("mentions are removed only at the start, and one download code is kept once", () => {
  const rich = (type: "1" | "2", ...texts: string[]) =>
    normalize(base(type, "richText", { content: { richText: texts.map((text) => ({ text })) } })).text;
  assert.equal(rich("2", "<@abc> #56 2"), "#56 2");
  assert.equal(rich("2", "@小助手", " #56 2"), "#56 2");
  assert.equal(rich("2", "@小助手 #56 2"), "#56 2");
  assert.equal(rich("2", "@小助手", "请联系 @张三 处理"), "请联系 @张三 处理");
  assert.equal(rich("2", "@小助手", "@张三 帮我看"), "@张三 帮我看");
  assert.equal(rich("2", "<@abc> 抄送 <@def> 和 @李四"), "抄送 <@def> 和 @李四");
  // A reply's `<@id>` is the bot mention; a following `@名字` belongs to the sender's text.
  assert.equal(rich("2", "<@abc> @张三 的报告帮我总结"), "@张三 的报告帮我总结");
  // One-to-one chats have no mention; a leading @ is the sender's own text.
  assert.equal(rich("1", "@张三 的文件"), "@张三 的文件");
  // Plain group text already has the mention removed by DingTalk.
  assert.equal(normalize(base("2", "text", { text: { content: "@张三 看下" } })).text, "@张三 看下");
  const twice = normalize(
    base("1", "richText", {
      content: { ...replied("picture", { downloadCode: "c1" }), richText: [picture("c1"), picture("c2")] },
    }),
  );
  assert.deepEqual(
    twice.attachments.map((a) => a.code),
    ["c1", "c2"],
  );
});

test("unknown message types are flagged and never produce attachments", () => {
  const result = normalize(base("1", "unknownMsgType", { content: { unknownMsgType: "x", downloadCode: "c1" } }));
  assert.equal(result.unsupported, "unknownMsgType");
  assert.deepEqual(result.attachments, []);
  assert.equal(result.text, "");
  assert.equal(normalize(null).unsupported, "unknown");
});

const cards = JSON.parse(readFileSync(new URL("./fixtures/quoted-cards.json", import.meta.url), "utf8"));
const quoteCard = (cardContent: unknown) =>
  normalize(base("1", "text", { text: { content: "请给出任务名称", ...replied("interactiveCard", { cardContent }) } }));

test("a text reply quoting a card carries the card text as Markdown, rebuilt line by line", () => {
  const notice = quoteCard(cards.notice);
  assert.equal(notice.text, "请给出任务名称");
  assert.equal(notice.quoted?.text, "活动通知\n集合地点\n- 地点：礼堂\n- 时间：上午");
  assert.equal(
    quoteCard(cards.inventory).quoted?.text,
    [
      "物品清单",
      "待领取",
      "| 物品 | 数量 |",
      "| --- | --- |",
      "| 纸张 | 2.5 |",
      "已领取",
      "| 物品 | 数量 |",
      "| --- | --- |",
      "| 绳子 | 1.5 |",
    ].join("\n"),
  );
});

test("card runs never merge two sentences, and unusual shapes still yield text", () => {
  const body = (...values: string[]) => [
    { elementType: "RICHTEXT", children: values.map((value) => ({ elementType: "TEXT", value })) },
  ];
  // Bold glued between Chinese text without a space or punctuation is split, not merged with its neighbours.
  assert.equal(quoteCard(body("前文", "粗体", "后文")).quoted?.text, "前文\n粗体\n后文");
  // A bullet item ends at the next bullet even after a trailing space.
  assert.equal(quoteCard(body("•", "甲： ", "•", "乙")).quoted?.text, "- 甲：\n- 乙");
  assert.deepEqual(quoteCard([]).quoted, { msgType: "interactiveCard" });
  assert.deepEqual(quoteCard("broken").quoted, { msgType: "interactiveCard" });
});

test("card links, block quotes and tables come back as Markdown", () => {
  assert.equal(
    quoteCard(cards.guide).quoted?.text,
    [
      "活动指南",
      "> 请从侧门入场。",
      "[入口地图](https://example.com/map) · 一楼",
      "- [活动说明](https://example.com/info)（现场领取）",
      "| 物品 | 数量 |",
      "| --- | --- |",
      "| 彩纸 | 3.5 |",
      "请带好随身物品。",
    ].join("\n"),
  );
});

test("other quote shapes still yield their text", () => {
  const rich = (...children: object[]) => [{ elementType: "RICHTEXT", children }];
  const run = (value: string, elementType = "TEXT") => ({ elementType, value });
  // A link with no text run before it, plain-text and non-text UNKNOWN values.
  assert.equal(
    quoteCard(rich(run("https://a.example/x", "LINK"), run("plain", "UNKNOWN"), run('{"x":1}', "UNKNOWN"))).quoted
      ?.text,
    "<https://a.example/x>\n> plain",
  );
  assert.equal(quoteCard(rich(run("•"), run("https://a.example/", "LINK"))).quoted?.text, "- <https://a.example/>");
  // A card without a readable body falls back to its short text.
  const shortCard = normalize(
    base("1", "text", { text: { content: "嗯", ...replied("interactiveCard", { text: "Hermes" }) } }),
  );
  assert.deepEqual(shortCard.quoted, { msgType: "interactiveCard", text: "Hermes" });
  // Quoted Markdown messages and the empty top-level key other adapters have seen.
  const markdown = normalize({
    conversationType: "1",
    msgtype: "text",
    text: { content: "这个" },
    "": replied("markdown", { text: "## 标题\n- 项" }),
  });
  assert.deepEqual(markdown.quoted, { msgType: "markdown", text: "## 标题\n- 项" });
  // Quoted rich text in both reported segment shapes, with its pictures kept as quote attachments.
  const quotedRich = normalize(
    base("1", "text", {
      text: {
        content: "看看",
        ...replied("richText", {
          richText: [
            { text: "甲" },
            { msgType: "text", content: "乙" },
            { type: "picture", downloadCode: "q1" },
            { msgType: "picture", content: { downloadCode: "q2" } },
          ],
        }),
      },
    }),
  );
  assert.deepEqual(quotedRich.quoted, { msgType: "richText", text: "甲乙" });
  assert.deepEqual(quotedRich.attachments, [
    { kind: "image", code: "q1", from: "quote" },
    { kind: "image", code: "q2", from: "quote" },
  ]);
});
