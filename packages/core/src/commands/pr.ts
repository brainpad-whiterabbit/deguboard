// PR を進めるコマンド（EX-6・AG-10、ADR-026）。品質ゲート（advance.ts の passGate：gate.ts の judgeGateWithCheck で判定し、gate-judge.ts の gatePassage で通すかを決める）を満たすときだけ gh を呼ぶ。
// エージェントが PR を ready にする・マージする正しい道で、フックは dg を経由しない gh pr ready・merge を拒む（hook.ts）。
// PR を使わない形（review.mode が local）の ready は dg ready（ready.ts）、マージは dg merge（merge.ts）で、
// ゲートの通し方（passGate）と境目の方針（advancePolicy）はどちらも advance.ts のものを使う

import { NEVER_OVERRIDDEN } from "./pr-approval.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { z } from "zod";
import { errorLine, firstLine, OperationError } from "../errors.js";
import path from "node:path";
import { fetchPrBase } from "../git/facts.js";
import { checkOutside } from "../git/outside.js";
import { runGh, runGit } from "../git/run.js";
import { decideMergeMethod, PR_MERGE_METHODS } from "../model/merge-method.js";
import { prUnused } from "../model/review-mode.js";
import type { Ticket } from "../model/ticket.js";
import { unfixedLightLines, withUnfixedLight } from "../run/findings.js";
import { readRunningRuns } from "../run/record.js";
import { readReviewFindings } from "../run/review-list.js";
import { shellQuote } from "../shell-quote.js";
import { withWrite, type WriteOutcome } from "../git/write.js";
import type { RunId } from "../model/run.js";
import {
  branchTips,
  deletesBranchAfterMerge,
  removeBranchWorktree,
  removedByMerge,
  type RemovedWork,
} from "./branch-cleanup.js";
import { updateLocalBase, type BaseUpdated } from "./base-update.js";
import { setupFailureIn } from "./claim-setup.js";
import { defineCommand, ok, outsideWarning, rebaseWarning, type CommandContext } from "./define.js";
import { advancePolicy, passGate, recordFullCheck, unreturnedRecordWarnings } from "./advance.js";
import { type GateConditionId, type GateStage, type GateView } from "./gate-judge.js";
import { ticketRef } from "./helpers.js";
import { judgePrBase } from "./pr-base.js";
import { baseOfTicket } from "./ticket-base.js";
import {
  approverOf,
  autoOf,
  prPermissionFields,
  rejectAgentOverride,
  requirePermission,
  type Granted,
  type PermissionInput,
} from "./permission.js";
import {
  linkOrphanRounds,
  orphanReviewRuns,
  recordOrphanReviews,
  type RecordedOrphanReviews,
} from "./orphan-review.js";

export interface PrAdvanceView {
  ticket: string;
  pr: number;
  /** ready は gh pr ready、merge は gh pr merge を呼んだ */
  action: GateStage;
  /** 呼ぶ前に判定した品質ゲート（passed。人の承認で条件を越えたマージだけは passed が false で、越えた条件は overridden） */
  gate: GateView;
  /** 人の承認で越えた、満たさない条件（merge のときだけ。越えなければ空。pr-approval.ts の APPROVAL_OVERRIDES の条件だけ） */
  overridden?: GateConditionId[];
  /** マージの方法（merge のときだけ） */
  method?: (typeof PR_MERGE_METHODS)[number];
  /** PR の本文の「直さなかった軽い指摘」に載せた件数（ready のときだけ。見直しの記録がなければ 0） */
  noted?: number;
  /** 持ち主のない保留から書いた見直しの記録の Run（ready のときだけ。orphan-review.ts） */
  reviews_recorded?: RunId[];
  /** 消した worktree とブランチ（merge で作業ブランチも消すときだけ。消さなかった・なかったものは null） */
  removed?: RemovedWork;
  /** マージの承認者（merge のときだけ。--approved-by で渡された人。--auto で聞かずにマージしたときは進めたエージェント。承認の要らない値なら null） */
  approved_by?: string | null;
  /** マージの後に早送りしたローカルの base（merge のときだけ。進めなかった・config の merge.update_base が false なら null。base-update.ts） */
  base_updated?: BaseUpdated | null;
}

/**
 * PR を進める操作に当てる Workflow の方針（WF-1）。ready は in_progress → review、merge は review → done の境目を越える操作で、
 * 今の Status から飛ばすときは間の境目もすべて越える。今の Status が行き先より手前にないとき（照合の前など）は、行き先の手前の境目だけを見る。
 * 越える条件（requires）は見ない：これらは事実を作る操作で、Status を進めるのは事実を見た照合。
 * 品質ゲートを通した後に呼ぶ（満たさない PR には、承認を求める前に、満たさない条件と進め方を GATE_FAILED で返す）
 */
function requirePrPermission(
  ctx: CommandContext,
  ticketId: string,
  stage: GateStage,
  input: PermissionInput,
): Granted {
  const ticket = ctx.store.require("ticket", ticketId).data;
  const what =
    stage === "ready"
      ? `taking the PR of ${ticket.id} out of draft`
      : `merging the PR of ${ticket.id}`;
  return requirePermission(ctx, advancePolicy(ctx, ticket, stage, `pr.${stage}`), input, what);
}

/**
 * 誰の承認で（または誰が強制して）PR を進めたかを PR のコメントに残す（t883）。gh を呼んだ後に書くので、書けなくても取り消さず、警告にする。
 * gh pr comment でなく REST（gh api の issues の comments）で書く（本文の読み書きと同じ理由。noteUnfixedLight）
 */
async function noteGranted(
  ctx: CommandContext,
  pr: number,
  stage: GateStage,
  granted: Granted,
  overridden: readonly GateConditionId[],
  warnings: string[],
): Promise<void> {
  if (granted.approver === null && granted.override === null) return;
  // 越えた条件も残す（どの条件を満たさないまま、誰の承認でマージしたかを後から確かめられるように。t884）
  const over =
    overridden.length > 0
      ? ` The approval overrode these unmet quality gate conditions: ${overridden.join(", ")}.`
      : "";
  // --auto で聞かずに進めたときは、承認者に進めたエージェントが入る。人が承認したのと読み違えないように言い分ける
  const approved =
    granted.approver === null
      ? ""
      : granted.auto
        ? `, without asking a person (--auto, where the Workflow's value is ask_unless_auto; the approver is recorded as ${granted.approver})`
        : `, after ${granted.approver} approved the ${stage}`;
  const forced =
    granted.override !== null
      ? ` ${ctx.actor.id} forced it with --override: ${granted.override.replace(/\s+/g, " ").trim()}`
      : "";
  const done = stage === "merge" ? "Merged" : "Made ready";
  const record = granted.approver ?? ctx.actor.id;
  const body = `${done} with \`dg pr ${stage}\` by ${ctx.actor.id}${approved}.${over}${forced}`;
  try {
    await runGh(
      ctx.repo.topLevel,
      [
        "api",
        "--method",
        "POST",
        `repos/{owner}/{repo}/issues/${pr}/comments`,
        "-f",
        `body=${body}`,
        "--silent",
      ],
      { timeoutMs: 60_000 },
    );
  } catch (e) {
    const message = errorLine(e);
    warnings.push(
      stage === "merge"
        ? `PR #${pr} is merged, but the approver (${record}) could not be recorded as a comment on the PR (${message}). Tell a human, and do not merge again`
        : `PR #${pr} is ready, but the approver (${record}) could not be recorded as a comment on the PR (${message}). Tell a human`,
    );
  }
}

/**
 * PR を使わない形（config の review.mode が local。model/review-mode.ts）では、dg pr ready・dg pr merge を最初に拒む。
 * この形のゲートは PR の条件（pr・mergeable・head）を判定しないので、通すと、記録された番号の PR をその条件なしで gh に渡してしまう
 */
function rejectLocalMode(ctx: CommandContext, action: "ready" | "merge"): void {
  if (!prUnused(ctx.repo)) return;
  const instead =
    action === "ready"
      ? " On this board, dg ready <ticket> moves a ticket to review after the same quality gate."
      : " On this board, dg merge <ticket> merges the work branch into the base branch on this machine after the same quality gate.";
  throw new OperationError(
    "REJECTED",
    `config's review.mode is local, so no pull request is used and dg pr ${action} does not call gh`,
    `dg pr ready and dg pr merge advance a GitHub pull request.${instead} To use pull requests on this board, a person sets review.mode to pr (dg config set review.mode pr)`,
  );
}

/** PR の番号。PR を使う形のゲートは番号のない PR を通さない（gatePassage）ので、null は来ない（型を絞るための確認） */
function prNumber(ticketId: string, pr: number | null): number {
  if (pr === null) throw new Error(`The gate for ${ticketId} judged no PR`);
  return pr;
}

/**
 * マージに失敗したとき、removeBranchWorktree で消した worktree を同じパスに戻す（作業を続けられるように）。
 * 消すと無視されたファイル（node_modules など）も消えるので、戻したら config の worktree.setup も回す（t643）。
 * 戻したか・準備が回ったかを、エラーの detail に出す文として返す（戻せなかったとき・準備が止まったときは手で回す手順を添える）
 */
async function restoreBranchWorktree(
  ctx: CommandContext,
  branch: string,
  dir: string,
): Promise<string> {
  const setup = ctx.config.worktree.setup;
  const command = setup.join(" ");
  const back = await runGit(ctx.repo.topLevel, ["worktree", "add", dir, branch], {
    allowFailure: true,
  });
  if (back.code !== 0) {
    const reason = firstLine(back.stderr);
    const then = setup.length > 0 ? ` and run ${command} in ${dir}` : "";
    return `The merge failed and the deleted worktree ${dir} could not be restored (${reason}). Restore it with git worktree add ${shellQuote(dir)} ${shellQuote(branch)}${then}`;
  }
  const head = `The merge failed, so the deleted worktree ${dir} was restored (you can continue working)`;
  if (setup.length === 0) return head;
  const failure = await setupFailureIn(ctx, dir);
  if (failure === null) return `${head}. The setup command (${command}) was also run again`;
  return `${head}. However, ${failure}, so run ${command} by hand in ${dir} before continuing work`;
}

/**
 * PR がマージ済みか（gh pr view の state が MERGED か）。読めなければ false にして、呼び出し側は失敗として扱う（t686）
 */
async function isMerged(ctx: CommandContext, pr: number): Promise<boolean> {
  try {
    const view = await runGh(ctx.repo.topLevel, ["pr", "view", String(pr), "--json", "state"], {
      allowFailure: true,
      timeoutMs: 30_000,
    });
    if (view.code !== 0) return false;
    return (JSON.parse(view.stdout) as { state?: string }).state === "MERGED";
  } catch {
    return false;
  }
}

/**
 * 直さなかった軽い指摘を PR の本文に書き足す（t600）。作業ブランチ（branch_at 以降）の見直しの回ごとの一覧（データのブランチ）から、手直しに渡さなかった
 * 軽い指摘を回の順に集め（同じ文は 1 つ）、もとの本文は残して節を書き足す（前に書いた節は入れ替える）。本文が変わるときだけ書き込む。
 * 書いた件数を返す。gh の失敗は本文を書き足せなかったと OperationError で返し、ready は呼ばない（呼び出し側）
 */
async function noteUnfixedLight(ctx: CommandContext, ticket: Ticket, pr: number): Promise<number> {
  const stored = await readReviewFindings(ctx.repo, ticket.id);
  if (!stored) return 0;
  const lines = unfixedLightLines(
    stored.rounds,
    ticket.branch_at,
    ctx.config.review.heavy_categories,
  );
  const failed = (what: string, e: unknown) =>
    new OperationError(
      "GIT_ERROR",
      `Could not append to the body of PR #${pr} (${what} failed), so it was not made ready (the unfixed light findings must be added)`,
      errorLine(e),
    );
  // 本文の読み書きは REST（gh api の pulls）で行う。gh pr view・gh pr edit は GraphQL で PR の projectCards も引き、
  // Projects (classic) の廃止でエラーになって ready まで止まる（t637）。{owner}/{repo} は gh が作業ツリーのリポジトリで埋める
  const endpoint = `repos/{owner}/{repo}/pulls/${pr}`;
  let current: string;
  try {
    const view = await runGh(ctx.repo.topLevel, ["api", endpoint], { timeoutMs: 60_000 });
    current = (JSON.parse(view.stdout) as { body?: string | null }).body ?? "";
  } catch (e) {
    throw failed("reading the body", e);
  }
  const next = withUnfixedLight(current, lines);
  if (next !== current) {
    // 本文は引数の配列で渡せない長さ・改行を含むので、一時ファイルの JSON から --input で渡す
    const dir = await mkdtemp(path.join(os.tmpdir(), "dg-pr-body-"));
    try {
      const file = path.join(dir, "body.json");
      await writeFile(file, JSON.stringify({ body: next }));
      await runGh(
        ctx.repo.topLevel,
        ["api", "--method", "PATCH", endpoint, "--input", file, "--silent"],
        { timeoutMs: 60_000 },
      );
    } catch (e) {
      throw failed("writing the body", e);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return lines.length;
}

export const prReady = defineCommand({
  name: "pr.ready",
  positionals: ["ticket"],
  group: "pr",
  summary:
    "Take a ticket's PR out of draft with gh pr ready, only when it meets the quality gate (dg gate <ticket> --for ready). The conditions follow the ticket's gate level (a ticket with no gate is high; see dg gate --help). If it does not, it returns GATE_FAILED with the unmet conditions and their reasons, and does not call gh. After the gate passes, it reads the PR's base branch and refuses with REJECTED, without calling gh pr ready, when the base is not the ticket's base (base of dg ticket show; config's git.base_branch for a ticket with none recorded) or cannot be read (the detail gives gh pr edit <pr> --base <base> to fix it). This is the right way for an agent to open a PR; gh pr ready run outside dg is rejected by the hook. Opening it outside the conditions of the level is a person's decision, and a person runs gh pr ready. Before opening, it adds to the PR body the light findings in the review list (shared on the data branch; see dg run review-result --help) that were not passed to the fix (including differences from the reference section) (the original body is kept; the count is in noted). A review result held with no Run that the gate counted as a review is first written as a closed review Run marked capture: none, as dg sync does (data.reviews_recorded); changes made outside dg stop it with OUTSIDE_CHANGES only when it writes such a record, and otherwise are a warning. It does not move the ticket (moving to review happens at the next sync); the only ticket data it writes is full_check, when the gate ran the scene's verification here (the command the Workflow's verify points the scene at, or config's actions.test; not a lighter check) and it passed (the seconds that run took; see dg ticket show --help), and if that cannot be written (changes made outside dg, for example) the call goes on and warnings say so. After the gate passes, the decide value of the Workflow's in_progress → review boundary judges the call (dg workflow show gives its value; see dg ticket move --help for the values): when it asks for a person's approval, an agent passes --approved-by (or --auto, in a flow that a person started with --auto, only when the value is ask_unless_auto), and a person passes a value of agent_only with --override; each is recorded as a comment on the PR. The boundary's requires are not judged here (reconcile moves the ticket). When config's review.mode is local, it is refused with REJECTED before anything is judged",
  input: z.object({ ticket: ticketRef, ...prPermissionFields }),
  // 持ち主のない保留を見直しの記録として書く（orphan-review.ts）。dg の外の変更は、書くときだけ withWrite のロックの中の検査で止め、
  // 書く保留がなければ読むだけのコマンドと同じく警告で済ませる（書く前は警告だけで PR を開けた）
  write: true,
  ownsOutsideCheck: true,
  needs: "store",
  async run(ctx, input) {
    rejectLocalMode(ctx, "ready");
    // gh を呼ぶ前に確かめる（進めた後に引数の誤りで止めない）
    rejectAgentOverride(ctx, input);
    autoOf(ctx, input);
    approverOf(ctx, input.approved_by, "taking the PR out of draft");
    const passed = await passGate(ctx, input.ticket, "ready");
    const { ticket, gate } = passed;
    const warnings = [...passed.warnings];
    const pr = prNumber(ticket.id, passed.pr);
    // 向き先がチケットの base でない PR を見直しへ出さない（判定は pr-base.ts。t1331）
    const base = judgePrBase(pr, await fetchPrBase(ctx.repo, pr), {
      ticket: ticket.id,
      base: baseOfTicket(ctx, ticket),
    });
    if (!base.ok) throw new OperationError("REJECTED", base.message, base.detail);
    const granted = requirePrPermission(ctx, input.ticket, "ready", input);
    // ゲートが数えた保留を、ほかの clone の gate も数えられるように Git に書く（RN-9。t700）。ゲートの後なので判定は変わらない
    // 保留がなければ書き込みを始めない（まとめ待ちの変更のコミットや fetch を起こさない）
    const running = (await readRunningRuns(ctx.repo)).runs.map((r) => r.data);
    let recorded: RecordedOrphanReviews = { written: [], linked: [] };
    // 全体の検査の秒数を書いていれば（passGate。TK-18）その書き込みを返し、保留も書いたら後の書き込みを返す
    // （返さない秒数の書き込みの警告は、最後に warnings に足す）
    let write: WriteOutcome | undefined = passed.recorded;
    if ((await orphanReviewRuns(ctx, ticket, running)).length === 0) {
      const check = await checkOutside(ctx.repo);
      if (check.kind === "found") warnings.push(outsideWarning(check.changes));
      // 読むだけのコマンドと同じく、rebase の途中も警告にする（runCommand と揃える。t753）
      if (check.kind === "rebasing") warnings.push(rebaseWarning(check.byDg));
    } else {
      // cas を付けないので、push を拒まれても mutate はやり直さない（自分のコミットを残して rebase し直す）。written は 1 回目に書いた Run
      const result = await withWrite(ctx, () => recordOrphanReviews(ctx, ticket, running), {
        message: (r) =>
          `Record held review results: ${ticket.id}: ${r.written.map((w) => w.id).join(", ")}`,
      });
      ({ value: recorded, write } = result);
      await linkOrphanRounds(ctx, ticket, recorded);
    }
    const noted = await noteUnfixedLight(ctx, ticket, pr);
    await runGh(ctx.repo.topLevel, ["pr", "ready", String(pr)], { timeoutMs: 60_000 });
    await noteGranted(ctx, pr, "ready", granted, [], warnings);
    const view: PrAdvanceView = {
      ticket: ticket.id,
      pr,
      action: "ready",
      gate,
      noted,
      reviews_recorded: recorded.written.map((w) => w.id),
    };
    warnings.push(...unreturnedRecordWarnings(passed.recorded, write));
    return ok(view, write, warnings);
  },
});

export const prMerge = defineCommand({
  name: "pr.merge",
  positionals: ["ticket"],
  group: "pr",
  summary:
    "Merge a ticket's PR with gh pr merge (squash by default, a merge commit for a promote ticket; see --method), only when it meets the quality gate (dg gate <ticket> --for merge). It pins the merge to the commit the gate judged (sha in the gate's output, passed as --match-head-commit), so a commit pushed after the judgment is not merged. At high and low, that commit must contain the current tip of base (the gate's base condition): when base has moved on, merge base into the work branch, push, and run it again, and the check runs on the new tip (a check that passed on this commit, at dg pr ready, is reused). Nothing is checked after the merge. The conditions follow the ticket's gate level (a ticket with no gate is high; see dg gate --help). If it does not, it returns GATE_FAILED with the unmet conditions and their reasons, and does not call gh. This is the right way for an agent to merge. After the gate passes, the decide value of the Workflow's review → done boundary judges the call (dg workflow show gives its value; see dg ticket move --help for the values; the boundary's requires are not judged here, because the merge makes the fact and reconcile moves the ticket): when it asks for a person's approval, an agent merges after a person approved the merge, with --approved-by, which records the approver as a comment on the PR after the merge (data.approved_by; if the comment cannot be written, the merge stands and warnings say so), and without --approved-by the call returns TRANSITION_REJECTED and does not call gh. An agent merges without asking only with --auto, in a flow that a person started with --auto, when the value is ask_unless_auto (data.approved_by is the agent, and the comment on the PR says it was merged without asking; --auto on any other value is rejected), or, with neither flag, when the value is anyone or agent_only (data.approved_by is null and nothing is recorded). A value of human_only rejects an agent, and a person passes a value of agent_only with --override (the reason is recorded in the comment). gh pr merge run outside dg is rejected by the hook. Merging outside the conditions of the level is a person's decision, fixed in Core (neither the config nor workflow.yaml changes it): it always needs --approved-by, from a person's call too, and --auto does not skip it (with --auto an unmet gate stays GATE_FAILED). Ask a person, and only when approved, pass --approved-by, which lets the merge go ahead with unmet verify, review, fix_rounds, and acceptance (data.overridden gives the ones overridden, and the comment on the PR records them with the approver). " +
    NEVER_OVERRIDDEN +
    ", so they stay GATE_FAILED even with --approved-by (the merge is always pinned to the judged commit). Without --approved-by nothing is overridden. When the other unmet conditions are all overridden, the check still runs, so that its result is a fact. When it also deletes the work branch, data.removed shows what was deleted (worktree, local_branch, remote_branch; null for what was not deleted or did not exist), so do not delete them again. After the merge, unless config's merge.update_base is false, it fetches the ticket's base branch and fast-forwards the local base branch to it: with git merge --ff-only in the worktree that has the base branch checked out, or only the ref when no worktree has it. data.base_updated gives { branch, from, to, worktree } when it advanced, and null when it did not (already up to date, no local base branch, merge.update_base is false, or it could not). When it cannot be fast-forwarded (the local base branch has unpushed commits, the worktree's uncommitted changes overlap, the base branch is in the middle of a rebase or a merge, or the fetch failed), nothing is changed, the merge still succeeds, and warnings give the reason and the command to do it by hand. It does not move the ticket (moving to done happens at the next sync, which also deletes what remains when merge.delete_branch is true); the only ticket data it writes is full_check, when the gate ran the scene's verification here (the command the Workflow's verify points the scene at, or config's actions.test; not a lighter check) and it passed (the seconds that run took; see dg ticket show --help). It is written after gh pr merge, or when the call stops without merging, never between the gate's judgment and the merge, and if it cannot be written (changes made outside dg, for example) the merge stands and warnings say so. When config's review.mode is local, it is refused with REJECTED before anything is judged: use dg merge",
  input: z.object({
    ticket: ticketRef,
    method: z
      .enum(PR_MERGE_METHODS)
      .optional()
      .describe(
        "Merge method. When omitted, merge for a promote ticket (its pull request goes in with a merge commit, so that to keeps the history of from and the next promote does not have to bring to into from), and otherwise config's merge.method (squash by default). When given, it is used as it is, for a promote ticket too",
      ),
    delete_branch: z
      .boolean()
      .optional()
      .describe(
        "Also delete the remote and local work branch (gh pr merge --delete-branch). When omitted, config's merge.delete_branch applies (not deleted by default). When deleting, after the quality gate (including its checks) passes and before gh is called, the worktree that has the branch checked out is removed (gh cannot delete the local branch while it remains). If the merge fails and the PR is not merged, the removed worktree is restored at the same path and worktree.setup is run again, and the error's detail gives what was done. If the PR is already merged (gh failed after the merge, e.g. the local branch could not be deleted), the call succeeds, the worktree is not restored, and the failure is in warnings. Do not remove the worktree first; call from outside it (the main worktree). This flag only adds deletion: when config is true there is no CLI flag to skip deletion for this one merge (to keep the branch, set config's merge.delete_branch to false). Nothing is deleted while the work branch is the base of a ticket that is not finished (work stacked on this ticket: dg ticket update --base), because GitHub closes a PR when the branch it targets is deleted: gh is called without --delete-branch, data.removed is all null, and warnings name those tickets. The next dg sync, once this ticket is done, moves them to this ticket's base and points their PRs there (dg sync --help), and then deletes the branch when config's merge.delete_branch is true; when it is false, delete it by hand after that sync with the commands in warnings. For a promote ticket (one with promote: { from, to }; dg ticket claim --help), the branch is the long-lived branch from, and it is deleted only when dg recorded that it created it (base_created of an Epic or an Iteration names it): otherwise gh is called without --delete-branch, no worktree is removed, data.removed is all null, and a warning says so; the same holds for dg sync and dg merge",
      ),
    approved_by: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The person who approved this merge: human (yourself, the user) or a user name. Pass it only when a person approved the merge of this PR; an agent's ID is rejected. With it, unmet verify, review, fix_rounds, and acceptance do not stop the merge. Leave it out for a merge made without asking (pass --auto instead)",
      ),
    override: prPermissionFields.override,
    auto: prPermissionFields.auto,
  }),
  // 全体の検査を回して通ったときだけ、その秒数をチケットに書く（TK-18。gh pr merge の後か、マージせずに止めるとき）。書けなくてもマージは
  // 止めないので、dg の外の変更は、読むだけのコマンドと同じく警告で済ませる（計測の値のためにマージを止めない。advance.ts の recordFullCheck）
  write: true,
  ownsOutsideCheck: true,
  needs: "store",
  async run(ctx, input) {
    rejectLocalMode(ctx, "merge");
    const warnings: string[] = [];
    const outside = await checkOutside(ctx.repo);
    if (outside.kind === "found") warnings.push(outsideWarning(outside.changes));
    if (outside.kind === "rebasing") warnings.push(rebaseWarning(outside.byDg));
    // gh を呼ぶ前に確かめる（マージした後に引数の誤りで止めない）
    rejectAgentOverride(ctx, input);
    autoOf(ctx, input);
    // 品質ゲートを越えさせるのは人の承認だけ（--auto の承認者はエージェントなので、ここには入れない）
    const approver = approverOf(ctx, input.approved_by, "the merge");
    // 全体の検査の秒数は、ゲートを通した後すぐには書かず、gh pr merge の後に書く（recordLater の理由は advance.ts の passGate）
    const passed = await passGate(ctx, input.ticket, "merge", approver, { recordLater: true });
    const { ticket, gate, sha, overridden } = passed;
    warnings.push(...passed.warnings);
    let write: WriteOutcome | undefined = passed.recorded;
    const recordPending = async (into: string[]) => {
      if (passed.pending) write = await recordFullCheck(ctx, ticket.id, passed.pending, into);
    };
    let merged: Awaited<ReturnType<typeof mergeWithGh>>;
    try {
      merged = await mergeWithGh();
    } catch (e) {
      // gh を呼ばずに止めた（TRANSITION_REJECTED など）・gh がマージしなかったときも、回して通った 1 回は残す：
      // 次の呼び出しは覚えた結果を使うので、ここで書かないと測った値を失う。止めた理由はそのまま返す（書けなくても変えない）
      await recordPending([]);
      throw e;
    }
    await recordPending(warnings);
    const { pr, granted, method, branch, before, removedDir, branchKept } = merged;
    // 承認者と強制の理由はマージできたときだけ残す（承認の要らない値でマージしたときは残さない）
    await noteGranted(ctx, pr, "merge", granted, overridden, warnings);
    // マージで進んだリモートの base（チケットの base）へ、ローカルの base を早送りする（config の merge.update_base）。進められなくてもマージは成功のまま
    const baseUpdated = await updateLocalBase(ctx, baseOfTicket(ctx, ticket), warnings);
    const view: PrAdvanceView = {
      ticket: ticket.id,
      pr,
      action: "merge",
      gate,
      overridden,
      method,
      approved_by: granted.approver,
      base_updated: baseUpdated,
      ...(branch && before
        ? {
            removed: removedByMerge(ctx, branch, removedDir, before, await branchTips(ctx, branch)),
          }
        : branchKept
          ? { removed: { worktree: null, local_branch: null, remote_branch: null } }
          : {}),
    };
    return ok(view, write, warnings);

    /** 承認を確かめて gh pr merge を呼ぶ（ゲートを通した後からマージまで。この間はチケットのデータを書かない） */
    async function mergeWithGh() {
      const pr = prNumber(ticket.id, passed.pr);
      const granted = requirePrPermission(ctx, input.ticket, "merge", input);
      // passGate が merge で先端を要求するので、ここで null になることはない（型を絞るための確認）
      if (sha === null) throw new Error(`The gate for ${ticket.id} judged no head commit`);
      // 省いた方法とブランチの扱いはリポジトリの config で決める（LLM が規約から読み取って選ばない。EX-6）
      // 渡された --method、統合チケットなら merge、merge.method の順に決める（model/merge-method.ts）
      const method = decideMergeMethod({
        fallback: ctx.config.merge.method,
        explicit: input.method,
        promote: ticket.promote !== undefined,
      });
      // 積み上げた作業がこの作業ブランチを base にしているうちは、消さずにマージする（ST-11）：gh が --delete-branch でリモートの
      // ブランチを消すと、そこを向いた後のチケットの PR を GitHub が閉じる。付け替えと、その後の片付けは、次の sync が行う
      // 統合チケット（TK-16）の元のブランチは、dg が作ったと記録したものだけ消す（決めるのは model/promote.ts）。消さないときは
      // gh に --delete-branch を渡さず、worktree も消さない：人が用意した長く続くブランチは、統合の後もほかの作業が使う
      const asked = input.delete_branch ?? ctx.config.merge.delete_branch;
      const deleteBranch = await deletesBranchAfterMerge(ctx, ticket, asked, warnings);
      // 消すように言われたのに残した（結果の removed をすべて null にする）
      const branchKept = asked && !deleteBranch;
      // 検査（actions.test）は作業ブランチの worktree で回すので、worktree は品質ゲートを通した後に消す（先に消すと検査を回せない）
      const branch = deleteBranch ? ticket.branch : undefined;
      // gh が消す前の先端。後の先端と比べて、消えたブランチを結果に出す（エージェントが消し直さないように。t849）
      const before = branch ? await branchTips(ctx, branch) : undefined;
      const removedDir = branch ? await removeBranchWorktree(ctx, branch, warnings) : null;
      // ゲートが判定した先端のコミットに固定する。判定の後に push されて先端が変わっていれば gh が拒むので、判定していないものはマージされない（t750）
      const args = ["pr", "merge", String(pr), `--${method}`, "--match-head-commit", sha];
      if (deleteBranch) args.push("--delete-branch");
      try {
        await runGh(ctx.repo.topLevel, args, { timeoutMs: 120_000 });
      } catch (e) {
        const message = errorLine(e);
        // gh はマージを済ませたあとでローカルのブランチの削除に失敗すると、非 0 で終わる。PR が MERGED ならマージは済んでいるので成功にし、
        // 失敗を warnings に出す。worktree は戻さず、準備のコマンドも回さない（作業は終わっている。t686）
        if (await isMerged(ctx, pr)) {
          warnings.push(
            deleteBranch
              ? `PR #${pr} is merged, but gh could not delete the work branch (${message}). Delete the branch by hand if it remains`
              : `PR #${pr} is merged, but gh reported an error (${message})`,
          );
        } else {
          // マージに失敗したら消した worktree を戻し、その扱いを detail に出す（ブランチとデータを残して作業を続けられるように）
          if (removedDir === null || !branch) throw e;
          const kept = await restoreBranchWorktree(ctx, branch, removedDir);
          throw new OperationError(
            "GIT_ERROR",
            `The merge of PR #${pr} failed (gh pr merge)`,
            `${message}\n${kept}`,
          );
        }
      }
      return { pr, granted, method, branch, before, removedDir, branchKept };
    }
  },
});

export const prCommands = [prReady, prMerge];
