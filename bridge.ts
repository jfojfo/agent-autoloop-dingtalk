import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import {
  BOT,
  Rejected,
  eventId,
  isRefusal,
  isTagged,
  taskEvent,
  taskFeedback,
  taskPlan,
  type TaskAck,
  type TaskEvent,
  type TaskSettings,
} from "./tasks.ts";
import { normalize } from "./message.ts";
import { Attachments, forAgent, type Download } from "./attachments.ts";
import type { Space } from "./api.ts";

export interface Card {
  id: number;
  version: number;
  ref: string | null;
  kind: "ask" | "notice";
  state: string;
  title: string;
  text: string;
  options: string[];
  recommend?: number | null;
  rule?: string | null;
  answer?: string | null;
  choice?: number | null;
  result?: string | null;
  // The matter the card belongs to (hub ≥ #393): the subject of a `parallel` rule's event, otherwise "". Only used to
  // look up a destination this bridge recorded itself; never trusted as an identity.
  lane?: string;
}
export interface Binding {
  installation: string;
  corpId: string;
  conversationId: string;
  answerers: string[];
  robotCode: string;
  botName?: string;
  tasks?: TaskSettings;
  // Absolute directory for downloaded attachments; without it (or without the download port) attachments are refused.
  attachmentsDir?: string;
  // The installation directory: attachment paths inside it reach agents relative to it ($AGENT_AUTOLOOP_HOME).
  installDir?: string;
}
export interface Answer {
  choice?: number;
  text?: string;
  by: string;
  ref: string;
}
export interface Incoming {
  kind: "card" | "robot";
  data: any;
}
export interface Ports {
  prepare?(): Promise<unknown>;
  // Deliver into `to`: a one-to-one chat with the bot, a group, or (null) the bound group.
  create(ref: string, data: Record<string, string>, to: Space | null): Promise<void>;
  update(ref: string, data: Record<string, string>): Promise<void>;
  delivered(id: number, version: number, ref: string): Promise<unknown>;
  answer(id: number, value: Answer): Promise<{ changed: boolean; state: string }>;
  event?(event: TaskEvent): Promise<TaskAck>;
  // Run numbers holding an accepted event; optional, and a failed lookup never blocks the submission.
  runs?(event: number): Promise<number[]>;
  // Streams a message attachment into `dest` (mode 0600), refusing anything larger than `limit` bytes.
  download?: Download;
  feedback(incoming: Incoming, text: string): Promise<void>;
}
interface Mapping {
  card: Card;
  ref: string;
  delivered: boolean;
  uncertain: boolean;
  // Fixed at the first delivery: the conversation holding the card, or null for the bound group.
  space: Space | null;
}
interface Pending extends Incoming {
  id: string;
  result: string | null;
}

// Stored as `robot:<staff ID>` or `group:<conversation ID>`; NULL is the bound group.
const encode = (space: Space | null) => (space ? `${space.kind}:${space.id}` : null);
function decode(value: unknown): Space | null {
  const match = typeof value === "string" ? /^(robot|group):(.+)$/.exec(value) : null;
  return match ? { kind: match[1] as Space["kind"], id: match[2] } : null;
}
const same = (a: Space, b: Space) => a.kind === b.kind && a.id === b.id;
// The conversation an allowed robot message came from: the sender's one-to-one chat with the bot, or its group.
const spaceOf = (d: any): Space =>
  d.conversationType === "1" ? { kind: "robot", id: d.senderStaffId } : { kind: "group", id: d.conversationId };

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY, ref TEXT UNIQUE, body TEXT, delivered INTEGER);
      CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, kind TEXT, body TEXT,
        result TEXT, done INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL, response TEXT, result TEXT);
      CREATE TABLE IF NOT EXISTS origins (lane TEXT PRIMARY KEY, space TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const columns = this.db.prepare("PRAGMA table_info(cards)").all();
    // Older stores kept only a staff ID (`cards.user`, `lanes`): a one-to-one chat, null being the bound group.
    if (!columns.some((column) => column.name === "space")) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec("ALTER TABLE cards ADD COLUMN space TEXT");
        if (columns.some((column) => column.name === "user"))
          this.db.exec("UPDATE cards SET space='robot:'||user WHERE user IS NOT NULL");
        const lanes = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='lanes'").get();
        if (lanes) {
          this.db.exec("INSERT OR IGNORE INTO origins SELECT lane,'robot:'||user FROM lanes; DROP TABLE lanes;");
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }
  card(id: number): Mapping | undefined {
    const row = this.db.prepare("SELECT * FROM cards WHERE id=?").get(id);
    return (
      row && {
        card: JSON.parse(String(row.body)),
        ref: String(row.ref),
        delivered: Number(row.delivered) === 1,
        uncertain: Number(row.delivered) === -1,
        space: decode(row.space),
      }
    );
  }
  byRef(ref: string) {
    const row = this.db.prepare("SELECT id FROM cards WHERE ref=?").get(ref);
    return row && this.card(Number(row.id));
  }
  // The destination (`space`) is written with the first row only and never changes afterwards.
  save(card: Card, ref: string, delivered: boolean, uncertain = false, space: Space | null = null) {
    this.db
      .prepare(
        "INSERT INTO cards(id,ref,body,delivered,space) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, delivered=excluded.delivered",
      )
      .run(card.id, ref, JSON.stringify(card), delivered ? 1 : uncertain ? -1 : 0, encode(space));
  }
  // Remembers which conversation started a matter; the first record wins.
  lane(lane: string, space: Space) {
    this.db.prepare("INSERT OR IGNORE INTO origins VALUES (?,?)").run(lane, encode(space));
  }
  laneSpace(lane: string) {
    const row = this.db.prepare("SELECT space FROM origins WHERE lane=?").get(lane);
    return row ? decode(row.space) : null;
  }
  // The rules the hub said took the task whose subject is `lane` (or skipped it while paused, so a replay counts);
  // empty until the hub's answer to the submission is saved.
  laneRules(lane: string): string[] {
    const row = this.db
      .prepare("SELECT response FROM tasks WHERE json_extract(body,'$.subject')=? AND response IS NOT NULL")
      .get(lane);
    if (!row) return [];
    const response: TaskAck = JSON.parse(String(row.response));
    return [...(response.routed ?? []), ...(response.paused ?? [])];
  }
  // Whether the hub has handed out a card carrying `lane`, i.e. it can route cards back to a one-to-one chat.
  lanesSeen() {
    return !!this.db.prepare("SELECT 1 FROM meta WHERE key='lanes'").get();
  }
  sawLanes() {
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('lanes','1')").run();
  }
  enqueue(id: string, kind: Incoming["kind"], data: unknown) {
    this.db.prepare("INSERT OR IGNORE INTO inbox(id,kind,body) VALUES (?,?,?)").run(id, kind, JSON.stringify(data));
  }
  pending(): Pending[] {
    return this.db
      .prepare("SELECT * FROM inbox WHERE done=0 ORDER BY seq")
      .all()
      .map((row) => ({
        id: String(row.id),
        kind: String(row.kind) as Incoming["kind"],
        data: JSON.parse(String(row.body)),
        result: row.result === null ? null : String(row.result),
      }));
  }
  result(id: string, text: string) {
    this.db.prepare("UPDATE inbox SET result=? WHERE id=?").run(text, id);
  }
  saved(id: string): { event: TaskEvent; result: string | null } | undefined {
    const row = this.db.prepare("SELECT body,result FROM tasks WHERE id=?").get(id);
    return row && { event: JSON.parse(String(row.body)), result: row.result === null ? null : String(row.result) };
  }
  forget(id: string) {
    this.db.prepare("DELETE FROM tasks WHERE id=? AND response IS NULL").run(id);
  }
  task(event: TaskEvent): { event: TaskEvent; result: string | null } {
    this.db.prepare("INSERT OR IGNORE INTO tasks(id,body) VALUES (?,?)").run(event.id, JSON.stringify(event));
    const row = this.db.prepare("SELECT body,result FROM tasks WHERE id=?").get(event.id)!;
    return { event: JSON.parse(String(row.body)), result: row.result === null ? null : String(row.result) };
  }
  accepted(inbox: string, event: TaskEvent, response: TaskAck, result: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE tasks SET response=?,result=? WHERE id=?")
        .run(JSON.stringify(response), result, event.id);
      this.result(inbox, result);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  done(id: string) {
    // Keep deduplication identifiers, but discard message text and expiring session webhooks.
    this.db.prepare("UPDATE inbox SET done=1,body='{}' WHERE id=?").run(id);
  }
  close() {
    this.db.close();
  }
}

// A robot message from this organization and robot, sent either in the bound group or in a one-to-one chat with
// the bot. The sender is checked separately against submitters/answerers.
export function fromAllowedChat(d: any, binding: Binding) {
  return (
    !!d &&
    typeof d === "object" &&
    d.senderCorpId === binding.corpId &&
    d.chatbotCorpId === binding.corpId &&
    d.robotCode === binding.robotCode &&
    typeof d.conversationId === "string" &&
    !!d.conversationId &&
    ((d.conversationType === "2" && d.conversationId === binding.conversationId) || d.conversationType === "1")
  );
}

// `direct`: the card sits in a one-to-one chat with the bot, where replies need no @.
export function render(card: Card, bot = BOT, direct = false): Record<string, string> {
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
  private config: Binding;
  private store: Store;
  private ports: Ports;
  private files: Attachments | null;
  constructor(config: Binding, store: Store, ports: Ports) {
    this.config = config;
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
    if (typeof card.rule !== "string" || !this.store.laneRules(card.lane).includes(card.rule)) return null;
    const origin = this.store.laneSpace(card.lane);
    if (origin?.kind === "robot") return this.config.answerers.includes(origin.id) ? origin : null;
    return origin?.kind === "group" && origin.id === this.config.conversationId ? origin : null;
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
    const data = render(card, this.config.botName, to?.kind === "robot");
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

  private checkRobot(d: any) {
    if (!fromAllowedChat(d, this.config)) throw new Rejected("应用、组织或目标群不符");
  }

  private async submit(incoming: Pending): Promise<string> {
    const settings = this.config.tasks;
    if (!settings?.enabled || !this.ports.event) throw new Rejected("未启用群内派单；回答请用 #问题编号 答案");
    const message = normalize(incoming.data);
    const plan = taskPlan(incoming.data, message, settings, this.config.botName);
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
    if (accepted.routed.length && this.ports.runs) {
      const runs = await this.ports.runs(accepted.event).catch(() => []);
      if (runs.length) accepted = { ...accepted, runs };
    }
    let result = taskFeedback(saved.event, accepted, settings);
    // Cards come back to this chat only when the hub is known to hand out lanes.
    if (direct && accepted.routed.length)
      result += this.store.lanesSeen() ? "；问题和结果卡片会发到这个单聊" : "；问题和结果卡片会发到绑定的群里";
    this.store.accepted(incoming.id, saved.event, accepted, result);
    return result;
  }

  private parse(incoming: Incoming): { mapping: Mapping; answer: Answer } {
    const d = incoming.data;
    if (!d || typeof d !== "object") throw new Rejected("回调内容不完整");
    let mapping: Mapping | undefined, by: string, value: { choice?: number; text?: string };
    if (incoming.kind === "card") {
      if (d.corpId !== this.config.corpId || d.userIdType !== 1 || typeof d.outTrackId !== "string")
        throw new Rejected("组织或用户身份类型不符");
      by = d.userId;
      mapping = this.store.byRef(d.outTrackId);
      let params;
      try {
        params = JSON.parse(d.content).cardPrivateData?.params;
      } catch {
        throw new Rejected("无法识别卡片操作");
      }
      if (params?.action === "choice" && /^\d+$/.test(String(params.choice))) value = { choice: Number(params.choice) };
      else if (params?.action === "text" && typeof params.text === "string") value = { text: params.text.trim() };
      else throw new Rejected("无法识别卡片操作");
    } else {
      this.checkRobot(d);
      by = d.senderStaffId;
      const match = /^#([1-9]\d*)\s+([\s\S]+)$/.exec(normalize(d).text);
      if (!match) throw new Rejected("请用 #问题编号 选项序号或文字 回答");
      mapping = this.store.card(Number(match[1]));
      value = /^\d+$/.test(match[2]) ? { choice: Number(match[2]) - 1 } : { text: match[2].trim() };
    }
    if (!this.config.answerers.includes(by)) throw new Rejected("你不在允许回答者名单中");
    if (!mapping) throw new Rejected("找不到此问题的原消息");
    if (!mapping.delivered) throw new Error("原消息尚未登记送达，稍后提交");
    // A typed answer counts only where the card is: in the group for a group card, in its own chat for a private one.
    const where = mapping.space ?? { kind: "group", id: this.config.conversationId };
    if (incoming.kind === "robot" && !same(spaceOf(d), where))
      throw new Rejected(
        where.kind === "group"
          ? `这个问题发在群里，请在群里 @${this.config.botName ?? BOT} 回复 #编号`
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

  async drain() {
    for (const incoming of this.store.pending()) {
      let result = incoming.result;
      if (result === null) {
        try {
          if (incoming.kind === "robot") this.checkRobot(incoming.data);
          const message = incoming.kind === "robot" ? normalize(incoming.data) : null;
          if (message && (!message.text.startsWith("#") || isTagged(message.text, this.config.tasks))) {
            result = await this.submit(incoming);
          } else {
            const { mapping, answer } = this.parse(incoming);
            // Re-reporting delivery also repairs a lost hub delivery acknowledgement before answering.
            await this.ports.delivered(mapping.card.id, mapping.card.version, mapping.ref);
            const accepted = await this.ports.answer(mapping.card.id, answer);
            result = !accepted.changed
              ? "此问题已处理，无需再次提交"
              : message?.attachments.some((item) => item.from === "message")
                ? "回答已记录（附件未随回答提交，需要的话请单独发送）"
                : "回答已记录";
          }
        } catch (error) {
          if (error instanceof Rejected || isRefusal(error)) {
            result = error instanceof Rejected ? error.message : "中台拒绝了此请求，请检查密钥、权限和配置";
          } else break;
        }
        this.store.result(incoming.id, result);
      }
      try {
        if (
          incoming.kind === "card" &&
          (typeof incoming.data?.outTrackId !== "string" || !this.store.byRef(incoming.data.outTrackId))
        ) {
          this.store.done(incoming.id);
          continue;
        }
        await this.ports.feedback(incoming, result);
        this.store.done(incoming.id);
      } catch {
        break;
      }
    }
  }
}
