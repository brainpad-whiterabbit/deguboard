// チケットの作業を ready・merge へ進める操作が共有する処理（EX-6・EX-12、ADR-026）。
// PR を使う形の dg pr ready・dg pr merge（pr.ts）と、PR を使わない形の dg ready（ready.ts）・dg merge（merge.ts）が
// 同じ品質ゲートの通し方（passGate）と境目の方針（advancePolicy）で判定する。コマンドのファイルどうしで import しないように、ここに置く

import { OperationError } from "../errors.js";
import { isForward } from "../model/common.js";
import { prUnused } from "../model/review-mode.js";
import type { Ticket } from "../model/ticket.js";
import { operationPolicy, type OperationPolicy } from "../workflow/resolve.js";
import type { CommandContext } from "./define.js";
import { judgeGate } from "./gate.js";
import { gateFailure, gatePassage, waivedBy, type GateStage } from "./gate-judge.js";

/** PR・作業ブランチを進める操作が越える境目の方針（dg pr ready・dg pr merge と dg ready・dg merge が同じ規則で引く） */
export function advancePolicy(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
  command: string,
): OperationPolicy {
  const to = stage === "ready" ? "review" : "done";
  const before = stage === "ready" ? "in_progress" : "review";
  return operationPolicy(ctx.store.requireWorkflow().resolved, {
    command,
    move: { from: isForward(ticket.status, to) ? ticket.status : before, to },
  });
}

/**
 * PR を使う形（config の review.mode が pr）では、dg ready・dg merge を最初に拒んで dg pr ready・dg pr merge へ案内する。
 * この形で review に進めるのは、PR を ready にした事実を見た照合で、dg ready がチケットを先に進めると、draft の PR のまま review になる。
 * dg merge が手元でマージすると、PR の条件（開いていること・PR の先端）を判定しないまま base に入り、PR は開いたまま残る
 */
export function rejectPrMode(ctx: CommandContext, ticketId: string, action: GateStage): void {
  if (prUnused(ctx.repo)) return;
  if (action === "merge")
    throw new OperationError(
      "REJECTED",
      `config's review.mode is pr, so dg merge does not merge a work branch on this machine: use dg pr merge ${ticketId}`,
      "dg pr merge judges the same quality gate and merges the pull request with gh, and dg sync then moves the ticket to done. dg merge is for a board whose review.mode is local (no pull request is used)",
    );
  throw new OperationError(
    "REJECTED",
    `config's review.mode is pr, so dg ready does not move a ticket to review: use dg pr ready ${ticketId}`,
    "dg pr ready judges the same quality gate and takes the PR out of draft, and dg sync then moves the ticket to review. dg ready is for a board whose review.mode is local (no pull request is used)",
  );
}

/**
 * ゲートを判定し、満たさなければ満たさない条件と理由を GATE_FAILED で返す（gh を呼ばない）。
 * 品質ゲートを満たさない PR のマージは Core に固定で、主体によらずいつも人の承認が要る（workflow/resolve.ts の CORE_FIXED の
 * merge_over_gate。人が呼ぶときも承認者を渡し、PR に残す）。承認者（approver。merge だけ）があれば越える条件（waivedBy）を
 * 満たさなくても通し、越えた条件を overridden に返す。越えた条件と止める条件を決めるのは gate-judge.ts の gatePassage（読まない関数）。
 * PR を使わない形の dg ready・dg merge も同じ通し方をする（止めるときの文だけが gh の代わりに dg の名前になる）
 */
export async function passGate(
  ctx: CommandContext,
  ticketId: string,
  stage: GateStage,
  approver: string | null = null,
) {
  const ticket = ctx.store.require("ticket", ticketId).data;
  const waived = waivedBy(stage, approver !== null);
  const gate = await judgeGate(ctx, ticket, stage, [], waived);
  const local = prUnused(ctx.repo);
  const passage = gatePassage(gate, waived, { local });
  if (!passage.proceed) {
    const { message, detail } = gateFailure(gate, passage, { local });
    throw new OperationError("GATE_FAILED", message, detail);
  }
  return { ticket, gate, pr: passage.pr, sha: passage.sha, overridden: passage.overridden };
}
