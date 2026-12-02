// The bridge itself: hub cards into DingTalk, and DingTalk callbacks (saved first, handled in order) into answers,
// tasks or group requests, each told back to the sender.
import { answerOf, isAnswer, taskPlan } from "./tasks.ts";
import { BOT, type Config } from "./config.ts";
import { Rejected, isRefusal } from "./errors.ts";
import { eventId, outcome, taskEvent, taskFeedback, type Card, type TaskAck, type TaskEvent } from "./autoloop.ts";
import {
  cardAction,
  fromOurBot,
  fromOurCorp,
  normalize,
  type Normalized,
  sameSpace,
  spaceOf,
  type Incoming,
  type Space,
} from "./message.ts";
import { Attachments, forAgent } from "./attachments.ts";
import type { Messenger } from "./api.ts";
import type { CardData } from "./template.ts";
import { Groups } from "./groups.ts";
import { Store, type Mapping, type Pending } from "./store.ts";

// A receipt that keeps failing is given up after this long, the life of a DingTalk reply webhook (90 minutes on
// every message recorded with capture).
const RECEIPT_LIMIT = 90 * 60_000;
const RETRY_MIN = 5000;
const RETRY_MAX = 5 * 60_000;

export interface Answer {
  choice?: number;
  text?: string;
  by: string;
  ref: string;
}
// The hub side of the bridge, beside what it does in DingTalk.
export interface Ports extends Messenger {
  delivered(id: number, version: number, ref: string): Promise<unknown>;
  answer(id: number, value: Answer): Promise<{ changed: boolean; state: string }>;
  event?(event: TaskEvent): Promise<TaskAck>;
  // Run numbers holding an accepted event; optional, and a failed lookup never blocks the submission.
  runs?(event: number): Promise<number[]>;
}
// `direct`: the card sits in a one-to-one chat with the bot, where replies need no @.
export function render(card: Card, bot = BOT, direct = false): CardData {
  const interactive = card.state === "open";
  const options = card.kind === "ask" ? card.options : ["已处理"];
  const states: Record<string, string> = {
    open: "等待回答",
    decided: "已记录，等待继续",
    done: "已执行",
    closed: "已关闭",
  };
  const source = card.rule && card.rule !== card.title ? `来源：${card.rule}\n\n` : "";
  const answer = card.answer ?? (card.choice != null ? card.options[card.choice] : null);
  return {
    title: card.title,
    body: `${source}${card.text}${answer ? `\n\n回答：${answer}` : ""}${card.result ? `\n\n${card.result}` : ""}`,
    status: `#${card.id} · ${card.kind === "notice" && card.state === "closed" && card.version === 1 ? "仅告知" : (states[card.state] ?? card.state)}`,
    interactive: String(interactive),
    options: JSON.stringify(
      interactive
        ? options.map((label, index) => ({
            label: `${index + 1}. ${label}${index === card.recommend ? "（推荐）" : ""}`,
            button: card.kind === "notice" ? "已处理" : `选择第 ${index + 1} 项`,
            choice: String(index),
          }))
        : [],
    ),
    hint: interactive ? `也可${direct ? "直接" : ` @${bot} `}回复 #${card.id} 选项序号或文字` : "",
  };
}

export class Bridge {
  private config: Config;
  private bot: string;
  private store: Store;
  private ports: Ports;
  private files: Attachments | null;
  private groups: Groups;
  // Receipts that failed for now, by inbox ID: when the first attempt failed and when to try again.
  private receipts = new Map<string, { first: number; next: number; delay: number }>();
  constructor(config: Config, store: Store, ports: Ports) {
    this.groups = new Groups(config, store, ports);
    this.config = config;
    this.bot = config.botName ?? BOT;
    this.store = store;
    this.ports = ports;
    this.files = config.attachmentsDir ? new Attachments(config.attachmentsDir) : null;
  }

  // A card goes back to the conversation its matter started in when this bridge recorded that conversation for the
  // card's lane and the card's rule is one the hub routed that task to; a one-to-one chat also needs its sender to be
  // an answerer, a group must be the bound one. A lane is only a subject: another source, a receipt's `emits` or
  // `run --subject` can reuse it under another rule. Anything else (no lane, an unknown lane, another rule, no rule,
  // an older hub) goes to the bound group.
  private destination(card: Card): Space | null {
    if (typeof card.lane !== "string" || !card.lane) return null;
    // The hub took the task but its answer was lost: until the resend records which rules took it, the card cannot be
    // matched to its chat, and the bound group would show it a private matter. The hub offers the card again later.
    if (this.store.laneUnanswered(card.lane)) throw new Error("这张卡片所属任务的受理结果尚未记录，稍后再投");
    if (typeof card.rule !== "string" || !this.store.laneRules(card.lane).includes(card.rule)) return null;
    const origin = this.store.laneSpace(card.lane);
    if (origin?.kind === "robot") return this.config.answerers.includes(origin.id) ? origin : null;
    return origin?.kind === "group" && this.groups.allowed(origin.id) ? origin : null;
  }

  async deliver(card: Card) {
    if (typeof card.lane === "string" && !this.store.lanesSeen()) this.store.sawLanes();
    const previous = this.store.card(card.id);
    const ref = previous?.ref ?? `autoloop-${this.config.installation}-${card.id}`;
    if (card.ref && card.ref !== ref) throw new Error("原消息引用与本机映射不符");
    if (previous && previous.card.version > card.version) return;
    const to = previous ? previous.space : this.destination(card);
    this.store.save(card, ref, previous?.delivered ?? false, previous?.uncertain ?? false, to);
    if (previous?.uncertain)
      throw new Error(
        `投递结果待核对，已停止自动重发；请核对${to?.kind === "robot" ? "单聊" : "群"}消息后使用 recover.ts`,
      );
    const data = render(card, this.bot, to?.kind === "robot");
    if (previous?.delivered) await this.ports.update(ref, data);
    else {
      await this.ports.prepare?.();
      // Repeating delivery creates a new IM message even with the same outTrackId (verified on a real app).
      this.store.save(card, ref, false, true);
      await this.ports.create(ref, data, to);
    }
    this.store.save(card, ref, true);
    await this.ports.delivered(card.id, card.version, ref);
  }

  receive(id: string, kind: Incoming["kind"], data: unknown) {
    if (!id) throw new Error("回调缺少消息编号");
    this.store.enqueue(`${kind}:${id}`, kind, data);
  }

  private async submit(incoming: Pending, message: Normalized): Promise<string> {
    const settings = this.config.tasks;
    if (!settings?.enabled || !this.ports.event) throw new Rejected("未启用群内派单；回答请用 #问题编号 答案");
    const plan = taskPlan(incoming.data, message, settings, this.bot);
    // A stored event (hub response lost) is resent as it was, without downloading again.
    let saved = this.store.saved(eventId(plan));
    const direct = incoming.data?.conversationType === "1";
    // A private task's cards only ever go back to the sender's chat, so a sender who may not answer there is refused
    // up front instead of having the task's content shown in the group. A stored event was already let through.
    if (!saved && direct && !this.config.answerers.includes(incoming.data.senderStaffId))
      throw new Rejected(
        "单聊派的任务，问题卡片会发回你的单聊由你回答，但你不在回答者名单中，因此未受理。" +
          "请联系管理员把你加入回答者名单（binding.json 的 answerers），或在群里 @机器人 派单",
      );
    if (!saved) {
      let files: Awaited<ReturnType<Attachments["fetch"]>> = [];
      if (message.attachments.length) {
        if (!this.files || !this.ports.download) throw new Rejected("未启用附件接收，请只发文字");
        // Refuse an over-long detail before downloading anything.
        taskEvent(plan, forAgent(this.files.estimate(plan.digest, message.attachments), this.config.installDir));
        files = await this.files.fetch(
          eventId(plan),
          plan.digest,
          message.attachments,
          this.ports.download,
          incoming.data?.createAt,
        );
      }
      let event;
      try {
        event = taskEvent(plan, forAgent(files, this.config.installDir));
      } catch (error) {
        if (files.length) this.files!.discard(plan.digest);
        throw error;
      }
      saved = this.store.task(event);
    }
    // Recorded before the hub sees the event, so no card of this matter can arrive before its destination is known.
    this.store.lane(saved.event.subject, spaceOf(incoming.data));
    if (saved.result !== null) return saved.result;
    let accepted;
    try {
      accepted = await this.ports.event(saved.event);
    } catch (error) {
      // The hub will not take this event: drop its files and the stored event, so a later push starts afresh.
      if (isRefusal(error)) {
        this.files?.discard(plan.digest);
        this.store.forget(saved.event.id);
      }
      throw error;
    }
    try {
      this.files?.accepted(plan.digest, accepted.event);
    } catch (error) {
      // The hub has the task: a failed note must not hold up the queue. Without the event number the sweep keeps
      // the files until 7 days after download instead of following the runs.
      console.error("附件目录未能记录事件编号", error);
    }
    const queued = outcome(accepted) === "queued";
    // Nothing will ever run a task no rule took (only paused rules replay), so its files need not wait for the sweep.
    // A failed removal must not hold up the queue: the files now carry the event number, so the sweep removes them.
    if (outcome(accepted) === "dropped")
      try {
        this.files?.discard(plan.digest);
      } catch (error) {
        console.error("没人接的任务附件未能删除，留给定时清理", error);
      }
    if (queued && this.ports.runs) {
      const runs = await this.ports.runs(accepted.event).catch(() => []);
      if (runs.length) accepted = { ...accepted, runs };
    }
    let result = taskFeedback(saved.event, accepted, plan.via);
    // Cards come back to this chat only when the hub is known to hand out lanes.
    if (direct && queued)
      result += this.store.lanesSeen() ? "；问题和结果卡片会发到这个单聊" : "；问题和结果卡片会发到绑定的群里";
    else if (queued && incoming.data.conversationId !== this.config.conversationId)
      result += this.store.lanesSeen() ? "；问题和结果卡片会发到这个群" : "；问题和结果卡片会发到绑定的群里";
    this.store.accepted(incoming.id, saved.event, accepted, result);
    return result;
  }

  // `message` is the robot message already read, null for a card action.
  private parse(incoming: Incoming, message: Normalized | null): { mapping: Mapping; answer: Answer } {
    const d = incoming.data;
    if (!d || typeof d !== "object") throw new Rejected("回调内容不完整");
    let mapping: Mapping | undefined, by: string, value: { choice?: number; text?: string };
    if (incoming.kind === "card") {
      if (!fromOurCorp(d, this.config.corpId)) throw new Rejected("组织或用户身份类型不符");
      by = d.userId;
      mapping = this.store.byRef(d.outTrackId);
      value = cardAction(d);
    } else {
      by = d.senderStaffId;
      const typed = answerOf(message!.text);
      if (!typed) throw new Rejected("请用 #问题编号 选项序号或文字 回答");
      mapping = this.store.card(typed.id);
      value = typed.value;
    }
    if (!this.config.answerers.includes(by)) throw new Rejected("你不在允许回答者名单中");
    if (!mapping) throw new Rejected("找不到此问题的原消息");
    if (!mapping.delivered) throw new Error("原消息尚未登记送达，稍后提交");
    // A typed answer counts only where the card is: in the group for a group card, in its own chat for a private one.
    const where = mapping.space ?? { kind: "group", id: this.config.conversationId };
    if (incoming.kind === "robot" && !sameSpace(spaceOf(d), where))
      throw new Rejected(
        where.kind === "group"
          ? `这个问题发在群里，请在群里 @${this.bot} 回复 #编号`
          : "这个问题发在单聊里，请在收到这张卡片的单聊里回复",
      );
    const c = mapping.card;
    if (c.state !== "open") throw new Rejected("此问题已处理或无需回答");
    if (
      value.choice !== undefined &&
      (!Number.isSafeInteger(value.choice) ||
        value.choice < 0 ||
        value.choice >= (c.kind === "ask" ? c.options.length : 1))
    )
      throw new Rejected("选项序号超出范围");
    if (value.text !== undefined && (!value.text || [...value.text].length > 4000))
      throw new Rejected("请输入 1 至 4000 字的回答");
    return { mapping, answer: { ...value, by, ref: mapping.ref } };
  }

  // Answers a question from a card action or a typed `#56 2`.
  private async answer(incoming: Pending, message: Normalized | null): Promise<string> {
    const { mapping, answer } = this.parse(incoming, message);
    // Re-reporting delivery also repairs a lost hub delivery acknowledgement before answering.
    await this.ports.delivered(mapping.card.id, mapping.card.version, mapping.ref);
    const accepted = await this.ports.answer(mapping.card.id, answer);
    if (!accepted.changed) return "此问题已处理，无需再次提交";
    return message?.attachments.some((item) => item.from === "message")
      ? "回答已记录（附件未随回答提交，需要的话请单独发送）"
      : "回答已记录";
  }

  // What to tell the sender of a callback. Throws Rejected for a refusal, anything else to be retried later.
  private async handle(incoming: Pending): Promise<string> {
    const d = incoming.data;
    if (incoming.kind === "card") return this.answer(incoming, null);
    if (!fromOurBot(d, this.config)) throw new Rejected("应用或组织不符");
    const message = normalize(d);
    if (d.conversationType === "2" && !this.groups.allowed(d.conversationId)) return this.groups.request(d);
    if (this.groups.isCommand(d, message.text)) return this.groups.command(message.text);
    if (!isAnswer(message.text, this.config.tasks)) return this.submit(incoming, message);
    return this.answer(incoming, message);
  }

  async drain(now = Date.now()) {
    for (const incoming of this.store.pending()) {
      const d = incoming.data;
      const group =
        incoming.kind === "card" && typeof d?.outTrackId === "string" && this.store.group({ ref: d.outTrackId });
      let result = incoming.result;
      if (result === null) {
        try {
          result = group ? this.groups.decide(incoming, group) : await this.handle(incoming);
        } catch (error) {
          if (!(error instanceof Rejected) && !isRefusal(error)) break;
          result = error instanceof Rejected ? error.message : "中台拒绝了此请求，请检查密钥、权限和配置";
        }
        this.store.result(incoming.id, result);
      }
      if (
        incoming.kind === "card" &&
        (typeof d?.outTrackId !== "string" || (!group && !this.store.byRef(d.outTrackId)))
      ) {
        this.store.done(incoming.id);
        continue;
      }
      const retry = this.receipts.get(incoming.id);
      if (retry && now < retry.next) continue;
      try {
        if (group) await this.groups.receipt(incoming, group.ref, result);
        else await this.ports.feedback(incoming, result);
        this.receipts.delete(incoming.id);
        this.store.done(incoming.id);
      } catch (error) {
        // The result is stored and the hub (or, for a group request, the group table) already has it, so a receipt
        // only waits on itself. DingTalk refusing it (a removed card, a revoked permission) will not change on retry;
        // a 401 is an expired token the API client has already dropped. Anything else is retried with a growing delay
        // until RECEIPT_LIMIT after its first failure, so a receipt is never retried forever even where DingTalk gives
        // no expiry (card receipts). The first failure is kept in memory only: a restart starts the count again.
        const reason = error instanceof Error ? error.message : String(error);
        const refused = isRefusal(error) && (error as { status?: unknown }).status !== 401;
        const first = retry?.first ?? now;
        if (refused || now - first >= RECEIPT_LIMIT) {
          console.error(
            `消息 ${incoming.id} 的回执${refused ? "被钉钉拒绝" : "重试 90 分钟仍未发出"}，已放弃：${reason}`,
          );
          this.receipts.delete(incoming.id);
          this.store.done(incoming.id);
          continue;
        }
        if (!retry) console.error(`消息 ${incoming.id} 的回执未发出，稍后重试：${reason}`);
        const delay = retry ? Math.min(retry.delay * 2, RETRY_MAX) : RETRY_MIN;
        this.receipts.set(incoming.id, { first, next: now + delay, delay });
      }
    }
  }
}
