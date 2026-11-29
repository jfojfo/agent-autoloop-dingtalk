// Everything the bridge must not lose across restarts, in one SQLite file: card instances and where they went,
// callbacks waiting to be handled, submitted task events, where each matter started, and other groups' requests.
import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import { takenBy, type Card, type TaskAck, type TaskEvent } from "./autoloop.ts";
import type { Incoming, Space } from "./message.ts";

// A group other than the bound one, as the owner last decided.
export interface Group {
  id: number;
  conversationId: string;
  title: string;
  state: "pending" | "allowed" | "denied" | "removed";
  requester: string;
  // The requester's DingTalk display name when the message carried one; names can repeat, so the ID stays shown.
  requesterName: string;
  ref: string;
  sent: boolean;
}
export interface Mapping {
  card: Card;
  ref: string;
  delivered: boolean;
  uncertain: boolean;
  // Fixed at the first delivery: the conversation holding the card, or null for the bound group.
  space: Space | null;
}
export interface Pending extends Incoming {
  id: string;
  result: string | null;
}

// Stored as `robot:<staff ID>` or `group:<conversation ID>`; NULL is the bound group.
const encode = (space: Space | null) => (space ? `${space.kind}:${space.id}` : null);
function decode(value: unknown): Space | null {
  const match = typeof value === "string" ? /^(robot|group):(.+)$/.exec(value) : null;
  return match ? { kind: match[1] as Space["kind"], id: match[2] } : null;
}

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
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, cid TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
        state TEXT NOT NULL, requester TEXT NOT NULL, ref TEXT UNIQUE NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL);`);
    const groupColumns = this.db.prepare("PRAGMA table_info(groups)").all();
    if (!groupColumns.some((column) => column.name === "name"))
      this.db.exec("ALTER TABLE groups ADD COLUMN name TEXT NOT NULL DEFAULT ''");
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
    return takenBy(JSON.parse(String(row.response)));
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
  group(key: { cid: string } | { id: number } | { ref: string }): Group | undefined {
    const [column, value] = "cid" in key ? ["cid", key.cid] : "id" in key ? ["id", key.id] : ["ref", key.ref];
    const row = this.db.prepare(`SELECT * FROM groups WHERE ${column}=?`).get(value);
    return row && groupOf(row);
  }
  groups(): Group[] {
    return this.db.prepare("SELECT * FROM groups ORDER BY id").all().map(groupOf);
  }
  // The first request for a group wins; asking again returns it as it stands.
  requestGroup(cid: string, title: string, requester: string, name: string, ref: string): Group {
    this.db
      .prepare("INSERT OR IGNORE INTO groups(cid,title,state,requester,name,ref,at) VALUES (?,?,'pending',?,?,?,?)")
      .run(cid, title, requester, name, ref, Date.now());
    return this.group({ cid })!;
  }
  setGroup(id: number, change: { state?: Group["state"]; sent?: boolean }) {
    if (change.state) this.db.prepare("UPDATE groups SET state=?,at=? WHERE id=?").run(change.state, Date.now(), id);
    if (change.sent !== undefined) this.db.prepare("UPDATE groups SET sent=? WHERE id=?").run(change.sent ? 1 : 0, id);
  }
  close() {
    this.db.close();
  }
}

const groupOf = (row: any): Group => ({
  id: Number(row.id),
  conversationId: String(row.cid),
  title: String(row.title),
  state: String(row.state) as Group["state"],
  requester: String(row.requester),
  requesterName: String(row.name ?? ""),
  ref: String(row.ref),
  sent: Number(row.sent) === 1,
});
