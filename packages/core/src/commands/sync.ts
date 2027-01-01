// dg sync：取り込みと push と、作業ブランチの事実からの照合（ST-4〜ST-6、ST-11、SY-4、RN-6）。ほかの用意のコマンドは setup.ts。
// 照合で行うことの決定は、git を読まない reconcile-judge.ts に置き、ここは事実を集めて、決めた列を順に行う

import { z } from "zod";
import { firstLine, OperationError } from "../errors.js";
import {
  collectBranchFacts,
  fetchBases,
  fetchPrCreatedAt,
  lastPushedAt,
  type BranchFacts,
  type BranchFactsOptions,
} from "../git/facts.js";
import { dirtyFiles } from "../git/outside.js";
import { GitError } from "../git/run.js";
import { renumberCollisions, renumberProvisional, type Renumbered } from "../git/renumber.js";
import { ensureGitattributes, ensureMergeDriver, mergeDriverProblem } from "../git/merge.js";
import {
  commitPaths,
  conflictFields,
  describeAutoResolved,
  describeConflictFields,
  fetchAll,
  HALFWAY_TEXT,
  type ConflictField,
  incomingChanges,
  integrateLogged,
  isDirty,
  push,
  requireRelatedHistory,
  requireUnpushedUnmarked,
  type ResolvedFile,
  syncStatus,
  type ResolveSide,
} from "../git/sync.js";
import {
  CONFLICT_REMEDY,
  flushPending,
  type LockEntry,
  requireDataRemote,
  stopIfDataRemoteChanged,
  unresolvableRemedy,
  withWriteLock,
} from "../git/write.js";
import { judgeUncommitted, uncommittedError } from "../git/unresolved-judge.js";
import { isTerminal } from "../model/common.js";
import { dataTargetOf } from "../model/config.js";
import {
  OPENED_STEPS,
  type Run,
  type RunId,
  type RunResult,
  type StepOpener,
} from "../model/run.js";
import { parseAcceptance, type Ticket } from "../model/ticket.js";
import { basesInUse } from "../model/ticket-base.js";
import {
  dropRunning,
  failedPruneWarning,
  peekRunningRuns,
  pruneTranscripts,
  readRunningRuns,
} from "../run/record.js";
import { removeReviewList } from "../run/review-list.js";
import type { Doc } from "../storage/documents.js";
import { retargetWork, type RetargetedBase } from "./base-retarget.js";
import { updateLocalBase, type BaseUpdated } from "./base-update.js";
import {
  branchDeletionFor,
  keptForStackedWork,
  removeMergedWork,
  stackedWarningOf,
  type MergedWork,
  type RemovedWork,
} from "./branch-cleanup.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { closeStoppedRuns, type HookView } from "./hook.js";
import { nowIso, sortedDocs } from "./helpers.js";
import {
  linkOrphanRounds,
  recordOrphanReviews,
  type RecordedOrphanReviews,
} from "./orphan-review.js";
import {
  decideBaseRetargets,
  decideOpenRunReconcile,
  decideTicketReconcile,
  prsLeftOnBranch,
  stackedBranchNotRetargetedWarning,
  settledRuns,
  type BaseRetarget,
  type FixRunFacts,
  type LastPushFact,
  type RunAction,
} from "./reconcile-judge.js";
import { baseOfTicket, repoOfTicket } from "./ticket-base.js";
import { workIterationFactsOf } from "./work-iteration.js";
import { closeOpenedRunUnlessClosed, describeClosedRuns, sessionOf } from "./run.js";

export interface ReconciledTicket {
  id: string;
  from: string;
  to: string;
  /** 当てはまった照合のきっかけの条件（根拠の事実。例：["pr_merged"]。workflow/reconcile.ts の RECONCILE_TRIGGERS） */
  when: string[];
  /** done にしたときに消した worktree とブランチ（config の merge.delete_branch が true のときだけ付く。ST-4） */
  removed?: RemovedWork;
}

/** 照合がチケットに記録した、マージされた PR の追加・削除の行数（MT-6） */
export interface ReconciledLines {
  id: string;
  additions: number;
  deletions: number;
}

/** 照合が閉じた Run（RN-6）。opener は開いた操作（claim は実装、reclaim は手直し）、result は閉じた結果 */
export interface ReconciledRun {
  id: string;
  run: RunId;
  opener: StepOpener;
  result: RunResult;
}

export interface Reconciled {
  /** 状態を進めたチケット */
  changed: ReconciledTicket[];
  /** PR 番号を記録したチケット（ST-6） */
  prRecorded: Array<{ id: string; pr: number }>;
  /** マージされた PR の行数を記録したチケット（MT-6） */
  linesRecorded: ReconciledLines[];
  /** 照合が閉じた実装の Run（PR の発見・終わったチケット・戻った・取られたチケット）と手直しの Run（区切り）（RN-6）。コミットの後に dropRunning で実行中の記録を消す */
  runsClosed: ReconciledRun[];
  /** 持ち主のない保留から書いた見直しの記録（RN-9。orphan-review.ts）。コミットの後に linkOrphanRounds で保留を結び付ける */
  reviewsRecorded: Array<{ ticket: Doc<Ticket>; recorded: RecordedOrphanReviews }>;
  /** done にしたチケットの片付けの対象（config の merge.delete_branch が true のときだけ）。ロックを放した後に removeMergedWork で消す */
  merged: MergedWork[];
  /**
   * base を付け替えたチケット（done になったチケットの作業ブランチを base にしていたもの。TK-15）。ロックを放した後、merged の
   * ブランチを消す前に、retargetWork で PR の向き先を変えて新しい base を取り込む
   */
  retargets: BaseRetarget[];
}

/**
 * 決めた結果と finished_at で Run を閉じ、閉じた Run と取り込みの警告を out に足す（照合の列の close_run を行う）。
 * 閉じたときは、決めた側の添えた文（note。手直しの Run の区切りと finished_at の根拠）を、閉じた知らせの前に足す。
 * 別の文脈が先に閉じていたら、索引を読み直して警告だけ足し、閉じた Run には数えない（closeOpenedRunUnlessClosed）
 */
async function closeReconciledRun(
  ctx: CommandContext,
  doc: Doc<Ticket>,
  run: Doc<Run>,
  input: {
    opener: StepOpener;
    result: RunResult;
    error?: string | undefined;
    finishedAt?: string | undefined;
    boundaryAt?: string | undefined;
    note?: string | undefined;
  },
  out: { runsClosed: ReconciledRun[]; warnings: string[] },
): Promise<void> {
  const closed = await closeOpenedRunUnlessClosed(
    ctx,
    run,
    {
      opener: input.opener,
      result: input.result,
      error: input.error,
      finishedAt: input.finishedAt,
      boundaryAt: input.boundaryAt,
    },
    "reconcile",
    out.warnings,
  );
  if (!closed) return;
  out.runsClosed.push({
    id: doc.id,
    run: closed.run.id,
    opener: input.opener,
    result: input.result,
  });
  out.warnings.push(...(input.note !== undefined ? [input.note] : []), ...closed.warnings);
}

/**
 * 照合に使う gh と git の事実。sync が書き込みのロックの外で集め（collectReconcileFacts）、ロックの中の照合（reconcileAll）が使う（t758）。
 * branches はチケットごとの作業ブランチの事実と、集めたときの入力（factsKey）。prCreated は PR の番号ごとの作成時刻
 * （終わったチケットに開いたままの実装の Run を閉じる finished_at）。pushes は開いたままの手直しの Run のあるチケットごとの、
 * 作業ブランチの最後の push の時刻（手直しの Run を閉じる finished_at）と、読んだときの作業ブランチの名前
 */
interface CollectedFacts {
  branches: Map<string, { key: string; result: BranchFacts }>;
  prCreated: Map<number, Awaited<ReturnType<typeof fetchPrCreatedAt>>>;
  pushes: Map<string, { branch: string; at: string | undefined }>;
  /** 集める前の取り込みがコードのリモートに届いたか（リモートがあるのに届かなかった sync は、base を付け替えない） */
  codeFetched: boolean;
}

type BranchTicket = Doc<Ticket> & { data: Ticket & { branch: string } };

/** 照合の対象：作業ブランチを持つ、終わっていないチケット */
function reconcileTargets(ctx: CommandContext): BranchTicket[] {
  return [...ctx.store.tickets.values()].filter(
    (t): t is BranchTicket => t.data.branch !== undefined && !isTerminal(t.data.status),
  );
}

/**
 * collectBranchFacts に渡す入力と、その入力を比べる鍵。ロックの中で鍵が変わっていれば、集めた事実はもう今のチケットのものでない。
 * base はチケットが使う base（事実はこの base と比べて集めるので、鍵に入れる）
 */
function branchFactsInput(doc: BranchTicket, base: string) {
  const opts: BranchFactsOptions = {
    pr: doc.data.pr,
    // 照合のきっかけは PR の事実を見るので、いつも gh を呼ぶ
    needPr: true,
    status: doc.data.status,
    since: doc.data.branch_at ?? doc.data.created_at,
    start: doc.data.branch_base,
    merged: doc.data.merged?.commit,
  };
  const key = JSON.stringify([
    doc.data.branch,
    base,
    opts.pr ?? null,
    opts.needPr,
    opts.status ?? null,
    opts.since ?? null,
    opts.start ?? null,
    opts.merged ?? null,
  ]);
  return { opts, key };
}

/**
 * 照合の事実を、書き込みのロックを持たずに集める（t758）。gh はチケットごとに直列に呼ぶので遅く、ロックを持つとほかの書き込み
 * （フックの Run の記録・claim・画面からの書き込み）がロックの待ち時間の上限で落ちる。ここでは何も書かない。
 * 照合はロックの中で最新の状態を読み直し、集めたときと入力の変わったチケットはこの事実で判定しない。
 * codeFetched は sync の取り込みがコードのリモートに届いたか。届いていれば、事実を集める前に、対象のチケットが使う base を
 * まとめて取り込む（base はチケットごとに違う。TK-15。git/facts.ts の fetchBases）。取り込めなければ warnings に足し、手元の ref で集める
 */
async function collectReconcileFacts(
  ctx: CommandContext,
  codeFetched: boolean,
  warnings: string[],
): Promise<CollectedFacts> {
  const collected: CollectedFacts = {
    branches: new Map(),
    prCreated: new Map(),
    pushes: new Map(),
    codeFetched,
  };
  if (codeFetched) {
    const bases = basesInUse(
      reconcileTargets(ctx).map((doc) => doc.data),
      ctx.config.git.base_branch,
    );
    const failed = await fetchBases(ctx.repo, bases).catch((error: unknown) => {
      if (error instanceof GitError) return { reason: firstLine(error.message) };
      throw error;
    });
    if (failed)
      warnings.push(
        `Cannot fetch the base branches of the tickets in progress, so their work branches are reconciled from what is already fetched: ${failed.reason}`,
      );
  }
  for (const doc of reconcileTargets(ctx)) {
    if (!ctx.store.workflow) continue;
    // branch_merged は、チケットの base に入ったかで決まる（自分の base に入ったら done。TK-15）
    const repo = repoOfTicket(ctx, doc.data);
    const { opts, key } = branchFactsInput(doc, repo.baseBranch);
    const result = await collectBranchFacts(repo, doc.data.branch, opts);
    collected.branches.set(doc.id, { key, result });
  }
  const running = await peekRunningRuns(ctx.repo);
  // PR のある done に開いたままの実装の Run（別のマシンの照合が done にした後の残り）を閉じる時刻
  for (const run of running) {
    const ticket = ctx.store.tickets.get(run.ticket)?.data;
    const pr = ticket?.status === "done" ? ticket.pr : undefined;
    if (pr === undefined || collected.prCreated.has(pr)) continue;
    collected.prCreated.set(pr, await fetchPrCreatedAt(ctx.repo, pr));
  }
  // 開いたままの手直しの Run を閉じる時刻にする、作業ブランチの最後の push の時刻（RN-6）。区切りがあるかはロックの中で決めるので、
  // 開いた手直しの Run のあるチケットすべてで読む（追跡ブランチの先端を読むだけで、リモートは待たない。fetch は取り込みで済んでいる）
  for (const run of running) {
    if (run.step !== OPENED_STEPS.reclaim || collected.pushes.has(run.ticket)) continue;
    const branch = ctx.store.tickets.get(run.ticket)?.data.branch;
    if (branch === undefined) continue;
    collected.pushes.set(run.ticket, { branch, at: await lastPushedAt(ctx.repo, branch) });
  }
  return collected;
}

/**
 * チケットの今の作業ブランチで集めた最後の push（reconcile-judge.ts の LastPushFact）。作業ブランチのないチケットには push がない。
 * 集めていない（集めた後に手直しの Run を開いた）か、集めた後に作業ブランチを付け替えたチケットは undefined で、
 * 決める側が手直しの Run を閉じずに次の sync に回す（ロックの中で git に聞き直さない）
 */
function lastPushOf(collected: CollectedFacts, ticket: Ticket): LastPushFact | undefined {
  if (ticket.branch === undefined) return { at: undefined };
  const got = collected.pushes.get(ticket.id);
  return got?.branch === ticket.branch ? { at: got.at } : undefined;
}

/**
 * 開いたままの手直しの Run の区切りを決めるのに要る Run の事実（reconcile-judge.ts の FixRunFacts の running と recorded）。
 * 記録済みの Run（索引）は手直しの Run の次の Run を探すのにだけ使うので、チケットに開いた手直しの Run があるときだけ索引から引く
 */
function runFactsOf(
  ctx: CommandContext,
  running: readonly Doc<Run>[],
  ticket: string,
): Pick<FixRunFacts, "running" | "recorded"> {
  const fixing = running.some(
    (r) => r.data.ticket === ticket && r.data.step === OPENED_STEPS.reclaim,
  );
  return {
    running: running.map((r) => r.data),
    recorded: fixing
      ? [...ctx.store.runs.values()].filter((r) => r.data.ticket === ticket).map((r) => r.data)
      : [],
  };
}

/**
 * 照合（ST-4〜ST-6）。書き込みのロックの中で、最新の状態に対して collected の事実で判定し直して書く。
 * 対象のチケットごとに行うことは reconcile-judge.ts の decideTicketReconcile が、その後も開いたままの実行中の Run の閉じ方は
 * decideOpenRunReconcile が決め、ここは事実を渡して、返った列を順に行う。
 * 状態を進めたチケットと、PR 番号を記録したチケット、閉じた実装・手直しの Run を返す
 */
async function reconcileAll(
  ctx: CommandContext,
  collected: CollectedFacts,
  warnings: string[],
): Promise<Reconciled> {
  const changed: ReconciledTicket[] = [];
  const prRecorded: Array<{ id: string; pr: number }> = [];
  const linesRecorded: ReconciledLines[] = [];
  const runsClosed: ReconciledRun[] = [];
  const reviewsRecorded: Reconciled["reviewsRecorded"] = [];
  const merged: MergedWork[] = [];
  const running = (await readRunningRuns(ctx.repo)).runs;
  /** 対象のチケットの列がもう決めた Run（reconcile-judge.ts の settledRuns） */
  const settled = new Set<string>();
  /** 列の close_run を行う。別の文脈が先に閉じていた Run は runsClosed に入らない */
  const close = async (doc: Doc<Ticket>, action: Extract<RunAction, { kind: "close_run" }>) => {
    const run = running.find((r) => r.id === action.run);
    if (run) await closeReconciledRun(ctx, doc, run, action, { runsClosed, warnings });
  };
  for (const doc of reconcileTargets(ctx)) {
    const wf = ctx.store.workflow;
    if (!wf) {
      warnings.push(`${doc.id}: cannot read the Workflow, so it is not reconciled`);
      continue;
    }
    // 事実を集めた後に claim・update・move などで入力が変わったチケットと、集めたときに対象でなかった（ロックの間に claim した・
    // Workflow を読めなかった）チケットは、その事実で判定しない（ロックの中で gh を呼ばない）。どちらか分からないので文言は中立にする
    const got = collected.branches.get(doc.id);
    if (got?.key !== branchFactsInput(doc, baseOfTicket(ctx, doc.data)).key) {
      warnings.push(
        `${doc.id}: the facts of its work branch were not read for its current state, so it is reconciled at the next sync`,
      );
      continue;
    }
    const { pr, prCreatedAt } = got.result;
    if (pr !== undefined && prCreatedAt !== undefined && !collected.prCreated.has(pr))
      collected.prCreated.set(pr, { createdAt: prCreatedAt });
    // 行うことを決め（reconcile-judge.ts。何も読まない）、列を上から順に行う。決めるのは、このチケットへの書き込みの前の値で 1 回だけ
    const actions = decideTicketReconcile({
      ticket: doc.data,
      unchecked: uncheckedAcceptance(doc),
      depsDone: ctx.store.depsDone(doc.data),
      workflow: wf.resolved,
      branch: got.result,
      ...runFactsOf(ctx, running, doc.id),
      lastPush: lastPushOf(collected, doc.data),
      // 統合チケット（TK-16）の元のブランチは、dg が作ったと記録したものだけ消す（決めるのは model/promote.ts）
      deleteBranch: branchDeletionFor(ctx, doc.data, ctx.config.merge.delete_branch).delete,
      ...workIterationFactsOf(ctx, doc.data.iteration),
    });
    for (const id of settledRuns(actions)) settled.add(id);
    for (const action of actions) {
      switch (action.kind) {
        case "warn":
          warnings.push(action.message);
          break;
        case "close_run":
          await close(doc, action);
          break;
        case "update_ticket": {
          const patch: Record<string, unknown> = {};
          if (action.pr !== undefined) {
            patch["pr"] = action.pr;
            prRecorded.push({ id: doc.id, pr: action.pr });
          }
          // 行数は PR の番号と同じ gh pr view の応答から採るので、gh を呼ぶ回数は増えない
          if (action.lines !== undefined) {
            patch["lines"] = action.lines;
            linesRecorded.push({ id: doc.id, ...action.lines });
          }
          if (action.advance !== undefined) {
            patch["status"] = action.advance.to;
            changed.push({ id: doc.id, ...action.advance });
            // 終わったチケットの見直しの一覧は消す（ticket move と同じ。RN-11。run/review-list.ts）
            if (isTerminal(action.advance.to)) await removeReviewList(ctx.repo, doc.data.id);
          }
          await ctx.store.update("ticket", doc.id, { ...patch, updated_at: nowIso(ctx) });
          break;
        }
        case "remove_merged_work":
          merged.push({
            id: doc.id,
            branch: action.branch,
            base: baseOfTicket(ctx, doc.data),
            mergedHead: action.mergedHead,
          });
          break;
        case "record_reviews": {
          // dg next・dg gate と同じ判定（t700）。今回閉じた Run は開いたものとして見ない
          const recorded = await recordOrphanReviews(
            ctx,
            doc.data,
            running.filter((r) => !runsClosed.some((c) => c.run === r.id)).map((r) => r.data),
          );
          if (recorded.linked.length > 0) reviewsRecorded.push({ ticket: doc, recorded });
          break;
        }
      }
    }
  }
  // このマシンで開いたままの Run のうち、上で閉じなかったもの（対象にならなかったチケットの Run を含む）を、
  // 対象のチケットへの書き込みの後の値で決めて閉じる（RN-6）。作成時刻と最後の push はロックの外で集めたもの。
  // 対象のチケットの列がもう決めた Run（閉じずに次の sync に回したものを含む）は、もう一度決めない
  for (const run of running) {
    if (settled.has(run.data.id)) continue;
    const doc = ctx.store.tickets.get(run.data.ticket);
    if (!doc) continue;
    const actions = decideOpenRunReconcile({
      run: run.data,
      ticket: doc.data,
      actor: ctx.actor.id,
      ...runFactsOf(ctx, running, doc.id),
      lastPush: lastPushOf(collected, doc.data),
      prCreated: doc.data.pr !== undefined ? collected.prCreated.get(doc.data.pr) : undefined,
    });
    for (const action of actions) {
      if (action.kind === "warn") warnings.push(action.message);
      else await close(doc, action);
    }
  }
  // done になったチケットの作業ブランチを base にしているチケット（積み上げた作業）の base を、前のチケットの base へ付け替える
  // （TK-15。決めるのは reconcile-judge.ts の decideBaseRetargets で、上の書き込みの後の値で決める）。PR の向き先と取り込みは
  // ロックを放した後に行う。コードのリモートに届かなかった sync では付け替えない：記録だけ書き換えると、向き先を変えられず
  // 取り込めないまま、次の sync はもう付け替えの対象と見ない
  const retargets =
    !ctx.repo.codeRemote || collected.codeFetched
      ? decideBaseRetargets(
          sortedDocs(ctx.store.tickets.values()).map((doc) => doc.data),
          ctx.config.git.base_branch,
        )
      : [];
  for (const r of retargets)
    await ctx.store.update("ticket", r.ticket, { base: r.to, updated_at: nowIso(ctx) });
  return { changed, prRecorded, linesRecorded, runsClosed, reviewsRecorded, merged, retargets };
}

/** 未チェックの受け入れ条件の番号 */
function uncheckedAcceptance(doc: Doc<Ticket>): number[] {
  return (parseAcceptance(doc.body) ?? []).filter((i) => !i.checked).map((i) => i.index);
}

// 要件 SY-4（--resolve で人が選んだ側に競合を解く）
export const sync = defineCommand({
  name: "sync",
  group: "setup",
  summary:
    "Fetch the kanban data from the remote, send unpushed commits, and advance ticket states from the facts of the work branches (reconcile). The triggers of reconcile are fixed: a work branch exists → in_progress, a PR that is not a draft is open → review, the PR or the work branch is merged → done (a work branch counts as merged when it is in the ticket's base branch: base of dg ticket show, or config's git.base_branch for a ticket with none recorded; a work branch that dg merge squashed locally counts as merged once the squash commit recorded on the ticket, merged.commit, is in that base branch). Reconcile counts as an agent and advances a ticket only when the requires of the boundaries it crosses are met (for a ticket with no PR, or whose PR facts could not be read because gh is unavailable or is not called (config's review.mode is local), the conditions on PR facts are not applied, so a merged branch reaches done) and no decide of them is human_only; a value that asks for a person's approval does not stop it, because the operation that made the fact (pr ready, pr merge, merge) was already judged. A todo ticket whose Iteration is not active is not advanced into in_progress or review (a ticket at work must be in the active Iteration; reconcile does not start a planned Iteration). A ticket it does not advance is named in warnings with the reason. The data is fetched from and pushed to the data branch (config's git.data_branch, deguboard by default) of the data remote (config's git.data_remote, or git.remote when it is empty; when it is none there is no data remote, so the data is neither fetched nor pushed and only the work branches are reconciled); other branches of that remote, such as other repositories' kanbans, are not taken in. The work branches are fetched from git.remote, and so are the base branches of the tickets that are not finished (the ones the remote's fetch settings in this clone leave out are fetched together, by name; one that cannot be fetched is named in warnings). When the config names a data remote that this clone does not have, sync fails with DATA_REMOTE_MISSING and tells how to add it; when the config just fetched changed the data remote or the data branch, sync stops with DATA_REMOTE_CHANGED before pushing, and running it again uses the new one; when the data branch on the data remote shares no history with the local kanban and both hold data (it holds another kanban), sync stops with DATA_HISTORY_UNRELATED before taking anything in and tells how to give this kanban its own branch. When config's merge.delete_branch is true and a ticket becomes done, the worktree and the local and remote work branch that remain are deleted, and each data.reconciled entry gets removed: { worktree, local_branch, remote_branch } (null for what was not deleted or did not exist). Nothing is deleted when the worktree has uncommitted changes, when sync is called from that worktree, or when a branch tip is neither the commit that was merged (the head of the merged PR, or the tip that dg merge squashed) nor in the base branch; the reason and the commands to delete by hand are in warnings. The source branch of a promote ticket (one with promote: { from, to }; dg ticket claim --help) is deleted only when dg recorded that it created it (base_created of an Epic or an Iteration names it), and an earlier PR with the same head that reconcile leaves out is not warned about. When a ticket becomes done on a board that uses pull requests (the merge was seen, including a PR merged outside dg), unless config's merge.update_base is false, the ticket's base branch is fetched and the local base branch is fast-forwarded to it, as dg pr merge does (dg pr merge --help): data.base_updated gives { branch, from, to, worktree } when it advanced and null when it did not, and it is absent when no ticket became done. When tickets on different base branches became done in the same sync, each of those base branches is fast-forwarded: data.bases_updated lists the ones that advanced, and data.base_updated is the first of them. When it cannot be fast-forwarded, nothing is changed, the reconcile stands, and warnings give the reason and the command to do it by hand. " +
    "A ticket that is not finished and whose base is the work branch of a done ticket (work stacked on an earlier ticket: dg ticket update --base <the earlier ticket's work branch>) is retargeted: its base is rewritten to the base of the earlier ticket (followed further while that base is also the work branch of a done ticket; base_from is kept), and data.retargeted lists { id, from, to, via (the done tickets), pr_retargeted, merge_commit }. Then, before the earlier ticket's work branch is deleted, the ticket's PR is pointed at the new base with gh pr edit --base (pr_retargeted: true; false when it could not be changed, and then the earlier ticket's work branch is kept on the remote, because GitHub closes a PR when the branch it targets is deleted: warnings give the commands to change the PR's base and then delete the branch by hand; null with no PR recorded or when config's review.mode is local), and the new base is merged, not rebased, into the ticket's work branch without touching a working tree: the merge commit is made on the branch's tip on the code remote and pushed without force (on the local tip when the branch is not on the remote), and the local branch is fast-forwarded to it when it can be (merge_commit is that commit; null when the branch does not exist yet, when it already contains the new base, and when nothing was merged). When the changes conflict, nothing is merged and warnings say to hand the merge to a person or to the agent working on the ticket, with the commands; when another step fails (gh, the fetch, the push, the fast-forward), the rewritten base stands and warnings give the reason and the command to do it by hand. Nothing is retargeted off the source branch of a done promote ticket (the long-lived branch stays), when the name is also the work branch of a ticket that is not finished, when done tickets with that work branch disagree on their base, when following the bases leads back to the same branch, or in a sync that could not fetch from the code remote (the next sync does it). While a ticket that is not finished still has the work branch of a ticket that became done as its base (stacked work that the sync did not retarget), the worktree and the work branch of the done ticket are not deleted: warnings give the commands to delete them by hand after the work is retargeted. " +
    "When a work branch's PR is found, the implementation Run running on this machine is closed with success (finished_at is the PR's creation time). When the PR is merged, its added and deleted lines are recorded on the ticket as lines (data.lines_recorded; a ticket that already has lines is not rewritten; done tickets with no lines are filled by dg metrics lines). An open fix Run is closed with success at the last push before the next boundary is seen: the next Run's start on the same ticket (including the same second as the fix Run's start), the PR's ready or merge, or the ticket's end. The next Run's start is preceded by closing the earlier Run in the claim, run start, or hook that opened it; reconciliation picks up any that were missed. An implementation Run still open on a finished ticket is closed with the same result as ticket move (abandoned is failure; done with no PR is success; done with a PR is success at the PR's creation time). An implementation Run on a ticket moved back to todo, or claimed by another actor, is closed with failure. " +
    "A review result held with no Run (run review-result with no review Run, left by an environment the hook does not reach) that dg next and dg gate count as a review is written as a closed review Run marked capture: none (started and finished at the time the result was written, usage null), and the held result is linked to it (data.reviews_recorded). " +
    "A sub-agent Run left open because its record was not finished being written (one with a settling_since mark) is also closed once it has finished writing. Among these, review Runs from a session other than the sync's are not closed; the next review start closes them. A sub-agent Run whose handling failed midway after its sub-agent stopped (dg hook --help) is handled again and closed at the time of the first failure, whatever its session. " +
    "The expired conversation record paths on this machine are deleted, as dg run prune-transcripts does (dg run prune-transcripts --help says which); when they cannot be deleted, the sync goes on and warnings give the reason. " +
    "When the import stops on a conflict, data.conflicts lists the files and data.conflict_fields lists each conflicting field as { file, field, base, local, remote }, found by running the merge driver's rule on the fork point, the local head, and the remote head (so it includes conflicts in commits after the one the rebase stopped at). For a body, field is body and each colliding block of lines is one entry. Files outside the merge driver (every file other than tickets, Epics, Plans, Iterations, and labels.yaml: config.yaml, workflow.yaml, the review lists in reviews/, the Runs in runs/, and so on) appear only in data.conflicts. " +
    "When uncommitted changes remain (they wait for dg commit when config's commit.mode is manual) and the remote has changes that are not taken in, sync fails with UNCOMMITTED_CHANGES before taking anything in: nothing is taken in, pushed, or reconciled, and the local files stay as they were. The message lists the uncommitted files and which of them the remote also changed; commit them with dg commit and run dg sync again (if the two sides then conflict, that sync reports it as a conflict, as above). When the remote has nothing new, sync goes on and leaves the uncommitted changes as they are. " +
    "While the deguboard worktree holds files with an unresolved conflict (git lists them as unmerged, or conflict markers remain in them), or the committed config.yaml holds conflict markers, sync and every other write fail with SYNC_CONFLICT before they write, commit, or push. While other files changed by commits that are not pushed yet hold conflict markers, only the push is stopped: sync and every other command that pushes fail with SYNC_CONFLICT before the push (what they committed before it stays locally), and writes that do not push go on, so that the corrected content can be committed. " +
    "--resolve remote|local resolves a sync conflict in favor of the side a person chooses: it renumbers colliding provisional numbers, commits pending changes (even in manual mode) before importing, and takes the chosen side's value only for conflicting fields (for a body, only where the same line collided). Non-conflicting fields and commits are kept; history is not discarded and nothing is force-pushed. The values taken and discarded appear in data.resolved. Without --resolve, a sync also resolves a field itself when both sides have the same status (for a Plan, which has no status, when both sides have the time field) and differ only in closed_at, started_at, or approved_at: it takes the earlier time, reports it in a warning, and lists it in data.resolved with auto: true (a write that pulls, such as create or claim, does the same and reports it in a warning). Conflicts in files outside the merge driver (listed above; the review lists in reviews/ are among them) are not resolved and stay in data.conflicts",
  input: z.object({
    resolve: z
      .enum(["remote", "local"])
      .optional()
      .describe(
        "Side to take for a conflicting field. remote takes the remote's value, local takes the local commit's value. Pass only when a person chooses",
      ),
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const { result: synced, merged, retargets } = await syncLocked(ctx, input.resolve);
    const cleanup: string[] = [];
    // 付け替えた base の、PR の向き先を変えて新しい base を取り込む（base-retarget.ts。ST-11）。リモートを待つので書き込みのロックを
    // 外してから行う。前のチケットの作業ブランチを消す（下）前に行う：PR が向いているブランチを先に消すと、GitHub がその PR を閉じる
    const steps: { retarget: BaseRetarget; pr_retargeted: boolean | null }[] = [];
    for (const retarget of retargets) {
      const done = await retargetWork(ctx, retarget, cleanup);
      synced.data.retargeted.push(done);
      steps.push({ retarget, pr_retargeted: done.pr_retargeted });
    }
    // 照合が done にしたチケットの、残っている worktree とブランチを消す（config の merge.delete_branch が true のとき。ST-4）。
    // リモートを待つので書き込みのロックを外してから行い、消したものを reconciled に添える。消せない理由と消し方は warnings に出す。
    // 向き先を変えられなかった PR が向いたままのリモートのブランチは消さない（消すと GitHub がその PR を閉じる。ST-11）。
    // 付け替えを書き込んだ後もこのブランチを base にしているチケットがあれば（この sync が付け替えなかった積み上げた作業：
    // コードのリモートから取り込めなかった・decideBaseRetargets が付け替え先を決められなかった）、何も消さずに警告する。
    // ここで消すと、後の PR は閉じられ、次の sync の付け替えは向き先を変えられない
    for (const work of merged) {
      const entry = synced.data.reconciled.find((r) => r.id === work.id);
      if (!entry) continue;
      entry.removed = (await keptForStackedWork(
        ctx,
        work,
        cleanup,
        stackedWarningOf(
          ctx.store.tickets.get(work.id as Ticket["id"])?.data ?? {},
          stackedBranchNotRetargetedWarning,
        ),
      ))
        ? { worktree: null, local_branch: null, remote_branch: null }
        : await removeMergedWork(ctx, work, cleanup, prsLeftOnBranch(work.branch, steps));
    }
    // 照合がチケットを done にした（PR のマージを見た。dg の外でマージした PR を含む）ら、ローカルの base を取り込んだリモートの
    // base の先端へ早送りする（config の merge.update_base。ST-4）。リモートを待つので、これもロックの外で行う。進められなくても照合は成功のまま
    // 進めるのは done にしたチケットの base（TK-15）。base の違うチケットを同じ sync で done にしたら、base ごとに進める
    const doneBases = [
      ...new Set(
        synced.data.reconciled
          .filter((r) => r.to === "done")
          .map((r) => ctx.store.tickets.get(r.id as Ticket["id"])?.data)
          .filter((t): t is Ticket => t !== undefined)
          .map((t) => baseOfTicket(ctx, t)),
      ),
    ].sort();
    if (doneBases.length > 0) {
      const updated: BaseUpdated[] = [];
      for (const base of doneBases) {
        const result = await updateLocalBase(ctx, base, cleanup);
        if (result) updated.push(result);
      }
      synced.data.base_updated = updated[0] ?? null;
      if (doneBases.length > 1) synced.data.bases_updated = updated;
    }
    // 記録の書き終わりを待ちきれずに残したサブエージェントの Run を閉じる（RN-7）。閉じる書き込みは write のロックを取るので、外してから行う。
    // 別のセッションの書き終わり待ちの見直しの Run は閉じない（前景の見直し役が今回の結果を書いているかもしれない）。
    // 止まった扱いが失敗した印の見直しの Run は、別のセッションのものも閉じる（理由は closeStoppedRuns）。
    // セッションの分からない sync（人が端末や画面から呼ぶもの）は閉じるので、人が前景の見直しの最中に呼ぶ場合は防げない
    const closing: string[] = [];
    const view: HookView = { event: "sync", done: [] };
    await closeStoppedRuns(ctx, closing, view, { reviewSession: sessionOf(ctx, undefined) });
    return ok(synced.data, synced.write, [
      ...synced.warnings,
      ...cleanup,
      ...view.done,
      ...closing,
    ]);
  },
});

/**
 * sync の本体。書き込みのロックを 2 回に分けて取る（t758）。
 *   1. ロックの中で取り込みと push（pullLocked）
 *   2. ロックを持たずに、照合の事実を gh と git で集める（collectReconcileFacts）
 *   3. ロックの中で最新の状態を読み直し、集めた事実で照合して書き、push する（reconcileLocked）
 * 2 の間はほかの書き込みが通る。3 は 1 の後に入った書き込みを読み直してから判定する。
 * 3 のロックが取れない（待ち時間の上限・2 の間に入った dg の外の変更・人が始めた rebase）ときは、照合を書かずに 1 の結果を返す。
 * 1 は取り込みと push を済ませているので、投げると --resolve で採った値と捨てた値（data.resolved）・振り直し・取り込みの警告が消える
 */
async function syncLocked(ctx: CommandContext, resolve?: ResolveSide) {
  const pulled = await withWriteLock(ctx.repo, (entry) => pullLocked(ctx, resolve, entry));
  const collected =
    pulled.conflicts.length === 0
      ? await collectReconcileFacts(
          ctx,
          pulled.fetched.ok && !pulled.fetched.codeDetail,
          pulled.warnings,
        )
      : undefined;
  // ロックを取った後（照合を始めた後）の失敗は、照合が作業ツリーに書いた後かもしれないので握りつぶさずに投げる。
  // 握ると、コミットされない照合の書き込みが withWriteLock の基準に入り、次の sync の照合のコミットからも外れる
  let entered = false;
  try {
    // 1 のロックを放した後はほかの dg が書きうるので、1 で読んだ状態は使わず、このロックの入口で読み直したもの（entry）を渡す
    return await withWriteLock(ctx.repo, (entry) => {
      entered = true;
      return reconcileLocked(ctx, pulled, collected, entry);
    });
  } catch (e) {
    if (entered || !(e instanceof OperationError)) throw e;
    const reason = e.detail ? `${e.message} (${e.detail})` : e.message;
    const result = await syncResult(ctx, pulled, {
      warnings: [
        ...pulled.warnings,
        `The pull was done, but the reconcile was skipped because it could not write: ${reason}. Run sync again to reconcile`,
      ],
    });
    return { result, merged: [] as MergedWork[], retargets: [] as BaseRetarget[] };
  }
}

type Pulled = Awaited<ReturnType<typeof pullLocked>>;

/**
 * sync の取り込みと push（write のロックの中）。resolve があれば、振り直し → まとめ待ちのコミット → 選んだ側での取り込みの順に行う
 * （振り直しは未 push のコミットを積み直すので、まとめ待ちの変更を退けてから行い、番号を書き換えて戻してからコミットする）。
 * 書き換えた履歴と作業ツリーは、withWriteLock がロックを放す前に dg の外の変更の基準に記録する（dg 自身の書き換えを外の変更とみなさないため。SY-8）。
 * push が済んだ仮番号（DT-5）は confirmable で返し、照合と同じコミットで確定する。
 * entry はロックの入口で読んだ状態（git/write.ts の LockEntry）。同じ git の問い合わせを繰り返さないために使う（t1046）
 */
async function pullLocked(ctx: CommandContext, resolve: ResolveSide | undefined, entry: LockEntry) {
  const warnings: string[] = [];
  const repo = ctx.repo;
  let flushed = false;
  // ロックの入口で読んだ HEAD と作業ツリーの変更。下で HEAD か作業ツリーを変えたら捨て（undefined）、その後は git に聞き直す。
  // 何もすることのない同期では最後まで残り、status と rev-parse HEAD を聞き直さない
  let known = entry.state;
  // 名指ししたデータのリモートがこのクローンにないときは、同期なし（SY-6）として進めずに止める
  requireDataRemote(ctx);
  // 取り込みの前にマージドライバの登録を揃える（init より前に作ったリポジトリでも効くように。SY-4）
  await ensureMergeDriver(repo, ctx.mergeDriver);
  // 登録がない・登録したコマンドが消えた（入口がドライバを渡さない・node を上げた）と、git は行単位のマージに落ちる（t759）
  const driverProblem = await mergeDriverProblem(repo);
  if (driverProblem) warnings.push(driverProblem);
  if (await ensureGitattributes(repo.dataDir)) {
    known = undefined;
    await commitPaths(repo, [".gitattributes"], "Add .gitattributes for the merge driver");
  }
  const fetched = await fetchAll(repo);
  if (fetched.ok && fetched.codeDetail)
    warnings.push(
      `Cannot fetch from the code remote, so the work branches are reconciled from what is already fetched: ${fetched.codeDetail}`,
    );
  // 別のカンバンの履歴を指しているときは、振り直し・まとめ待ちのコミット・取り込みの前に止める（git/sync.ts）
  if (fetched.ok && fetched.remoteBranch) await requireRelatedHistory(repo);
  // 上で履歴のつながりを確かめた後に HEAD を動かしたか。動かしたら、取り込み（integrate）が今の HEAD で確かめ直す
  // （空の根だけの手元にまとめ待ちをコミットすると、両側がデータを持つようになって判定が変わる）
  let headMoved = false;
  const nameBefore = dataTargetOf(ctx.store.config);
  let renumbered: Renumbered[] = [];
  if (resolve && fetched.ok && fetched.remoteBranch) {
    // 振り直しは未 push のコミットを積み直し、作業ツリーも書き換えるので、入口で読んだ状態は使えない
    known = undefined;
    headMoved = true;
    renumbered = await renumberCollisions(repo);
    if (await isDirty(repo)) flushed = await flushPending(ctx);
  }
  // 入口で読んだ dirtyFiles の件数は、isDirty と同じ答えになる（どちらも追跡しないファイルを git の設定によらず数える）
  const dirty = known ? Object.keys(known.dirty).length > 0 : await isDirty(repo);
  if (dirty && ctx.config.commit.mode !== "manual") {
    known = undefined;
    headMoved = true;
    flushed = await flushPending(ctx);
  }

  let conflicts: string[] = [];
  let integrated = renumbered.length > 0;
  let resolved: ResolvedFile[] = [];
  if (!fetched.ok) {
    warnings.push(`Cannot fetch from the remote: ${fetched.detail}`);
  } else if (fetched.remoteBranch && dirty && !flushed) {
    // コミットしていない変更が残る（manual のまとめ待ち）。取り込むものがあれば、何も変えずに止まる（SY-10）。
    // なければ取り込みは要らない（変更のある作業ツリーでは、git は取り込むものがなくても rebase を始めない）
    const judged = judgeUncommitted({
      uncommitted: Object.keys(known?.dirty ?? (await dirtyFiles(repo))),
      ...(await incomingChanges(repo)),
    });
    if (judged.kind === "stop") throw uncommittedError(judged);
  } else if (fetched.remoteBranch) {
    // 取り込みを中止したときは、積み直しの途中で解いた分も捨てられたので resolved は空。自動で解いた分（auto）はここで警告に出す
    const { result: r, resolved: done } = await integrateLogged(repo, {
      ...(resolve ? { resolve } : {}),
      known: { related: !headMoved, ...(known ? { head: known.head } : {}) },
    });
    resolved = done;
    // HEAD と作業ツリーをそのままにするのは、何も積み直さなかった取り込みだけ
    if (!r.ok || r.changed) known = undefined;
    if (r.ok) integrated ||= r.changed;
    // 途中の状態が残った取り込みは、競合のファイルがなくても成功にしない
    else if ("halfway" in r) throw new OperationError("GIT_ERROR", HALFWAY_TEXT);
    else {
      // 仮番号の衝突（オフラインで起票した番号がリモートで使われた）なら振り直して取り込み直す（DT-5）
      const fixed = resolve ? null : await renumberProvisional(repo, r.conflicts);
      if (fixed) {
        renumbered = fixed.renumbered;
        integrated = fixed.renumbered.length > 0;
        conflicts = fixed.conflicts;
        resolved = fixed.resolved;
      } else conflicts = r.conflicts;
    }
  }
  // 競合したフィールドと両側の値。rebase を中止して HEAD がローカルの先頭に戻った後に、先頭どうしで求める（git/sync.ts）
  let fields: ConflictField[] = [];
  if (conflicts.length > 0) {
    fields = await conflictFields(repo);
    // 競合したフィールドが 1 つもない（マージドライバの対象でないファイルだけの）競合は、--resolve でも解けないので
    // どちらかを選ぶ手順ではなく手で解く手順を出す。フィールドが 1 つでもあれば、選ぶ手順で先にそれを解く（t802）
    warnings.push(
      resolve
        ? `Conflicts that --resolve cannot resolve remain (files outside the merge driver, or files that cannot be read): ${conflicts.join(", ")}. ${unresolvableRemedy(repo)}`
        : fields.length === 0
          ? `Conflicts with remote changes that --resolve cannot resolve (files outside the merge driver, or files that cannot be read): ${conflicts.join(", ")}. ${unresolvableRemedy(repo)}`
          : `Conflicts with remote changes: ${conflicts.join(", ")}.${describeConflictFields(fields)} ${CONFLICT_REMEDY}`,
    );
  }
  const autoResolved = describeAutoResolved(resolved, true);
  if (autoResolved) warnings.push(autoResolved);
  if (integrated) {
    await ctx.store.rescan();
    // 取り込んだ config でデータのリモートが変わった（データを別のリポジトリへ移す途中）：元のリモートへ push せずに止める
    stopIfDataRemoteChanged(ctx, nameBefore);
  }

  let pushed = false;
  const before = await syncStatus(repo, known ? { dirty } : {});
  if (repo.dataRemote && conflicts.length === 0 && before.ahead > 0) {
    // まだ送っていないコミットに競合の印が残っていれば送らない（前の版の dg がコミットした。SY-10）。
    // 送るものがあるときだけ読むので、何もすることのない同期は遅くならない
    await requireUnpushedUnmarked(repo);
    const r = await push(repo);
    if (r.ok) pushed = true;
    else warnings.push(`Cannot push: ${r.detail}`);
  }

  // push が済んだ仮番号。ロックを放した後に起票された仮番号（まだ push していない）を確定しないよう、ここで決めておく
  const confirmable =
    repo.dataRemote && (pushed || before.ahead === 0)
      ? [...ctx.store.tickets.values()].filter((t) => t.data.provisional).map((t) => t.data.id)
      : [];
  // HEAD も作業ツリーも変えなかった（push は手元の HEAD と作業ツリーを変えない）なら、ロックを放す前の基準の記録は読み直さない
  entry.untouched = known !== undefined;
  return {
    warnings,
    fetched,
    integrated,
    pushed,
    conflicts,
    conflictFields: fields,
    renumbered,
    resolved,
    confirmable,
  };
}

/**
 * sync の照合と、その結果のコミットと push（write のロックの中）。ロックを放していた間のほかの書き込みを読み直してから、
 * 集めた事実（collected。取り込みで競合したときは undefined で照合しない）で最新の状態を判定する（t758）
 */
async function reconcileLocked(
  ctx: CommandContext,
  pulled: Pulled,
  collected: CollectedFacts | undefined,
  entry: LockEntry,
) {
  const repo = ctx.repo;
  const warnings = [...pulled.warnings];
  let pushed = pulled.pushed;
  await ctx.store.rescan();
  // ロックの入口で読んだ作業ツリーの変更を使う（ここまでに書いていない。読まなかったときだけ聞く。t1046）。
  // 下の照合は作業ツリーに書くので、照合の後の dirtyFiles と結果の syncStatus、ロックを放す前の基準の記録は読み直す
  const pendingBefore = entry.state?.dirty ?? (await dirtyFiles(repo));
  // push が済んだ仮番号は確定する（DT-5）
  const confirmed: string[] = [];
  for (const id of pulled.confirmable) {
    if (!ctx.store.tickets.get(id)?.data.provisional) continue;
    await ctx.store.update("ticket", id, { provisional: undefined });
    confirmed.push(id);
  }
  const {
    changed: reconciled,
    prRecorded,
    linesRecorded,
    runsClosed,
    reviewsRecorded,
    merged,
    retargets,
  }: Reconciled = collected
    ? await reconcileAll(ctx, collected, warnings)
    : {
        changed: [],
        prRecorded: [],
        linesRecorded: [],
        runsClosed: [],
        reviewsRecorded: [],
        merged: [],
        retargets: [],
      };
  const reviewsWritten = reviewsRecorded.flatMap((r) =>
    r.recorded.written.map((run) => ({ id: r.ticket.id, run: run.id })),
  );
  if (
    reconciled.length > 0 ||
    prRecorded.length > 0 ||
    linesRecorded.length > 0 ||
    runsClosed.length > 0 ||
    reviewsWritten.length > 0 ||
    retargets.length > 0 ||
    confirmed.length > 0
  ) {
    const parts = [
      ...(reconciled.length > 0
        ? [
            `Reconcile ${reconciled
              .map((r) => `${r.id}: ${r.from} → ${r.to} (${r.when.join(", ")})`)
              .join(", ")}`,
          ]
        : []),
      ...(prRecorded.length > 0
        ? [`Record PR numbers: ${prRecorded.map((r) => `${r.id}: #${r.pr}`).join(", ")}`]
        : []),
      ...(linesRecorded.length > 0 ? [describeLinesRecorded(linesRecorded)] : []),
      ...describeClosedRuns(
        runsClosed.map((r) => ({
          run: { ticket: r.id, id: r.run, result: r.result },
          opener: r.opener,
        })),
      ),
      ...(reviewsWritten.length > 0
        ? [
            `Record held review results: ${reviewsWritten.map((r) => `${r.id}: ${r.run}`).join(", ")}`,
          ]
        : []),
      ...(retargets.length > 0
        ? [`Retarget bases: ${retargets.map((r) => `${r.ticket}: ${r.from} → ${r.to}`).join(", ")}`]
        : []),
      ...(confirmed.length > 0 ? [`Confirm provisional IDs: ${confirmed.join(", ")}`] : []),
    ];
    // 照合が書いたファイルだけをコミットする。ロックを放していた間にほかのプロセスがまとめ待ち（batch・manual）にした変更を、
    // 照合のメッセージでコミットしない（manual は人が自分でコミットする）。まとめ待ちのファイルを照合も書き換えたときは、そのファイルごと入る
    const after = await dirtyFiles(repo);
    const written = Object.keys(after).filter((p) => after[p] !== pendingBefore[p]);
    if (written.length > 0) await commitPaths(repo, written, parts.join(". "));
    for (const r of runsClosed) await dropRunning(repo, r.run);
    if (repo.dataRemote) {
      const r = await push(repo);
      if (r.ok) pushed = true;
      else warnings.push(`Cannot push the reconcile result: ${r.detail}`);
    }
  }
  // 書いた記録（前に書いて結び付け損ねた記録を含む）に保留を結び付ける。コミットの後に行い、コミットの前に止まれば保留が残る
  for (const r of reviewsRecorded) await linkOrphanRounds(ctx, r.ticket.data, r.recorded);
  await pruneExpiredTranscripts(ctx, warnings);
  const result = await syncResult(ctx, pulled, {
    warnings,
    pushed,
    reconciled,
    prRecorded,
    linesRecorded,
    runsClosed,
    reviewsWritten,
    confirmed,
  });
  return { result, merged, retargets };
}

/**
 * 要らなくなった会話記録のパスを消す（RN-3。消すものは run prune-transcripts と同じ）。片付けなので、消せなくても警告だけにして sync を止めない。
 * write のロックの中で呼ぶ：ほかの dg の取り込み（rebase）の途中は未 push の集計が作業ツリーから一時的に消え、
 * 期間の中の Run を集計のないものと取り違えて消すため
 */
async function pruneExpiredTranscripts(ctx: CommandContext, warnings: string[]): Promise<void> {
  try {
    const { failed } = await pruneTranscripts(
      ctx.repo,
      (id) => ctx.store.runs.get(id as RunId)?.data,
      ctx.now(),
    );
    const warning = failedPruneWarning(failed);
    if (warning) warnings.push(warning);
  } catch (error) {
    warnings.push(
      `Cannot delete the expired conversation record paths in deguboard-local/transcripts/: ${error instanceof Error ? error.message : String(error)}. The next dg sync tries again`,
    );
  }
}

/** 行数を記録したコミットの題の一部（照合と `dg metrics lines` が同じ形で書く） */
export function describeLinesRecorded(recorded: readonly ReconciledLines[]): string {
  return `Record changed lines: ${recorded
    .map((r) => `${r.id}: +${r.additions} -${r.deletions}`)
    .join(", ")}`;
}

/** sync の結果。照合しなかったとき（取り込みで競合した・照合のロックが取れなかった）は照合の分を空で返す */
async function syncResult(
  ctx: CommandContext,
  pulled: Pulled,
  r: {
    warnings: string[];
    pushed?: boolean;
    reconciled?: ReconciledTicket[];
    prRecorded?: Array<{ id: string; pr: number }>;
    linesRecorded?: ReconciledLines[];
    runsClosed?: ReconciledRun[];
    reviewsWritten?: Array<{ id: string; run: string }>;
    confirmed?: string[];
  },
) {
  const { fetched, integrated, conflicts, conflictFields, renumbered, resolved } = pulled;
  return ok(
    {
      fetched: fetched.ok,
      integrated,
      pushed: r.pushed ?? pulled.pushed,
      conflicts,
      conflict_fields: conflictFields,
      renumbered,
      resolved,
      reconciled: r.reconciled ?? [],
      pr_recorded: r.prRecorded ?? [],
      lines_recorded: r.linesRecorded ?? [],
      runs_closed: r.runsClosed ?? [],
      reviews_recorded: r.reviewsWritten ?? [],
      confirmed: r.confirmed ?? [],
      // 照合が base を付け替えたチケット（base-retarget.ts）。sync が、ロックを放した後に行った PR の向き先の変更と取り込みの結果を足す
      retargeted: [] as RetargetedBase[],
      // 照合がチケットを done にした後に早送りしたローカルの base（base-update.ts）。done にしたときだけ sync が付ける
      // （進めなかったら null）。done にしなければ付けない
      base_updated: undefined as BaseUpdated | null | undefined,
      // done にしたチケットの base が 2 つ以上のときだけ sync が付ける、早送りした base のすべて（base_updated はその最初の 1 つ）
      bases_updated: undefined as BaseUpdated[] | undefined,
      // 取り込みの中（pullLocked）でも同期状態を聞いているが、その後に push・ロックを放した間のほかの dg の書き込み・照合の書き込みと
      // コミットがあるので、結果に返す状態は最後に聞き直す
      status: await syncStatus(ctx.repo),
    },
    undefined,
    r.warnings,
  );
}
