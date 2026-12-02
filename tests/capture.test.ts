// Failure modes: the opt-in field capture leaks identifiers, download codes, webhooks, file names, links or the full
// text of a quoted card, loses the structure needed to confirm real callback shapes, or downloads a whole attachment
// just to probe it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capture, redact } from "../capture.ts";

const reply = {
  msgtype: "text",
  conversationType: "2",
  conversationId: "cidSECRET",
  senderStaffId: "staffSECRET",
  isInAtList: true,
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=SECRET",
  text: {
    content: "#999999 [G05] 引用文件",
    isReplyMsg: true,
    repliedMsg: { msgType: "file", content: { downloadCode: "CODE-A", fileName: "合同-张三.PDF", fileId: "fid" } },
  },
};

test("redaction keeps structure and markers but hides identifiers, codes and names", () => {
  const codes: { path: string; code: string }[] = [];
  const out: any = redact(reply, codes);
  const text = JSON.stringify(out);
  for (const secret of ["SECRET", "CODE-A", "张三", "fid"]) assert.ok(!text.includes(secret), secret);
  assert.equal(out.msgtype, "text");
  assert.equal(out.isInAtList, true);
  assert.equal(out.text.content, "#999999 [G05] 引用文件");
  assert.equal(out.text.repliedMsg.msgType, "file");
  assert.equal(out.text.repliedMsg.content.fileName, "<name len=9 ext=pdf>");
  assert.deepEqual(codes, [{ path: "$.text.repliedMsg.content.downloadCode", code: "CODE-A" }]);
  const mention: any = redact({ content: { richText: [{ text: "<@Dz0SECRET> #999999 [G06]" }] } });
  assert.equal(mention.content.richText[0].text, "<@id> #999999 [G06]");
  const long: any = redact({ text: { content: "字".repeat(100) } });
  assert.match(long.text.content, /…<len=100>$/);
  const rich: any = redact(
    { content: { richText: [{ text: "[G02]" }, { type: "picture", pictureDownloadCode: "P", downloadCode: "D" }] } },
    codes,
  );
  assert.equal(rich.content.richText[1].type, "picture");
  assert.equal(codes.length, 3);
  // Quoted cards keep their element types and nesting; their text follows the same rules as any other text.
  const cardContent = [
    { elementType: "TEXT", value: "活动通知" },
    {
      children: [
        { elementType: "TEXT", value: `私密正文${"字".repeat(100)}` },
        { elementType: "TEXT", value: "链接：https://example.com/SECRET/notice" },
        { elementType: "LINK", value: "https://SECRET.example.com/a?b=c" },
        { elementType: "TEXT", value: "\n" },
      ],
    },
  ];
  const card: any = redact({
    sessionWebhook: "https://SECRET",
    text: { repliedMsg: { msgType: "interactiveCard", msgId: "midSECRET", content: { cardContent } } },
  });
  assert.deepEqual(card.text.repliedMsg.content.cardContent, [
    { elementType: "TEXT", value: "活动通知" },
    {
      children: [
        { elementType: "TEXT", value: `私密正文${"字".repeat(56)}…<len=104>` },
        { elementType: "TEXT", value: "链接：<url len=33>" },
        { elementType: "LINK", value: "<url len=32>" },
        { elementType: "TEXT", value: "\n" },
      ],
    },
  ]);
  assert.equal(
    (redact({ text: { content: "看 http://x.example/SECRET 吧" } }) as any).text.content,
    "看 <url len=23> 吧",
  );
  assert.ok(!JSON.stringify(card).includes("SECRET"));
});

test("capture probes each code once with a one-byte range and appends a private record", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ranges: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: any) => {
    assert.equal(url.protocol, "https:");
    ranges.push(init.headers.range);
    return new Response("%", {
      status: 206,
      headers: { "content-type": "application/pdf", "content-range": "bytes 0-0/12345" },
    });
  });
  const asked: string[] = [];
  const file = join(dir, "captures.jsonl");
  const twice = { ...reply, content: { downloadCode: "CODE-A" } };
  await capture(file, twice, async (code) => {
    asked.push(code);
    return "http://download.example.com/x?token=SECRET";
  });
  await capture(file, { msgtype: "text", text: { content: "hi" } }, async () => {
    throw new Error("不应调用");
  });
  assert.deepEqual(asked, ["CODE-A"]);
  // The http link is tried over https first; it succeeds, so http is never used.
  assert.deepEqual(ranges, ["bytes=0-0"]);
  const [first, second] = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(first.downloads.length, 2);
  assert.deepEqual(
    { status: first.downloads[0].status, type: first.downloads[0].contentType, size: first.downloads[0].size },
    { status: 206, type: "application/pdf", size: "12345" },
  );
  assert.equal(first.downloads[0].url, "http://download.example.com");
  assert.equal(first.downloads[0].via, "https");
  assert.ok(!readFileSync(file, "utf8").includes("token"));
  assert.equal(second.downloads, undefined);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, "utf8").includes("CODE-A"));
});
