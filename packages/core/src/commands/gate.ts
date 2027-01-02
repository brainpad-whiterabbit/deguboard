// 品質ゲート（EX-3、ADR-011）。the "Quality gate" section of `dg guide review` のうち、記録と Git・PR の事実で判定できるものをコードで判定する。
// 判定は保存せず、呼ぶたびに事実から求める。dg pr ready・dg pr merge が gh を呼ぶ前に呼ぶ（pr.ts。EX-6）
// このファイルは事実を集めて（collectGateFacts）場面の検証を回す（gate-check.ts の judgeVerify）。決めるのは gate-judge.ts の読まない関数。
// 場面は model/verify.ts の VERIFY_SCENES：ready と merge は検証にほかの条件を足し、ほかの場面は検証だけを判定する
// （push・review・release はチケットの作業ブランチ、audit・publish は Iteration の base の先端）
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
import { isIterationScene, resolveScene, VERIFY_SCENES } from "../model/verify.js";
import { readRunningRuns } from "../run/record.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { repoOfTicket } from "./ticket-base.js";
import { judgeIterationVerify, judgeVerify, latestCommit, type VerifyRun } from "./gate-check.js";
import {
  FIX_ROUNDS_LIMIT,
  MERGEABLE_REREAD_DELAYS_MS,
  concludeGate,
  gateReads,
  judgeBeforeCheck,
  mergeableRereadDelay,
  rereadsBase,
  verifyCondition,
  type BaseFact,
  type GateConditionId,
  type GateFacts,
  type GateStage,
  type GateView,
  type IterationGateView,
  type LocalMergeFact,
  type PrFact,
  type ReviewFacts,
  type StageGateView,
} from "./gate-judge.js";
import { unlinkedReviewWarning } from "./hook-sessions.js";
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

/**
 * 品質ゲートの判定に使う事実を集める。段と場面が判定しない条件の材料（見直しの Run・push の時刻とそのための fetch・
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
    scene: stage,
    recordedPr: ticket.pr ?? null,
    branchAt: ticket.branch_at,
    pr,
    mergeableWaitedMs: waitedMs,
    acceptance,
    review,
    latest,
    base,
    localMerge,
    verifyRuns: resolveScene(ctx.store.verifySettings(), stage).kind === "assigned",
  };
}

/**
 * チケットの品質ゲートを、ready か merge の場面で判定する：事実を集め（collectGateFacts）、検証のほかの条件を決め
 * （judgeBeforeCheck）、場面の検証を判定すると決まったときだけ回して（judgeVerify。時間がかかるので最後）、結論を出す（concludeGate）。
 * 判定する条件・読めない事実の扱い・waived（人の承認で越える条件。dg pr merge --approved-by だけが渡す）は gate-judge.ts。
 * 検証を回したときは、その間に base が進んでいないかを読み直してから結論を出す（rereadsBase。t1152）：検証の前に読んだ事実のまま
 * 通すと、検証の間に base に入った変更との組み合わせを誰も検証しないままマージしてしまう。
 * 読み直してから gh がマージするまでの短い間に base が進むことは閉じられない（gh に base の先端を固定する引数がない）。
 * verifyRuns は、この判定で実際に回して通った検証（TK-18）。検証の後に base で落ちても、回して通った事実なので返す。
 * チケットに書くのは ready・merge の入口（advance.ts の passGate）で、dg gate は読むだけなので書かない
 */
export async function judgeGateWithVerify(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
  warnings: string[] = [],
  waived: ReadonlySet<GateConditionId> = new Set(),
): Promise<{ view: StageGateView; verifyRuns: VerifyRun[] }> {
  const facts = await collectGateFacts(ctx, ticket, stage, warnings);
  const draft = judgeBeforeCheck(facts, waived);
  if (draft.verify !== "judge") return { view: concludeGate(draft), verifyRuns: [] };
  const check = await judgeVerify(ctx, ticket, stage);
  const latest = facts.latest;
  const view =
    latest !== null && rereadsBase(draft, check)
      ? concludeGate(draft, check, { latest, base: await readBaseFact(ctx, ticket, latest) })
      : concludeGate(draft, check);
  return { view, verifyRuns: check.passedRuns };
}

// 要件 EX-3（品質ゲートの判定）・TK-9（段ごとに判定する条件）
export const gate = defineCommand({
  name: "gate",
  positionals: ["scene", "target"],
  group: "gate",
  summary:
    "Judge the quality gate at a scene (dg gate <scene> <target>) from records and the Git and PR facts, and return the result of each condition (conditions) and the reasons for any unmet one. " +
    "The scenes of a ticket are push (before a push), review (before the reviewer is launched), ready (before the PR is opened), merge (before the merge), and release (the tip of a release PR, before the release checkpoint). The scenes of an Iteration are audit (the tip of base before the audit) and publish (the tip of base after the release PR is merged, before publishing). push, review, release, audit, and publish judge only verify, whatever the ticket's gate level, and do not look at the review's result or any other condition; ready and merge judge the conditions below, which include verify. It only judges: it changes neither the PR nor the ticket. The conditions are " +
    "pr (the PR is open; at merge, not a draft) · acceptance (at merge, every acceptance criterion is checked) · " +
    "review (the latest review of the work branch's remote tip has closed with success, and the run review-result result passed. A review counts for the tip when the SHA it recorded (the local tip of the work branch when the review Run was opened, or when a held result was written) is the remote tip's SHA. It also counts when the remote tip only brought base into the reviewed SHA, once or several times in a row: from the tip back to that SHA there are only merge commits, each with two parents, one a commit of base and the other the previous commit of the work branch, and the tip's tree is the result of merging the base commit that the tip brought in into the reviewed SHA automatically (dg makes that result once, however many merges there are: with git merge-tree --write-tree on git 2.38 or later, and in a temporary worktree that it removes on older git). A merge whose conflicts were resolved by hand or that carries other changes (anywhere in that row), a commit added after a merge, and a rebase do not count, so review again; neither does a row of merges whose tree differs from that one automatic merge. A review with no recorded SHA (an earlier version's Run) counts when it started after the time of the remote tip's commit. When the code has no remote, the local tip of the work branch takes the place of the remote tip, and nothing is fetched for it) · " +
    "(a review result held with no review Run, while the ticket has no open review Run and no running sub-agent, counts as a review closed when the result was written; when several are held after the same push, only the latest counts) · " +
    `fix_rounds (reviews that raised heavy findings on this branch are at most ${FIX_ROUNDS_LIMIT} times) · mergeable (at merge, gh's mergeable is MERGEABLE. While gh returns UNKNOWN for an open PR that is not a draft (GitHub is still computing it, as just after a push), dg waits and reads the PR again, up to ${MERGEABLE_REREAD_DELAYS_MS.length} times over ${MERGEABLE_REREAD_DELAYS_MS.reduce((a, b) => a + b, 0) / 1000} s in all, and judges the value it settles on; if it is still UNKNOWN after that, mergeable is unmet, and detail says how long dg waited) · ` +
    "head (at merge at high and low, the PR's head commit (sha in the output, which dg pr merge pins with --match-head-commit) is the latest commit of the work branch, the commit that review and verify judge) · " +
    "base (at merge at high and low, the latest commit of the work branch contains the current tip of base, which dg fetches before it compares; base here and in the other conditions is the ticket's base branch, base of dg ticket show, or config's git.base_branch for a ticket with none recorded, and again after a verification that it ran (not reused), since base can move while the verification runs, so that the verification has seen what the merge puts on base. When it is unmet, merge base into the work branch, push, and judge again: the verification runs on the new tip, and a merge commit that only brings base in keeps the review. Merge base in before dg pr ready, and dg pr merge reuses the result of that tip, when it runs the same command, unless base has moved since. Nothing is verified after the merge) · " +
    "verify (the verification assigned to the scene passes. The Workflow's verify (workflow.yaml; dg workflow show --help) assigns one or more names to a scene, and config's verify (config.yaml) gives each name its command; dg runs only the commands of the names assigned to the scene it judges, in the order written, without a shell, and stops at the first one that fails. A scene with nothing assigned runs nothing and passes: detail says that nothing was run, and the condition has unassigned: true. When the Workflow names a verification that config's verify does not have, or when config.yaml or workflow.yaml cannot be read, nothing is run and verify is unmet, with the place and the reason in detail (a file that cannot be read is not taken as nothing assigned). At push it runs on the HEAD of the work branch's worktree (a commit not pushed yet is fine; uncommitted changes refuse it). At review, ready, and merge it runs in that worktree, with no uncommitted changes, checked out at the latest commit of the work branch (the remote tip; dg fetches the work branch first). detail names the scene and the commit, and for each name its command and whether it ran or a remembered result was used; when one fails, detail gives its exit code and the tail of its output. A passing result is remembered per commit and per command in deguboard-local (on this machine only), with the scene and the name it ran under, and the same command is not rerun for the same commit at any scene of the same ticket: review reuses what push ran, and merge what ready ran, when they are assigned the same command (it still counts after the worktree is removed, e.g. after a merge). How a result is reused is set per name in config (verify.<name>.reuse; dg config set --help). commit (the value when it is not written) reuses it only for the same commit, never for another one, even one with the same tree, because a command that chooses its tests from the diff against base runs something else there. tree reuses it for any commit with the same tree, at any scene and for any ticket or Iteration (a squash merge leaves on base the tree of the PR's tip, so what passed on the release PR is not rerun on base after the merge); do not choose it for a command that chooses what it runs from the diff against base. never reruns it at every dg gate (for a check whose result changes while the code stays the same, such as a scan of known vulnerabilities); its last passing result is still remembered for the commit, only so that a checkpoint can see it, and dg takes that result away before it starts the command again and when that run fails, so a checkpoint sees only the run that finished last. Results are written one at a time, each as a change to what the file holds at that moment, so two dg gate calls on the same target neither lose each other's results nor bring back one that was taken away. A failing result is not remembered; the next judgment reruns it. At ready and merge the verification takes time, so it runs only when all the other conditions are met; not_run: true marks one skipped because they were not met). " +
    "release (dg gate release <ticket>) runs on the pushed tip of the ticket's work branch, which dg fetches first. When that fetch fails (the remote cannot be reached), nothing is run and verify is unmet, because a tracking ref left on this machine may be older than the tip; a branch that is not on the remote is unmet too, except the branch of a promote ticket, whose local tip is verified. For a done ticket (its PR is already merged) it runs on the current tip of the ticket's base instead, fetched in the same way, in a temporary worktree as for audit and publish, so a release PR that was merged before the release checkpoint can still be verified. It is meant for the release PR's ticket, and it also judges any other ticket, such as a PR that repairs a broken base. audit and publish (dg gate audit <Iteration>, dg gate publish <Iteration>) run on the current tip of base, which dg fetches first: in a temporary worktree that dg checks out detached at that commit under config's worktree.root, after config's worktree.setup, and that dg removes afterwards, also when it fails. base is config's git.base_branch, or the Iteration's own base when a person prepared one; audit also looks at a base that dg created for the Iteration while it still has commits that git.base_branch lacks. For these two scenes the output has iteration, base (the branch), and sha (its tip) in place of ticket, gate, and pr. The checkpoints of the flow run nothing and look at these results: dg checkpoint audit (with and without --enter) is refused until the audit scene has passed on the current tip of base, and dg checkpoint release until the release scene has passed for the Iteration's release tickets, each on the same tip that dg gate release looks at (which tickets: dg checkpoint --help). Nothing looks at publish: the release steps run it before publishing. " +
    "A condition that gh or Git cannot read is treated as unmet. " +
    "Which conditions are judged depends on the ticket's gate level (gate in the output; a ticket with no gate is high). " +
    "high judges all of them (merge: pr · acceptance · review · fix_rounds · mergeable · head · base · verify; ready: pr · review · fix_rounds · verify). " +
    "low leaves out review and fix_rounds (merge: pr · acceptance · mergeable · head · base · verify; ready: pr · verify). " +
    "free judges only pr and, at merge, mergeable (merge: pr · mergeable; ready: pr). At free, dg pr merge still pins the PR's head (sha), so a commit pushed after the judgment is not merged. Conditions that are not judged do not appear in conditions, and their inputs (review Runs, the push time and its fetch, the tip of base and its fetch, the verification) are not read. " +
    "When config's review.mode is local, no pull request is used and gh is not called: pr and head are not judged and do not appear in conditions (a ticket with no work branch still fails pr), and at merge mergeable is judged on this machine instead, at every level: the latest commit of the work branch merges into the current tip of base (which dg fetches) with no conflict, the same merge that dg merge squashes (nothing is waited for). pr in the output is the recorded number or null, and sha is the latest commit of the work branch (the remote tip, which dg fetches, or the local tip when the code has no remote; null at ready, which does not read it), the commit that base and verify judge in place of a pull request's head and that dg merge squashes into base. " +
    "Set the level with dg ticket create/import/update --gate; only a person can lower it (dg ticket update --gate from an agent is rejected when it lowers the level; fixed in Core). " +
    "Run dg gate push before each push (the implementer before the review, and the fixer after a fix), and dg gate review before the reviewer is launched (dg next gives it as the first command of the review step): when it does not pass, do not launch the reviewer, and have it fixed first. " +
    "A promote ticket has no worktree of its branch (dg ticket claim creates none), so its verification, at every scene, runs in a temporary worktree: dg checks out the latest commit of the ticket's branch (promote.from; at push and review, the remote tip that dg fetches, or the local tip when the branch is not on the remote) detached under config's worktree.root, runs config's worktree.setup and then the verification there, and removes the worktree afterwards, also when it fails. The result is remembered per commit and command in the same way, and detail says that it ran there. " +
    "A promote ticket also meets base when its branch (promote.from) does not contain the current tip of base (promote.to) but base has nothing of its own: base has no commit that the branch lacks other than merge commits (git rev-list --no-merges <from>..<to> is empty), and merging the branch into base gives the tree of the branch's latest commit, so the verification of that commit has seen what the merge puts on base. This is the state after an earlier promote was merged with a merge commit, so the next promote needs no pull request that brings base into the branch. A merge commit on base that carries changes of its own (a conflict resolved by hand, an added change, another branch's merge) changes that tree and does not count. When base has commits of its own (a hotfix, or an earlier promote that was squashed), base is unmet as for any ticket, and it is brought into the branch through a pull request (dg next gives the steps), not by merging into the branch directly; detail says which case it is. " +
    "dg pr ready and dg pr merge make the same judgment before they call gh, and when review.mode is local so do dg ready, before it moves the ticket to review, and dg merge, before it squashes the work branch into base. Proceeding outside the conditions of the level is left to a person: for a merge, a person approves it and dg pr merge --approved-by overrides unmet verify, review, fix_rounds, and acceptance (fixed in Core; " +
    NEVER_OVERRIDDEN +
    "; dg pr merge --help. When review.mode is local it is dg merge --approved-by, and " +
    NEVER_OVERRIDDEN_LOCAL +
    "; dg merge --help); for ready, a person runs gh (or dg ticket move when review.mode is local). dg gate does not write ticket data (it only remembers passing results in deguboard-local), so a verification that dg gate itself runs is not recorded in the ticket's verify_runs (dg ticket show --help): dg pr ready, dg pr merge, dg ready, and dg merge record the ones that they run and that pass",
  input: z.object({
    scene: z
      .enum(VERIFY_SCENES)
      .describe(
        "The scene to judge. push: before a push, on the HEAD of the work branch's worktree (verify only). review: before the reviewer is launched, on the pushed tip (verify only). ready: before opening the PR (gh pr ready; dg ready when review.mode is local). merge: before merging (gh pr merge; dg merge when review.mode is local). release: the pushed tip of a release PR's ticket, or the tip of its base once the ticket is done, before the release checkpoint (verify only). audit: the tip of base before the audit, for an Iteration (verify only). publish: the tip of base after the release PR is merged and before publishing, for an Iteration (verify only)",
      ),
    target: z
      .string()
      .min(1)
      .describe(
        "What to judge: a ticket (t12 or 12) for push, review, ready, merge, and release; an Iteration (s3 or 3) for audit and publish",
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const { scene } = input;
    if (isIterationScene(scene)) {
      // Iteration の場面は、base の先端の検証の条件だけを返す
      const iteration = ctx.store.require("iteration", input.target).data;
      const outcome = await judgeIterationVerify(ctx, iteration, scene);
      const view: IterationGateView = {
        iteration: iteration.id,
        scene,
        base: outcome.base ?? null,
        sha: outcome.commit ?? null,
        passed: outcome.ok,
        conditions: [verifyCondition(outcome)],
      };
      return ok<GateView | IterationGateView>(view);
    }
    const ticket = ctx.store.require("ticket", input.target).data;
    if (scene === "push" || scene === "review" || scene === "release") {
      // 検証の条件だけを返す（段に関係なく判定する。見直しの結果などのほかの条件は含めない）
      const outcome = await judgeVerify(ctx, ticket, scene);
      const view: GateView = {
        ticket: ticket.id,
        scene,
        gate: gateLevelOf(ticket),
        pr: ticket.pr ?? null,
        sha: outcome.commit ?? null,
        passed: outcome.ok,
        conditions: [verifyCondition(outcome)],
      };
      return ok<GateView | IterationGateView>(view);
    }
    const warnings: string[] = [];
    // dg gate は読むだけなので、回して通った検証の記録（verifyRuns）は返さない（書くのは advance.ts の passGate）
    const { view } = await judgeGateWithVerify(ctx, ticket, scene, warnings);
    return ok<GateView | IterationGateView>(view, undefined, warnings);
  },
});

export const gateCommands = [gate];
