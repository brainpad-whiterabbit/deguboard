// Ticket の claim と unclaim（ST-3、ST-7〜ST-9、RN-5）。ほかのチケットの操作は ticket.ts で、共通の補助はそこから引く。
// 拒否・もう一度の claim・base・Run の開閉の決定は、git を読まない claim-judge.ts・base-create-judge.ts・run-open-judge.ts などに置く

import { z } from "zod";
import { OperationError, UsageError } from "../errors.js";
import { baseTip, localTip, reviewTip } from "../git/facts.js";
import { onBase } from "../git/repo.js";
import { AbortWrite, withWrite } from "../git/write.js";
import { sameUser } from "../model/actor.js";
import { OPENED_STEPS, type RunId, type StepOpener } from "../model/run.js";
import { BRANCH_VALUE_FORM, type Ticket } from "../model/ticket.js";
import { workHandlingOf } from "../model/promote.js";
import { designatedBase, releasedBasePatch } from "../model/ticket-base.js";
import { removeReviewList } from "../run/review-list.js";
import type { Doc } from "../storage/documents.js";
import { operationPolicy } from "../workflow/resolve.js";
import {
  decideGroupBaseWrite,
  leavesBaseUnrecorded,
  supersededCreatedBase,
} from "./base-create-judge.js";
import {
  claimRejectionError,
  decideClaim,
  decideReclaim,
  featureBranchValueUnused,
  requireFeatureBranchValue,
  workBranchName,
} from "./claim-judge.js";
import {
  chooseIterationForWork,
  baseGroupOf,
  createBaseForClaim,
  planBaseForClaim,
  prepareWorktreeForClaim,
  requireIterationForClaim,
  startIterationForClaim,
  runSetupInWorktree,
} from "./claim-setup.js";
import { leftClosedIteration, leftClosedIterationWarning } from "./work-iteration-judge.js";
import { baseOfTicket, decideBaseFor } from "./ticket-base.js";
import { dropSessionClaim, guardSessionClaim, recordSessionClaim } from "./claim-sessions.js";
import {
  dropReservation,
  reserveForClaim,
  rollbackClaimReservation,
  type ClaimReservation,
} from "./reservations.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { agentHooksReach, hooksSilentWarning } from "./hook-sessions.js";
import { decideRunOpen } from "./run-open-judge.js";
import {
  grantedNote,
  hasRecord,
  permissionFields,
  requireOperation,
  requirePermission,
  type Granted,
} from "./permission.js";
import { nowIso, openPlanOf, ticketRef, withBody } from "./helpers.js";
import {
  agentFromEnv,
  openRun,
  token,
  transcriptFields,
  UNCLAIMED_ERROR,
  type TranscriptInput,
} from "./run.js";
import {
  BRANCH_NAME_HELP,
  closeRunsWith,
  dropClosed,
  factsFor,
  requireBranchAvailable,
  withClosedRun,
} from "./ticket.js";

/**
 * 作業ブランチの既定の名前。title が ASCII だけなら `<id>-<title の slug>`、ほかの文字を含むなら `<id>` だけ。
 * 日本語の title から ASCII の断片（`dg`・`id` など）を拾うと、ブランチ名が中身を誤って伝えるので、英語の title のときだけ slug を作る
 */
function defaultBranchName(ticket: Ticket): string {
  // oxlint-disable-next-line no-control-regex
  if (!/^[\x00-\x7f]*$/.test(ticket.title)) return ticket.id;
  const slug = ticket.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  return slug ? `${ticket.id}-${slug}` : ticket.id;
}

/**
 * 統合チケットの claim が起点（branch_base）に記録する、from の今の先端。コードのリモートがあれば from だけを取り込んで
 * リモートの先端を読み、リモートにない（か、リモートがない）ときは手元の先端を読む（照合が先端を読む順と同じ。git/facts.ts の
 * collectBranchFacts）。from がどこにもなければ undefined（dg は from があるかを確かめない）
 */
async function promoteStart(ctx: CommandContext, from: string): Promise<string | undefined> {
  return (
    (await reviewTip(ctx.repo, from, { fetch: true }))?.sha ?? (await localTip(ctx.repo, from))
  );
}

/**
 * claim の書き込みの中（取り込みと索引の読み直しの後）で、もう一度の claim と分かったときに抜けるための印。
 * 書くものがないので書き込みを捨て、外で reclaim に回す（古い索引で判定すると、別のマシンで済んだ claim と PR の記録を見落とす）
 */
class ReclaimRequested extends AbortWrite {
  constructor(readonly doc: Doc<Ticket>) {
    super(`${doc.id} needs claiming again`);
  }
}

/** やり直しの理由の形（run finish の retry_reasons と同じ）。1 件 1 行 */
const retryReasons = z
  .array(
    z
      .string()
      .regex(/^[^\r\n]+$/, "Write each reason on one line")
      .regex(/\S/, "The reason is only whitespace"),
  )
  .meta({ freeText: true });

/**
 * ticket.claim の出力。run は claim が開いた実行中の Run の ID（開かなかったときは null。RN-5）。
 * worktree は claim が用意した作業ブランチの worktree の場所（作らなかった・作れなかったときは null。ST-3）。
 * base_created は、この claim が作った base のブランチ名（作らなかったときは null。EP-6・IT-5）
 */
export type ClaimView = Ticket & {
  body: string;
  run: RunId | null;
  worktree: string | null;
  base_created: string | null;
};

/**
 * agent の claim が開く Run の step と agent（RN-5。claim は実装、reclaim は手直し）。開けない理由は warnings に入れて null を返す
 * （claim は成功している（コミット済み、もう一度の claim では書くものがない）ので、Run の都合では失敗させない）
 */
async function openClaimRun(
  ctx: CommandContext,
  doc: Doc<Ticket>,
  opener: StepOpener,
  input: {
    agent: string | undefined;
    retryReasons: readonly string[] | undefined;
  } & TranscriptInput,
  warnings: string[],
): Promise<RunId | null> {
  const step = OPENED_STEPS[opener];
  const detected = input.agent
    ? { agent: input.agent, reason: undefined }
    : agentFromEnv(ctx.env ?? process.env);
  const skipped = (reason: string) =>
    `The ${step} Run is not open: ${reason} (to open one, run dg run start ${doc.id} ${step} --agent <agent>)`;
  if (detected.agent === null) {
    warnings.push(skipped(detected.reason));
    return null;
  }
  try {
    const opened = await openRun(ctx, doc.data, {
      step,
      agent: detected.agent,
      retryReasons: input.retryReasons,
      reopensFix: opener === "reclaim",
      session: input.session,
      transcript: input.transcript,
    });
    warnings.push(...opened.warnings);
    return opened.run.id;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    warnings.push(skipped(e.message));
    return null;
  }
}

/**
 * claim が Run を開くか。決めるのは何も読まない run-open-judge.ts の decideRunOpen で、ここはフックが届いているかを読んで渡し、
 * 開かないときの知らせを warnings に入れる（RN-5）。フックが届くセッションの agent の claim は開かない（Run を持つのは
 * 印で頼んだサブエージェントだけ。t1303）
 */
async function claimOpensRun(
  ctx: CommandContext,
  ticket: string,
  opener: StepOpener | "claim_without_branch",
  input: { no_run?: boolean | undefined; retry_reasons?: string[] | undefined },
  warnings: string[],
): Promise<boolean> {
  const decision = decideRunOpen({
    operation: opener,
    actorKind: ctx.actor.kind,
    hooksReach: await agentHooksReach(ctx),
    noRun: input.no_run === true,
    retryReasons: (input.retry_reasons?.length ?? 0) > 0,
    ticket,
    step: OPENED_STEPS[opener === "reclaim" ? "reclaim" : "claim"],
  });
  if (decision.kind === "skip" && decision.warning) warnings.push(decision.warning);
  return decision.kind === "open";
}

/**
 * もう一度の claim（自分が claim 済みで PR のあるチケット）。手直し（見直しの修正ループ・人のレビューの後）の開始とみなし、チケットは変えない（ST-9）。
 * フックが届かないセッションの agent なら手直しの Run（fix）を開く（RN-5）。開いたままの前の手直しの Run は、
 * openRun が次の Run の開始を区切りとして閉じてから開く（RN-6）。前の Run が別のセッションで開いたものなら、
 * そのセッションが落ちた残りとみなして interrupted で閉じる（RN-6）。この claim のセッションは sessionOf で決め、
 * サブエージェントの claim でも起動した親のセッションになる。
 * 拒むか（ブランチは変えられない）は、何も読まない claim-judge.ts の decideReclaim が決める（Run を開くかは claimOpensRun）。
 * 別のセッションが claim して進めているチケットなら拒み（SY-5。claim-sessions.ts）、通ったら呼んだセッションを記録する
 */
async function reclaim(
  ctx: CommandContext,
  doc: Doc<Ticket>,
  input: {
    branch?: string | undefined;
    without_branch?: boolean | undefined;
    agent?: string | undefined;
    no_run?: boolean | undefined;
    retry_reasons?: string[] | undefined;
    take_over?: boolean | undefined;
  } & TranscriptInput,
  warnings: string[],
): Promise<RunId | null> {
  const decision = decideReclaim({
    ticket: doc.data,
    branch: input.branch,
    withoutBranch: input.without_branch === true,
  });
  if (decision.kind === "reject") throw claimRejectionError(decision, false);
  const sessionWarnings: string[] = [];
  await guardSessionClaim(ctx, doc.id, "claim", input, sessionWarnings);
  // 別のセッションが予約したチケット（予約した Plan のチケットを含む）も同じに拒む（reservations.ts）。--take-over で越えたら、
  // 予約も呼んだセッションに移る。この後に claim を止めるものはないので、移した予約は戻さない。
  // claim の記録の知らせが出ていれば、同じセッションのことを二度知らせない
  const reservedWarnings: string[] = [];
  await reserveForClaim(ctx, doc.data.id, "claim", input, reservedWarnings);
  if (sessionWarnings.length === 0) sessionWarnings.push(...reservedWarnings);
  warnings.push(decision.notice, ...sessionWarnings);
  await recordSessionClaim(ctx, doc.id, { session: input.session, fresh: false }, warnings);
  if (!(await claimOpensRun(ctx, doc.id, "reclaim", input, warnings))) return null;
  // 開いたままの前の手直しの Run は、openRun が閉じてから開く
  return openClaimRun(
    ctx,
    doc,
    "reclaim",
    {
      agent: input.agent,
      retryReasons: input.retry_reasons,
      session: input.session,
      transcript: input.transcript,
    },
    warnings,
  );
}

export const ticketClaim = defineCommand({
  name: "ticket.claim",
  positionals: ["ticket"],
  group: "ticket",
  summary:
    "Start work on a ticket. Sets the assignee to yourself, records the branch and its start commit (branch_base: the tip of base, so that reconcile does not treat a branch with no commits as merged), and sets in_progress. Winning the push gives exclusive access. The Workflow's todo → in_progress boundary judges it, as for ticket move (see dg ticket move --help; dg workflow show gives its requires and decide): unmet requires reject it, and by the decide value an agent needs --approved-by or is rejected (when the value asks for a person's approval, an agent passes --approved-by after a person instructed or approved starting the ticket, where a person's approval of the Plan that includes it counts, or --auto in a flow that a person started with --auto, only when the value is ask_unless_auto; a person's claim is not asked). Claiming again (below) is not judged. Claiming a todo ticket assigned to another user changes the assignee with a warning, and the Workflow's governance.reassign judges it (dg workflow show gives its value). If the ticket is in a Plan awaiting approval, claim still succeeds and the warnings say to ask a person to approve it first. " +
    "It also records the ticket's base branch (base) and where it came from (base_from), taking the first of: the ticket's own base (--base of dg ticket create or dg ticket update; base_from ticket), the base of its Epic (epic), the base of its Iteration (iteration), the feature branch that the feature mode gives (below), and config's git.base_branch (default). The ticket's labels do not choose the base (base_from label on a ticket was recorded by an earlier version, from its git.label_bases, and is read as it is). The recorded base does not change when the config, the Epic, or the Iteration changes later; change it with dg ticket update --base (dg sync rewrites a base that is the work branch of a ticket that became done; see dg sync --help). The recorded base is the branch the work starts from and is judged against: the work branch and the worktree are cut from its tip, and the quality gate, the merge, reconcile (dg sync), and the cleanup after the merge read it. A ticket in progress with no base recorded (claimed by an earlier version) is read with config's git.base_branch. " +
    "When config's git.branching.mode is feature, a claim that cuts a work branch gives the ticket's Epic (git.branching.unit epic) or Iteration (unit iteration) a feature branch as its base when no base is written on the ticket, its Epic, or its Iteration. The branch is named <ID>-<value>, such as e3-login or s5-search, with the value of --feature-branch, or the ID alone (e3) without it. The claim writes that name as the base of the Epic or the Iteration, in the same write as the claim, records it on the ticket (base_from epic or iteration), and says so in a warning. From then on it is that Epic's or Iteration's base like one a person wrote: later tickets take it, also after the mode returns to github-flow. To gather later tickets elsewhere, write another base (dg epic update or dg iteration update, --base <branch>; while the base is the branch that dg created, an agent needs a person's approval for changing or removing it, because the changes on that branch may then stay unmerged); removing it (--base none) lasts only when the mode is github-flow or git.branching.unit is the other one, because while the feature mode has that unit the next claim writes a base again: the branch that dg created for the Epic or the Iteration (its base_created) when there is such a record, whatever --feature-branch says (a warning says that the value was not used; a branch that is no longer there is created again under the same name), else the branch that the claim names. A base that a person wrote on the Epic or the Iteration is used instead and is not replaced, also when it is on the one that is not the unit (with unit epic, an Iteration's base comes before the Epic's feature branch). No feature branch is given to a ticket outside the unit (with unit epic, a ticket in no Epic takes git.base_branch), to a ticket of a closed Epic, to a claim with --without-branch, or to a promote ticket; dg ticket update --base none on a ticket in progress does not give one either (it reads the bases that are written). " +
    "When the base comes from the Epic or the Iteration and that branch is not on the code remote (with no remote: not in the repository), claim creates it from the tip of config's git.base_branch, pushes it, records that on the Epic or the Iteration (base_created: the branch, the time, the actor, and the ticket), and prints the branch as base_created with a warning. A branch that is already there is used as it is and not recorded. If the branch cannot be created (the remote cannot be reached and no local ref of the branch exists, the branch of git.base_branch does not exist or cannot be read, or the push is refused), claim is rejected (REJECTED) with the reason, error.detail says how to fix that cause (when the branch of git.base_branch does not exist: make it exist, set git.base_branch to a branch that does, or give the Epic or the Iteration a base that does; when the remote cannot be reached: claim again once it can; when the push is refused: create the branch by hand or change that base), and nothing is written (a feature branch name is not written on the Epic or the Iteration either). A base from the ticket's own base or git.base_branch is never created, and neither is one for a claim with --without-branch. When two claims name the feature branch of the same Epic or Iteration differently at the same time, the name written first stays as its base; the other claim takes that base and says so in a warning, and the branch it had created is left as it is, not recorded as created by dg. " +
    "A promote ticket (one with promote: { from, to }, given at dg ticket create with --promote-from and --promote-to) merges a long-lived branch into another, and is claimed differently: branch is from as it is (no <id>- name is built, and --branch, --feature-branch, --without-branch, and --worktree-path are usage errors), base is to (base_from promote, before every other source), branch_base is the tip of from at the claim (so that a from that is already in to from an earlier promotion is not read as this ticket's merge), a from whose tip is an ancestor of to is not rejected, neither branch is created or checked for existence, and no worktree is created (worktree is null). Make the PR from from into to. Whether a ticket is treated this way depends only on its promote field. " +
    "If lint.require_iteration is true and the ticket has no Iteration, it goes into the active Iteration (or else the planned one, if there is only one). If there is no target, or there is no active one and several are planned, it goes into none and the warnings say to ask a person. A ticket in progress or in review must be in the active Iteration, which is fixed in Core (workflow.yaml cannot change it, and --override does not pass it): if the ticket's Iteration is planned and no other Iteration is active, it becomes active; if another Iteration is active, or the ticket's Iteration is closed, claim is rejected (REJECTED, also with --without-branch), and the message gives the ways out (move the ticket into the active Iteration, or close the active one), which a person chooses. A ticket with no Iteration is not judged. Adding and starting are pushed in the same write as the claim. " +
    "After the push, it creates the work branch's worktree at worktree.root/<branch name> (change with --worktree-path) from that start commit, and puts its path in worktree. If a worktree for that branch already exists, it uses that; if only the local branch exists, it checks it out. If it cannot be created, the failure goes into the warnings and claim still succeeds; when that is because the ticket's base branch does not exist (config's git.base_branch names a branch the repository does not have, or the repository has no commits yet), nothing was cut, and the warning gives the cause and what to fix before claiming again. In a worktree it created (not an existing one), it runs config's worktree.setup commands; a failure goes into the warnings and claim still succeeds. That setup can take several minutes, such as pnpm install (limit 10 minutes), and claim does not return until it finishes. It creates no worktree with --no-worktree or --without-branch. " +
    "For an agent in a session that no dg hook has reached, it then opens an implementation Run (step implement) and prints its ID as run (on the last line of stdout in human output). The Run opens before the setup commands run. If it cannot be opened, only a warning is given and claim still succeeds. " +
    "In a session that dg hooks have reached, an agent's claim opens no Run (run is null), whether it is a new claim, claiming again, or --without-branch: in such a session only a sub-agent asked with the marker has a Run, and work the parent does itself, such as work that needs no PR, keeps none. Without --no-run, the claim warns how to ask a sub-agent with the marker. " +
    "If you claim again a ticket that you (the same user, human or AI) already claimed and that has a PR (in_progress or review), it is treated as the start of a fix (the review fix loop, or after a person's review). The ticket is not changed; for an agent in a session that no dg hook has reached it opens a fix Run (step fix). For either an implementation Run or a fix Run, when it opens, any still-open earlier fix Run on the same ticket is first closed with success at the time of the last push after that Run started (or at this claim's time if there is none), using this claim as the boundary. If the earlier fix Run's session differs from this claim's session (--session, else DEGUBOARD_SESSION from the environment, else the session ID the calling agent sets in its environment; for a sub-agent's claim, the parent session that started it), it is treated as left over from a crashed session and closed as interrupted. If either session is unknown, it is closed with success. Claims by other actors are rejected. " +
    "An agent's claim (a new one, or claiming again) records, in deguboard-local/claim-sessions/ on this machine and not in Git, that the calling session (decided as above) is working on the ticket. While that session is alive, an agent in another session of the same user cannot claim the ticket again or unclaim it (REJECTED; the message names the recorded session); --take-over passes it. The record is ignored once SessionEnd reaches the recorded session or 30 minutes pass since the last dg hook reached it (since the claim, if no hook has reached it). A person's claim and a claim whose session is unknown make no record and are not stopped (a warning is given when a live session holds the ticket). " +
    "A ticket that another live session of the same user reserved before claiming it (dg next <ticket> --reserve, or dg plan show <p> --reserve for the open Plan that includes it; kept in deguboard-local/reservations/) is judged the same way: an agent's claim, new or again, is rejected (REJECTED), and --take-over passes it and moves the reservation of the ticket to the calling session. An agent's new claim of a ticket that no live session has reserved reserves the ticket for the calling session before the push, so that another session cannot reserve or claim it while the claim is being pushed; if the claim fails, the reservation is put back as it was",
  input: z.object({
    ticket: ticketRef,
    branch: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Work branch name. ${BRANCH_NAME_HELP}. When omitted, the name is <id>-<slug of the title> if the title is ASCII only, and <id> otherwise. Names in use, and names whose tip is still a true ancestor of base, are rejected (BRANCH_IN_USE)`,
      ),
    feature_branch: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Value for the name of the feature branch that this claim gives the ticket's Epic or Iteration in the feature mode (see above): the branch is named <ID>-<value> (e3-login). Give short English words for what the Epic or the Iteration is about, ${BRANCH_VALUE_FORM}. A value that already starts with that Epic's or Iteration's ID and a hyphen, or that is only that ID, is used as is, and one that starts with another ID is rejected. When omitted, the name is the ID alone (e3). The value is used only by a claim that names the branch: when the Epic or the Iteration already has a base, or the claim gives no feature branch (dg next tells when it does), the base is taken as it is and a warning says that the value was not used. Cannot be given with --without-branch or for a promote ticket`,
      ),
    without_branch: z
      .boolean()
      .optional()
      .describe(
        "Work that needs neither a PR nor a work branch. Does not record a branch and is not reconciled",
      ),
    no_worktree: z
      .boolean()
      .optional()
      .describe(
        "Do not create the work branch's worktree (no branch is created either; only branch is recorded)",
      ),
    worktree_path: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Where to create the worktree (relative to the top of the working tree, or absolute). Defaults to worktree.root/<branch name>",
      ),
    agent: token
      .optional()
      .describe(
        "Agent name for the Run to open (see dg run start --help). When omitted, the agent calling dg is detected from the environment; if it cannot be detected, a warning is given and no Run is opened. Cannot be used for a person's claim (usage error)",
      ),
    no_run: z
      .boolean()
      .optional()
      .describe(
        "Do not open a Run. Use when passing implementation to a sub-agent (asked with the marker deguboard: ticket=<id> step=<step>; the hook opens the Run). In a session that dg hooks have reached, an agent's claim opens no Run either way, and this only leaves out the warning",
      ),
    retry_reasons: retryReasons
      .optional()
      .describe(
        "Use only when claiming again (a fix made by the parent in a session that no dg hook has reached). One-line summary of the finding to fix, which goes into the fix Run's retry_reasons (see run finish --help for how to write it). When the claim opens no Run (a session that dg hooks have reached), the reasons are not recorded and a warning says so. A fix sub-agent asked with the marker does not claim; it writes with run retry-reason",
      ),
    take_over: z
      .boolean()
      .optional()
      .describe(
        "Claim a ticket that another live session of yours is working on (it claimed the ticket, or reserved the ticket or its Plan), and move the record or the reservation to the calling session. Use when that session has stopped or a person told you to take the work over",
      ),
    ...transcriptFields,
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    if (input.without_branch && input.branch !== undefined) {
      throw new UsageError("branch and without_branch cannot be given together");
    }
    // feature ブランチの名前は、作業ブランチを切る claim だけが付ける。値の形は、書き込みの前に確かめる（使われない値も、誤りは誤りとして返す）
    if (input.feature_branch !== undefined) {
      if (input.without_branch)
        throw new UsageError("feature_branch and without_branch cannot be given together");
      requireFeatureBranchValue(input.feature_branch);
    }
    if (input.worktree_path !== undefined && (input.no_worktree || input.without_branch)) {
      throw new UsageError("worktree_path cannot be given with no_worktree or without_branch");
    }
    if (input.no_run && input.agent !== undefined) {
      throw new UsageError("agent and no_run cannot be given together");
    }
    if (input.agent !== undefined && ctx.actor.kind !== "agent") {
      throw new UsageError(
        "agent can be used only when an agent claims, because the agent opens a Run (a person's claim does not open a Run)",
      );
    }
    if (
      (input.session !== undefined || input.transcript !== undefined) &&
      (input.no_run || ctx.actor.kind !== "agent")
    ) {
      throw new UsageError(
        "session and transcript can be used only when an agent claims and opens a Run",
      );
    }
    // 空の配列は省いたのと同じに扱う
    const retryReasonsGiven = input.retry_reasons?.length ? input.retry_reasons : undefined;
    if (retryReasonsGiven && (input.no_run || ctx.actor.kind !== "agent")) {
      throw new UsageError(
        "retry_reason can be used only when an agent claims again, without no_run",
      );
    }
    // もう一度の claim（自分が claim 済みで PR のあるチケット。ST-9・RN-5）かは、書き込みの中で取り込んだ後の索引で決める。
    // 書くものがないので ReclaimRequested で書き込みを抜け、外で reclaim に回す
    // Iteration の準備の警告は書き込みのやり直し（cas）ごとに作り直し、最後の 1 回の分だけ返す
    let iterationWarnings: string[] = [];
    let planWarnings: string[] = [];
    let reservedWarnings: string[] = [];
    // push の前に書いたチケットの予約。claim が取れなかったら戻す（下の catch）
    let reserved: ClaimReservation | undefined;
    let granted: Granted = { approver: null, override: null, auto: false };
    // この claim が作った base（EP-6・IT-5）。書き込みのやり直しをまたいで持つ（やり直しの回は、base がもうあるので作らない）。
    // 作った後に claim が取れなかったとき、作ったブランチは記録のないまま残る（dg は記録のないブランチを消さない。戻すために消すと、
    // その間に同じ base で始めた別の claim の元を消してしまう）
    let createdBase:
      | {
          branch: string;
          from: string;
          start: string;
          group: { kind: "epic" | "iteration"; id: string };
          derived: boolean;
        }
      | undefined;
    let recordedOn: string | undefined;
    // 作った feature ブランチが、同時の claim に負けてまとまりの base にならなかったか（最後に通った回のもの。base-create-judge.ts の
    // supersededCreatedBase）。真なら、ブランチを残したことを警告で知らせる
    let superseded = false;
    // 渡した --feature-branch の値が使われなかったときの警告（最後に通った回のもの）
    let featureValueUnused: string | undefined;
    // feature モードが導いた base を、この claim が base に書いた Epic・Iteration（最後に通った回のもの）
    let derivedOn: { kind: "epic" | "iteration"; id: string } | undefined;
    // その Epic・Iteration に、導いた base を dg が作った記録がないか（最後に通った回のもの）
    let unrecorded = false;
    const result = await withWrite(
      ctx,
      async () => {
        iterationWarnings = [];
        planWarnings = [];
        const doc = ctx.store.require("ticket", input.ticket);
        // 拒否ともう一度の claim かは、何も読まない claim-judge.ts の decideClaim が、ここで読んだ今の値で決める。
        // push が拒否されてやり直すたびにこの関数が呼び直されるので、判定もやり直した後の値で決め直される
        const decision = decideClaim({
          ticket: doc.data,
          actor: ctx.actor.id,
          retryReasons: retryReasonsGiven !== undefined,
        });
        if (decision.kind === "reclaim") throw new ReclaimRequested(doc);
        if (decision.kind === "reject") {
          const hooksReach =
            decision.messageWithHooks !== undefined && (await agentHooksReach(ctx));
          throw claimRejectionError(decision, hooksReach);
        }
        // 別のセッションが予約したチケット（予約した Plan のチケットを含む）は、agent には claim させない（PL-7。reservations.ts）。
        // 通る agent の claim は、ここ（push の前）でチケットを呼んだセッションに予約し、push の間に別のセッションが予約・claim
        // できないようにする。やり直しの回は自分の予約が効いていて書かないので、最初に書いた予約（戻す先）と知らせを残す
        const attemptWarnings: string[] = [];
        const written = await reserveForClaim(ctx, doc.data.id, "start", input, attemptWarnings);
        if (written)
          reserved = { ...written, previous: reserved ? reserved.previous : written.previous };
        if (attemptWarnings.length > 0) reservedWarnings = attemptWarnings;
        const policy = operationPolicy(ctx.store.requireWorkflow().resolved, {
          command: "ticket.claim",
          move: { from: "todo", to: "in_progress" },
        });
        granted = requirePermission(ctx, policy, input, `claiming ${doc.id}`, {
          facts: await factsFor(ctx, doc, policy.requires),
        });
        // 承認待ちの Plan に入ったチケットは、承認を待たずに始めたことを知らせる（PL-5）。止めはしない（人が承認前に始めると決めることもある）
        const pending = openPlanOf(ctx.store, doc.data.id);
        if (pending?.data.pending_approval)
          planWarnings = [
            `${doc.id} is in Plan ${pending.id}, which is awaiting approval. Ask a person to approve it before starting, as dg next says (wait_human)`,
          ];
        const previous = decision.reassignedFrom;
        if (previous !== undefined) {
          // ほかのユーザに割り当てた todo を取るのは担当の付け替え（governance.reassign）。境目の判定と同じ入力で確かめる
          requireOperation(
            ctx,
            { command: "ticket.claim", governs: "reassign" },
            input,
            `claiming ${doc.id}, which is assigned to ${previous}`,
          );
          warnings.push(`Changed the assignee from ${previous} to ${ctx.actor.id}`);
        }
        // 統合チケット（promote を持つ。TK-16）は、作業ブランチが from そのもので base が to。名前を組み立てず、前の作業の
        // 残りを検査せず、worktree を作らない。特別な扱いをするかは promote 欄だけで決まる（model/promote.ts の workHandlingOf）
        const handling = workHandlingOf(doc.data);
        if (
          handling.promote &&
          (input.branch !== undefined ||
            input.feature_branch !== undefined ||
            input.without_branch ||
            input.worktree_path !== undefined)
        )
          throw new UsageError(
            `${doc.id} is a promote ticket (${handling.promote.from} into ${handling.promote.to}): claim records ${handling.promote.from} as its branch and creates no worktree, so branch, feature_branch, without_branch, and worktree_path cannot be given`,
          );
        const branch = !handling.composesBranchName
          ? handling.promote?.from
          : input.without_branch
            ? undefined
            : input.branch === undefined
              ? defaultBranchName(doc.data)
              : workBranchName(doc.id, input.branch);
        // base は優先順で決めて記録する（TK-15）。決めるのは claim のこのときだけで、後で config・Epic・Iteration を
        // 変えても記録は動かない。Iteration は、この claim が入れた後のもので見る。作業ブランチを切る元と、ブランチ名が
        // 使えるかの確かめがこの base を読むので、どちらよりも先に決める。feature モードが単位（Epic・Iteration）から base を導くのは、
        // 作業ブランチを切る claim だけ（--without-branch は、ないブランチを base に記録しないよう、書いてある値だけで決める）
        const iteration = chooseIterationForWork(ctx, doc.data, iterationWarnings);
        const base = decideBaseFor(
          ctx.store,
          ctx.store.config,
          { ...doc.data, iteration },
          designatedBase(doc.data),
          branch !== undefined,
          input.feature_branch,
        );
        const baseRepo = onBase(ctx.repo, base.base);
        // Epic・Iteration の base がリモートになければ、この claim が既定の base の先端から作る（EP-6・IT-5）。ここでは決めるだけで、
        // 作れないときは止める。作るのは、ほかの拒否（ブランチ名・Iteration）を通った後
        const group = baseGroupOf(base, { epic: doc.data.epic, iteration });
        // feature ブランチの名前に使う値は、名前を付けるまとまりがわかったここで、別の ID で始まらないかを確かめる（git を読む前）。
        // 使われない値（書いてある base をそのまま使う回と、dg が作った記録のブランチに戻る回）は、名前にならないので確かめず、後で警告にする
        if (input.feature_branch !== undefined && base.derived && !base.recorded && group)
          requireFeatureBranchValue(input.feature_branch, group.id);
        featureValueUnused = featureBranchValueUnused({
          value: input.feature_branch,
          mode: ctx.store.config.git.branching.mode,
          base,
          group: group?.id,
        });
        const basePlan = await planBaseForClaim(ctx, base, group, branch !== undefined);
        // 使えるかは、組み立てた後の名前で確かめる。これから作る base は既定の base の先端と同じなので、既定の base で確かめる
        if (branch)
          await requireBranchAvailable(
            ctx,
            doc.id,
            branch,
            basePlan ? onBase(ctx.repo, basePlan.facts.fallback) : baseRepo,
            handling.checksLeftover,
          );
        // 起点は requireBranchAvailable が取り込んだ、チケットの base の先端（作る base は、作る元の先端）。worktree はこの SHA から切り、
        // 照合は先端がこれと同じブランチ（作業のないまま push したもの）を、base が進んでもマージ済みにしない（ST-4）。
        // 統合チケットは切らないので、取り込んだ from の今の先端を起点にする：前の統合で to に入ったままの from を、
        // 照合がこのチケットのマージと読まない（from が進むか、PR のマージを見てから done にする）
        let start = !branch
          ? undefined
          : handling.promote
            ? await promoteStart(ctx, branch)
            : (basePlan?.start ?? (await baseTip(baseRepo)));
        // Iteration を active にできない claim は、base を作る前に止める。ここから下は、base を作れなかったとき（REJECTED）を
        // 除いて止まらない：base を作るまで何も書かず、作れなかった claim が Iteration の開始や base を書き残さないようにする
        requireIterationForClaim(ctx, doc, iteration);
        if (basePlan) {
          if (await createBaseForClaim(ctx, basePlan))
            createdBase = {
              branch: base.base,
              from: basePlan.facts.fallback,
              start: basePlan.start,
              group: basePlan.facts.group,
              derived: base.derived === true,
            };
          // 決めた後に別の claim が作っていた base は、その先端を起点にする
          else start = await baseTip(baseRepo);
        }
        // Iteration への追加と開始は claim と同じ書き込みに入れ、claim の push で一緒に決まるようにする（ST-3）
        await startIterationForClaim(ctx, doc, iteration, iterationWarnings);
        const now = nowIso(ctx);
        // 作ったことを、base を持つ Epic・Iteration に記録する（統合の後に dg が消してよいブランチの根拠）。書き込みのやり直しの回は
        // base がもうあるので、前の回に作ったこと（createdBase）で書く。feature モードが単位から導いた base は、その名前を
        // 同じ書き込みで Epic・Iteration の base に書く（後のチケットは書いてある base として読み、モードを戻しても集まり続ける）。
        // 同じ Epic を同時に claim した 2 人は、後に push した側が取り込み直してこの関数をやり直し、書いてある base を読むので、
        // 先に書いた base と作った記録を上書きしない
        const groupWrite = decideGroupBaseWrite({
          created: createdBase?.branch,
          base: base.base,
          group,
          derived: base.derived === true,
        });
        recordedOn = groupWrite?.created ? groupWrite.group.id : undefined;
        // 同じ Epic・Iteration を同時に claim した 2 人が feature ブランチに別の値を渡すと、後に push した側が前の回に作ったブランチは、
        // 先に書かれた base と名前が違う。claim は先に書かれた base で取れ、作ったブランチは消さずに警告で知らせる
        superseded = supersededCreatedBase({
          created: createdBase,
          base: base.base,
          group,
          derived: base.derived === true,
        });
        derivedOn = groupWrite?.base === undefined ? undefined : groupWrite.group;
        unrecorded = leavesBaseUnrecorded(
          groupWrite,
          group && ctx.store.require(group.kind, group.id).data.base_created?.branch,
        );
        if (groupWrite)
          await ctx.store.update(groupWrite.group.kind, groupWrite.group.id, {
            ...(groupWrite.base === undefined ? {} : { base: groupWrite.base }),
            ...(groupWrite.created
              ? {
                  base_created: { branch: base.base, at: now, by: ctx.actor.id, ticket: doc.id },
                }
              : {}),
          });
        return ctx.store.update("ticket", doc.id, {
          iteration,
          base: base.base,
          base_from: base.from,
          status: "in_progress",
          assignee: ctx.actor.id,
          claimed_by: undefined,
          // 新しい claim は新しい作業の周期。todo にあった前の作業の PR（unclaim 前の記録）は残さない（ST-3・ST-7・ST-9）
          pr: undefined,
          lines: undefined,
          branch,
          branch_at: branch ? now : undefined,
          branch_base: start,
          merged: undefined,
          updated_at: now,
        });
      },
      {
        message: (doc) => `Claim ${doc.id}: ${doc.data.assignee}${grantedNote(ctx, granted)}`,
        immediate: true,
        cas: true,
      },
    ).catch(async (e: unknown) => {
      // 取れなかった claim（拒否・push の失敗・取り込み直しの途中のエラー）は、push の前に書いた予約を戻す。
      // やり直しの回でもう一度の claim とわかったときも戻し、予約の扱いは reclaim に任せる
      if (reserved) await rollbackClaimReservation(ctx, reserved);
      if (e instanceof ReclaimRequested) return e;
      throw e;
    });
    if (result instanceof ReclaimRequested) {
      warnings.push(...result.warnings);
      const run = await reclaim(
        ctx,
        result.doc,
        { ...input, retry_reasons: retryReasonsGiven },
        warnings,
      );
      return ok<ClaimView>(
        { ...withBody(result.doc), run, worktree: null, base_created: null },
        undefined,
        warnings,
      );
    }
    warnings.push(...iterationWarnings, ...planWarnings, ...reservedWarnings);
    if (derivedOn) {
      const { id, kind } = derivedOn;
      const derived = result.value.data.base;
      warnings.push(
        `Wrote ${derived} as the base of ${id} (config's git.branching.mode is feature): later tickets of ${id} take it, also after the mode changes. To gather them elsewhere, write another base (dg ${kind} update ${id} --base <branch>)${unrecorded ? "" : `, which is a person's decision (an agent's call needs a person's approval): the changes already on ${derived} then stay unmerged unless a promote ticket merges them`}; --base none lasts only when the mode is github-flow or git.branching.unit is not ${kind}, because while the feature mode has the unit ${kind} the next claim writes ${unrecorded ? "a base again, with the name that claim gives" : `${derived} again`}`,
      );
      // 作った記録（base_created）のない、前からあったブランチは、統合の勧め・close の拒否・片付けの対象にならない。ここで言わないと、後で
      // 勧めが出ない理由も、古い先端から切ったかもしれないことも、claim した人に見えない。前の claim が作った記録が残っていれば
      // （base を none にした後の claim）対象になるので言わない
      if (unrecorded)
        warnings.push(
          `Branch ${derived} was already there, so this claim used it as it is and did not record it as created by dg: dg next does not suggest promoting it, closing ${id} is not rejected while it has unmerged changes, and dg does not delete it after it is merged`,
        );
    }
    if (createdBase && superseded) {
      // 同時の claim に負けた側：作ったブランチは消さずに残す（別の claim が base に記録しているかもしれず、使われていないことを
      // 確かめられない）。値が使われなかったことは、この警告が言う
      const { branch, group } = createdBase;
      const remote = ctx.repo.codeRemote;
      const base = result.value.data.base;
      warnings.push(
        `This claim created branch ${branch} for ${group.id}, but the base of ${group.id} became ${base} while the claim was retried, so this ticket uses ${base}. Branch ${branch} was left ${remote ? `on ${remote}` : "in this repository"}, and is not recorded as created by dg (base_created)`,
      );
    } else if (featureValueUnused) warnings.push(featureValueUnused);
    if (createdBase && !superseded) {
      const where = ctx.repo.codeRemote ? ` and pushed it to ${ctx.repo.codeRemote}` : "";
      warnings.push(
        `Created base branch ${createdBase.branch} from ${createdBase.from} (${createdBase.start.slice(0, 8)})${where}${
          recordedOn
            ? `, and recorded it on ${recordedOn} (base_created)`
            : ". It is not recorded as created by dg, because the ticket's base changed while the claim was retried"
        }`,
      );
    }
    // claim が push で取れた後に、呼んだセッションがこのチケットを進めていると記録する（SY-5。取れなかった claim で記録を残さない）。
    // 新しい claim は新しい作業の周期なので、前の作業の記録は止める理由にせず、書き換えるか消す
    await recordSessionClaim(
      ctx,
      result.value.id,
      { session: input.session, fresh: true },
      warnings,
    );
    // worktree を作るのは claim が push で取れた後（取れなかった claim でブランチを残さない）。統合チケットは作らない（TK-16）
    const branch = result.value.data.branch;
    const made =
      branch && !input.no_worktree && workHandlingOf(result.value.data).createsWorktree
        ? await prepareWorktreeForClaim(ctx, branch, input.worktree_path, warnings, {
            ticket: result.value.id,
            base: baseOfTicket(ctx, result.value.data),
            baseFrom: result.value.data.base_from,
            start: result.value.data.branch_base,
          })
        : null;
    // Run を開くのは claim が push で取れた後。人の claim・no_run・フックが届くセッションの agent の claim では開かない（RN-5）
    const opens = await claimOpensRun(
      ctx,
      result.value.id,
      input.without_branch ? "claim_without_branch" : "claim",
      input,
      warnings,
    );
    const run = opens
      ? await openClaimRun(
          ctx,
          result.value,
          "claim",
          {
            agent: input.agent,
            retryReasons: undefined,
            session: input.session,
            transcript: input.transcript,
          },
          warnings,
        )
      : null;
    // --no-run は印で Run をフックに任せる。このセッションにフックが届いていなければ Run は残らないので知らせる（t697）
    if (ctx.actor.kind === "agent" && input.no_run) {
      const silent = await hooksSilentWarning(ctx.repo.localDir, ctx.env ?? process.env);
      if (silent) warnings.push(silent);
    }
    // 準備のコマンドは Run を開いた後に回す。pnpm install などで長くかかり、呼ぶ側の上限で切れても Run は残る（t621）
    if (made?.created) await runSetupInWorktree(ctx, made.path, warnings);
    return ok<ClaimView>(
      {
        ...withBody(result.value),
        run,
        worktree: made?.path ?? null,
        base_created: createdBase?.branch ?? null,
      },
      result.write,
      warnings,
    );
  },
});

export const ticketUnclaim = defineCommand({
  name: "ticket.unclaim",
  positionals: ["ticket"],
  group: "ticket",
  summary:
    "Remove the claim and return to todo. Also removes branch, branch_at, branch_base, merged, and pr (the PR record of the earlier work), and the base that claim recorded (the ticket's own base, given with dg ticket update --base, stays). Only your own claim (same user, human or AI) or a claim with no record; others' claims need force, and the Workflow's governance.reassign also judges removing them (when the value asks for a person's approval, an agent passes --approved-by after a person approved it). It is a move back, so the Workflow's exceptions.back judges it as for ticket move (see dg ticket move --help). dg workflow show gives both values. Implementation and fix Runs running on this machine are closed with failure (to keep a reason, close them first with run finish --result failure --error). An agent cannot unclaim a ticket that another live session of the same user claimed on this machine (REJECTED; --take-over passes it; see dg ticket claim --help). The record of the session that claimed the ticket and the reservation of the ticket are removed, and so is the ticket's review list on the data branch (reviews/<ticket>.yaml; see dg run review-result --help). As for ticket move to todo, a ticket whose Iteration is closed is taken out of that Iteration, and the warnings say how to add it to another Iteration",
  input: z.object({
    ticket: ticketRef,
    force: z.boolean().optional().describe("Also remove other people's claims"),
    take_over: z
      .boolean()
      .optional()
      .describe(
        "Unclaim a ticket that another live session of yours is working on. Use when that session has stopped or a person told you to take the work over",
      ),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    // 書き込みのやり直しごとに作り直し、最後の 1 回の分だけ返す
    let sessionWarnings: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        sessionWarnings = [];
        const doc = ctx.store.require("ticket", input.ticket);
        if (doc.data.status !== "in_progress") {
          throw new OperationError(
            "TRANSITION_REJECTED",
            `${doc.id} is ${doc.data.status}, so it cannot be unclaimed`,
          );
        }
        const owner = doc.data.assignee;
        if (owner && !sameUser(owner, ctx.actor.id) && !input.force) {
          throw new OperationError(
            "REJECTED",
            `${doc.id} is claimed by ${owner}. To release it, add force`,
          );
        }
        // ほかのユーザの claim を外すのは、カンバンの管理の操作（governance.reassign）。戻す動きの判定と両方を通す
        if (owner && !sameUser(owner, ctx.actor.id))
          requireOperation(
            ctx,
            { command: "ticket.unclaim", governs: "reassign" },
            input,
            `removing the claim of ${owner} on ${doc.id}`,
          );
        // 別のセッションが claim して進めているチケットは、agent には外させない（SY-5。claim-sessions.ts）
        await guardSessionClaim(ctx, doc.id, "unclaim", input, sessionWarnings);
        // unclaim は前の Status へ戻す動き（exceptions.back）
        const granted = requirePermission(
          ctx,
          operationPolicy(ctx.store.requireWorkflow().resolved, {
            command: "ticket.unclaim",
            move: { from: "in_progress", to: "todo" },
          }),
          input,
          `unclaiming ${doc.id}`,
        );
        // 実装（か手直し）を途中でやめたので、開いたままの実装・手直しの Run は失敗で閉じる（RN-6）
        const closed = await closeRunsWith(
          ctx,
          doc.data,
          ["claim", "reclaim"],
          { result: "failure", error: UNCLAIMED_ERROR },
          warnings,
        );
        // todo に戻すので、ticket move と同じく閉じた Iteration に終わっていないチケットを残さない（IT-2）
        const left = leftClosedIteration(
          "todo",
          doc.data.iteration ? ctx.store.iterations.get(doc.data.iteration)?.data : undefined,
        );
        const updated = await ctx.store.update("ticket", doc.id, {
          status: "todo",
          ...(left ? { iteration: undefined } : {}),
          assignee: undefined,
          claimed_by: undefined,
          // 前の作業の PR も外す。次の claim は手直しではなく新しい作業になる（ST-7）
          pr: undefined,
          lines: undefined,
          branch: undefined,
          branch_at: undefined,
          branch_base: undefined,
          // claim が決まりから記録した base は消し、チケットの指定は残す（TK-15）
          ...releasedBasePatch(doc.data),
          merged: undefined,
          updated_at: nowIso(ctx),
        });
        // 前の作業の見直しの一覧は、次の着手に残さない（RN-11。run/review-list.ts）
        await removeReviewList(ctx.repo, doc.data.id);
        return { doc: updated, closed, granted, left };
      },
      {
        message: ({ doc, closed, granted }) =>
          withClosedRun(`Unclaim ${doc.id}${grantedNote(ctx, granted)}`, closed),
        immediate: hasRecord(input),
      },
    );
    await dropClosed(ctx, result.value.closed);
    await dropSessionClaim(ctx, result.value.doc.id);
    // チケットの予約も消す（進めるのをやめたチケットを、別のセッションが取れるようにする）。Plan の予約は残る
    await dropReservation(ctx, result.value.doc.id);
    // 書き込みのやり直しで外れるかが変わりうるので、最後の 1 回の値で知らせる
    if (result.value.left)
      warnings.push(leftClosedIterationWarning(result.value.doc.id, result.value.left));
    warnings.push(...sessionWarnings);
    return ok(withBody(result.value.doc), result.write, warnings);
  },
});

export const ticketClaimCommands = [ticketClaim, ticketUnclaim];
