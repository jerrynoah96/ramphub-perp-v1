/**
 * SQLite storage (Node's built-in `node:sqlite`). Policies keep their latest
 * decoded state; steps are append-only and keyed by policy and step index,
 * so re-reading a transaction never duplicates a step.
 */

import { DatabaseSync } from "node:sqlite";

import type { Address, Signature } from "@solana/kit";
import {
  policyToJson,
  stepToJson,
  type PolicyAccount,
  type PolicyJson,
  type RecordedStep,
  type StepJson,
} from "@ramphub-perp/sdk";

const SCHEMA = `
create table if not exists policies (
  address text primary key,
  owner text not null,
  market text not null,
  status integer not null,
  step_counter integer not null,
  data text not null,
  updated_at integer not null
);
create index if not exists policies_owner on policies (owner);
create table if not exists steps (
  policy text not null,
  step_index integer not null,
  action integer not null,
  signature text not null,
  slot integer not null,
  data text not null,
  primary key (policy, step_index)
);
create table if not exists cursors (
  policy text primary key,
  newest_signature text not null
);
create table if not exists meta (
  key text primary key,
  value text not null
);
`;

export interface PolicyRow {
  address: Address;
  policy: PolicyJson;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  upsertPolicy({ address, policy }: PolicyAccount) {
    this.db
      .prepare(
        `insert into policies (address, owner, market, status, step_counter, data, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (address) do update set
           status = excluded.status, step_counter = excluded.step_counter,
           data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(
        address,
        policy.owner,
        policy.market,
        policy.status,
        Number(policy.stepCounter),
        JSON.stringify(policyToJson(policy)),
        Date.now(),
      );
  }

  /** Insert steps; returns how many were new. */
  insertSteps(steps: RecordedStep[]): number {
    const insert = this.db.prepare(
      `insert or ignore into steps (policy, step_index, action, signature, slot, data)
       values (?, ?, ?, ?, ?, ?)`,
    );
    let added = 0;
    for (const step of steps) {
      const result = insert.run(
        step.policy,
        Number(step.stepIndex),
        step.action,
        step.signature,
        Number(step.slot),
        JSON.stringify(stepToJson(step)),
      );
      added += Number(result.changes);
    }
    return added;
  }

  cursor(policy: Address): Signature | null {
    const row = this.db
      .prepare("select newest_signature from cursors where policy = ?")
      .get(policy) as { newest_signature: string } | undefined;
    return (row?.newest_signature as Signature | undefined) ?? null;
  }

  setCursor(policy: Address, signature: Signature) {
    this.db
      .prepare(
        `insert into cursors (policy, newest_signature) values (?, ?)
         on conflict (policy) do update set newest_signature = excluded.newest_signature`,
      )
      .run(policy, signature);
  }

  policies(filter: { owner?: string; status?: number } = {}): PolicyRow[] {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter.owner) {
      clauses.push("owner = ?");
      args.push(filter.owner);
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      args.push(filter.status);
    }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = this.db
      .prepare(`select address, data from policies ${where} order by updated_at desc`)
      .all(...args) as { address: string; data: string }[];
    return rows.map((r) => ({ address: r.address as Address, policy: JSON.parse(r.data) }));
  }

  policy(address: string): PolicyRow | null {
    const row = this.db
      .prepare("select address, data from policies where address = ?")
      .get(address) as { address: string; data: string } | undefined;
    return row ? { address: row.address as Address, policy: JSON.parse(row.data) } : null;
  }

  steps(policy: string): StepJson[] {
    const rows = this.db
      .prepare("select data from steps where policy = ? order by step_index")
      .all(policy) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as StepJson);
  }

  setMeta(key: string, value: string) {
    this.db
      .prepare(
        "insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      )
      .run(key, value);
  }

  meta(key: string): string | null {
    const row = this.db.prepare("select value from meta where key = ?").get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  counts(): { policies: number; steps: number } {
    const p = this.db.prepare("select count(*) as n from policies").get() as { n: number };
    const s = this.db.prepare("select count(*) as n from steps").get() as { n: number };
    return { policies: Number(p.n), steps: Number(s.n) };
  }
}
