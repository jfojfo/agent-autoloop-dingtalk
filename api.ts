import { createHash } from "node:crypto";
import { chmodSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { fromOurBot, type Incoming } from "./bridge.ts";
import type { Config } from "./config.ts";
import { DownloadRefused, MiB } from "./attachments.ts";

export interface Credentials {
  clientId: string;
  clientSecret: string;
  robotCode: string;
}
export class DingTalkError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`钉钉接口返回 ${status} (${code.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 120)})`);
    this.status = status;
    this.code = code;
  }
}

// A conversation a card can go to: one-to-one chat between the bot and a staff ID, or a group. `null` wherever a
// Space is taken means the bound group.
export interface Space {
  kind: "robot" | "group";
  id: string;
}

// Where a card goes. A delivery counts only when DingTalk reports success for exactly that space (IM_ROBOT reports
// the staff ID as spaceId).
export function space(config: Pick<Config, "conversationId" | "robotCode">, target: Space | null) {
  const robot = target?.kind === "robot";
  const [type, id] =
    target?.kind === "robot" ? ["IM_ROBOT", target.id] : ["IM_GROUP", target?.id ?? config.conversationId];
  return {
    openSpaceId: `dtv1.card//${type}.${id}`,
    create: robot
      ? { imRobotOpenSpaceModel: { supportForward: false } }
      : { imGroupOpenSpaceModel: { supportForward: false } },
    deliver: robot
      ? { imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode: config.robotCode } }
      : { imGroupOpenDeliverModel: { robotCode: config.robotCode } },
    confirmed: (result: any) =>
      result?.deliverResults?.find((item: any) => item.spaceId === id && item.spaceType === type)?.success === true,
  };
}

const REPLY_PATHS = new Set(["/robot/sendBySession", "/robot/send"]);

export class DingTalk {
  private credentials: Credentials;
  private token = "";
  private expires = 0;
  constructor(credentials: Credentials) {
    this.credentials = credentials;
  }
  async accessToken() {
    if (this.token && Date.now() < this.expires) return this.token;
    const res = await fetch("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: this.credentials.clientId, appSecret: this.credentials.clientSecret }),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json()) as any;
    if (!res.ok || !data.accessToken) throw new DingTalkError(res.status, String(data.code ?? "tokenMissing"));
    this.token = data.accessToken;
    this.expires = Date.now() + Math.max(0, Number(data.expireIn) - 120) * 1000;
    return this.token;
  }
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`https://api.dingtalk.com${path}`, {
      method,
      headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": await this.accessToken() },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json()) as any;
    if (res.status === 401) this.expires = 0;
    if (!res.ok || data.success === false)
      throw new DingTalkError(res.status, String(data.code ?? data.errcode ?? "unsuccessful"));
    return data;
  }
  // Temporary URL for a picture/file/audio/video the robot received; the code only works with that robot's code.
  async downloadUrl(downloadCode: string) {
    const result = await this.call("POST", "/v1.0/robot/messageFiles/download", {
      downloadCode,
      robotCode: this.credentials.robotCode,
    });
    if (typeof result.downloadUrl !== "string" || !result.downloadUrl)
      throw new DingTalkError(502, "downloadUrlMissing");
    return result.downloadUrl as string;
  }
  // Streams one attachment into `dest` (via a temporary file in the same directory, mode 0600). DingTalk answers with
  // http:// links on *.aliyuncs.com; only those hosts are fetched, always over https and without redirects.
  async download(code: string, dest: string, limit: number) {
    // Network failures of the link request itself stay temporary; only an unparsable link is refused.
    const link = await this.downloadUrl(code);
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new DownloadRefused("下载地址无效");
    }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname.endsWith(".aliyuncs.com"))
      throw new DownloadRefused("下载地址不在允许范围");
    url.protocol = "https:";
    const tooLarge = () => new DownloadRefused(`超过 ${Math.floor(limit / MiB)} MiB`);
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new DingTalkError(res.status, "downloadFailed");
    }
    if (Number(res.headers.get("content-length")) > limit) {
      await res.body.cancel();
      throw tooLarge();
    }
    const temp = `${dest}.part`;
    let file;
    try {
      file = await open(temp, "w", 0o600);
    } catch (error) {
      await res.body.cancel();
      throw error;
    }
    const hash = createHash("sha256");
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > limit) throw tooLarge();
        hash.update(chunk);
        await file.write(chunk);
      }
      await file.sync();
    } catch (error) {
      await file.close();
      rmSync(temp, { force: true });
      throw error;
    }
    await file.close();
    renameSync(temp, dest);
    chmodSync(dest, 0o600);
    return { size, sha256: hash.digest("hex") };
  }
  async create(config: Config & { templateId: string }, ref: string, data: Record<string, string>, to: Space | null) {
    const target = space(config, to);
    const body = {
      cardTemplateId: config.templateId,
      outTrackId: ref,
      callbackType: "STREAM",
      userIdType: 1,
      cardData: { cardParamMap: data },
      openSpaceId: target.openSpaceId,
      ...target.create,
      ...target.deliver,
    };
    const result = await this.call("POST", "/v1.0/card/instances/createAndDeliver", body);
    if (result.success !== true || result.result?.outTrackId !== ref || !target.confirmed(result.result))
      throw new DingTalkError(502, "deliveryNotConfirmed");
  }
  async update(ref: string, data: Record<string, string>) {
    const result = await this.call("PUT", "/v1.0/card/instances", {
      outTrackId: ref,
      cardData: { cardParamMap: data },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
    if (result.success !== true || result.result !== true) throw new DingTalkError(502, "updateNotConfirmed");
  }
  async feedback(binding: Config, incoming: Incoming, text: string) {
    const d = incoming.data;
    if (!d || typeof d !== "object") return;
    if (incoming.kind === "robot") {
      // A skipped reply must leave a trace: the message is marked done and its body (with the webhook) discarded.
      const skip = (reason: string) => console.error(`钉钉即时回复已跳过：${reason}`);
      if (!fromOurBot(d, binding)) return skip("组织或机器人不符");
      let url;
      try {
        url = new URL(d.sessionWebhook);
      } catch {
        return skip("消息没有可用的 sessionWebhook");
      }
      // Stream pushes carry /robot/sendBySession?session=…; /robot/send is the older webhook form.
      if (url.protocol !== "https:" || url.hostname !== "oapi.dingtalk.com" || !REPLY_PATHS.has(url.pathname))
        return skip(`sessionWebhook 地址不在允许范围：${url.protocol}//${url.hostname}${url.pathname}`);
      if (!Number.isFinite(Number(d.sessionWebhookExpiredTime)) || Date.now() >= Number(d.sessionWebhookExpiredTime))
        return skip("sessionWebhook 已过期或缺少有效期");
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ msgtype: "text", text: { content: text } }),
        signal: AbortSignal.timeout(15000),
      });
      const result = (await res.json()) as any;
      if (!res.ok || result.errcode !== 0) throw new DingTalkError(res.status, "replyFailed");
    } else if (d.corpId === binding.corpId && d.userIdType === 1 && typeof d.outTrackId === "string") {
      await this.call("PUT", "/v1.0/card/instances", {
        outTrackId: d.outTrackId,
        privateData: { [d.userId]: { cardParamMap: { feedback: text } } },
        cardUpdateOptions: { updatePrivateDataByKey: true },
        userIdType: 1,
      });
    }
  }
}
