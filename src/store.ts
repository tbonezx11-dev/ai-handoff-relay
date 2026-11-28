// Storage and rules for handoffs. No AI, no outward actions, nothing is ever deleted.

export const NAMES = ["Owner", "Claude", "Code", "Codex", "ChatGPT", "Gemini", "Agy"] as const;
export type Name = (typeof NAMES)[number];

/** URL slug -> the name that appears in From. The server sets From; callers cannot choose it. */
export const AGENTS: Record<string, Name> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  code: "Code",
  codex: "Codex",
  agy: "Agy",
};

export const TYPES = ["Request", "Review", "Follow-up", "Decision", "FYI"] as const;
export const STATUSES = ["Open", "Picked up", "Waiting on Owner", "Done", "Dropped"] as const;
export type Status = (typeof STATUSES)[number];

export class RelayError extends Error {}

export interface Handoff {
  id: string;
  created_at: string;
  updated_at: string;
  from: string;
  to: string;
  type: string;
  title: string;
  why: string;
  next_step: string;
  status: string;
  reference: string;
  thread: string;
  brief_link: string;
  needs_owner: boolean;
  claimed_by: string;
  /** Passes so far in this thread: 0 for a new handoff, parent + 1 for one that answers another. */
  hops: number;
  replies?: { at: string; author: string; note: string; new_status: string }[];
}

export interface NewHandoff {
  to: Name;
  type: (typeof TYPES)[number];
  title: string;
  why?: string;
  next_step?: string;
  reference?: string;
  thread?: string;
  brief_link?: string;
  needs_owner?: boolean;
}

// Things that look like credentials are refused, so a secret cannot be parked in the shared log.
const SECRETS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["API key or token", /\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/],
  ["bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ["password", /\b(password|passwd|pwd)\s*[:=]\s*\S{4,}/i],
];

function checkNoSecrets(...values: (string | undefined)[]): void {
  for (const value of values) {
    for (const [kind, pattern] of SECRETS) {
      if (value && pattern.test(value)) {
        throw new RelayError(`Refused: the text looks like it contains a ${kind}. Secrets never go in the Relay.`);
      }
    }
  }
}

const now = () => new Date().toISOString();
/** "h-0008B" -> "H-0008b": the H is upper case, an import suffix is lower case. */
const normalId = (id: string) => "H" + id.slice(1).toLowerCase();

function toHandoff(row: Record<string, unknown>): Handoff {
  return {
    id: row.id as string,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    from: row.from_name as string,
    to: row.to_name as string,
    type: row.type as string,
    title: row.title as string,
    why: row.why as string,
    next_step: row.next_step as string,
    status: row.status as string,
    reference: row.reference as string,
    thread: row.thread as string,
    brief_link: row.brief_link as string,
    needs_owner: row.needs_owner === 1,
    claimed_by: row.claimed_by as string,
    hops: (row.hops as number) ?? 0,
  };
}

export class Store {
  constructor(private db: D1Database) {}

  async post(from: Name, input: NewHandoff): Promise<Handoff> {
    if (input.type === "Decision" && input.to !== "Owner") {
      throw new RelayError("A Decision always goes To Owner.");
    }
    if (input.to === from) throw new RelayError("A handoff cannot be addressed to its own sender.");
    checkNoSecrets(input.title, input.why, input.next_step, input.reference, input.brief_link);
    let hops = 0;
    if (input.thread) {
      const parent = await this.db.prepare("SELECT hops FROM handoffs WHERE id = ?1").bind(normalId(input.thread)).first<{ hops: number }>();
      if (!parent) throw new RelayError(`Thread ${input.thread} does not exist.`);
      hops = parent.hops + 1;
    }
    const at = now();
    // The row is inserted under a temporary unique ID, then named after its own sequence number,
    // so two writers can never be given the same H-number.
    const temp = `pending-${crypto.randomUUID()}`;
    const inserted = await this.db
      .prepare(
        `INSERT INTO handoffs (id, created_at, updated_at, from_name, to_name, type, title, why, next_step,
                               reference, thread, brief_link, needs_owner, hops)
         VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13) RETURNING seq`,
      )
      .bind(temp, at, from, input.to, input.type, input.title, input.why ?? "", input.next_step ?? "",
        input.reference ?? "", input.thread ? normalId(input.thread) : "", input.brief_link ?? "", input.needs_owner ? 1 : 0, hops)
      .first<{ seq: number }>();
    const id = `H-${String(inserted!.seq).padStart(4, "0")}`;
    await this.db.prepare("UPDATE handoffs SET id = ?1 WHERE seq = ?2").bind(id, inserted!.seq).run();
    return (await this.get(id))!;
  }

  private async exists(id: string): Promise<boolean> {
    return (await this.db.prepare("SELECT 1 FROM handoffs WHERE id = ?1").bind(normalId(id)).first()) !== null;
  }

  async get(id: string): Promise<Handoff | null> {
    const row = await this.db.prepare("SELECT * FROM handoffs WHERE id = ?1").bind(normalId(id)).first();
    if (!row) return null;
    const handoff = toHandoff(row);
    const replies = await this.db
      .prepare("SELECT at, author, note, new_status FROM replies WHERE handoff_id = ?1 ORDER BY seq")
      .bind(handoff.id)
      .all<{ at: string; author: string; note: string; new_status: string }>();
    handoff.replies = replies.results;
    return handoff;
  }

  async list(filter: { from?: string; to?: string; status?: string; text?: string; limit?: number }): Promise<Handoff[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      args.push(value);
      where.push(sql.replace("?", `?${args.length}`));
    };
    if (filter.from) add("from_name = ?", filter.from);
    if (filter.to) add("to_name = ?", filter.to);
    if (filter.status) add("status = ?", filter.status);
    if (filter.text) add("(title || ' ' || why || ' ' || next_step) LIKE ?", `%${filter.text}%`);
    args.push(Math.min(Math.max(filter.limit ?? 25, 1), 100));
    const sql = `SELECT * FROM handoffs ${where.length ? "WHERE " + where.join(" AND ") : ""}
                 ORDER BY seq DESC LIMIT ?${args.length}`;
    const rows = await this.db.prepare(sql).bind(...args).all<Record<string, unknown>>();
    return rows.results.map(toHandoff);
  }

  /** Marks an Open handoff addressed to the caller as Picked up. Only one caller can win. */
  async claim(caller: Name, id: string): Promise<Handoff> {
    const at = now();
    const result = await this.db
      .prepare(
        `UPDATE handoffs SET status = 'Picked up', claimed_by = ?1, updated_at = ?2
         WHERE id = ?3 AND to_name = ?1 AND status = 'Open'`,
      )
      .bind(caller, at, normalId(id))
      .run();
    if (result.meta.changes !== 1) {
      const current = await this.get(id);
      if (!current) throw new RelayError(`${id} does not exist.`);
      if (current.to !== caller) throw new RelayError(`${current.id} is addressed to ${current.to}, not ${caller}.`);
      throw new RelayError(`${current.id} is already ${current.status}${current.claimed_by ? ` (by ${current.claimed_by})` : ""}.`);
    }
    await this.db
      .prepare("INSERT INTO replies (handoff_id, at, author, note, new_status) VALUES (?1, ?2, ?3, 'Claimed.', 'Picked up')")
      .bind(normalId(id), at, caller)
      .run();
    return (await this.get(id))!;
  }

  /** Adds a dated note. Only the receiver may change the status; the sender may only withdraw (Dropped). */
  async reply(caller: Name, id: string, note: string, status?: Status): Promise<Handoff> {
    const current = await this.get(id);
    if (!current) throw new RelayError(`${id} does not exist.`);
    checkNoSecrets(note);
    if (status && status !== current.status) {
      const isReceiver = current.to === caller;
      const isWithdrawal = current.from === caller && status === "Dropped";
      if (!isReceiver && !isWithdrawal) {
        throw new RelayError(`Only ${current.to} can change the status of ${current.id}. Your note was not saved.`);
      }
      if (status === "Open") throw new RelayError("A handoff cannot be moved back to Open.");
    }
    const at = now();
    const changed = status && status !== current.status ? status : "";
    await this.db.batch([
      this.db
        .prepare("INSERT INTO replies (handoff_id, at, author, note, new_status) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(current.id, at, caller, note, changed),
      this.db
        .prepare("UPDATE handoffs SET updated_at = ?1, status = CASE WHEN ?2 = '' THEN status ELSE ?2 END WHERE id = ?3")
        .bind(at, changed, current.id),
    ]);
    return (await this.get(current.id))!;
  }

  async setFocus(caller: Name, focus: string): Promise<void> {
    checkNoSecrets(focus);
    await this.db
      .prepare(
        `INSERT INTO focus (agent, focus, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (agent) DO UPDATE SET focus = excluded.focus, updated_at = excluded.updated_at`,
      )
      .bind(caller, focus, now())
      .run();
  }

  async board(): Promise<{ agent: string; focus: string; updated_at: string }[]> {
    const rows = await this.db
      .prepare("SELECT agent, focus, updated_at FROM focus ORDER BY updated_at DESC")
      .all<{ agent: string; focus: string; updated_at: string }>();
    return rows.results;
  }
}
