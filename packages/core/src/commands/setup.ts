// 用意：init・commit・validate・adopt・whoami。
// 同期と照合（sync）は sync.ts、食い違いの指摘（lint）は lint.ts、設定の読み書き（config）は同じ commands/ の config.ts に置き、
// ここは一覧（setupCommands）に並べるだけにする

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { OperationError } from "../errors.js";
import { readInitBaseFacts } from "../git/default-branch.js";
import { withLock } from "../git/lock.js";
import {
  describeOutside,
  inspectOutsideLocked,
  recordBaseline,
  worktreeChanges,
} from "../git/outside.js";
import { committedMarkersError, unresolvedError } from "../git/unresolved-judge.js";
import { settleRebase } from "../git/rebase.js";
import { findDataRemote, listRemotes } from "../git/repo.js";
import { ensureGitattributes, ensureMergeDriver } from "../git/merge.js";
import { push, requireUnpushedUnmarked } from "../git/sync.js";
import { flushPending, requireDataRemote, withWrite, withWriteLock } from "../git/write.js";
import { ownActorIds, type ActorKind, type UserSource } from "../model/actor.js";
import { DATA_REMOTE_NAME, displayRemoteUrl } from "../model/remote-url.js";
import {
  dataRemoteNameOf,
  DEFAULT_DATA_BRANCH,
  DEFAULT_REMOTE,
  NO_DATA_REMOTE,
} from "../model/config.js";
import {
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_PRESETS,
  BRANCHING_SUMMARIES,
  BRANCHING_UNITS,
  DEFAULT_BRANCHING,
  presetValuesOf,
} from "../model/branching.js";
import { reviewListIssues } from "../run/review-list.js";
import { pathExists } from "../storage/exists.js";
import { checkReferences } from "../storage/integrity.js";
import { CONFIG_FILE, WORKFLOW_FILE } from "../storage/paths.js";
import { REMOVED_CONFIG_KEYS, removedConfigIssues } from "../storage/removed-config-keys.js";
import { defaultWorkflowFile } from "../workflow/resolve.js";
import {
  dataBranchOnCodeRemote,
  decideInitBase,
  type InitBaseDecision,
} from "./base-missing-judge.js";
import { unusedValueRejection } from "./branching-set-judge.js";
import { configSet, configShow, configUnset } from "./config.js";
import { initDataRemoteProblem, initNoneRecord, initNotes } from "./data-remote-none.js";
import { defineCommand, ok } from "./define.js";
import { lint } from "./lint.js";
import { sharedDataTarget } from "./shared-data-target.js";
import { sync } from "./sync.js";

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
        "Base of the branching mode (config's git.base_branch) on a new board; dg config branching set --help tells what it is in each mode. When omitted, it is main; on a repository where neither the clone nor the code's remote has a branch named main, it is the remote's default branch when that can be read and is not a branch for kanban data (deguboard, or this board's data branch unless the data is kept in a repository other than the code's); the warnings name the branch written. Otherwise it is main, with a warning that tells what to do before the first claim",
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
    // 新しいボードに書く base の決定（--base-branch を渡さないときだけ読む）。書き込みのやり直しの回は、最初に読んだ事実で決めたまま使う
    let baseDecision: InitBaseDecision | undefined;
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
          // --base-branch を渡さないとき、モードの既定の base（main）のブランチが手元にもコードのリモートにもなければ、
          // リモートの既定のブランチを書く（決定は base-missing-judge.ts の decideInitBase。既定のブランチが master などの
          // リポジトリで、最初の claim が作業ブランチを切れないまま進むのを防ぐ）
          const fallback = presetValuesOf(presetName, { unit: input.unit }).git.base_branch;
          const { codeRemote, dataRemote, dataBranch } = ctx.repo;
          baseDecision ??= decideInitBase(
            input.base_branch !== undefined
              ? { given: input.base_branch, fallback, fallbackExists: false, unborn: false }
              : {
                  fallback,
                  dataBranch: dataBranchOnCodeRemote({
                    codeRemote,
                    dataRemote,
                    dataBranch,
                    // 同じ名前か、データのリモートがなければ URL は見ない
                    remotes:
                      dataRemote === null || dataRemote === codeRemote
                        ? []
                        : await listRemotes(ctx.repo),
                  }),
                  ...(await readInitBaseFacts(ctx.repo, fallback)),
                },
          );
          const preset = presetValuesOf(presetName, { base: baseDecision.base, unit: input.unit });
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
        ...(newConfig && baseDecision?.note ? [baseDecision.note] : []),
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
        // 前からあるまだ送っていないコミットに競合の印が残っていれば送らない（今のコミットが直していれば通る。SY-10）
        await requireUnpushedUnmarked(ctx.repo);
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
    "Adopt changes made outside dg in the data repository (uncommitted changes, and commits with no mark). If dg validate's checks find no errors, the current state becomes the baseline for later checks (uncommitted changes are committed as pending changes by the next dg commit or dg sync). If there are errors, nothing is adopted and VALIDATION_FAILED is returned. While files hold an unresolved conflict (git lists them as unmerged, or conflict markers remain in them), or the committed config.yaml holds conflict markers, nothing is adopted and SYNC_CONFLICT is returned with the steps to resolve them. " +
    "To discard them, a person restores them in the deguboard worktree (.git/deguboard) with git restore --staged --worktree and git reset --keep <base HEAD> (the base HEAD appears in the check's text), then runs dg adopt to make the current state the baseline (for how agents handle this, see 'Changes outside dg' in dg guide overview)",
  input: z.object({}),
  write: true,
  needs: "store",
  ownsOutsideCheck: true,
  async run(ctx) {
    return withLock(ctx.repo.localDir, "write", async () => {
      // rebase の途中は取り込まない（dg の残りは取り消してから比べ、人が始めたものは止める。t753）
      await settleRebase(ctx.repo);
      // 解いていない競合の残るファイルは取り込まない（基準にすると、外の変更として見つからなくなる。書き込みの入口と同じ失敗にする）
      const { check, state } = await inspectOutsideLocked(ctx.repo);
      const { unresolved, committed } = state ?? (await worktreeChanges(ctx.repo));
      if (unresolved.length > 0) throw unresolvedError(unresolved);
      if (committed.length > 0) throw committedMarkersError(committed, "writes");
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
