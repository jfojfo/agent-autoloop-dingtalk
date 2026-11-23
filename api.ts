import { fromAllowedChat, type Binding, type Incoming } from "./bridge.ts";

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
  async create(config: Binding & { templateId: string }, ref: string, data: Record<string, string>) {
    const body = {
      cardTemplateId: config.templateId,
      outTrackId: ref,
      callbackType: "STREAM",
      userIdType: 1,
      cardData: { cardParamMap: data },
      openSpaceId: `dtv1.card//IM_GROUP.${config.conversationId}`,
      imGroupOpenSpaceModel: { supportForward: false },
      imGroupOpenDeliverModel: { robotCode: config.robotCode },
    };
    const result = await this.call("POST", "/v1.0/card/instances/createAndDeliver", body);
    const delivery = result.result?.deliverResults?.find(
      (item: any) => item.spaceId === config.conversationId && item.spaceType === "IM_GROUP",
    );
    if (result.success !== true || result.result?.outTrackId !== ref || delivery?.success !== true)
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
  async feedback(binding: Binding, incoming: Incoming, text: string) {
    const d = incoming.data;
    if (!d || typeof d !== "object") return;
    if (incoming.kind === "robot") {
      // A skipped reply must leave a trace: the message is marked done and its body (with the webhook) discarded.
      const skip = (reason: string) => console.error(`钉钉即时回复已跳过：${reason}`);
      if (!fromAllowedChat(d, binding)) return skip("组织、群或机器人不符");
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
