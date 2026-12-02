// Groups other than the bound one: whether one may use the bot, the owner's card to allow or deny a new one, and the
// owner's `/群` command. The bound group is always allowed.
import { createHash } from "node:crypto";
import type { Config } from "./config.ts";
import { Rejected } from "./errors.ts";
import { cardAction, fromOurCorp } from "./message.ts";
import type { Messenger } from "./api.ts";
import type { CardData } from "./template.ts";
import type { Group, Pending, Store } from "./store.ts";

const requesterOf = (group: Group) =>
  group.requesterName ? `${group.requesterName}（${group.requester}）` : group.requester;

const GROUP_STATES: Record<Group["state"], string> = {
  pending: "等待你决定",
  allowed: "已允许",
  denied: "已拒绝",
  removed: "已停用",
};
// The owner's card for a group asking to use the bot; choices 0 allow, 1 deny.
export function groupCard(group: Group): CardData {
  const open = group.state === "pending";
  return {
    title: "新群申请使用 Autoloop",
    body:
      `群：${group.title || "（钉钉未提供群名）"}\n群 ID：${group.conversationId}\n申请人：${requesterOf(group)}\n\n` +
      "允许后，这个群里名单内的人可以派单和回答问题，群里派的任务，问题和结果卡片发回这个群。" +
      "之后可在这里发送 /群 查看或停用。",
    status: GROUP_STATES[group.state],
    interactive: String(open),
    options: JSON.stringify(
      open
        ? [
            { label: "1. 允许", button: "允许", choice: "0" },
            { label: "2. 拒绝", button: "拒绝", choice: "1" },
          ]
        : [],
    ),
    hint: "",
  };
}

export class Groups {
  private config: Config;
  private store: Store;
  private ports: Messenger;
  constructor(config: Config, store: Store, ports: Messenger) {
    this.config = config;
    this.store = store;
    this.ports = ports;
  }

  // The bound group always; other groups as `groups` in config.json says, by default once the owner allowed them.
  allowed(cid: string) {
    if (cid === this.config.conversationId) return true;
    const policy = this.config.groups ?? "confirm";
    if (policy === "any") return true;
    if (Array.isArray(policy)) return policy.includes(cid);
    return this.store.group({ cid })?.state === "allowed";
  }

  // A message in a group that may not use the bot yet. Under "confirm" someone on the lists asks the owner, whose
  // one-to-one chat gets a card to allow or deny; the message itself is not kept, the sender sends it again later.
  async request(d: any): Promise<string> {
    if ((this.config.groups ?? "confirm") !== "confirm" || !this.config.owner)
      throw new Rejected("此群未启用 Autoloop，请联系管理员");
    const by = d.senderStaffId;
    if (!this.config.answerers.includes(by) && !this.config.tasks?.submitters.includes(by))
      throw new Rejected("此群未启用 Autoloop，需由允许发起任务或回答问题的人申请");
    const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 50) : "");
    const title = text(d.conversationTitle);
    const digest = createHash("sha256").update(d.conversationId).digest("hex").slice(0, 16);
    const group = this.store.requestGroup(
      d.conversationId,
      title,
      by,
      text(d.senderNick),
      `autoloop-${this.config.installation}-group-${digest}`,
    );
    if (group.state === "denied") throw new Rejected("管理员未同意在此群使用 Autoloop");
    if (group.state === "removed") throw new Rejected("管理员已停用此群的 Autoloop");
    if (group.sent) return "此群已在等待管理员确认，确认后请重新发送";
    // A lost response may leave a second copy of the card; both carry the same reference and either one decides.
    await this.ports.prepare?.();
    await this.ports.create(group.ref, groupCard(group), { kind: "robot", id: this.config.owner });
    this.store.setGroup(group.id, { sent: true });
    return "此群还未启用 Autoloop，已请管理员确认；确认后请重新发送";
  }

  // The owner's choice on a group request card, saved before anything is written back: the reply and the card face
  // are retried as a receipt, so a failed write can neither lose the decision nor apply it twice.
  decide(incoming: Pending, group: Group): string {
    const d = incoming.data;
    if (!fromOurCorp(d, this.config.corpId)) throw new Rejected("组织或用户身份类型不符");
    if (!this.config.owner || d.userId !== this.config.owner) throw new Rejected("只有管理员可以决定");
    if (group.state !== "pending") return `此申请已处理（${GROUP_STATES[group.state]}）`;
    const action = cardAction(d);
    if (!("choice" in action) || action.choice > 1) throw new Rejected("无法识别卡片操作");
    const state = action.choice === 0 ? "allowed" : "denied";
    this.store.setGroup(group.id, { state });
    const name = group.title ? `「${group.title}」` : group.conversationId;
    return state === "allowed" ? `已允许群${name}使用 Autoloop，请通知群里重新发送` : `已拒绝群${name}使用 Autoloop`;
  }

  // The reply to a click on a group request card, then the card face once the request is decided.
  async receipt(incoming: Pending, ref: string, result: string): Promise<void> {
    // DingTalk can hide the header for the viewer when its private data is written last.
    await this.ports.feedback(incoming, result);
    const group = this.store.group({ ref });
    if (group && group.state !== "pending") await this.ports.update(group.ref, groupCard(group));
  }

  // `/群`, `/群 允许 <编号>`, `/群 移除 <编号>` in the owner's one-to-one chat.
  async command(text: string): Promise<string> {
    const [, action, number] = /^[/／]群(?:\s+(\S+)(?:\s+(\S+))?)?\s*$/u.exec(text) ?? [];
    const policy = this.config.groups ?? "confirm";
    if (!action) {
      const lines = this.store
        .groups()
        .map(
          (g) =>
            `${g.id}. ${g.title || "（无群名）"}（${g.conversationId}）${GROUP_STATES[g.state]}，申请人 ${requesterOf(g)}`,
        );
      const note =
        policy === "confirm" ? "" : `\n\n当前 config.json 的 groups 设为 ${JSON.stringify(policy)}，以下记录不生效`;
      return `绑定的群（${this.config.conversationId}）始终可用。\n${lines.length ? lines.join("\n") : "没有其他群的申请"}${note}\n\n用法：/群 允许 编号、/群 移除 编号`;
    }
    const group = /^[1-9]\d*$/.test(number ?? "") ? this.store.group({ id: Number(number) }) : undefined;
    const state = action === "允许" ? "allowed" : action === "移除" ? "removed" : null;
    if (!state || !group) throw new Rejected("用法：/群 查看全部；/群 允许 编号；/群 移除 编号");
    this.store.setGroup(group.id, { state });
    if (group.sent)
      await this.ports.update(group.ref, groupCard({ ...group, state })).catch((error) => {
        console.error("群申请卡片未能更新", error);
      });
    const name = group.title ? `「${group.title}」` : group.conversationId;
    return state === "allowed" ? `已允许群${name}使用 Autoloop` : `已停用群${name}的 Autoloop，已发出的卡片不受影响`;
  }

  // `/群 …` from the owner in their one-to-one chat with the bot.
  isCommand(d: any, text: string) {
    const owner = this.config.owner;
    return d.conversationType === "1" && !!owner && d.senderStaffId === owner && /^[/／]群(?:\s|$)/u.test(text);
  }
}
