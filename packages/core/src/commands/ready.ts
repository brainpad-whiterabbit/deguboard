// PR を使わない形（config の review.mode が local）の ready（EX-12）。dg pr ready（pr.ts）と同じ品質ゲートと
// in_progress → review の境目の decide で判定し（advance.ts）、gh の代わりにチケットを review に進める。
// その形のマージは dg merge（merge.ts）

import { z } from "zod";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import type { RunId } from "../model/run.js";
import { readRunningRuns } from "../run/record.js";
import { requiresForTicket } from "../workflow/resolve.js";
import { advancePolicy, passGate, rejectPrMode, unreturnedRecordWarnings } from "./advance.js";
import { defineCommand, ok } from "./define.js";
import type { GateView } from "./gate-judge.js";
import { nowIso, ticketRef } from "./helpers.js";
import { linkOrphanRounds, recordOrphanReviews } from "./orphan-review.js";
import {
  approverOf,
  autoOf,
  grantedNote,
  hasRecord,
  permissionFields,
  rejectAgentOverride,
  requirePermission,
} from "./permission.js";
import { factsFor } from "./ticket.js";

export interface ReadyView {
  ticket: string;
  /** 進めた先の Status（いつも review） */
  status: "review";
  /** 進める前の Status（いつも in_progress） */
  from: "in_progress";
  /** 進める前に判定した品質ゲート（passed） */
  gate: GateView;
  /** 持ち主のない保留から書いた見直しの記録の Run（orphan-review.ts） */
  reviews_recorded: RunId[];
  /** 承認者（--approved-by で渡された人。--auto のときは進めたエージェント。承認の要らない値なら null） */
  approved_by: string | null;
}

/**
 * PR を使わない形（local）の ready（EX-12）。PR を使う形の dg pr ready と同じゲートと境目の decide で判定し、gh の代わりにチケットを
 * review に進める。この形の照合は PR の事実を読まないので review へのきっかけ（pr_open）が当たらず、review に進めるのはこのコマンドだけ
 * （workflow/reconcile.ts の RECONCILE_TRIGGERS）。
 * 越える条件（requires）は、PR の事実（pr_*）を除いて判定する：PR を使う形では照合が review に進めるときに requires を当てるが、
 * この形では照合が進めないので、ここで当てる。pr_* は PR のない照合と同じく当てない（いつも偽で、進めなくなる）
 */
export const ready = defineCommand({
  name: "ready",
  positionals: ["ticket"],
  group: "ready",
  summary:
    "When config's review.mode is local (no pull request is used), move a ticket in progress to review, only when it meets the quality gate (dg gate ready <ticket>; the conditions follow the ticket's gate level, see dg gate --help). If it does not, it returns GATE_FAILED with the unmet conditions and their reasons, and does not write ticket data. This is the right way for an agent to hand a work branch over for the merge on such a board; reconcile (dg sync) does not move a ticket to review there, because no PR is read. Moving it to review outside the conditions of the level is a person's decision, and a person runs dg ticket move <ticket> review. After the gate passes, the Workflow's in_progress → review boundary judges the call as for dg pr ready (dg workflow show gives its value; see dg ticket move --help for the values): when it asks for a person's approval, an agent passes --approved-by (or --auto, in a flow that a person started with --auto, only when the value is ask_unless_auto), and a person passes a value of agent_only with --override; the approver and the reason are recorded in the commit of the move (data.approved_by). The boundary's requires are judged too, except those on PR facts (pr_*), which are never true without a PR; only a person passes unmet requires, with --override. A review result held with no Run that the gate counted as a review is written as a closed review Run marked capture: none in the same commit, as dg pr ready does (data.reviews_recorded). When the gate ran a verification of the ready scene here and it passed, that run is recorded on the ticket in verify_runs (its name, command, commit, and seconds; see dg ticket show --help). A ticket that is not in progress is refused with REJECTED. When config's review.mode is pr, it is refused with REJECTED before anything is judged: use dg pr ready",
  input: z.object({ ticket: ticketRef, ...permissionFields }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const ticketId = ctx.store.require("ticket", input.ticket).id;
    rejectPrMode(ctx, ticketId, "ready");
    // ゲート（検証は時間がかかる）を判定する前に、引数の誤りと Status を確かめる
    rejectAgentOverride(ctx, input);
    autoOf(ctx, input);
    const what = `moving ${ticketId} to review`;
    approverOf(ctx, input.approved_by, what);
    const requireInProgress = (status: string) => {
      if (status !== "in_progress")
        throw new OperationError(
          "REJECTED",
          `${ticketId} is ${status}, and dg ready moves only a ticket in progress to review`,
        );
    };
    requireInProgress(ctx.store.require("ticket", ticketId).data.status);
    const passed = await passGate(ctx, ticketId, "ready");
    const { ticket, gate, warnings } = passed;
    // ゲートを満たさないうちは承認を求めない（dg pr ready と同じ順。満たさない条件と進め方を先に返す）
    const crossed = advancePolicy(ctx, ticket, "ready", "ready");
    const requires = requiresForTicket(crossed.requires, ticket).filter(
      (c) => !c.replace(/^!/, "").startsWith("pr_"),
    );
    const policy = { ...crossed, requires };
    const doc = ctx.store.require("ticket", ticketId);
    const granted = requirePermission(ctx, policy, input, what, {
      facts: await factsFor(ctx, doc, requires),
    });
    // ゲートが数えた保留を、ほかの clone の gate も数えられるように Git に書く（dg pr ready と同じ。RN-9）。移動と同じコミットにする
    const running = (await readRunningRuns(ctx.repo)).runs.map((r) => r.data);
    const result = await withWrite(
      ctx,
      async () => {
        const current = ctx.store.require("ticket", ticketId);
        // ゲートの判定の間にほかの clone が Status を変えていたら、取り込んだ後の Status で止める
        requireInProgress(current.data.status);
        const recorded = await recordOrphanReviews(ctx, current.data, running);
        const updated = await ctx.store.update("ticket", ticketId, {
          status: "review",
          updated_at: nowIso(ctx),
        });
        return { doc: updated, recorded };
      },
      {
        message: ({ recorded }) =>
          `Move ${ticketId} from in_progress to review after the quality gate passed (dg ready)${grantedNote(ctx, granted)}${
            recorded.written.length > 0
              ? `; record held review results: ${recorded.written.map((w) => w.id).join(", ")}`
              : ""
          }`,
        // 承認者と強制の理由はこの操作のコミットに残す（ticket move と同じ）
        immediate: hasRecord(input),
      },
    );
    await linkOrphanRounds(ctx, ticket, result.value.recorded);
    const view: ReadyView = {
      ticket: ticketId,
      status: "review",
      from: "in_progress",
      gate,
      reviews_recorded: result.value.recorded.written.map((w) => w.id),
      approved_by: granted.approver,
    };
    // 返すのは移動の書き込みなので、verify_runs の書き込み（passGate）の警告はここで足す
    return ok(view, result.write, [
      ...warnings,
      ...unreturnedRecordWarnings(passed.recorded, result.write),
    ]);
  },
});

export const readyCommands = [ready];
