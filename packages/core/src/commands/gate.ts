// 品質ゲート（EX-3、ADR-011）。the "Quality gate" section of `dg guide review` のうち、記録と Git・PR の事実で判定できるものをコードで判定する。
// 判定は保存せず、呼ぶたびに事実から求める。dg pr ready・dg pr merge が gh を呼ぶ前に呼ぶ（pr.ts。EX-6）
// このファイルは事実を集めて（collectGateFacts）検査を回す（judgeCheck）。決めるのは gate-judge.ts の読まない関数
// PR を使わない形（config の review.mode が local。model/review-mode.ts）では gh を呼ばず、作業ブランチの最新のコミットを PR の先端の代わりに読み、
// 衝突（mergeable）は手元のマージで判定する（git/squash.ts の readSquash）。dg ready と dg merge（commands/merge.ts）が同じ判定を使う

import { setTimeout as sleep } from "node:timers/promises";
import { NEVER_OVERRIDDEN, NEVER_OVERRIDDEN_LOCAL } from "./pr-approval.js";
import { z } from "zod";
import {
  baseContainment,
  fetchBaseOnce,
  fetchPrGateFacts,
  reviewTip,
  type BaseFetch,
} from "../git/facts.js";
import { readPromoteBaseIfBehind } from "../git/promotion.js";
import { readSquash } from "../git/squash.js";
import { withTipMerge } from "../git/tip-merge.js";
import { prUnused } from "../model/review-mode.js";
import { REVIEW_STEP, type Run } from "../model/run.js";
import { gateLevelOf, parseAcceptance, type Ticket } from "../model/ticket.js";
import { readRunningRuns } from "../run/record.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { repoOfTicket } from "./ticket-base.js";
import { VERIFY_OLD_VERSIONS_NOTE } from "../model/config.js";
import { VERIFY_SCENES, type SceneResolution } from "../model/verify.js";
import { judgeCheck, latestCommit, sceneVerifyOf, type FullCheckRecord } from "./gate-check.js";
import {
  FIX_ROUNDS_LIMIT,
  GATE_ONLY_VALUES,
  GATE_STAGES,
  VERIFY_CONDITION,
  MERGEABLE_REREAD_DELAYS_MS,
  concludeGate,
  gateReads,
  judgeBeforeCheck,
  mergeableRereadDelay,
  rereadsBase,
  type BaseFact,
  type GateConditionId,
  type GateFacts,
  type GateStage,
  type GateView,
  type LocalMergeFact,
  type PrFact,
  type ReviewFacts,
} from "./gate-judge.js";
import { unlinkedReviewWarning } from "./hook-sessions.js";
import { ticketRef } from "./helpers.js";
import { orphanReviewRuns } from "./orphan-review.js";

/** 見直しの Run（閉じたものと、extra の実行中のものと持ち主のない保留）を開始の順に */
function reviewRuns(ctx: CommandContext, ticket: Ticket, extra: readonly Run[]): Run[] {
  return [...[...ctx.store.runs.values()].map((d) => d.data), ...extra]
    .filter((r) => r.ticket === ticket.id && r.step === REVIEW_STEP)
    .sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id));
}

/**
 * PR の事実を gh で読む。チケットに PR の番号も作業ブランチもなければ gh を呼ばない。
 * PR を使わない形（prUnused）でも gh を呼ばず、作業ブランチがあれば not_used を返す
 * （判定は PR の代わりに作業ブランチの最新のコミットを見る）。作業ブランチがなければ判定する先端がないので no_selector のまま
 */
async function readPrFact(ctx: CommandContext, ticket: Ticket): Promise<PrFact> {
  if (prUnused(ctx.repo)) return ticket.branch ? { kind: "not_used" } : { kind: "no_selector" };
  const selector = ticket.pr !== undefined ? String(ticket.pr) : ticket.branch;
  if (!selector) return { kind: "no_selector" };
  const facts = await fetchPrGateFacts(ctx.repo, selector);
  if ("reason" in facts) return { kind: "unreadable", reason: facts.reason };
  if ("missing" in facts) return { kind: "missing", selector };
  return { kind: "read", pr: facts.pr };
}

/** mergeable が UNKNOWN の間に読み直す前に待つ時間（ミリ秒）。テストが短くする */
export const mergeableTiming: { delaysMs: readonly number[] } = {
  delaysMs: MERGEABLE_REREAD_DELAYS_MS,
};

/**
 * PR の事実を読み、mergeable が UNKNOWN の間は待って読み直す（t1192）。待つか・どれだけ待つかは gate-judge.ts の
 * mergeableRereadDelay が決め、ここは読んで待つだけ。待った時間の合計を waitedMs に返す
 */
async function readSettledPrFact(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
): Promise<{ pr: PrFact; waitedMs: number }> {
  let pr = await readPrFact(ctx, ticket);
  let waitedMs = 0;
  for (let rereads = 0; ; rereads++) {
    const delay = mergeableRereadDelay(stage, pr, rereads, mergeableTiming.delaysMs);
    if (delay === null) return { pr, waitedMs };
    await sleep(delay);
    waitedMs += delay;
    pr = await readPrFact(ctx, ticket);
  }
}

/**
 * 見直しの事実（見直しの Run とリモートの先端）を読む。見直しの Run と push の時刻（fetch を含む）はここでだけ読む。
 * コードのリモートがなければ、リモートの先端の代わりにローカルの先端を読む（reviewTip。t1239）。
 * fetchBase は base の取り込み（base の今の先端を読む readBaseFact と 1 回にまとめる）
 */
async function readReviewFacts(
  ctx: CommandContext,
  ticket: Ticket,
  warnings: string[],
  fetchBase: BaseFetch,
): Promise<ReviewFacts> {
  const running = (await readRunningRuns(ctx.repo)).runs.map((r) => r.data);
  const tip = ticket.branch
    ? await reviewTip(ctx.repo, ticket.branch, { fetch: true }).catch(() => undefined)
    : undefined;
  // フックが記録しなかった見直し（持ち主のない保留）も数える（dg next と同じ関数。orphan-review.ts）。コミットの時刻を読むので fetch の後
  const runs = reviewRuns(ctx, ticket, [
    ...running,
    ...(await orphanReviewRuns(ctx, ticket, running)),
  ]);
  const unlinked = unlinkedReviewWarning(ctx.env ?? process.env, ticket.id, runs, ticket.branch_at);
  if (unlinked) warnings.push(unlinked);
  // 先端が base を取り込んだだけのマージコミットかを決める事実を足す（dg next と同じ関数。tip-merge.ts）
  return {
    tip: tip
      ? await withTipMerge(repoOfTicket(ctx, ticket), tip, runs, { fetch: fetchBase })
      : null,
    runs,
    ...(ctx.repo.codeRemote ? {} : { local: true }),
  };
}

/**
 * チケットの base の今の先端（fetch して読む）を、作業ブランチの最新のコミットが含むか。fetchBase を渡せば、同じ判定の中で
 * もう取り込んでいればそれを使う（fetchBaseOnce）。渡さなければ取り込み直す（検査の後の読み直し。t1152）
 */
async function readBaseFact(
  ctx: CommandContext,
  ticket: Pick<Ticket, "base" | "promote">,
  latest: string,
  fetchBase?: BaseFetch,
): Promise<BaseFact> {
  const read = await baseContainment(repoOfTicket(ctx, ticket), latest, fetchBase);
  return "reason" in read
    ? { kind: "unreadable", reason: read.reason }
    : withPromoteBase(ctx, ticket, latest, { kind: "read", ...read });
}

/**
 * 統合チケットの作業ブランチ（from）の最新のコミットが base（to）の今の先端を含まないときに、to の側の事実を足す
 * （git/promotion.ts の readPromoteBaseIfBehind。満たすかは gate-judge.ts の promoteBaseMet）。普通のチケットと、含むときは読まない。
 * mergedTree は、同じマージの結果をもう読んでいるとき（PR を使わない形の mergeable）に渡す
 */
async function withPromoteBase(
  ctx: CommandContext,
  ticket: Pick<Ticket, "base" | "promote">,
  latest: string,
  base: Extract<BaseFact, { kind: "read" }>,
  mergedTree?: string | null,
): Promise<BaseFact> {
  const promote = await readPromoteBaseIfBehind(
    repoOfTicket(ctx, ticket),
    ticket,
    latest,
    base,
    mergedTree,
  );
  return promote === undefined ? base : { ...base, promote };
}

/** 場面に割り当てた検証の呼び名。何も割り当てていなければ null（Workflow が config にない名前を指す場面は、指した名前） */
function verifyLabelOf(resolution: SceneResolution): string | null {
  if (resolution.kind === "unassigned") return null;
  return resolution.kind === "assigned" ? resolution.verify.label : resolution.label;
}

/**
 * 品質ゲートの判定に使う事実を集める。段と for が判定しない条件の材料（見直しの Run・push の時刻とそのための fetch・
 * 受け入れ条件・作業ブランチの最新のコミット・base の今の先端とそのための fetch）は読まず、空の値で渡す（どれを読むかは gate-judge.ts の gateReads）。
 * gh・Git が読めなかったことも値で持つ（判定が満たさないとする）。
 * warnings には、フックが結ばなかった見直しを数えたときの警告を足す（t702。dg gate だけが渡す）
 */
async function collectGateFacts(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
  warnings: string[] = [],
): Promise<GateFacts> {
  const level = gateLevelOf(ticket);
  const reads = gateReads(level, stage, prUnused(ctx.repo));
  // 判定はチケットの base で行う（TK-15）。base の取り込みは、先端のマージコミットを読むときと base の今の先端を読むときで 1 回にまとめる
  const baseRepo = repoOfTicket(ctx, ticket);
  const fetchBase = fetchBaseOnce(baseRepo);
  // PR は最初に読む（mergeable が UNKNOWN の間に待つので、待った後の事実をほかの読みより前に揃える）
  const { pr, waitedMs } = await readSettledPrFact(ctx, ticket, stage);
  const acceptance = reads.acceptance
    ? (parseAcceptance(ctx.store.tickets.get(ticket.id)?.body ?? "") ?? [])
    : [];
  const review = reads.review
    ? await readReviewFacts(ctx, ticket, warnings, fetchBase)
    : { tip: null, runs: [] };
  // 作業ブランチの最新のコミットは、見直しの事実の fetch の後に読む（追跡 ref が進んだ後）。PR を読めなければ比べないので読まない。
  // PR を使わない形（not_used）は、PR の代わりにこのコミットを判定した先端にするので、PR なしで読む。
  // その形のマージの前に見直しを読まない段（low・free）は、ここで作業ブランチを取り込む：PR の先端と比べる head の条件がないので、
  // 古い追跡 ref のままだと、ほかの clone が push した後の古いコミットを先端として dg merge が squash してしまう
  if (reads.localMerge && !reads.review && ticket.branch)
    await reviewTip(ctx.repo, ticket.branch, { fetch: true }).catch(() => undefined);
  const latest =
    reads.latest && (pr.kind === "read" || pr.kind === "not_used") && ticket.branch
      ? ((await latestCommit(ctx, ticket.branch)) ?? null)
      : null;
  // PR を使わない形のマージの前は、最新のコミットを base の今の先端に手元でマージできるかを読む（mergeable。dg merge が同じ
  // 読み方で squash のコミットを作る）。base の今の先端を含むか（base の条件）も同じ読み取りから採り、base を 2 回読まない
  const squash =
    reads.localMerge && latest !== null ? await readSquash(baseRepo, latest, fetchBase) : null;
  // base の今の先端は、比べる相手の最新のコミットを読めたときだけ読む（base の fetch はここで必ず行う。見直しの事実がもう取り込んでいれば、それを使う）
  const base =
    reads.base && latest !== null
      ? squash === null
        ? await readBaseFact(ctx, ticket, latest, fetchBase)
        : squash.kind === "read"
          ? await withPromoteBase(
              ctx,
              ticket,
              latest,
              { kind: "read", sha: squash.base, contained: squash.contained },
              squash.tree,
            )
          : squash
      : null;
  const localMerge: LocalMergeFact | null =
    squash === null
      ? null
      : squash.kind === "read"
        ? { kind: "read", base: squash.base, clean: squash.tree !== null }
        : squash;
  return {
    ticket: ticket.id,
    level,
    for: stage,
    recordedPr: ticket.pr ?? null,
    branchAt: ticket.branch_at,
    pr,
    mergeableWaitedMs: waitedMs,
    acceptance,
    review,
    latest,
    base,
    localMerge,
    verifyLabel: verifyLabelOf(sceneVerifyOf(ctx, stage)),
  };
}

/**
 * チケットの品質ゲートを判定する：事実を集め（collectGateFacts）、検査のほかの条件を決め（judgeBeforeCheck）、
 * 検査を判定すると決まったときだけ回して（judgeCheck。時間がかかるので最後）、結論を出す（concludeGate）。
 * 判定する条件・読めない事実の扱い・waived（人の承認で越える条件。dg pr merge --approved-by だけが渡す）は gate-judge.ts。
 * 検査を回したときは、その間に base が進んでいないかを読み直してから結論を出す（rereadsBase。t1152）：検査の前に読んだ事実のまま
 * 通すと、検査の間に base に入った変更との組み合わせを誰も検査しないままマージしてしまう。
 * 読み直してから gh がマージするまでの短い間に base が進むことは閉じられない（gh に base の先端を固定する引数がない）。
 * fullCheck は、全体の検査を実際に回して通ったときの記録（TK-18）。検査の後に base で落ちても、回して通った事実なので返す。
 * チケットに書くのは ready・merge の入口（advance.ts の passGate）で、dg gate は読むだけなので書かない
 */
export async function judgeGateWithCheck(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
  warnings: string[] = [],
  waived: ReadonlySet<GateConditionId> = new Set(),
): Promise<{ view: GateView; fullCheck?: FullCheckRecord }> {
  const facts = await collectGateFacts(ctx, ticket, stage, warnings);
  const draft = judgeBeforeCheck(facts, waived);
  if (draft.check !== "judge") return { view: concludeGate(draft) };
  // 検証の場面は判定の場面と同じ（ready か merge）
  const check = await judgeCheck(ctx, ticket, stage);
  const latest = facts.latest;
  const view =
    latest !== null && rereadsBase(draft, check)
      ? concludeGate(draft, check, { latest, base: await readBaseFact(ctx, ticket, latest) })
      : concludeGate(draft, check);
  return check.fullCheck ? { view, fullCheck: check.fullCheck } : { view };
}

// 要件 EX-3（品質ゲートの判定）・TK-9（段ごとに判定する条件）
export const gate = defineCommand({
  name: "gate",
  positionals: ["ticket"],
  group: "gate",
  summary:
    "Judge the quality gate from records and the Git and PR facts, and return the result of each condition (conditions) and the reasons for any unmet one. The conditions are " +
    "pr (the PR is open; with --for merge, not a draft) · acceptance (with --for merge, every acceptance criterion is checked) · " +
    "review (the latest review of the work branch's remote tip has closed with success, and the run review-result result passed. A review counts for the tip when the SHA it recorded (the local tip of the work branch when the review Run was opened, or when a held result was written) is the remote tip's SHA. It also counts when the remote tip only brought base into the reviewed SHA, once or several times in a row: from the tip back to that SHA there are only merge commits, each with two parents, one a commit of base and the other the previous commit of the work branch, and the tip's tree is the result of merging the base commit that the tip brought in into the reviewed SHA automatically (dg makes that result once, however many merges there are: with git merge-tree --write-tree on git 2.38 or later, and in a temporary worktree that it removes on older git). A merge whose conflicts were resolved by hand or that carries other changes (anywhere in that row), a commit added after a merge, and a rebase do not count, so review again; neither does a row of merges whose tree differs from that one automatic merge. A review with no recorded SHA (an earlier version's Run) counts when it started after the time of the remote tip's commit. When the code has no remote, the local tip of the work branch takes the place of the remote tip, and nothing is fetched for it) · " +
    "(a review result held with no review Run, while the ticket has no open review Run and no running sub-agent, counts as a review closed when the result was written; when several are held after the same push, only the latest counts) · " +
    `fix_rounds (reviews that raised heavy findings on this branch are at most ${FIX_ROUNDS_LIMIT} times) · mergeable (with --for merge, gh's mergeable is MERGEABLE. While gh returns UNKNOWN for an open PR that is not a draft (GitHub is still computing it, as just after a push), dg waits and reads the PR again, up to ${MERGEABLE_REREAD_DELAYS_MS.length} times over ${MERGEABLE_REREAD_DELAYS_MS.reduce((a, b) => a + b, 0) / 1000} s in all, and judges the value it settles on; if it is still UNKNOWN after that, mergeable is unmet, and detail says how long dg waited) · ` +
    "head (with --for merge at high and low, the PR's head commit (sha in the output, which dg pr merge pins with --match-head-commit) is the latest commit of the work branch, the commit that review and check judge) · " +
    "base (with --for merge at high and low, the latest commit of the work branch contains the current tip of base, which dg fetches before it compares; base here and in the other conditions is the ticket's base branch, base of dg ticket show, or config's git.base_branch for a ticket with none recorded, and again after a check that it ran (not reused), since base can move while the check runs, so that the check has seen what the merge puts on base. When it is unmet, merge base into the work branch, push, and judge again: the check runs on the new tip, and a merge commit that only brings base in keeps the review. Merge base in before dg pr ready, and dg pr merge reuses the check of that tip unless base has moved since. Nothing is checked after the merge) · " +
    "verify (the verification assigned to the scene passes when run in a worktree with no uncommitted changes, checked out at the latest commit of the work branch (remote tip). The scenes are " +
    `${VERIFY_SCENES.join(", ")}: --only verify judges pre_review, --for ready judges ready, and --for merge judges merge. ` +
    "A scene that the Workflow's verify (workflow.yaml; dg workflow show) points at a name runs the command that config's verify holds under that name (an argument array, run without a shell; dg config set verify.<name>), and only that: no lighter check takes its place. The Workflow holds names only, never a command. " +
    "A scene that the Workflow's verify does not write follows config's actions.*, also when other scenes are written there, and when both are written the Workflow's verify decides its scene: actions.test runs, except that when the last commit whose actions.test passed is an ancestor of the latest commit, no merge commit came after it, actions.test is unchanged, and every file changed since then falls under actions.light_paths, the lighter check actions.light_test runs instead (with no such record yet, the diff against base decides the same way). detail gives which one ran and why. " +
    "When nothing is assigned to the scene (the Workflow writes no name for it and actions.test is empty), it passes without judging and detail says so; a name in config's verify that no scene points at runs nowhere. When the Workflow points a scene at a name that config's verify does not have, verify is unmet and detail gives the place (dg workflow validate shows the same error, and dg workflow set refuses such a definition). " +
    "When it fails, detail gives the exit code and the tail of the output. A passing result is remembered per commit and per command in deguboard-local and is not rerun for the same commit, so scenes that point at the same command share one run of a commit (ready, then merge) and scenes with different commands never do (it still counts after the worktree is removed, e.g. after a merge. A failing result is not remembered; the next check reruns it). It takes time, so it runs only when all the other conditions are met; not_run: true marks a check skipped because they were not met. The condition was named check before: --only check still works as another name of --only verify, and a record written then keeps the old name (overridden in a ticket's merged)). " +
    `${VERIFY_OLD_VERSIONS_NOTE}. ` +
    "A condition that gh or Git cannot read is treated as unmet. " +
    "Which conditions are judged depends on the ticket's gate level (gate in the output; a ticket with no gate is high). " +
    "high judges all of them (--for merge: pr · acceptance · review · fix_rounds · mergeable · head · base · verify; --for ready: pr · review · fix_rounds · verify). " +
    "low leaves out review and fix_rounds (merge: pr · acceptance · mergeable · head · base · verify; ready: pr · verify). " +
    "free judges only pr and, with --for merge, mergeable (merge: pr · mergeable; ready: pr). At free, dg pr merge still pins the PR's head (sha), so a commit pushed after the judgment is not merged. Conditions that are not judged do not appear in conditions, and their inputs (review Runs, the push time and its fetch, the tip of base and its fetch, the check) are not read. " +
    "When config's review.mode is local, no pull request is used and gh is not called: pr and head are not judged and do not appear in conditions (a ticket with no work branch still fails pr), and with --for merge mergeable is judged on this machine instead, at every level: the latest commit of the work branch merges into the current tip of base (which dg fetches) with no conflict, the same merge that dg merge squashes (nothing is waited for). pr in the output is the recorded number or null, and sha is the latest commit of the work branch (the remote tip, which dg fetches, or the local tip when the code has no remote; null with --for ready, which does not read it), the commit that base and check judge in place of a pull request's head and that dg merge squashes into base. " +
    "Set the level with dg ticket create/import/update --gate; only a person can lower it (dg ticket update --gate from an agent is rejected when it lowers the level; fixed in Core). " +
    "--only verify judges only verify, with the verification of the pre_review scene, on the HEAD of the work branch's worktree (a commit not pushed yet is fine; uncommitted changes refuse it), whatever the level. Run it before the push (before the review and after a fix). When the Workflow's verify does not write pre_review, it chooses by actions.* as above, except that where actions.test would run it runs config's actions.pre_review_test instead when that is set (and differs from actions.test, and actions.test has not already passed on this commit). With --only, --for is not judged (the view only echoes it). The result is remembered per commit and command, so dg pr ready and dg pr merge (dg ready and dg merge when review.mode is local) after the push reuse it for the same commit when it is the command they run; a passing actions.pre_review_test does not count as actions.test, so they run actions.test. " +
    "A promote ticket has no worktree of its branch (dg ticket claim creates none), so its check, here and with --only verify, runs in a temporary worktree: dg checks out the latest commit of the ticket's branch (promote.from; with --only check, the remote tip that dg fetches, or the local tip when the branch is not on the remote) detached under config's worktree.root, runs config's worktree.setup and then the check there, and removes the worktree afterwards, also when the check fails. The result is remembered per commit in the same way, and detail says that it ran there. " +
    "A promote ticket also meets base when its branch (promote.from) does not contain the current tip of base (promote.to) but base has nothing of its own: base has no commit that the branch lacks other than merge commits (git rev-list --no-merges <from>..<to> is empty), and merging the branch into base gives the tree of the branch's latest commit, so the check of that commit has seen what the merge puts on base. This is the state after an earlier promote was merged with a merge commit, so the next promote needs no pull request that brings base into the branch. A merge commit on base that carries changes of its own (a conflict resolved by hand, an added change, another branch's merge) changes that tree and does not count. When base has commits of its own (a hotfix, or an earlier promote that was squashed), base is unmet as for any ticket, and it is brought into the branch through a pull request (dg next gives the steps), not by merging into the branch directly; detail says which case it is. " +
    "dg pr ready and dg pr merge make the same judgment before they call gh, and when review.mode is local so do dg ready, before it moves the ticket to review, and dg merge, before it squashes the work branch into base. Proceeding outside the conditions of the level is left to a person: for a merge, a person approves it and dg pr merge --approved-by overrides unmet verify, review, fix_rounds, and acceptance (fixed in Core; " +
    NEVER_OVERRIDDEN +
    "; dg pr merge --help. When review.mode is local it is dg merge --approved-by, and " +
    NEVER_OVERRIDDEN_LOCAL +
    "; dg merge --help); for ready, a person runs gh (or dg ticket move when review.mode is local). dg gate does not write ticket data (it only records the results of passed checks in deguboard-local), so a run that dg gate itself makes is not recorded as the ticket's full_check (the seconds of the last passing run; dg ticket show --help): dg pr ready, dg pr merge, dg ready, and dg merge record it when they run their scene's verification (not a lighter check) and it passes",
  input: z.object({
    ticket: ticketRef,
    for: z
      .enum(GATE_STAGES)
      .optional()
      .describe(
        "ready is before opening the PR (gh pr ready), merge is before merging (gh pr merge). Defaults to merge when omitted",
      ),
    only: z
      .enum(GATE_ONLY_VALUES)
      .optional()
      .describe(
        "verify: run only the verify condition, with the verification of the scene before the review, on the work branch's worktree HEAD (before the push). See the summary. With it, for is not judged: the view only echoes it, and no merge conditions are judged. check is the earlier name of verify and does the same (the condition in the output is verify)",
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const ticket = ctx.store.require("ticket", input.ticket).data;
    if (input.only !== undefined) {
      const check = await judgeCheck(ctx, ticket, "pre_review");
      // --only verify（別名 check）は検証の条件だけを返す（段に関係なく判定する）
      const view: GateView = {
        ticket: ticket.id,
        for: input.for ?? "merge",
        gate: gateLevelOf(ticket),
        pr: ticket.pr ?? null,
        sha: null,
        passed: check.ok,
        conditions: [{ id: VERIFY_CONDITION, ok: check.ok, detail: check.detail }],
      };
      return ok(view);
    }
    const warnings: string[] = [];
    // dg gate は読むだけなので、全体の検査の記録（fullCheck）は返さない（書くのは advance.ts の passGate）
    const { view } = await judgeGateWithCheck(ctx, ticket, input.for ?? "merge", warnings);
    return ok(view, undefined, warnings);
  },
});

export const gateCommands = [gate];
