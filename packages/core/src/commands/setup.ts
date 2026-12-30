// 用意：init・commit・validate・adopt・lint・config（show・set・unset。branching は branching.ts）・whoami。
// 同期と照合（sync）は sync.ts に置き、ここは一覧（setupCommands）に並べるだけにする

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { OperationError } from "../errors.js";
import { branchCommitTimes } from "../git/facts.js";
import { withLock } from "../git/lock.js";
import { checkOutside, describeOutside, recordBaseline } from "../git/outside.js";
import { settleRebase } from "../git/rebase.js";
import {
  findDataRemote,
  findDataRemoteView,
  hasDataRemoteRef,
  listRemotes,
  type GitRepo,
  type RemoteView,
} from "../git/repo.js";
import { ensureGitattributes, ensureMergeDriver } from "../git/merge.js";
import { push } from "../git/sync.js";
import { flushPending, requireDataRemote, withWrite, withWriteLock } from "../git/write.js";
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
import type { Run } from "../model/run.js";
import { hasBodySection, parseAcceptance, type Ticket } from "../model/ticket.js";
import {
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_PRESETS,
  BRANCHING_SUMMARIES,
  BRANCHING_UNITS,
  DEFAULT_BRANCHING,
  presetValuesOf,
} from "../model/branching.js";
import { peekRunningRuns } from "../run/record.js";
import { reviewListIssues } from "../run/review-list.js";
import type { Doc } from "../storage/documents.js";
import { pathExists } from "../storage/exists.js";
import { checkReferences } from "../storage/integrity.js";
import type { Issue } from "../storage/issue.js";
import { CONFIG_FILE, LABELS_FILE, WORKFLOW_FILE } from "../storage/paths.js";
import { REMOVED_CONFIG_KEYS, removedConfigIssues } from "../storage/removed-config-keys.js";
import { cyclePath, findCrossingCycle } from "../storage/wait-cycle.js";
import { defaultWorkflowFile } from "../workflow/resolve.js";
import { unusedValueRejection } from "./branching-set-judge.js";
import {
  decideDataRemoteNone,
  initDataRemoteProblem,
  initNoneRecord,
  initNotes,
} from "./data-remote-none.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import {
  hasRecord,
  permissionFields,
  recordNote,
  rejectUnjudgedAuto,
  requireOperation,
  type PermissionInput,
} from "./permission.js";
import { sync } from "./sync.js";
import { pinDefaultBase, repoOfTicket } from "./ticket-base.js";
import { workIterationDecision } from "./work-iteration.js";
import { WORK_ITERATION_RULE, WORK_STATUSES } from "./work-iteration-judge.js";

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
        "Base of the branching mode (config's git.base_branch) on a new board; dg config branching set --help tells what it is in each mode. Defaults to main when omitted",
      ),
    branching: z
      .enum(BRANCHING_PRESETS)
      .optional()
      .describe(
        `Mode of the branching strategy, whose values a new board writes to config (${BRANCHING_CONFIG_KEYS_TEXT}). ${BRANCHING_PRESETS.map((p) => `${p}: ${BRANCHING_SUMMARIES[p]}`).join(". ")}. Defaults to ${DEFAULT_BRANCHING}. Change the mode and its values afterwards with dg config branching set (all of them together) or dg config set (one item). --base-branch and --unit, when given, replace the mode's default values before they are written. Has no effect when the board already has a config (a warning says so)`,
      ),
    unit: z
      .enum(BRANCHING_UNITS)
      .optional()
      .describe(
        `What gets its own feature branch (config's git.branching.unit), with --branching feature. Defaults to ${BRANCHING_UNITS[0]}. Rejected without --branching feature`,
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
    const presetName = input.branching ?? DEFAULT_BRANCHING;
    const unused = unusedValueRejection(presetName, { unit: input.unit });
    if (unused) throw new OperationError("VALIDATION_FAILED", unused.message, unused.how);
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
          // --base-branch と --unit は、プリセットのモードの値を替えてから値を作る
          const preset = presetValuesOf(presetName, { base: input.base_branch, unit: input.unit });
          const { base_branch: baseBranch, ...presetRules } = preset.git;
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
      // まとめ待ちがあるかは、ロックの入口で読んだ作業ツリーの変更で分かる（ここまでに書いていない。読まなかったときだけ聞く。t1075）
      const committed = await flushPending(
        ctx,
        input.message,
        entry.state ? { dirty: Object.keys(entry.state.dirty).length > 0 } : {},
      );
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
    "Show unreadable files and inconsistent references. ok is false if there are errors. An unreadable review findings list (reviews/<ticket>.yaml) is a warning. " +
    `So is an item that dg no longer uses (${REMOVED_CONFIG_KEYS.join(", ")}) left in the team's config.yaml with a value (an empty list and null are not reported, nor an empty string in an agent's model, which meant models.<tier>): the warning names the item and the command that removes it, and for an agent's model, how to move the value to models.<tier>`,
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    await ctx.store.rescan();
    const issues = [
      ...ctx.store.issues,
      // store.issues には入れない：VS Code の状態の表示が、その件数を読めないファイルの数として出す
      ...removedConfigIssues(ctx.store.teamConfig),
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
    "Show settings filled in with defaults: the values each command uses, layered as personal overrides (deguboard-local/config.yaml) > team config.yaml > defaults. " +
    `An item that dg no longer uses (${REMOVED_CONFIG_KEYS.join(", ")}) left in the team's config.yaml with a value (not an empty list or null, nor an empty string in an agent's model) is named in a warning with the command that removes it, and for an agent's model, how to move the value to models.<tier> (dg validate shows the same warning)`,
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
    const warnings = removedConfigIssues(ctx.store.teamConfig).map(
      (i) => `${i.path}: ${i.message}`,
    );
    if (input.fields) {
      return ok<ConfigShowView | Config>(
        {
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
        },
        undefined,
        warnings,
      );
    }
    return ok<ConfigShowView | Config>(config, undefined, warnings);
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
        // 値はチームの値に当てて確かめる（個人の上書きを重ねた値だと、上書きしだいで通るかどうかが変わる）。
        // 戻りも書いたチームの値（writeConfig）。重ねた値を返すと、個人の上書きがある項目で保存が効かなかったように見える
        const team = ctx.store.teamConfig;
        const leaf = resolveLeaf(input.key, input.value, field, rest, team);
        rejectRemoteCredentials(input.key, leaf);
        requireTeamConfig(ctx, "config.set", input);
        // 取り込んだ後（即時の書き込みは mutate の前に fetch する）の追跡 ref で、データのブランチがリモートにあるかを見る
        notes = await requireDataRemoteNoneAllowed(ctx, input.key, leaf, "team");
        notes = [...notes, ...(await pinBaseBeforeChange(ctx, input.key, leaf))];
        return writeTeamItem(ctx, top, rest, leaf);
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
 * チームの config.yaml の 1 項目だけを置き換える（leaf が undefined なら消す）。config.set と config.unset の書き込み。
 * 元にするのはファイルに書いてあるとおりの値。既定で補った値（teamConfig）を元にすると、同じ節のほかの項目の既定値まで
 * ファイルに残り、後の版で既定が変わっても、なくした項目になっても、人が決めた値に見える
 */
async function writeTeamItem(
  ctx: CommandContext,
  top: string,
  rest: string[],
  leaf: unknown,
): Promise<Config> {
  const raw = await ctx.store.readTeamConfigRaw();
  return ctx.store.writeConfig({ [top]: nestedConfigValue(raw[top], rest, leaf) });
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
        // 既定に戻すのも git.base_branch を変える書き込み（config.set と同じ）
        notes = await pinBaseBeforeChange(ctx, input.key, defaultConfig().git.base_branch);
        return writeTeamItem(ctx, top, rest, undefined);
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
