// What the task path knows about Agent Autoloop: the event a message becomes, what the hub's answer means and the
// receipt shown to the sender. Message parsing (tasks.ts) deals only in intents (`claude`, `material`); whether anything
// takes an intent is up to the hub's rules. Other Autoloop ties are listed in AGENTS.md.
import type { TaskPlan } from "./tasks.ts";
import { Rejected } from "./errors.ts";
import type { SavedAttachment } from "./attachments.ts";

import type { EventEnd } from "./attachments.ts";

export const TASK_SOURCE = "dingtalk-tasks";

// A card as the channel door hands it out (`GET /v1/cards/next`).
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

export interface TaskEvent {
  id: string;
  type: "task.requested" | `task.${string}.requested`;
  subject: string;
  summary: string;
  detail: string;
}
export interface TaskAck {
  event: number;
  duplicate?: boolean;
  routed: readonly string[];
  paused?: readonly string[];
  // Autoloop run numbers now holding the event, looked up right after submission (same numbers as `agent-autoloop why`).
  runs?: readonly number[];
}

const typeOf = (intent?: string): TaskEvent["type"] => (intent ? `task.${intent}.requested` : "task.requested");
// The hub takes event types of at most 64 characters (`EVENT_TYPE` in its protocol); a longer one would be refused as
// if the key or configuration were wrong.
export const INTENT_LIMIT = 64 - "task..requested".length;

// Throws when a configured tag's intent cannot become an event type, so the mistake shows at startup.
export function checkIntents(tags?: Record<string, string>) {
  for (const [tag, intent] of Object.entries(tags ?? {}))
    if (intent.length > INTENT_LIMIT) throw new Error(`标签 #${tag} 的命令太长，最多 ${INTENT_LIMIT} 个字符`);
}

// The event's own ID, stable per DingTalk message so a resend after a lost response is recognised as the same event.
export function eventId(plan: Pick<TaskPlan, "digest">) {
  return `dt-message:${plan.digest}`;
}

export function taskEvent(plan: TaskPlan, attachments: readonly SavedAttachment[] = []): TaskEvent {
  if (plan.intent && plan.intent.length > INTENT_LIMIT)
    throw new Rejected(`命令 ${plan.via} 太长，最多 ${INTENT_LIMIT} 个字符`);
  const detail = JSON.stringify({
    request: plan.request,
    ...plan.base,
    ...(attachments.length && { attachments }),
    ...(plan.quoted && { quoted: plan.quoted }),
  });
  if ([...detail].length > 4000) throw new Rejected("任务文字和消息资料合计超过 4000 字，请缩短后再发");
  return {
    id: eventId(plan),
    type: typeOf(plan.intent),
    subject: `dt-task:${plan.digest}`,
    summary: "钉钉群内新任务",
    detail,
  };
}

// What became of a submitted task: queued for a rule, held back by a paused rule (it can be replayed later), or taken
// by nothing, in which case the hub will never run it.
export function outcome(ack: TaskAck): "queued" | "paused" | "dropped" {
  return ack.routed.length ? "queued" : ack.paused?.length ? "paused" : "dropped";
}

// The rules the hub said took the task, counting those that skipped it while paused (a replay may run it later).
export function takenBy(ack: TaskAck): string[] {
  return [...(ack.routed ?? []), ...(ack.paused ?? [])];
}

const ENDED = new Set(["done", "nothing", "cancelled"]);
// Whether every run of an event has ended, from `GET /v1/events/<id>`: when the last one did, "open" while any is
// still queued, running or waiting (or its end time cannot be read), "unknown" when the answer is not one.
export function eventEnd(status: any): EventEnd {
  const runs = status?.runs;
  if (!Array.isArray(runs)) return "unknown";
  if (!runs.length) return "none";
  const finished = runs.map((run: any) =>
    !ENDED.has(run?.state)
      ? NaN
      : typeof run.finishedAt === "number"
        ? run.finishedAt
        : Date.parse(String(run.finishedAt ?? "")),
  );
  return finished.every(Number.isFinite) ? { at: Math.max(...finished) } : "open";
}

// Run numbers from `GET /v1/events/<id>`, ascending; anything malformed is dropped.
export function runsOf(status: any): number[] {
  return (Array.isArray(status?.runs) ? status.runs : [])
    .map((run: any) => run?.run)
    .filter((run: unknown): run is number => Number.isSafeInteger(run) && (run as number) > 0)
    .sort((a: number, b: number) => a - b);
}

// `via` is the command or tag as the sender wrote it (`/claude`, `#素材`), absent for a plain request.
export function taskFeedback(event: TaskEvent, accepted: TaskAck, via?: string) {
  const runs = accepted.runs ?? [];
  const tag = runs.length ? runs.join("、") : `T-${event.subject.slice("dt-task:".length, "dt-task:".length + 12)}`;
  switch (outcome(accepted)) {
    case "queued":
      return `任务 ${tag} 已交给 Autoloop${via ? `（${via}）` : ""}，正在排队；需要你决定时会发送问题卡片`;
    case "paused":
      return `任务 ${tag} 已记录，但执行规则暂停，当前不会执行；恢复后需本人决定是否补跑`;
    case "dropped":
      // Commands are not listed locally, so a mistyped one is found here, when nothing takes it.
      if (via?.startsWith("#")) return `没有处理 ${via} 的执行规则，任务未执行；请检查中台规则`;
      if (via) return `没有处理 ${via} 的任务，未执行；请检查命令是否写错`;
      return `任务 ${tag} 已记录，但没有执行规则，请检查来源配置`;
  }
}
