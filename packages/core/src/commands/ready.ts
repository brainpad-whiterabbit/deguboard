// dg ready（EX-6・EX-12、ADR-038）。config の review.mode から、PR を使う形（pr.ts の readyPr）か、ここにある PR を使わない形
// （readyLocal。gh の代わりにチケットを review に進める）かを選ぶ。どちらも同じ品質ゲートと in_progress → review の境目の decide で
// 判定する（advance.ts）。マージは dg merge（merge.ts）

import { z } from "zod";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import type { RunId } from "../model/run.js";
import { readRunningRuns } from "../run/record.js";
import { requiresForTicket } from "../workflow/resolve.js";
import { prUnused } from "../model/review-mode.js";
import {
  advancePolicy,
  passGate,
  stopOnOutsideChanges,
  unreturnedRecordWarnings,
} from "./advance.js";
import { defineCommand, ok, type CommandContext, type CommandResult } from "./define.js";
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
import { READY_PR_HELP, readyPr, type PrAdvanceView, type PrReadyInput } from "./pr.js";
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

/** dg ready のヘルプのうち、PR を使わない形の部分 */
const READY_LOCAL_HELP =
  "When config's review.mode is local (no pull request is used), it moves a ticket in progress to review, and does not write ticket data when the gate is not met. This is the right way for an agent to hand a work branch over for the merge on such a board; reconcile (dg sync) does not move a ticket to review there, because no PR is read. Moving it to review outside the conditions of the level is a person's decision, and a person runs dg ticket move <ticket> review. After the gate passes, the Workflow's in_progress → review boundary judges the call as when review.mode is pr, and the approver and the reason are recorded in the commit of the move (data.approved_by). The boundary's requires are judged too, except those on PR facts (pr_*), which are never true without a PR; only a person passes unmet requires, with --override. A review result held with no Run that the gate counted as a review is written as a closed review Run marked capture: none in the same commit (data.reviews_recorded). When the gate ran a verification of the ready scene here and it passed, that run is recorded on the ticket in verify_runs (its name, command, commit, and seconds; see dg ticket show --help). Changes made outside dg stop it with OUTSIDE_CHANGES before anything is judged. A ticket that is not in progress is refused with REJECTED";

/**
 * チケットの作業を見直しの済んだものとしてマージへ渡す（EX-6・EX-12）。PR を使うかは打つ側が選ばず、config の review.mode から
 * dg が決める：pr なら PR を draft から出し（pr.ts の readyPr）、local ならチケットを review に進める（readyLocal）。
 * 品質ゲートと in_progress → review の境目の decide は、どちらの形も同じもので判定する（advance.ts）。
 * dg の外の変更の検査は形ごとに違うので、自分で扱う（ownsOutsideCheck。PR を使う形は書くときだけ止め、使わない形は始めに止める）
 */
export const ready = defineCommand({
  name: "ready",
  positionals: ["ticket"],
  group: "ready",
  summary:
    "Hand a ticket's work over for the merge, only when it meets the quality gate (dg gate ready <ticket>). The conditions follow the ticket's gate level (a ticket with no gate is high; see dg gate --help). If it does not, it returns GATE_FAILED with the unmet conditions and their reasons. What it does follows config's review.mode, so the caller does not choose a command by it, and the output differs with it (data.action and data.pr are there only with a PR; data.status and data.from only without). " +
    READY_PR_HELP +
    " " +
    READY_LOCAL_HELP,
  input: z.object({
    ticket: ticketRef,
    approved_by: permissionFields.approved_by.describe(
      "The person who approved this operation: human (yourself, the user) or a user name. An agent passes it when the Workflow asks for a person's approval (always_ask, and ask_unless_auto outside a flow started with --auto); a person's instruction counts as the approval. An agent's ID is rejected. The approver is recorded as a comment on the PR, or, when config's review.mode is local, in the commit message on the data branch",
    ),
    override: permissionFields.override.describe(
      "A person forces the operation, with the reason: --override \"reason\". It passes a value of agent_only, but no unmet condition of the quality gate; when config's review.mode is local, it also passes unmet requires of the boundary (with pr they are not judged here). Only a person can use it (an agent is rejected). The reason is recorded as a comment on the PR, or, when config's review.mode is local, in the commit message on the data branch",
    ),
    auto: permissionFields.auto,
  }),
  write: true,
  ownsOutsideCheck: true,
  needs: "store",
  run: (ctx, input): Promise<CommandResult<PrAdvanceView | ReadyView>> =>
    prUnused(ctx.repo) ? readyLocal(ctx, input) : readyPr(ctx, input),
});

/**
 * PR を使わない形（local）の ready（EX-12）。PR を使う形と同じゲートと境目の decide で判定し、gh の代わりにチケットを
 * review に進める。この形の照合は PR の事実を読まないので review へのきっかけ（pr_open）が当たらず、review に進めるのはこのコマンドだけ
 * （workflow/reconcile.ts の RECONCILE_TRIGGERS）。
 * 越える条件（requires）は、PR の事実（pr_*）を除いて判定する：PR を使う形では照合が review に進めるときに requires を当てるが、
 * この形では照合が進めないので、ここで当てる。pr_* は PR のない照合と同じく当てない（いつも偽で、進めなくなる）
 */
async function readyLocal(
  ctx: CommandContext,
  input: PrReadyInput,
): Promise<CommandResult<ReadyView>> {
  await stopOnOutsideChanges(ctx, "ready");
  const ticketId = ctx.store.require("ticket", input.ticket).id;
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
  // ゲートを満たさないうちは承認を求めない（PR を使う形と同じ順。満たさない条件と進め方を先に返す）
  const crossed = advancePolicy(ctx, ticket, "ready");
  const requires = requiresForTicket(crossed.requires, ticket).filter(
    (c) => !c.replace(/^!/, "").startsWith("pr_"),
  );
  const policy = { ...crossed, requires };
  const doc = ctx.store.require("ticket", ticketId);
  const granted = requirePermission(ctx, policy, input, what, {
    facts: await factsFor(ctx, doc, requires),
  });
  // ゲートが数えた保留を、ほかの clone の gate も数えられるように Git に書く（PR を使う形と同じ。RN-9）。移動と同じコミットにする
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
}

export const readyCommands = [ready];
