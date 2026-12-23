import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "./spec.ts";

interface Task {
  id: string;
  title: string;
  description?: string;
  status: "open" | "claimed" | "completed" | "blocked";
  owner?: string;
  notes?: string;
}

interface Message {
  id: number;
  from: string;
  to: string;
  message: string;
  depth: number;
}

function databasePath(base: string, name: string): string {
  const dir = join(base, name);
  for (const path of [dirname(base), base, dir]) {
    mkdirSync(path, { mode: 0o700, recursive: true });
    if (!lstatSync(path).isDirectory()) throw new Error(`Unsafe team directory: ${path}`);
  }
  const path = join(dir, "runtime.sqlite");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Unsafe team database: ${path}`);
  return path;
}

// SQLite's BEGIN IMMEDIATE takes the file lock before reading the old owner,
// including for a claim and its assignment notification. No lock spans RPC.
export class TeamStore {
  private readonly db: Database;

  constructor(base: string | undefined, name: string, private readonly runId: string) {
    const db = this.db = new Database(base ? databasePath(base, name) : ":memory:", { create: true });
    try {
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1500;");
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS lease (run TEXT PRIMARY KEY, pid INTEGER NOT NULL, sent INTEGER DEFAULT 0);
          CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS mail (id INTEGER PRIMARY KEY, sender TEXT, recipient TEXT, message TEXT,
            depth INTEGER, delivered INTEGER DEFAULT 0);
          CREATE INDEX IF NOT EXISTS inbox ON mail(recipient, delivered, id);`);
        const owner = db.query<{ pid: number }, []>("SELECT pid FROM lease").get();
        if (owner) {
          let live = true;
          try { process.kill(owner.pid, 0); } catch (err) { live = (err as NodeJS.ErrnoException).code !== "ESRCH"; }
          if (live) throw new Error(`Team '${name}' is already active in this workspace`);
          db.exec("DELETE FROM lease; DELETE FROM tasks; DELETE FROM mail;");
        }
        db.run("INSERT INTO lease (run, pid) VALUES (?, ?)", [runId, process.pid]);
      }).immediate();
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    try {
      this.db.transaction(() => {
        if (this.db.run("DELETE FROM lease WHERE run = ?", [this.runId]).changes) {
          this.db.exec("DELETE FROM tasks; DELETE FROM mail;");
        }
      }).immediate();
    } finally {
      this.db.close();
    }
  }

  send(from: string, recipients: string[], message: string, depth = 0): void {
    const db = this.db;
    const bytes = Buffer.byteLength(text(message, "message"));
    db.transaction(() => {
      if (!db.run("UPDATE lease SET sent = sent + ? WHERE run = ? AND sent + ? <= 10000",
        [recipients.length, this.runId, recipients.length]).changes) throw new Error("Team message limit reached");
      for (const to of recipients) {
        const inbox = db.query<{ count: number; bytes: number }, [string]>(`SELECT count(*) AS count,
          coalesce(sum(length(CAST(message AS BLOB))), 0) AS bytes FROM mail WHERE recipient = ? AND delivered = 0`).get(to)!;
        if (inbox.count >= 128 || inbox.bytes + bytes > 262144) throw new Error(`${to}'s inbox is full`);
        db.run("INSERT INTO mail (sender, recipient, message, depth) VALUES (?, ?, ?, ?)", [from, to, message, depth]);
      }
    }).immediate();
  }

  inbox(recipient: string, unreadOnly: boolean): Message[] {
    return this.db.query<Message, [string]>(`SELECT id, sender AS "from", recipient AS "to", message, depth
      FROM mail WHERE recipient = ? ${unreadOnly ? "AND delivered = 0" : ""} ORDER BY id`).all(recipient);
  }

  delivered(recipient: string, through: number): void {
    this.db.transaction(() => {
      this.db.run("UPDATE mail SET delivered = 1 WHERE recipient = ? AND delivered = 0 AND id <= ?", [recipient, through]);
      this.db.run(`DELETE FROM mail WHERE recipient = ? AND id <
        (SELECT id FROM mail WHERE recipient = ? AND delivered = 1 ORDER BY id DESC LIMIT 1 OFFSET 15)`, [recipient, recipient]);
    }).immediate();
  }

  tasks(): Task[] {
    return this.db.query<{ body: string }, []>("SELECT body FROM tasks ORDER BY id").all().map(row => JSON.parse(row.body));
  }

  task(id: unknown): Task {
    if (typeof id !== "string" || !/^[1-9]\d*$/.test(id)) throw new Error("Invalid task id");
    const row = this.db.query<{ body: string }, [string]>("SELECT body FROM tasks WHERE id = ?").get(id);
    if (!row) throw new Error(`Unknown task: ${id}`);
    return JSON.parse(row.body);
  }

  changeTask(actor: string, args: Record<string, unknown>, create: boolean): { task: Task; notify?: string } {
    const db = this.db;
    return db.transaction(() => {
      let task: Task;
      if (create) {
        const { id } = db.query<{ id: number }, []>("SELECT coalesce(max(id), 0) + 1 AS id FROM tasks").get()!;
        if (id > 256) throw new Error("Team task limit reached");
        task = { id: String(id), title: text(args.title, "title", 512), status: "open" };
        if (args.description !== undefined) task.description = text(args.description, "description", 4096);
      } else {
        task = this.task(args.id);
        if (args.status === undefined && args.owner === undefined && args.notes === undefined) throw new Error("No task changes");
        if (actor !== "lead" && task.owner !== actor &&
          (task.owner || task.status !== "open" || args.status !== "claimed")) {
          throw new Error(`Cannot update task ${task.id}: claim an open task or update your own`);
        }
        if (args.notes !== undefined) task.notes = text(args.notes, "notes", 4096);
      }
      const previous = task.owner;
      if (args.owner !== undefined) {
        if (actor !== "lead" && args.owner !== actor) throw new Error("Members can only claim their own tasks");
        task.owner = text(args.owner, "owner", 64);
        if (task.status === "open") task.status = "claimed";
      }
      if (!create && args.status !== undefined) {
        const status = args.status;
        if (status !== "open" && status !== "claimed" && status !== "completed" && status !== "blocked") {
          throw new Error("Invalid task status");
        }
        if (status === "open" && args.owner !== undefined) throw new Error("Open tasks have no owner");
        task.status = status;
        if (status === "open") delete task.owner;
        if (status === "claimed") task.owner ??= actor;
      }
      db.run("INSERT OR REPLACE INTO tasks (id, body) VALUES (?, ?)", [task.id, JSON.stringify(task)]);
      const notify = task.owner !== previous && task.owner !== actor ? task.owner : undefined;
      if (notify) this.send(actor, [notify], `Assigned task ${task.id}: ${task.title}\n${task.description || ""}`);
      return { task, notify };
    }).immediate();
  }
}
