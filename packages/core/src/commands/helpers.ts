// コマンドの実装で共通に使う小さな関数

import { z } from "zod";
import { OperationError, UsageError } from "../errors.js";
import {
  compareIds,
  parseId,
  type EpicId,
  type IdKind,
  type IdOf,
  type TicketId,
} from "../model/id.js";
import { toIsoDateTime } from "../model/common.js";
import { shellQuote } from "../shell-quote.js";
import type { Plan } from "../model/plan.js";
import type { Ticket } from "../model/ticket.js";
import type { Doc } from "../storage/documents.js";
import type { Store } from "../storage/store.js";
import type { CommandContext } from "./define.js";

export const nowIso = (ctx: CommandContext): string => toIsoDateTime(ctx.now());

/** 親のエージェントが打つ dg のコマンド（dg next・dg flow next の commands）。JSON で読み、agent として記録する */
export const agentDg = (args: string): string => `dg --json --actor agent ${args}`;

/**
 * dg next が勧める起票の手（統合チケット・取り込みのチケット）。題名は位置引数（ticket create に --title はない）。
 * 既定の Workflow の governance.create はエージェントの起票に人の承認を求めるので、人の承認の後にだけ流すこの手は
 * --approved-by human を付ける。題名は shellQuote で囲む。flags の値も呼び手が shellQuote で囲む（git のブランチ名は $ や ` を含みうる）。
 * 実際のコマンドの定義で解析できることは packages/cli の suggested-create.test.ts が確かめる
 */
export function suggestedCreate(title: string, flags: readonly (string | undefined)[]): string {
  const rest = flags.filter((f): f is string => f !== undefined).join(" ");
  return agentDg(
    `ticket create ${shellQuote(title)} ${rest} --created-by human --approved-by human`,
  );
}

/**
 * dg next が done の手などに載せる勧め：人に聞く文（ask_human）と、人の承認の後にだけ呼ぶコマンド（commands）。
 * 統合チケットの起票の勧めと、統合チケットの取り込みの手（どちらも promote-next.ts）が返す
 */
export interface SuggestionStep {
  commands: string[];
  ask: string;
}

/**
 * 今あるかは確かめず、ID の形だけを確かめて整える（消えた・閉じたものの記録も引けるように）。
 * 未指定なら undefined、形が違えば UsageError
 */
export function idShapeOf<K extends IdKind>(ref: string | undefined, kind: K): IdOf<K> | undefined {
  if (ref === undefined) return undefined;
  const id = parseId(ref, kind);
  if (!id) throw new UsageError(`${ref} is not a ${kind} ID`);
  return id;
}

/** `t12` でも `12` でも受け付ける参照 */
export const ticketRef = z.string().min(1).describe("Ticket ID (t12 or 12)");
export const epicRef = z.string().min(1).describe("Epic ID (e3 or 3)");
export const iterationRef = z.string().min(1).describe("Iteration ID (s3 or 3)");
export const planRef = z.string().min(1).describe("Plan ID (p7 or 7)");

export function sortedDocs<T extends { id: string }>(docs: Iterable<Doc<T>>): Doc<T>[] {
  return [...docs].sort((a, b) => compareIds(a.id, b.id));
}

export function ticketsInEpic(store: Store, epicId: string): Doc<Ticket>[] {
  return sortedDocs([...store.tickets.values()].filter((t) => t.data.epic === epicId));
}

/**
 * チケットを入れる Epic を引き、閉じていれば拒否する（TK-6）。epic add と、ticket create・import・update の epic の
 * どの入口もここだけを通る。subject は拒否の文の頭（epic add は Epic を主語に取るコマンドなので ID だけを出す）
 */
export function requireOpenEpic(
  store: Store,
  ref: string,
  subject: (id: EpicId) => string = (id) => `Epic ${id}`,
): EpicId {
  const { id, status } = store.require("epic", ref).data;
  if (status === "closed")
    throw new OperationError("REJECTED", `${subject(id)} is closed, so tickets cannot be added`);
  return id;
}

const PRIORITY_RANK: Record<Ticket["priority"], number> = { high: 0, medium: 1, low: 2 };

/** Iteration の中の並び（IT-3）。優先度の高い順、同じなら番号順 */
export function ticketsInIteration(store: Store, iterationId: string): Doc<Ticket>[] {
  return sortedDocs(
    [...store.tickets.values()].filter((t) => t.data.iteration === iterationId),
  ).sort((a, b) => PRIORITY_RANK[a.data.priority] - PRIORITY_RANK[b.data.priority]);
}

/** 本文つきの表示用の形 */
export function withBody<T>(doc: Doc<T>): T & { body: string } {
  return { ...doc.data, body: doc.body };
}

export function dependents(store: Store, id: TicketId): TicketId[] {
  return sortedDocs([...store.tickets.values()].filter((t) => t.data.depends_on.includes(id))).map(
    (t) => t.data.id,
  );
}

/** 開いた（closed_at のない）Plan のうち、チケットを含むもの。PL-3 で高々 1 つ */
export function openPlanOf(store: Store, ticket: TicketId): Doc<Plan> | undefined {
  for (const plan of store.plans.values()) {
    if (plan.data.closed_at === undefined && plan.data.tickets.includes(ticket)) return plan;
  }
  return undefined;
}
