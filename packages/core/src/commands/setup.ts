// 用意と同期：init・sync・commit・validate・lint・config（show・set・unset。branching は branching.ts）・whoami

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { firstLine, OperationError, UsageError } from "../errors.js";
import {
  branchCommitTimes,
  collectBranchFacts,
  existingBranches,
  fetchBases,
  fetchPrCreatedAt,
  lastPushedAt,
  type BranchFacts,
  type BranchFactsOptions,
} from "../git/facts.js";
import { withLock } from "../git/lock.js";
import { checkOutside, describeOutside, dirtyFiles, recordBaseline } from "../git/outside.js";
import { settleRebase } from "../git/rebase.js";
import { GitError } from "../git/run.js";
import {
  findDataRemote,
  findDataRemoteView,
  hasDataRemoteRef,
  listRemotes,
  type GitRepo,
  type RemoteView,
} from "../git/repo.js";
import { retireProjects } from "../git/retire-projects.js";
import { renumberCollisions, renumberProvisional, type Renumbered } from "../git/renumber.js";
import { ensureGitattributes, ensureMergeDriver, mergeDriverProblem } from "../git/merge.js";
import {
  commitPaths,
  conflictFields,
  describeAutoResolved,
  describeConflictFields,
  fetchAll,
  type ConflictField,
  integrateLogged,
  isDirty,
  push,
  requireRelatedHistory,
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
  UNRESOLVABLE_REMEDY,
  withWrite,
  withWriteLock,
} from "../git/write.js";
import { ownActorIds, type ActorKind, type UserSource } from "../model/actor.js";
import { isFinishedSet, isTerminal } from "../model/common.js";
import {
  DATA_REMOTE_NAME,
  displayRemoteUrl,
  remoteUrlHasCredentials,
} from "../model/remote-url.js";
import {
  configFields,
  configSchema,
  dataRemoteNameOf,
  dataRemoteViewOf,
  dataTargetOf,
  DEFAULT_DATA_BRANCH,
  DEFAULT_REMOTE,
  defaultConfig,
  nestedConfigValue,
  NO_DATA_REMOTE,
  type Config,
  type ConfigField,
  type DataRemoteView,
} from "../model/config.js";
import {
  LABEL_AXIS_CANDIDATES,
  labelAxesState,
  type LabelAxesState,
  type LabelAxisCandidate,
} from "../model/label-axes.js";
import { labelLintFindings } from "../model/label-lint.js";
import {
  openTicketReferences,
  referencePathCandidates,
  referencePathFindings,
} from "../model/reference-paths.js";
import { inRunGapScope, runGapFindings, runGapNeedsCommits } from "../model/run-gaps.js";
import {
  OPENED_STEPS,
  type Run,
  type RunId,
  type RunResult,
  type StepOpener,
} from "../model/run.js";
import { hasBodySection, parseAcceptance, type Ticket } from "../model/ticket.js";
import { blockedPrefixes, prefixesOf } from "../model/branch-prefix.js";
import {
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_PRESETS,
  BRANCHING_SUMMARIES,
  DEFAULT_BRANCHING,
  presetBaseClash,
  presetValuesOf,
} from "../model/branching.js";
import { basesInUse } from "../model/ticket-base.js";
import { dropRunning, peekRunningRuns, readRunningRuns } from "../run/record.js";
import { removeReviewList, reviewListIssues } from "../run/review-list.js";
import type { Doc } from "../storage/documents.js";
import { pathExists } from "../storage/exists.js";
import { checkReferences } from "../storage/integrity.js";
import type { Issue } from "../storage/issue.js";
import { CONFIG_FILE, LABELS_FILE, WORKFLOW_FILE } from "../storage/paths.js";
import { cyclePath, findCrossingCycle } from "../storage/wait-cycle.js";
import { defaultWorkflowFile } from "../workflow/resolve.js";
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
import {
  decideDataRemoteNone,
  initDataRemoteProblem,
  initNoneRecord,
  initNotes,
} from "./data-remote-none.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { closeStoppedRuns, type HookView } from "./hook.js";
import { nowIso, sortedDocs } from "./helpers.js";
import {
  hasRecord,
  permissionFields,
  recordNote,
  rejectUnjudgedAuto,
  requireOperation,
  type PermissionInput,
} from "./permission.js";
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
import { baseOfTicket, pinDefaultBase, repoOfTicket } from "./ticket-base.js";
import { workIterationDecision, workIterationFactsOf } from "./work-iteration.js";
import { WORK_ITERATION_RULE, WORK_STATUSES } from "./work-iteration-judge.js";
import { closeOpenedRunUnlessClosed, describeClosedRuns, sessionOf } from "./run.js";

export const init = defineCommand({
  name: "init",
  group: "setup",
  summary:
    "Set up the data branch (deguboard by default) and its dedicated worktree, and put in the config and the default workflow.yaml",
  input: z.object({
    remote: z
      .string()
      .optional()
      .describe(
        `Remote of the code (work branches and pull requests). The kanban data also syncs with it unless --data-remote is given. Defaults to ${DEFAULT_REMOTE} when omitted`,
      ),
    data_remote: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Remote that the kanban data (the data branch, deguboard by default) is fetched from and pushed to, when the data is kept in a repository other than the code's. A remote name or a URL: for a URL, dg uses the remote that already points to that repository (the same host and path), or adds it as ${DATA_REMOTE_NAME} (or the next numbered name), and then takes the data in from it. A new board records the value as given (a name, or the URL without any credentials) in config's git.data_remote, so that other clones bind the URL to their own remotes; when the board already exists and its config points to another remote, the name of the remote is recorded in this clone's personal settings. Every clone passes this on its first init (the config is inside the data, so it cannot be read before the data is fetched)`,
      ),
    no_data_remote: z
      .boolean()
      .optional()
      .describe(
        `Keep the kanban data on this machine only, even when the code has a remote: dg never fetches or pushes the data branch, while work branches and pull requests still use the code's remote. dg init does not check whether a data remote can be reached, and creates the board here (from the local deguboard branch when one is left). A new board records ${NO_DATA_REMOTE} in config's git.data_remote; when the board already exists, ${NO_DATA_REMOTE} is recorded in this clone's personal settings. Use it to keep tickets and Run records out of a public repository, or to try dg before sharing a board. If the remote already has the team's board, the new one is a separate board that shares no history with it (sharing it later stops with DATA_HISTORY_UNRELATED). Do not give it with --data-remote (on the command line, the later of the two wins)`,
      ),
    data_branch: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Branch of the data remote that holds this repository's kanban. Defaults to ${DEFAULT_DATA_BRANCH}. Give each repository its own branch (deguboard-<name> is recommended) to keep several kanbans in one dedicated data repository: only this branch is fetched and pushed. A name with / is rejected. A new board records it in config's git.data_branch; when the board already exists and its config names another branch, the name is recorded in this clone's personal settings. Every clone passes this on its first init, as with --data-remote`,
      ),
    base_branch: z
      .string()
      .optional()
      .describe(
        "Base of work branches (config's git.base_branch) on a new board. It replaces the base of the --branching preset (develop for git-flow, main for the others), and the preset's other values are made from it: the promote flow starts from it (git-flow: <base>=main; env: <base>=staging, then staging=production). A base that is another branch of the preset (main for git-flow; staging or production for env) is refused before anything is written, since the promote flow would merge it into itself. Defaults to the base of the preset when omitted",
      ),
    branching: z
      .enum(BRANCHING_PRESETS)
      .optional()
      .describe(
        `Branching strategy whose settings a new board writes to config (${BRANCHING_CONFIG_KEYS_TEXT}). ${BRANCHING_PRESETS.map((p) => `${p}: ${BRANCHING_SUMMARIES[p]}`).join(". ")}. Defaults to ${DEFAULT_BRANCHING}. dg records only the values, not the name of the strategy: change them afterwards with dg config branching set (the five values together) or dg config set (one item). The branches that a preset names (such as develop, staging, or production) are not created: create them on the code remote before the first claim. --base-branch, when given, replaces the preset's base (develop for git-flow, main for the others) before the values are made, so the promote flow starts from it (a base that is another branch of the preset is refused). Has no effect when the board already has a config (a warning says so)`,
      ),
    new_board: z
      .boolean()
      .optional()
      .describe(
        "Create a new board on this machine even when the data remote cannot be reached, and push it once the remote can be reached. To keep a board that is never pushed, use --no-data-remote instead. Without it, dg init stops without creating a board when it cannot reach the data remote, so that a clone does not start a board apart from the team's. If the remote already has a board, the new one is a separate board that shares no history with it (dg sync then stops with DATA_HISTORY_UNRELATED). Has no effect when the board already exists here or the remote can be reached",
      ),
  }),
  write: true,
  needs: "repo",
  async run(ctx, input) {
    const noDataRemote = input.no_data_remote === true;
    const problem = initDataRemoteProblem({ dataRemote: input.data_remote, noDataRemote });
    if (problem) throw new OperationError("VALIDATION_FAILED", problem);
    // --base-branch がプリセットのほかのブランチと同じだと、入れ元と入れ先が同じ統合の流れになる。何も書く前に断る
    const presetName = input.branching ?? DEFAULT_BRANCHING;
    const clash =
      input.base_branch === undefined ? null : presetBaseClash(presetName, input.base_branch);
    if (clash !== null)
      throw new UsageError(
        `--base-branch ${clash} is also a branch that the ${presetName} preset promotes to, so the promote flow would merge ${clash} into itself`,
        `Pass a base other than ${clash}, or write the values with dg config set after init`,
      );
    // 文脈は入口が init の値で開く（openContext の initialize）。--no-data-remote を文脈に渡さない入口から呼ばれると、
    // 下の書き込みがデータのリモートへ push してしまうので、書く前に止める
    if (noDataRemote && ctx.repo.dataRemote !== null)
      throw new OperationError(
        "VALIDATION_FAILED",
        "init with no_data_remote needs a context opened with initialize.noDataRemote, so that nothing is fetched or pushed",
      );
    // データのブランチがデータのリモートにあるボード（チームと共有している）か。--no-data-remote で開いた文脈はリモートを持たないので、
    // config の決めるデータの置き場所の追跡 ref で見る。新しいボードは config がまだなく、チームの config は既定の置き場所を返すので、
    // init が受けた値（--remote・--data-branch）の決める置き場所を見る
    const sharedOn = !noDataRemote
      ? null
      : (await pathExists(path.join(ctx.store.root, CONFIG_FILE)))
        ? await sharedDataTarget(ctx)
        : await sharedDataTarget(ctx, {
            remote: input.remote ?? DEFAULT_REMOTE,
            branch: ctx.repo.dataBranch,
          });
    await ensureMergeDriver(ctx.repo, ctx.mergeDriver);
    let record: ReturnType<typeof initNoneRecord> = null;
    let newConfig = false;
    const result = await withWrite(
      ctx,
      async () => {
        const store = ctx.store;
        const created: string[] = [];
        const configPath = path.join(store.root, CONFIG_FILE);
        newConfig = !(await pathExists(configPath));
        record = initNoneRecord({
          noDataRemote,
          newConfig,
          configuredNone: dataRemoteNameOf(store.config) === null,
        });
        if (newConfig) {
          // --base-branch はプリセットのモードの base を替えてから値を作る（統合の流れも新しい base から始まる）
          const preset = presetValuesOf(presetName, input.base_branch);
          const { base_branch: baseBranch, ...presetRules } = preset.git;
          // 接頭辞と同じ名前のブランチがあると、その決まりに当たるチケットの作業ブランチを作れない（config set と同じ検査。ST-3）
          const blocked = blockedPrefixes(
            [],
            presetRules.label_prefixes ?? [],
            await existingBranches(ctx.repo, prefixesOf(presetRules.label_prefixes ?? [])),
          );
          if (blocked.length > 0) throw prefixBranchExistsError(blocked, presetName);
          await store.writeConfig({
            git: {
              remote: input.remote ?? DEFAULT_REMOTE,
              // --data-remote に渡した値（名前か URL）をそのまま書く。URL は、ほかのクローンが別の名前のリモートでも同じリポジトリに結ぶため。
              // 認証情報は落とす（チームの config はデータを読める人みなに共有される。手元のリモートは渡した URL のまま足してある）
              ...(record === "team"
                ? { data_remote: NO_DATA_REMOTE }
                : input.data_remote && ctx.repo.dataRemote
                  ? { data_remote: displayRemoteUrl(input.data_remote) }
                  : {}),
              ...(input.data_branch && input.data_branch !== DEFAULT_DATA_BRANCH
                ? { data_branch: input.data_branch }
                : {}),
              base_branch: baseBranch,
              ...presetRules,
            },
            ...(preset.merge ? { merge: preset.merge } : {}),
          });
          created.push(CONFIG_FILE);
        }
        const ignorePath = path.join(store.root, ".gitignore");
        if (!(await pathExists(ignorePath))) {
          // 原子的書き込みの一時ファイルをコミットに入れない
          await writeFile(ignorePath, "*.tmp\n");
          created.push(".gitignore");
        }
        // frontmatter のフィールド単位のマージドライバ（SY-4）
        if (await ensureGitattributes(store.root)) created.push(".gitattributes");
        // 誤りがあって読めない workflow.yaml も、ファイルがあれば書き換えない（WF-4）
        if (!(await pathExists(path.join(store.root, WORKFLOW_FILE)))) {
          await store.writeWorkflow(
            defaultWorkflowFile() as Record<string, unknown>,
            "The board's Workflow. Placed by dg init with the default values; an item you remove falls back to the same default",
          );
          created.push(WORKFLOW_FILE);
        }
        return created;
      },
      { message: "Initialize deguboard", immediate: true },
    );
    // 取り込んだ config が別の名前のリモートを指すとき（ほかの人は別の名前で足した）は、このクローンの個人の設定に
    // --data-remote で決めた名前を書く。次のコマンドからも同じリモートを使えるように（チームの値は書き換えない）。
    // config の値が URL で、このクローンでは同じリモートに結ばれるなら書かない（書くと、チームが URL を変えても個人の設定が覆い続ける）
    const configured = dataRemoteNameOf(ctx.store.config);
    if (
      input.data_remote &&
      ctx.repo.dataRemote &&
      configured !== ctx.repo.dataRemote &&
      (configured === null || (await findDataRemote(ctx.repo, configured)) !== ctx.repo.dataRemote)
    )
      await ctx.store.writeLocalConfig("git.data_remote", ctx.repo.dataRemote);
    // --no-data-remote も同じ：既にあるボードの config がなしでなければ、このクローンの個人の設定に none を書く（チームの値は書き換えない）
    if (record === "local") await ctx.store.writeLocalConfig("git.data_remote", NO_DATA_REMOTE);
    // データのブランチ名も同じ：取り込んだ config が別の名前を指すときは、--data-branch の名前をこのクローンの個人の設定に書く
    if (input.data_branch && ctx.store.config.git.data_branch !== ctx.repo.dataBranch)
      await ctx.store.writeLocalConfig("git.data_branch", ctx.repo.dataBranch);
    const notes = initNotes({
      noDataRemote,
      teamNone: ctx.store.teamConfig.git.data_remote === NO_DATA_REMOTE,
      newConfig,
      pushedTo:
        result.write.pushed && ctx.repo.dataRemote !== null
          ? { remote: ctx.repo.dataRemote, branch: ctx.repo.dataBranch }
          : null,
      sharedOn,
    });
    return ok(
      {
        data_dir: ctx.repo.dataDir,
        worktree: ctx.worktree ?? "existing",
        remote: ctx.repo.codeRemote,
        data_remote: ctx.repo.dataRemote,
        data_branch: ctx.repo.dataBranch,
        created: result.value,
      },
      // 何も書かなかった init（2 回目や、リモートから取り込んだ 2 人目の clone）は書き込みの結果を返さない。
      // committed: false を返すと入口が「作業ツリーに残した」と案内してしまう。取り込みの警告は残す
      result.write.committed ? result.write : undefined,
      [
        ...(result.write.committed ? [] : result.write.warnings),
        ...notes,
        // 既にある config は書き換えない：プリセットはチームの決まりを覆すので、黙って捨てずに知らせる
        ...(input.branching !== undefined && !newConfig
          ? [
              `The board already has a config, so --branching ${input.branching} wrote nothing. To change the branching settings, use dg config branching set <mode> (it writes a mode's values over ${BRANCHING_CONFIG_KEYS_TEXT}; --dry-run shows before and after), or dg config set for one item`,
            ]
          : []),
      ],
    );
  },
});

/**
 * データのブランチがデータのリモートにある（追跡 ref がある）ときの、その場所（<リモート>/<ブランチ>）。なければ null。
 * データのリモートをなしにする判定（data-remote-none.ts）に渡す事実で、fetch はしない（手元の ref を見る）。
 * 見るのは、今の文脈のデータのリモートと、チームの config の決めるデータのリモート（個人の設定でなしにしたクローンは前者が null）。
 * config のまだない新しいボードの init は、チームの config の代わりに、init が受けた値の決める置き場所（configured）を渡す
 */
async function sharedDataTarget(
  ctx: CommandContext,
  configured?: { remote: string | null; branch: string },
): Promise<string | null> {
  const team = configured ?? dataTargetOf(ctx.store.teamConfig);
  const candidates = [
    { dataRemote: ctx.repo.dataRemote, dataBranch: ctx.repo.dataBranch },
    {
      // チームの値が URL なら、このクローンで同じリポジトリを指すリモート（追跡 ref はリモートの名前で付く）
      dataRemote: team.remote === null ? null : await findDataRemote(ctx.repo, team.remote),
      dataBranch: team.branch,
    },
  ];
  for (const target of candidates)
    if (await hasDataRemoteRef({ topLevel: ctx.repo.topLevel, ...target }))
      return `${target.dataRemote}/${target.dataBranch}`;
  return null;
}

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
    "Fetch deguboard from the remote, send unpushed commits, and advance ticket states from the facts of the work branches (reconcile). The triggers of reconcile are fixed: a work branch exists → in_progress, a PR that is not a draft is open → review, the PR or the work branch is merged → done (a work branch counts as merged when it is in the ticket's base branch: base of dg ticket show, or config's git.base_branch for a ticket with none recorded; a work branch that dg merge squashed locally counts as merged once the squash commit recorded on the ticket, merged.commit, is in that base branch). Reconcile counts as an agent and advances a ticket only when the requires of the boundaries it crosses are met (for a ticket with no PR, or whose PR facts could not be read because gh is unavailable or is not called (config's review.mode is local), the conditions on PR facts are not applied, so a merged branch reaches done) and no decide of them is human_only; a value that asks for a person's approval does not stop it, because the operation that made the fact (pr ready, pr merge, merge) was already judged. A todo ticket whose Iteration is not active is not advanced into in_progress or review (a ticket at work must be in the active Iteration; reconcile does not start a planned Iteration). A ticket it does not advance is named in warnings with the reason. The data is fetched from and pushed to the data branch (config's git.data_branch, deguboard by default) of the data remote (config's git.data_remote, or git.remote when it is empty; when it is none there is no data remote, so the data is neither fetched nor pushed and only the work branches are reconciled); other branches of that remote, such as other repositories' kanbans, are not taken in. The work branches are fetched from git.remote, and so are the base branches of the tickets that are not finished (the ones the remote's fetch settings in this clone leave out are fetched together, by name; one that cannot be fetched is named in warnings). When the config names a data remote that this clone does not have, sync fails with DATA_REMOTE_MISSING and tells how to add it; when the config just fetched changed the data remote or the data branch, sync stops with DATA_REMOTE_CHANGED before pushing, and running it again uses the new one; when the data branch on the data remote shares no history with the local kanban and both hold data (it holds another kanban), sync stops with DATA_HISTORY_UNRELATED before taking anything in and tells how to give this kanban its own branch. When config's merge.delete_branch is true and a ticket becomes done, the worktree and the local and remote work branch that remain are deleted, and each data.reconciled entry gets removed: { worktree, local_branch, remote_branch } (null for what was not deleted or did not exist). Nothing is deleted when the worktree has uncommitted changes, when sync is called from that worktree, or when a branch tip is neither the commit that was merged (the head of the merged PR, or the tip that dg merge squashed) nor in the base branch; the reason and the commands to delete by hand are in warnings. The source branch of a promote ticket (one with promote: { from, to }; dg ticket claim --help) is deleted only when dg recorded that it created it (base_created of an Epic or an Iteration names it), and an earlier PR with the same head that reconcile leaves out is not warned about. When a ticket becomes done on a board that uses pull requests (the merge was seen, including a PR merged outside dg), unless config's merge.update_base is false, the ticket's base branch is fetched and the local base branch is fast-forwarded to it, as dg pr merge does (dg pr merge --help): data.base_updated gives { branch, from, to, worktree } when it advanced and null when it did not, and it is absent when no ticket became done. When tickets on different base branches became done in the same sync, each of those base branches is fast-forwarded: data.bases_updated lists the ones that advanced, and data.base_updated is the first of them. When it cannot be fast-forwarded, nothing is changed, the reconcile stands, and warnings give the reason and the command to do it by hand. " +
    "A ticket that is not finished and whose base is the work branch of a done ticket (work stacked on an earlier ticket: dg ticket update --base <the earlier ticket's work branch>) is retargeted: its base is rewritten to the base of the earlier ticket (followed further while that base is also the work branch of a done ticket; base_from is kept), and data.retargeted lists { id, from, to, via (the done tickets), pr_retargeted, merge_commit }. Then, before the earlier ticket's work branch is deleted, the ticket's PR is pointed at the new base with gh pr edit --base (pr_retargeted: true; false when it could not be changed, and then the earlier ticket's work branch is kept on the remote, because GitHub closes a PR when the branch it targets is deleted: warnings give the commands to change the PR's base and then delete the branch by hand; null with no PR recorded or when config's review.mode is local), and the new base is merged, not rebased, into the ticket's work branch without touching a working tree: the merge commit is made on the branch's tip on the code remote and pushed without force (on the local tip when the branch is not on the remote), and the local branch is fast-forwarded to it when it can be (merge_commit is that commit; null when the branch does not exist yet, when it already contains the new base, and when nothing was merged). When the changes conflict, nothing is merged and warnings say to hand the merge to a person or to the agent working on the ticket, with the commands; when another step fails (gh, the fetch, the push, the fast-forward), the rewritten base stands and warnings give the reason and the command to do it by hand. Nothing is retargeted off the source branch of a done promote ticket (the long-lived branch stays), when the name is also the work branch of a ticket that is not finished, when done tickets with that work branch disagree on their base, when following the bases leads back to the same branch, or in a sync that could not fetch from the code remote (the next sync does it). While a ticket that is not finished still has the work branch of a ticket that became done as its base (stacked work that the sync did not retarget), the worktree and the work branch of the done ticket are not deleted: warnings give the commands to delete them by hand after the work is retargeted. " +
    "When a work branch's PR is found, the implementation Run running on this machine is closed with success (finished_at is the PR's creation time). When the PR is merged, its added and deleted lines are recorded on the ticket as lines (data.lines_recorded; a ticket that already has lines is not rewritten; done tickets with no lines are filled by dg metrics lines). An open fix Run is closed with success at the last push before the next boundary is seen: the next Run's start on the same ticket (including the same second as the fix Run's start), the PR's ready or merge, or the ticket's end. The next Run's start is preceded by closing the earlier Run in the claim, run start, or hook that opened it; reconciliation picks up any that were missed. An implementation Run still open on a finished ticket is closed with the same result as ticket move (abandoned is failure; done with no PR is success; done with a PR is success at the PR's creation time). An implementation Run on a ticket moved back to todo, or claimed by another actor, is closed with failure. " +
    "A review result held with no Run (run review-result with no review Run, left by an environment the hook does not reach) that dg next and dg gate count as a review is written as a closed review Run marked capture: none (started and finished at the time the result was written, usage null), and the held result is linked to it (data.reviews_recorded). " +
    "A sub-agent Run left open because its record was not finished being written (one with a settling_since mark) is also closed once it has finished writing. Review Runs from a session other than the sync's are not closed; the next review start closes them. " +
    "When the import stops on a conflict, data.conflicts lists the files and data.conflict_fields lists each conflicting field as { file, field, base, local, remote }, found by running the merge driver's rule on the fork point, the local head, and the remote head (so it includes conflicts in commits after the one the rebase stopped at). For a body, field is body and each colliding block of lines is one entry. Files outside the merge driver (config.yaml and workflow.yaml) appear only in data.conflicts." +
    "--resolve remote|local resolves a sync conflict in favor of the side a person chooses: it renumbers colliding provisional numbers, commits pending changes (even in manual mode) before importing, and takes the chosen side's value only for conflicting fields (for a body, only where the same line collided). Non-conflicting fields and commits are kept; history is not discarded and nothing is force-pushed. The values taken and discarded appear in data.resolved. Without --resolve, a sync also resolves a field itself when both sides have the same status (for a Plan, which has no status, when both sides have the time field) and differ only in closed_at, started_at, or approved_at: it takes the earlier time, reports it in a warning, and lists it in data.resolved with auto: true (a write that pulls, such as create or claim, does the same and reports it in a warning). Conflicts in files the merge driver does not handle (config.yaml and workflow.yaml) are not resolved and stay in data.conflicts",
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
    // 別のセッションの見直しの Run は閉じない（前景の見直し役が今回の結果を書いているかもしれない）。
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
  // やめた Project の残り（projects/）は、印付きのコミットで一度だけ消す（git/retire-projects.ts）
  if (await retireProjects(repo, ctx.store)) known = undefined;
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
  } else if (fetched.remoteBranch) {
    // 取り込みを中止したときは、積み直しの途中で解いた分も捨てられたので resolved は空。自動で解いた分（auto）はここで警告に出す
    const autostash = dirty && !flushed;
    const { result: r, resolved: done } = await integrateLogged(repo, {
      autostash,
      ...(resolve ? { resolve } : {}),
      known: { related: !headMoved, ...(known ? { head: known.head } : {}) },
    });
    resolved = done;
    // HEAD と作業ツリーをそのままにするのは、何も積み直さず、変更を退けて戻すこともしなかった取り込みだけ
    if (!r.ok || r.changed || autostash) known = undefined;
    if (r.ok) integrated ||= r.changed;
    else {
      // 仮番号の衝突（オフラインで起票した番号がリモートで使われた）なら振り直して取り込み直す（DT-5）。
      // 作業ツリーに未コミットが残る manual のときは扱わない
      const fixed = autostash || resolve ? null : await renumberProvisional(repo, r.conflicts);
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
        ? `Conflicts that --resolve cannot resolve remain (files outside the merge driver, or files that cannot be read): ${conflicts.join(", ")}. ${UNRESOLVABLE_REMEDY}`
        : fields.length === 0
          ? `Conflicts with remote changes that --resolve cannot resolve (files outside the merge driver, or files that cannot be read): ${conflicts.join(", ")}. ${UNRESOLVABLE_REMEDY}`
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
  // まとめ待ちの変更があって上で消すのを見送ったときは、まとめ待ちをコミットした後のここで消す（同じ同期で projects/ をなくして push する）。
  // 振り直しと取り込みはファイルを書き換えるので、その後のストアで消す：前のストアで消すと、workflow を書くチケットが
  // 書き換わる前の中身（振り直す前の番号への参照など）に戻る
  if (flushed) {
    if (!integrated) await ctx.store.rescan();
    await retireProjects(repo, ctx.store);
  }

  let pushed = false;
  const before = await syncStatus(repo, known ? { dirty } : {});
  if (repo.dataRemote && conflicts.length === 0 && before.ahead > 0) {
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

export const commit = defineCommand({
  name: "commit",
  group: "setup",
  summary:
    "Make pending changes into one commit (when commit.mode is batch or manual). Pushes if push.mode is auto",
  input: z.object({ message: z.string().min(1).optional().describe("Commit message") }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    return withWriteLock(ctx.repo, async (entry) => {
      const warnings: string[] = [];
      if (ctx.config.push.mode === "auto") requireDataRemote(ctx);
      // やめた Project の残り（projects/）は、まとめ待ちの変更とは別のコミットで消す（git/retire-projects.ts）。
      // 先にまとめ待ちをコミットする：消すときに書き換えるファイルにまとめ待ちの変更があると消すのを見送るので、ここで必ず消せるようにする。
      // まとめ待ちがあるかは、ロックの入口で読んだ作業ツリーの変更で分かる（ここまでに書いていない。読まなかったときだけ聞く。t1075）
      const flushed = await flushPending(
        ctx,
        input.message,
        entry.state ? { dirty: Object.keys(entry.state.dirty).length > 0 } : {},
      );
      const committed = (await retireProjects(ctx.repo, ctx.store)) || flushed;
      let pushed = false;
      if (committed && ctx.repo.dataRemote && ctx.config.push.mode === "auto") {
        const r = await push(ctx.repo);
        if (r.ok) pushed = true;
        else warnings.push(`Cannot push. The next dg sync will send it again (${r.detail})`);
      }
      return ok({ committed, pushed }, undefined, warnings);
    });
  },
});

export const validate = defineCommand({
  name: "validate",
  group: "setup",
  summary:
    "Show unreadable files and inconsistent references. ok is false if there are errors. An unreadable review findings list (reviews/<ticket>.yaml) is a warning",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    await ctx.store.rescan();
    const issues = [
      ...ctx.store.issues,
      ...checkReferences(ctx.store),
      ...(await reviewListIssues(ctx.repo)),
    ];
    return ok({ ok: issues.every((i) => i.severity !== "error"), issues });
  },
});

export const adopt = defineCommand({
  name: "adopt",
  group: "setup",
  summary:
    "Adopt changes made outside dg in the data repository (uncommitted changes, and commits with no mark). If dg validate's checks find no errors, the current state becomes the baseline for later checks (uncommitted changes are committed as pending changes by the next dg commit or dg sync). If there are errors, nothing is adopted and VALIDATION_FAILED is returned. " +
    "To discard them, a person restores them in the deguboard worktree (.git/deguboard) with git restore --staged --worktree and git reset --keep <base HEAD> (the base HEAD appears in the check's text), then runs dg adopt to make the current state the baseline (for how agents handle this, see 'Changes outside dg' in dg guide overview)",
  input: z.object({}),
  write: true,
  needs: "store",
  ownsOutsideCheck: true,
  async run(ctx) {
    return withLock(ctx.repo.localDir, "write", async () => {
      // rebase の途中は取り込まない（dg の残りは取り消してから比べ、人が始めたものは止める。t753）
      await settleRebase(ctx.repo);
      const check = await checkOutside(ctx.repo, { underLock: true });
      if (check.kind !== "found") return ok({ adopted: false, commits: [], files: [] });
      await ctx.store.rescan();
      const issues = [...ctx.store.issues, ...checkReferences(ctx.store)];
      const errors = issues.filter((i) => i.severity === "error");
      if (errors.length > 0)
        throw new OperationError(
          "VALIDATION_FAILED",
          `Changes made outside dg have check errors, so they are not taken in (${describeOutside(check.changes)}). Fix or discard them, then run dg adopt again`,
          errors.map((i) => `${i.path}: ${i.message}`).join("\n"),
        );
      await recordBaseline(ctx.repo);
      return ok({ adopted: true, commits: check.changes.commits, files: check.changes.files });
    });
  },
});

export const lint = defineCommand({
  name: "lint",
  group: "setup",
  summary:
    "Point out missing or empty recommended body sections (## Summary and ## Acceptance criteria; the Japanese headings ## 概要 and ## 受け入れ条件 are also read), unfinished tickets left in a closed Epic, tickets that moved past todo or abandoned without being in an Iteration when lint.require_iteration is true (except done tickets in closed Epics), open Epics and Plans whose tickets are all finished, cycles across an open Plan's after and depends_on, two or more active Iterations, and in_progress and review tickets whose Iteration is not active (planned or closed), with the ways out to ask a person. It points out, once per ticket, the file paths in ## References (or ## 参考) of todo, in_progress, and review tickets that are not in the working tree where dg runs. A path is a word with a slash that ends in a file extension or a slash, or a word outside parentheses without a slash that ends in a common file extension (such as .md, .ts, .json, .yaml, or .toml; such a word is also looked for in the folder of the path before it on the same line). URLs, text in backquotes that has a space (such as `dg metrics show --help`), ticket IDs, globs, and names starting with @ are not paths. Write (new) right after the path of a file that the ticket will create, and it is not flagged. When the axes of the labels are on (labels.axes lists axes; not when it is not written or empty), it also points out the drift between the labels and their vocabulary: each name that tickets carry but the vocabulary does not have, once per name with the number of tickets (names that procedures attach, audit, audit-, retro-, and release-, are left out), vocabulary that no ticket carries, or that only one ticket carries after an Iteration closed later than the label was added, names that differ only in case, vocabulary whose axis is not in labels.axes, todo, in_progress, and review tickets that carry two or more labels of one axis, and tickets that carry a name merged into another. Gaps in implementation and fix Runs (an agent got to a PR with no implementation Run, except on a ticket started with no branch, whose work keeps no Run; a commit after a closed implementation Run that falls within no Run's window, or a commit after a review with no fix Run) only look at unfinished tickets and done tickets in Iterations that are not closed. Unchecked acceptance criteria on done tickets are not flagged",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    const issues: Issue[] = [];
    const warn = (path: string, id: string, code: string, message: string) =>
      issues.push({ severity: "warning", code, path, id, message });
    for (const doc of ctx.store.tickets.values()) {
      if (!hasBodySection(doc.body, "summary"))
        warn(doc.path, doc.id, "lint_summary_missing", "The body has no ## Summary (or ## 概要)");
      const acceptance = parseAcceptance(doc.body);
      if (acceptance === undefined)
        warn(
          doc.path,
          doc.id,
          "lint_acceptance_missing",
          "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
        );
      else if (acceptance.length === 0)
        warn(doc.path, doc.id, "lint_acceptance_empty", "The acceptance criteria have no items");
      if (ctx.store.config.lint.require_iteration && !doc.data.iteration) {
        const status = doc.data.status;
        const closedEpic =
          doc.data.epic !== undefined &&
          ctx.store.epics.get(doc.data.epic)?.data.status === "closed";
        if (status !== "todo" && status !== "abandoned" && !(status === "done" && closedEpic))
          warn(
            doc.path,
            doc.id,
            "lint_iteration_missing",
            `Moved to ${status} without being in an Iteration`,
          );
      }
    }
    for (const doc of ctx.store.epics.values()) {
      if (!hasBodySection(doc.body, "summary"))
        warn(doc.path, doc.id, "lint_summary_missing", "The body has no ## Summary (or ## 概要)");
    }
    // Epic・Plan の状態と、所属するチケットの状態の食い違い。Iteration は閉じると終わっていないチケットを外すので見ない
    const tickets = [...ctx.store.tickets.values()];
    const finished = (t: Doc<Ticket>) => isTerminal(t.data.status);
    const unfinished = (members: Doc<Ticket>[]) =>
      members
        .filter((t) => !finished(t))
        .map((t) => t.id)
        .join(", ");
    for (const doc of ctx.store.epics.values()) {
      const members = tickets.filter((t) => t.data.epic === doc.id);
      const left = unfinished(members);
      if (doc.data.status === "closed" && left)
        warn(
          doc.path,
          doc.id,
          "lint_epic_closed_unfinished",
          `Unfinished tickets ${left} remain in a closed Epic`,
        );
      if (doc.data.status === "open" && isFinishedSet(members.map((t) => t.data.status)))
        warn(
          doc.path,
          doc.id,
          "lint_epic_finished_open",
          "All tickets are finished, but the Epic is open",
        );
    }
    for (const doc of ctx.store.plans.values()) {
      if (doc.data.closed_at !== undefined || doc.data.tickets.length === 0) continue;
      if (isFinishedSet(doc.data.tickets.map((id) => ctx.store.tickets.get(id)?.data.status)))
        warn(
          doc.path,
          doc.id,
          "lint_plan_finished_open",
          "All tickets are finished, but the Plan is open",
        );
    }
    // 開いた Plan の after と depends_on をまたぐ循環（PL-3）。直接の編集や、終わったチケットを戻したことでできたものを拾う
    for (const doc of ctx.store.plans.values()) {
      if (doc.data.closed_at !== undefined) continue;
      const crossing = findCrossingCycle(ctx.store, doc.data.tickets, doc.data.after);
      if (crossing)
        warn(
          doc.path,
          doc.id,
          "lint_plan_wait_cycle",
          `after and depends_on form a cycle: ${cyclePath(crossing, true)}`,
        );
    }
    // active の Iteration はカンバンに 1 つ（IT-1）。同時の start や直接の編集・マージで 2 つになったものを拾う
    const active = sortedDocs([...ctx.store.iterations.values()]).filter(
      (doc) => doc.data.status === "active",
    );
    if (active.length >= 2) {
      const ids = active.map((d) => d.id).join(", ");
      for (const doc of active)
        warn(
          doc.path,
          doc.id,
          "lint_iteration_multiple_active",
          `There are ${active.length} active Iterations (${ids})`,
        );
    }
    // 作業中（in_progress・review）のチケットの Iteration は active（IT-4）。規則の前に作業中になったものや、直接の編集・マージで
    // 外れたものを拾う。出口は戻し（return）の決定（work-iteration-judge.ts）と同じものを案内する。戻しは Iteration を開始しないので、
    // planned でほかに active がないときも開始を人に頼む出口になる。Iteration のないチケットは lint_iteration_missing が見る
    for (const doc of tickets) {
      if (!WORK_STATUSES.includes(doc.data.status)) continue;
      const decision = workIterationDecision(ctx, "return", doc.id, doc.data.iteration);
      if (decision.kind === "reject")
        warn(
          doc.path,
          doc.id,
          "lint_iteration_not_active",
          `${doc.data.status} in ${doc.data.iteration} (${decision.state}), but ${WORK_ITERATION_RULE}. Ask a person which to do: ${decision.ways}`,
        );
    }
    // ラベルと語彙のずれ。軸がオフのボードは見ない。判定は model/label-lint.ts。チケットの指摘はチケットに、語彙の指摘は labels.yaml に置く
    for (const f of labelLintFindings(
      ctx.store.teamConfig.labels.axes,
      ctx.store.labels,
      tickets.map((t) => t.data),
      [...ctx.store.iterations.values()].map((d) => d.data),
    )) {
      const doc = f.ticket === undefined ? undefined : tickets.find((t) => t.id === f.ticket);
      if (doc) warn(doc.path, doc.id, f.code, f.message);
      else
        issues.push({ severity: "warning", code: f.code, path: LABELS_FILE, message: f.message });
    }
    // References のパスで今ないもの。拾い方と判定は model/reference-paths.ts。本文はチケットごとに 1 回だけ解析し、
    // あるかは dg を呼んだ作業ツリーで候補をまとめて調べる
    const refs = openTicketReferences(
      tickets.map((t) => ({ id: t.id, status: t.data.status, body: t.body })),
    );
    const candidates = referencePathCandidates(refs);
    const found = await Promise.all(
      candidates.map((p) => pathExists(path.join(ctx.repo.topLevel, p))),
    );
    const existing = new Set(candidates.filter((_, i) => found[i]));
    const ticketById = new Map(tickets.map((t) => [t.id, t]));
    for (const f of referencePathFindings(refs, existing)) {
      const doc = ticketById.get(f.ticket);
      if (doc) warn(doc.path, doc.id, f.code, f.message);
    }
    // 実装・手直しの Run の抜け（RN-5・RN-6）。判定は model/run-gaps.ts。ここは記録済みと実行中の Run を重ねずに集め、
    // 判定がコミットを要るチケットだけ作業ブランチのコミットを読む
    const runsByTicket = new Map<string, Run[]>();
    const seen = new Set<string>();
    for (const run of [
      ...[...ctx.store.runs.values()].map((r) => r.data),
      ...(await peekRunningRuns(ctx.repo)),
    ]) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      runsByTicket.set(run.ticket, [...(runsByTicket.get(run.ticket) ?? []), run]);
    }
    for (const doc of tickets) {
      const iterationStatus =
        doc.data.iteration === undefined
          ? undefined
          : ctx.store.iterations.get(doc.data.iteration)?.data.status;
      if (!inRunGapScope(doc.data, iterationStatus)) continue;
      const runs = runsByTicket.get(doc.id) ?? [];
      const commits =
        doc.data.branch !== undefined && runGapNeedsCommits(doc.data, runs)
          ? await branchCommitTimes(repoOfTicket(ctx, doc.data), doc.data.branch)
          : undefined;
      for (const f of runGapFindings({ ticket: doc.data, runs, commits }))
        warn(doc.path, doc.id, f.code, f.message);
    }
    return ok({ ok: issues.length === 0, issues });
  },
});

export const configShow = defineCommand({
  name: "config.show",
  group: "setup",
  summary:
    "Show settings filled in with defaults: the values each command uses, layered as personal overrides (deguboard-local/config.yaml) > team config.yaml > defaults",
  input: z.object({
    fields: z
      .boolean()
      .optional()
      .describe(
        "Also show, with the values, each leaf item's key, type, default, summary, description, example, empty (what an empty value does), option_descriptions, and scope (scope: team is team-only, local can be overridden personally), plus the team values, personal overrides, and the defaults of every item (in the form { config, team, local, defaults, fields }; used by the settings screen). remotes lists this clone's git remotes as { name, url }, with credentials (user:token@) removed from the URL. data_remotes has what the saved git.data_remote points to in this clone, for the team's value (team) and for the value in effect (config): kind url with the remote's name and url (from_code when git.data_remote is empty and git.remote's remote is used; a URL is matched by host and path, so an https URL and an ssh or scp-style URL of one repository count as the same), none (the data is not synced), missing (no remote has that name), or by_url (a URL that no remote of this clone points to). fields leaves out the perspectives of the retrospective (retro.perspectives), which are nested by perspective and written with dg retro; their default is in defaults. fields also leaves out the axes of the labels (labels.axes), written with dg label axis; label_axes_state has their state (undecided, off, or on, as in dg label axis list) and label_axis_candidates has the candidate axes that dg holds",
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    // 同じ文脈で config.set した後も今の値を出すよう、ctx.config（開いたときの写し）でなく store から読む
    const config = ctx.store.config;
    if (input.fields) {
      return ok<ConfigShowView | Config>({
        config,
        team: ctx.store.teamConfig,
        local: ctx.store.localConfig,
        defaults: defaultConfig(),
        fields: configFields(),
        label_axes_state: labelAxesState(ctx.store.teamConfig.labels.axes),
        label_axis_candidates: LABEL_AXIS_CANDIDATES,
        remotes: await listRemotes(ctx.repo),
        data_remotes: {
          team: await shownDataRemote(ctx.repo, ctx.store.teamConfig),
          config: await shownDataRemote(ctx.repo, config),
        },
      });
    }
    return ok<ConfigShowView | Config>(config);
  },
});

/** config のデータのリモートの値がこのクローンで指すもの（当たるリモートは findDataRemote と同じ決め方。リモートを足さない） */
async function shownDataRemote(
  repo: Pick<GitRepo, "topLevel">,
  config: Config,
): Promise<DataRemoteView | null> {
  const value = dataRemoteNameOf(config);
  return dataRemoteViewOf(config, value ? await findDataRemoteView(repo, value) : null);
}

/** config.show --fields の出力。設定画面が値・既定値・要約と説明・例・空のときの動き・選択肢ごとの説明・範囲・空にすると既定に戻るか（clears_to_default）を一度に読む */
export interface ConfigShowView {
  /** 個人 > チーム > 既定 を重ねた、各コマンドが使う値 */
  config: Config;
  /** チームの config.yaml を既定で補った値（個人の上書きを含まない） */
  team: Config;
  /** 個人の上書き（ドット区切りの項目名 → 値）。上書きできる項目でスキーマに合うものだけ */
  local: Record<string, unknown>;
  /**
   * どの値も既定のままの config（config.yaml が空のときの値）。葉の項目の既定は fields の default と同じ値で、
   * fields に入らない振り返りの観点（retro.perspectives）の既定もここで返す。画面は値がこれと同じときだけ、既定のままとして表示言語に訳す（UI-11）
   */
  defaults: Config;
  fields: ConfigField[];
  /**
   * チームのラベルの軸（labels.axes）の状態（model/label-axes.ts の labelAxesState。dg label axis list の state と同じ）。
   * 画面は書いていない（undecided）と `[]`（off）を自分で見分けず、これを出す
   */
  label_axes_state: LabelAxesState;
  /**
   * dg が持つラベルの軸の候補（model/label-axes.ts）。fields に入らないラベルの軸（labels.axes）は既定を持たないので、
   * 画面は軸の名前と説明がこの候補と同じときだけ、候補のままとして説明を表示言語に訳す（UI-11）
   */
  label_axis_candidates: readonly LabelAxisCandidate[];
  /**
   * このクローンのリモート（名前と、認証情報を落とした URL。git/repo.ts の listRemotes）。設定画面は git.remote・git.data_remote の欄の下に、
   * 欄の値が指すリモートの URL を出す（git.remote と、保存する前の git.data_remote の値を名前で引く）
   */
  remotes: RemoteView[];
  /**
   * 保存済みの git.data_remote がこのクローンで指すもの（model/config.ts の dataRemoteViewOf）。team はチームの値、
   * config は個人を重ねた値のもの。URL を手元のリモートと比べるのも、名前か URL かを見分けるのも core だけがして、
   * 設定画面は欄が保存済みの値のときにこれをそのまま出す
   */
  data_remotes: { team: DataRemoteView | null; config: DataRemoteView | null };
}

/** whoami の出力。操作している主体と、その人本人とみなす主体の ID */
export interface WhoamiView {
  /** 主体の ID（`eiki` か `eiki/agent`） */
  id: string;
  /** ユーザ名（`eiki`） */
  user: string;
  /** ユーザ名の出どころ（flag・env・git-config・user.name・os） */
  user_source: UserSource;
  kind: ActorKind;
  /** そのユーザ本人とみなす主体の ID（`eiki` と `eiki/agent`）。担当者が自分か自分の agent かはこれに含まれるかで決める */
  own_ids: string[];
}

export const whoami = defineCommand({
  name: "whoami",
  group: "setup",
  summary:
    "Show the acting actor (user name and where it came from, kind, and ID) and the ID of the actor treated as the person themselves",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    const { id, user, userSource, kind } = ctx.actor;
    return ok<WhoamiView>({ id, user, user_source: userSource, kind, own_ids: ownActorIds(user) });
  },
});

/** "true"/"false"/数字の文字列は値に直す（CLI から来る）。文字列の項目に合わなければ config.set は元の文字列で試し直す */
function coerce(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/** CLI から来た配列の項目。カンマ区切りで、空文字は空の配列 */
function splitList(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** 項目の名前を最上位と残りに分け、--local なら個人で上書きできる項目かも確かめる */
function splitKey(
  key: string,
  local: boolean,
): { top: string; rest: string[]; field?: ConfigField } {
  const [top, ...rest] = key.split(".");
  if (!top) throw new OperationError("VALIDATION_FAILED", "key is empty");
  const field = configFields().find((f) => f.key === key);
  if (local && field?.scope !== "local") {
    throw new OperationError(
      "VALIDATION_FAILED",
      `${key} cannot be set in personal settings`,
      field
        ? "This item is team-only. Drop --local and change the team's config.yaml"
        : `Not in the schema. Items you can override: ${configFields()
            .filter((f) => f.scope === "local")
            .map((f) => f.key)
            .join(", ")}`,
    );
  }
  return { top, rest, ...(field ? { field } : {}) };
}

/**
 * 入力の値を、スキーマに合う葉の値に直す。base（チームの値か、個人を重ねた値）に当てて確かめる。
 * 空にすると既定に戻る項目（ConfigField の clears_to_default。既定が空でない文字列の項目）を空にしたら undefined（キーを消して既定か、チームの値に戻す）。
 * どの項目がそうかは項目の定義だけが決め、ここでは型や既定値を見ない（設定画面も同じ値を読む）
 */
function resolveLeaf(
  key: string,
  rawValue: unknown,
  field: ConfigField | undefined,
  rest: string[],
  base: Config,
): unknown {
  const top = key.split(".")[0]!;
  // enum の項目は空文字・null と同じく、値を省いた（undefined）呼び出しも誤りとして弾く。
  // 通すと葉が undefined になり、スキーマの既定で補われて黙って既定に戻ってしまう（戻すのは config.unset）
  if (field?.type === "enum" && rawValue === undefined)
    throw new OperationError(
      "VALIDATION_FAILED",
      `Invalid value for ${key}`,
      `A value is required. Options: ${(field.options ?? []).join(", ")}`,
    );
  const clearsToDefault =
    field?.clears_to_default === true &&
    (rawValue === "" || rawValue === undefined || rawValue === null);
  // CLI の文字列は値に直したもの・元の文字列・カンマ区切りの配列の順に試す。元の文字列も試すので、文字列の項目に "2026"・"true" を入れられる
  const candidates: unknown[] = clearsToDefault ? [undefined] : [coerce(rawValue)];
  if (!clearsToDefault && typeof rawValue === "string")
    candidates.push(rawValue, splitList(rawValue));
  let error: z.ZodError | undefined;
  for (const leaf of candidates) {
    const next = nestedConfigValue((base as Record<string, unknown>)[top], rest, leaf);
    const probe = configSchema.safeParse({ ...base, [top]: next });
    if (probe.success) return leaf;
    error ??= probe.error;
  }
  throw new OperationError(
    "VALIDATION_FAILED",
    `Invalid value for ${key}`,
    z.prettifyError(error!),
  );
}

const LOCAL_FILE_NOTE =
  "Personal settings are in <git-common-dir>/deguboard-local/config.yaml (not put into Git, and never committed or pushed). Only items that can be overridden personally (scope is local in config show --fields) are read there, and values are read in the order personal > team > default";
const LOCAL_SET_DESCRIPTION = `Write to personal settings instead of the team's config.yaml. ${LOCAL_FILE_NOTE}`;
const LOCAL_UNSET_DESCRIPTION = `Remove the personal override and return to the team's value. ${LOCAL_FILE_NOTE}`;

/**
 * チームのデータの置き場所（git.data_remote・git.data_branch）を変える書き込みは、commit.mode によらずすぐコミットして、今の置き場所へ push する。
 * まとめ待ちに残すと、次のコマンドは新しい置き場所を使うので、元の置き場所に変更が届かず、元の置き場所を使うクローンが移ったことを知れない
 */
function moveOptions(key: string): { immediate?: true } {
  return key === "git.data_remote" || key === "git.data_branch" ? { immediate: true } : {};
}

/**
 * チームの config.yaml を変えるのは、カンバンの管理の操作（Workflow の governance.config）。個人の設定（--local）は
 * 自分のマシンだけの値なので判定しない。書き込みのロックの中（取り込んだ後の Workflow）で呼ぶ
 */
function requireTeamConfig(
  ctx: CommandContext,
  command: "config.set" | "config.unset",
  input: PermissionInput & { key: string },
): void {
  requireOperation(
    ctx,
    { command, governs: "config" },
    input,
    `changing the team's setting ${input.key}`,
  );
}

/** チームの設定の書き込みの扱い。承認者と強制の理由は、その操作のコミットに残す（まとめ待ちにしない） */
function teamWriteOptions(input: PermissionInput & { key: string }): { immediate?: true } {
  return hasRecord(input) ? { immediate: true } : moveOptions(input.key);
}

/** チームの config.yaml を変える操作のヘルプの決まり（個人の設定の --local を除く）。--local を持たない dg config branching set もこれを使う */
export const TEAM_GOVERNANCE_NOTE =
  "Changing the team's config.yaml is judged by the Workflow's governance.config (dg workflow show gives its value; see dg workflow show --help for the values): an agent passes --approved-by after a person approved the change, and the approver is recorded in the commit message (--auto goes ahead without asking only when the value is ask_unless_auto).";

/** dg config set と dg config unset のヘルプの決まり。--local を持つので、個人の設定が判定されないことを足す */
export const TEAM_CONFIG_NOTE = `${TEAM_GOVERNANCE_NOTE} Personal settings (--local) are not judged`;

/** config.set と config.unset のヘルプに足す、git.base_branch を変えるときの書き込みの案内（pinBaseBeforeChange） */
export const BASE_PIN_NOTE =
  "A change to the team's git.base_branch also writes, in the same commit, the previous value as base to the tickets in progress or in review that have no base recorded, so that work already started keeps its base (the result's warnings list them). ";

export const configSet = defineCommand({
  name: "config.set",
  positionals: ["key", "value"],
  group: "setup",
  summary:
    "Change one item of config.yaml (point to it with dots, like commit.mode). Separate array items with commas, and set an empty string to empty the list. For a non-empty string default (such as priority.*; clears_to_default is true in config show --fields), an empty string returns it to the default. For items with choices (such as commit.mode), empty, null, and omitted values are rejected. For number items (such as work.parallel), a string of digits is turned into a number, and values out of range are rejected. --local writes to personal settings. The perspectives of the retrospective (retro.perspectives) are not written here but with dg retro perspective and dg retro metric, and the axes of the labels (labels.axes) with dg label axis set. Returns the value that was written: the team value, or the value layered with personal settings. " +
    BASE_PIN_NOTE +
    "A new prefix in git.label_prefixes is rejected (VALIDATION_FAILED) when a branch with the same name exists in the repository or on the code remote. " +
    TEAM_CONFIG_NOTE,
  input: z.object({
    key: z.string().min(1).describe("Item. Example: commit.mode"),
    value: z.unknown().describe("Value"),
    local: z.boolean().optional().describe(LOCAL_SET_DESCRIPTION),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    // 振り返りの観点は観点ごとの入れ子で、1 つの値では書けない（指標の定義は数え方と出どころが揃って 1 つ）。
    // --local の分岐より先に弾く。後に置くと --local では splitKey の「スキーマにない」の案内になり、dg retro に辿り着けない
    if (input.key === "retro" || input.key.startsWith("retro."))
      throw new OperationError(
        "VALIDATION_FAILED",
        `${input.key} cannot be set with config set`,
        "Write the perspectives of the retrospective with dg retro perspective, dg retro metric, and dg retro remove (dg config unset retro.perspectives returns to the defaults)",
      );
    // ラベルの軸も軸ごとの入れ子（名前と説明が揃って 1 つ）なので、同じく --local の分岐より先に弾いて専用のコマンドを案内する
    if (input.key === "labels" || input.key.startsWith("labels."))
      throw new OperationError(
        "VALIDATION_FAILED",
        `${input.key} cannot be set with config set`,
        "Write the axes of the labels with dg label axis set and dg label axis remove (dg config unset labels.axes returns to not decided)",
      );
    if (input.local) {
      rejectUnjudgedAuto(ctx, input, "changing a personal setting");
      // 個人の設定は Git 管理外なので withWrite（取り込み・コミット・push）を通さず、同じマシンの書き込みの排他だけ取る
      const written = await withLock(ctx.repo.localDir, "write", async () => {
        const { rest, field } = splitKey(input.key, true);
        const leaf = resolveLeaf(input.key, input.value, field, rest, ctx.store.config);
        rejectRemoteCredentials(input.key, leaf);
        const notes = await requireDataRemoteNoneAllowed(ctx, input.key, leaf, "local");
        return { config: await ctx.store.writeLocalConfig(input.key, leaf), notes };
      });
      return ok(written.config, undefined, written.notes);
    }
    // 変更からやり直すと mutate がもう一度走るので、知らせは最後に通った回のものを使う
    let notes: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        const { top, rest, field } = splitKey(input.key, false);
        // チームの値を元にする（個人の上書きを重ねた値を元にすると、上書きがチームのファイルに写ってしまう）。
        // 戻りも書いたチームの値（writeConfig）。重ねた値を返すと、個人の上書きがある項目で保存が効かなかったように見える
        const team = ctx.store.teamConfig;
        const leaf = resolveLeaf(input.key, input.value, field, rest, team);
        rejectRemoteCredentials(input.key, leaf);
        requireTeamConfig(ctx, "config.set", input);
        // 取り込んだ後（即時の書き込みは mutate の前に fetch する）の追跡 ref で、データのブランチがリモートにあるかを見る
        notes = await requireDataRemoteNoneAllowed(ctx, input.key, leaf, "team");
        const value = nestedConfigValue((team as Record<string, unknown>)[top], rest, leaf);
        notes = [...notes, ...(await pinBaseBeforeChange(ctx, input.key, leaf))];
        await requirePrefixesFree(ctx, input.key, leaf);
        return ctx.store.writeConfig({ [top]: value });
      },
      {
        message: `Change config ${input.key}${recordNote(ctx, input)}`,
        ...teamWriteOptions(input),
        // データのリモートをなしにする変更は、今のデータのリモートへ push しない：通るのはデータのブランチがリモートにないボードだけで、
        // push すると、手元だけに置くと決めたボードをリモートに出してしまう（知らせる相手のクローンもない）
        ...(input.key === "git.data_remote" && input.value === NO_DATA_REMOTE
          ? { push: false as const }
          : {}),
      },
    );
    return ok(result.value, result.write, notes);
  },
});

/**
 * 認証情報（`user:token@`）を含む URL を git.data_remote に書かせない（全入口の dg config set。設定画面の保存もここを通る）。
 * チームの config はデータを読める全員に共有され、個人の設定も平文のファイルに残る。文には書かれた値を出さない
 */
function rejectRemoteCredentials(key: string, value: unknown): void {
  if (key !== "git.data_remote" || typeof value !== "string" || !remoteUrlHasCredentials(value))
    return;
  throw new OperationError(
    "VALIDATION_FAILED",
    "git.data_remote cannot hold a URL that carries credentials (a user name and token or password before @): the config is a plain file, and the team's one is shared with everyone who can read the data",
    `Write the URL without them (${displayRemoteUrl(value)}) and keep the credentials in git's credential helper, or use an SSH URL`,
  );
}

/**
 * git.data_remote を none にする dg config set を、判定（data-remote-none.ts の decideDataRemoteNone）に通す。
 * 拒むときは VALIDATION_FAILED で次の手を案内し、通すときは結果に足す知らせを返す。ほかの項目と値では何もしない
 */
async function requireDataRemoteNoneAllowed(
  ctx: CommandContext,
  key: string,
  value: unknown,
  scope: "team" | "local",
): Promise<string[]> {
  const decision = decideDataRemoteNone({
    key,
    value,
    scope,
    // 事実を読むのは git.data_remote を書くときだけ（ほかの項目の書き込みに git の起動を足さない）
    sharedOn: key === "git.data_remote" ? await sharedDataTarget(ctx) : null,
  });
  if (decision.kind === "reject")
    throw new OperationError("VALIDATION_FAILED", decision.message, decision.hint);
  return decision.kind === "allow" ? decision.warnings : [];
}

/**
 * チームの git.base_branch を変える書き込みの中で、base の記録がない作業中のチケットに前の値を書き込み、知らせを返す（TK-15）。
 * 記録のないチケットは既定を base として読むので、書かずに変えると、始めた作業の base が新しい既定へ動く。
 * 同じ書き込み（同じコミット）に入れ、設定だけが先に届くことをなくす。ほかの項目と、値が変わらない書き込みでは何もしない
 */
export async function pinBaseBeforeChange(
  ctx: CommandContext,
  key: string,
  next: unknown,
): Promise<string[]> {
  if (key !== "git.base_branch") return [];
  const previous = ctx.store.teamConfig.git.base_branch;
  if (next === previous) return [];
  const pinned = await pinDefaultBase(ctx.store, previous);
  return pinned.length === 0
    ? []
    : [
        `Recorded the previous git.base_branch (${previous}) as the base of the tickets in progress or in review that had none: ${pinned.join(", ")}. To move one to another base, use dg ticket update <ticket> --base`,
      ];
}

/**
 * チームの git.label_prefixes を書く書き込みの中で、新しく書く接頭辞と同じ名前のブランチがあれば拒む（ST-3）。
 * git は `hotfix` と `hotfix/t12-x` を同時に持てないので、書かせると、その決まりに当たるチケットの作業ブランチを作れなくなる。
 * どれを拒むかは model/branch-prefix.ts の blockedPrefixes が決め、ここはブランチがあるかを読んで渡す。ほかの項目では何もしない
 */
export async function requirePrefixesFree(
  ctx: CommandContext,
  key: string,
  next: unknown,
): Promise<void> {
  if (key !== "git.label_prefixes" || !Array.isArray(next)) return;
  const entries = next.filter((entry): entry is string => typeof entry === "string");
  const previous = ctx.store.teamConfig.git.label_prefixes;
  // 事実を読むのは、新しい接頭辞があるときだけ（前からある接頭辞だけの書き込みに git の起動を足さない）
  const added = blockedPrefixes(previous, entries, prefixesOf(entries));
  if (added.length === 0) return;
  const blocked = blockedPrefixes(previous, entries, await existingBranches(ctx.repo, added));
  if (blocked.length > 0) throw prefixBranchExistsError(blocked);
}

/**
 * 書く接頭辞（blocked。blockedPrefixes が返したもの）と同じ名前のブランチがあって拒むときのエラー。preset を渡すと dg init が
 * プリセットを書くとき、省くと config set（requirePrefixesFree）の文にする
 */
function prefixBranchExistsError(blocked: readonly string[], preset?: string): OperationError {
  const names = blocked.join(", ");
  const clash = `a branch with the same name exists, and git cannot hold both ${blocked[0]} and ${blocked[0]}/<id>-<value>`;
  const rename = (verb: "Rename" | "rename") =>
    `${verb} or delete the branch ${names} (in the repository and on the code remote)`;
  return preset === undefined
    ? new OperationError(
        "VALIDATION_FAILED",
        `git.label_prefixes cannot use the prefix ${names}: ${clash}`,
        `Choose another prefix, or ${rename("rename")}, then set the rule again`,
      )
    : new OperationError(
        "VALIDATION_FAILED",
        `The ${preset} preset writes the work branch prefix ${names} (git.label_prefixes), but ${clash}`,
        `${rename("Rename")} and run dg init again, or run dg init with another preset`,
      );
}

export const configUnset = defineCommand({
  name: "config.unset",
  positionals: ["key"],
  group: "setup",
  summary:
    "Remove one item from config.yaml and return it to the default (point to it with dots, like commit.mode). With --local, remove the personal override and return to the team value. Returns the value that was written: the team value, or the value layered with personal settings. " +
    BASE_PIN_NOTE +
    TEAM_CONFIG_NOTE,
  input: z.object({
    key: z.string().min(1).describe("Item. Example: commit.mode"),
    local: z.boolean().optional().describe(LOCAL_UNSET_DESCRIPTION),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    if (input.local) {
      rejectUnjudgedAuto(ctx, input, "changing a personal setting");
      const config = await withLock(ctx.repo.localDir, "write", async () => {
        splitKey(input.key, true);
        return ctx.store.writeLocalConfig(input.key, undefined);
      });
      return ok(config);
    }
    // 変更からやり直すと mutate がもう一度走るので、知らせは最後に通った回のものを使う
    let notes: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        const { top, rest } = splitKey(input.key, false);
        requireTeamConfig(ctx, "config.unset", input);
        const team = ctx.store.teamConfig as Record<string, unknown>;
        // 既定に戻すのも git.base_branch を変える書き込み（config.set と同じ）
        notes = await pinBaseBeforeChange(ctx, input.key, defaultConfig().git.base_branch);
        return ctx.store.writeConfig({ [top]: nestedConfigValue(team[top], rest, undefined) });
      },
      {
        message: `Reset config ${input.key} to the default${recordNote(ctx, input)}`,
        ...teamWriteOptions(input),
      },
    );
    return ok(result.value, result.write, notes);
  },
});

export const setupCommands = [
  init,
  sync,
  commit,
  validate,
  adopt,
  lint,
  configShow,
  configSet,
  configUnset,
  whoami,
];
