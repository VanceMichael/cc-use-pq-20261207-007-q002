import { DatabaseSync } from 'node:sqlite';
import { empty } from './model.js';
import type { Command, Receipt, Result, State } from './model.js';
import { check,stable } from './validate.js';

export class Store {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=4000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal (
        sequence INTEGER PRIMARY KEY,
        command_id TEXT UNIQUE NOT NULL,
        fingerprint TEXT NOT NULL,
        body TEXT NOT NULL
      );
    `);
    this.db.prepare('INSERT OR IGNORE INTO state(id,body) VALUES(1,?)').run(JSON.stringify(empty()));
  }

  close(): void {
    this.db.close();
  }

  snapshot(): State {
    const row = this.db.prepare('SELECT body FROM state WHERE id=1').get();
    check(typeof row?.body === 'string','missing_state','找不到当前业务状态',500);
    const base=empty();
    const saved=JSON.parse(row.body) as Partial<State>;
    // 旧版本持久化快照可能缺少后加的集合（如联营套餐），逐键补齐避免读到 undefined。
    for(const key of Object.keys(base) as Array<keyof State>) {
      if(saved[key]===undefined) (saved as Record<string,unknown>)[key]=base[key];
    }
    return saved as State;
  }

  transact(command: Command, action: (state: State) => Result): Receipt {
    const fingerprint = stable({ actor:command.actor,action:command.action,data:command.data });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT fingerprint,body FROM journal WHERE command_id=?').get(command.id);
      if (old) {
        check(old.fingerprint === fingerprint,'command_reused','办理单号已用于不同内容');
        this.db.exec('COMMIT');
        return JSON.parse(String(old.body)) as Receipt;
      }
      const state = this.snapshot();
      check(command.at >= state.clock,'clock_regressed','操作时间早于最新办理时间');
      state.clock = command.at;
      const change = action(state);
      const next = this.db.prepare('SELECT coalesce(max(sequence),0)+1 AS value FROM journal').get();
      const receipt: Receipt = {
        id:command.id, sequence:Number(next?.value),
        subject:change.subject, action:command.action, actor:command.actor.id,
        at:command.at,value:change.value
      };
      this.db.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify(state));
      this.db.prepare('INSERT INTO journal(sequence,command_id,fingerprint,body) VALUES(?,?,?,?)')
        .run(receipt.sequence,receipt.id,fingerprint,JSON.stringify(receipt));
      this.db.exec('COMMIT');
      return receipt;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  journal(after: number, limit: number) {
    const rows = this.db.prepare('SELECT body FROM journal WHERE sequence>? ORDER BY sequence LIMIT ?')
      .all(after,limit+1);
    const entries = rows.slice(0,limit).map((row) => JSON.parse(String(row.body)) as Receipt);
    return { entries, next:rows.length > limit ? entries.at(-1)!.sequence : null };
  }
}
