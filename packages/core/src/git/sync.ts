// 取り込み・push・同期状態（SY-2、SY-4、UI-6）

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import {
  attributesFile,
  BODY_FIELD,
  isMergeDriverPath,
  MERGE_LOG_ENV,
  MERGE_PREFER_ENV,
  mergeBase,
  mergeDocuments,
  type ResolvedField,
} from "./merge.js";
import { DG_COMMIT_TRAILER, inspectOutsideLocked, recordBaseline } from "./outside.js";
import { abortRebase, markRebase, unmarkRebase } from "./rebase.js";
import { dataRemoteRef, type GitRepo } from "./repo.js";
import { type ExecResult, GitError, runGit } from "./run.js";
import { nextSyncCountStep, type SyncCountAttempt, type SyncCountFacts } from "./sync-judge.js";
import { judgeIntegration, UNRESOLVED_REMEDY } from "./unresolved-judge.js";
import { LOCAL_DATA_BRANCH } from "./worktree.js";

export interface SyncStatus {
  /** 未 push のコミット数 */
  ahead: number;
  /** 取り込んでいないリモートのコミット数 */
  behind: number;
  /** 未コミットの変更があるか */
  dirty: boolean;
  remote: string | null;
}

/** dg sync --resolve で競合したフィールドに採る側（SY-4）。remote はリモートの値、local はローカルのコミットの値 */
export type ResolveSide = "remote" | "local";

export type FetchResult = { ok: true; remoteBranch: boolean } | { ok: false; detail: string };
/**
 * head は取り込みの後の HEAD。rebase の後に読んだときだけ入る（取り込むものがなく rebase を始めなかったときは入らず、HEAD は動いていない）。
 * 呼び出し側は、次に HEAD を動かすまで rev-parse HEAD の代わりに使える（t1075）
 */
export type IntegrateResult =
  | { ok: true; changed: boolean; head?: string }
  /**
   * uncommitted は、コミットしていない変更（autostash で退けたもの）が取り込んだ変更とぶつかったとき。手元のコミットは
   * ぶつかっていない。どちらの競合でも、HEAD と作業ツリーは取り込む前に戻っている
   */
  | { ok: false; conflicts: string[]; uncommitted?: true };
/** 取り込みでドライバが解いた 1 件と、そのファイル（integrateLogged の結果） */
export type ResolvedFile = ResolvedField & { file: string };
export type PushResult =
  | { ok: true }
  | { ok: false; reason: "rejected" | "unreachable"; detail: string };

/**
 * integrate の呼び出し側が、同じ書き込みのロックの中で既に確かめたこと（t1046）。確かめた後に HEAD を動かした
 * （コミット・rebase・reset）なら渡さない
 */
export interface IntegrateKnown {
  /** 今の HEAD で requireRelatedHistory を済ませ、追跡 ref（dataRemoteRef）があると確かめた */
  related?: boolean;
  /** 今の HEAD */
  head?: string;
}

const git = (repo: GitRepo, args: string[], opts: Parameters<typeof runGit>[2] = {}) =>
  runGit(repo.dataDir, args, { localDir: repo.localDir, ...opts });

/**
 * データのブランチ（repo.dataBranch）だけを取り込む。同じリモートのほかのブランチ（ほかのカンバンのデータ）は取り込まない。
 * リモートにまだなければ remoteBranch: false。timeoutMs を過ぎたら届かないときと同じ失敗
 */
export async function fetchData(repo: GitRepo, timeoutMs = 60_000): Promise<FetchResult> {
  if (!repo.dataRemote) return { ok: true, remoteBranch: false };
  const result = await remoteGit(
    repo,
    ["fetch", repo.dataRemote, `refs/heads/${repo.dataBranch}:${dataRemoteRef(repo)}`],
    timeoutMs,
  );
  if (result.code === 0) return { ok: true, remoteBranch: true };
  if (/couldn't find remote ref/i.test(result.stderr)) return { ok: true, remoteBranch: false };
  return { ok: false, detail: result.stderr.trim() };
}

/** 作業ブランチの照合に使うので、コードのリモートのすべてのブランチを取り込む（消えたブランチは prune）。失敗は理由を返す */
async function fetchCode(repo: GitRepo): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (!repo.codeRemote) return { ok: true };
  const result = await remoteGit(repo, ["fetch", "--prune", repo.codeRemote], 120_000);
  return result.code === 0 ? { ok: true } : { ok: false, detail: result.stderr.trim() };
}

/**
 * sync の取得：データ（データのブランチ）をデータのリモートから、作業ブランチをコードのリモートから取り込む。
 * 2 つが同じリモートなら 1 回の fetch で済ませる（ほかのカンバンのデータのブランチも追跡 ref には入るが、取り込むのは dataRemoteRef だけ）。別のリモートのとき、結果はデータの取得のもので、
 * コードの取得だけが失敗したら codeDetail に理由を入れる（データの取り込みと push は続け、照合は手元の ref で行う）
 */
export async function fetchAll(repo: GitRepo): Promise<FetchResult & { codeDetail?: string }> {
  if (repo.dataRemote !== repo.codeRemote) {
    const [data, code] = [await fetchData(repo), await fetchCode(repo)];
    return data.ok && !code.ok ? { ...data, codeDetail: code.detail } : data;
  }
  const code = await fetchCode(repo);
  if (!code.ok) return code;
  if (!repo.dataRemote) return { ok: true, remoteBranch: false };
  const has = await git(repo, ["show-ref", "--verify", "--quiet", dataRemoteRef(repo)], {
    allowFailure: true,
  });
  return { ok: true, remoteBranch: has.code === 0 };
}

export async function headSha(repo: GitRepo): Promise<string> {
  return (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
}

/**
 * 未コミットの変更があるか。追跡しないファイルは、git の設定（status.showUntrackedFiles）によらず数える：
 * 外の変更の確かめ（outside.ts の dirtyFiles）が数え、コミット（commitAll の add -A）が入れるものと揃える。
 * dirtyFiles の件数が 0 でないことと同じ答えになるので、呼び出し側は読んだ dirtyFiles で代えてよい（t1046）
 */
export async function isDirty(repo: GitRepo): Promise<boolean> {
  const out = await git(repo, ["status", "--porcelain", "--untracked-files=normal"]);
  return out.stdout.trim().length > 0;
}

/**
 * 取り込みの前に呼ぶ。手元の先頭とデータのリモートのデータのブランチに共通の祖先がなく、両側がデータ（空でないツリー）を持つときは、
 * rebase を始めずに DATA_HISTORY_UNRELATED で止める。データのリモートかブランチ名が別のカンバンのブランチを指している
 * （共有の専用リポジトリの既定の deguboard が別のカンバンのものだった、など）。rebase すると、別のカンバンの履歴の上に手元のカンバンを
 * 積もうとして、config.yaml や同じ番号のチケットの add/add の競合という意味の分かりにくい形で止まる。
 * 片側が空（作ったばかりの orphan の根だけ）なら、今までどおり取り込む（根は integrate が落とす）。
 * 追跡 ref がまだないとき（リモートにデータのブランチがない）は何もしない
 */
export async function requireRelatedHistory(repo: GitRepo): Promise<void> {
  await relatedHistory(repo);
}

/**
 * requireRelatedHistory の本体。追跡 ref があって取り込めると確かめたら true。merge-base が判定できなかった
 * （追跡 ref がない・ほかの失敗）ときは false で、追跡 ref があるかは呼び出し側が要るときに確かめる
 */
async function relatedHistory(repo: GitRepo): Promise<boolean> {
  if (!repo.dataRemote) return false;
  const remote = dataRemoteRef(repo);
  // merge-base は、共通の祖先がないときだけ 1 で終わる（ほかの失敗は rebase に任せる）。追跡 ref がないときは 1 でない失敗で
  // 終わるので、ref があるかを先に聞かない（t1046）
  const base = await git(repo, ["merge-base", "HEAD", remote], { allowFailure: true });
  if (base.code !== 1) return base.code === 0;
  const empty = async (rev: string) =>
    (await git(repo, ["ls-tree", "--name-only", rev])).stdout.trim().length === 0;
  if ((await empty("HEAD")) || (await empty(remote))) return true;
  const target = `${repo.dataRemote}/${repo.dataBranch}`;
  throw new OperationError(
    "DATA_HISTORY_UNRELATED",
    `The local kanban and ${target} share no history, and both hold data: ${target} holds another kanban (for example, another repository's kanban in a shared data repository). Nothing was taken in or pushed, and the local commits are kept. Do not merge the two yourself; tell the human. To give this kanban its own branch on ${repo.dataRemote}, the human runs dg init --data-branch <branch> (for example deguboard-<repository>; it points this clone at that branch), then dg sync, then dg config set git.data_branch <branch> to record it for the team (see "Data in another repository" in dg guide overview)`,
  );
}

/**
 * データのリモートのデータのブランチ（dataRemoteRef）に rebase する。競合したら中止してローカルのコミットを残す（SY-4）。
 * opts.autostash で退けたコミットしていない変更が、戻すときに取り込んだ変更とぶつかったら、取り込む前の状態に戻して
 * 競合として返す（SY-10。git は 0 で終わるので、未解決のファイルを見て決める。restoreSetAside）。
 * 共通の祖先がなく両側がデータを持つときは、rebase の前に requireRelatedHistory が止める。
 * frontmatter の別々のフィールドの変更はマージドライバ（merge.ts）が解く。.gitattributes がまだリモートにない間も効くよう、
 * deguboard-local/ の属性ファイルを core.attributesFile で渡す。
 * 空のコミットは落とす（--no-keep-empty）：別々に作った orphan の根（空のツリー）を積み直して履歴に割り込ませないため。
 * 根は作成時刻が同じ秒なら同じ SHA になって fast-forward し、違えば別の根になるので、落とさないと結果が時刻に依る。
 * opts.known は、呼び出し側が同じ書き込みのロックの中で既に確かめたこと（IntegrateKnown）。渡された分は聞き直さない
 */
export async function integrate(
  repo: GitRepo,
  opts: { autostash?: boolean; resolve?: ResolveSide; log?: string; known?: IntegrateKnown } = {},
): Promise<IntegrateResult> {
  if (!repo.dataRemote) return { ok: true, changed: false };
  if (!opts.known?.related && !(await relatedHistory(repo))) {
    // merge-base が判定できなかったときだけ、追跡 ref があるかを聞く（なければ取り込むものがない。あれば rebase に任せる）
    const has = await git(repo, ["show-ref", "--verify", "--quiet", dataRemoteRef(repo)], {
      allowFailure: true,
    });
    if (has.code !== 0) return { ok: true, changed: false };
  }
  const before = opts.known?.head ?? (await headSha(repo));
  // 退けた変更を戻せなかったとき、git はそれを stash の先頭に残す。どれが残したものかを見分けるために、前の先頭を覚える
  const stashBefore = opts.autostash ? await stashTip(repo) : undefined;
  const args = [
    "-c",
    `core.attributesFile=${attributesFile(repo)}`,
    "rebase",
    "--no-keep-empty",
    ...(opts.autostash ? ["--autostash"] : []),
    dataRemoteRef(repo),
  ];
  // rebase はリモートの先端にローカルのコミットを積み直すので、ドライバの ours（%A）がリモート、theirs（%B）がローカルになる。
  // 自動で解いたフィールド（同じ status の時刻）も log に書くので、--resolve でなくても log を渡す
  const env: Record<string, string> | undefined = opts.log
    ? {
        ...(opts.resolve
          ? { [MERGE_PREFER_ENV]: opts.resolve === "remote" ? "ours" : "theirs" }
          : {}),
        [MERGE_LOG_ENV]: opts.log,
      }
    : undefined;
  // 時間切れや例外でも中止してから失敗を返す（途中の HEAD を基準に記録したり、その上でコミットしたりしない）。
  // dg ごと殺されたときに備えて印を置き、次の書き込みの入口（settleRebase）が取り消せるようにする（t753）
  await markRebase(repo);
  try {
    const result = await git(repo, args, { allowFailure: true, ...(env ? { env } : {}) }).catch(
      async (e: unknown) => {
        await abortRebase(repo);
        throw e;
      },
    );
    // 変更を退けた rebase は、戻すときにぶつかっても 0 で終わる。そのとき git は、未解決のファイルを作業ツリーに残し、
    // 退けた変更を stash の先頭に残すので、その 2 つを見る（unresolved-judge.ts）
    const setAside = opts.autostash && result.code === 0 ? await stashTip(repo) : undefined;
    const keptInStash = setAside !== undefined && setAside !== stashBefore;
    const unmerged = opts.autostash && result.code === 0 ? await unmergedFiles(repo) : [];
    const outcome = judgeIntegration({
      code: result.code,
      autostash: opts.autostash === true,
      unmerged,
      keptInStash,
    });
    if (outcome === "uncommitted_conflict") {
      // 未解決のファイルがないのに戻せなかったとき（ぶつかり方が分からない）は、退けた変更のファイルを競合として返す
      const conflicts =
        unmerged.length > 0 || !keptInStash ? unmerged : await changedIn(repo, setAside!);
      await restoreSetAside(repo, before, keptInStash ? setAside : undefined);
      return { ok: false, conflicts, uncommitted: true };
    }
    // rebase が先頭を動かしたかは、終わった後に読み直さないと分からない
    if (outcome === "done") {
      const head = await headSha(repo);
      return { ok: true, changed: head !== before, head };
    }
    try {
      return { ok: false, conflicts: await unmergedFiles(repo) };
    } finally {
      await abortRebase(repo);
    }
  } finally {
    await unmarkRebase(repo);
  }
}

/** git が未解決（unmerged）とするファイル */
async function unmergedFiles(repo: GitRepo): Promise<string[]> {
  return (
    await git(repo, ["diff", "--name-only", "--diff-filter=U"], { allowFailure: true })
  ).stdout
    .split("\n")
    .filter(Boolean);
}

/** stash の先頭のコミット（なければ undefined）。stash はリポジトリの全部の worktree で 1 つなので、人がコードの作業で積んだものも入っている */
async function stashTip(repo: GitRepo): Promise<string | undefined> {
  const r = await git(repo, ["rev-parse", "--verify", "--quiet", "refs/stash"], {
    allowFailure: true,
  });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** stash の 1 件（退けた変更）が変えたファイル */
async function changedIn(repo: GitRepo, stash: string): Promise<string[]> {
  return (
    await git(repo, ["diff", "--name-only", "--no-renames", `${stash}^1`, stash], {
      allowFailure: true,
    })
  ).stdout
    .split("\n")
    .filter(Boolean);
}

/**
 * コミットしていない変更を退けた取り込みが、戻すときにぶつかった後に呼ぶ。取り込む前の状態に戻す：HEAD を before に戻し、
 * git が stash に残した変更（退けたもの）を作業ツリーに戻して、stash から外す。退けた変更は before の上で作ったものなので、ぶつからずに戻る。
 * 競合の印の入ったファイルを作業ツリーに残さず、相手の変更は追跡 ref に残るので、どちらの変更も失わない（コミットの競合で rebase を
 * 中止したときと同じ形）。戻せなかったときは、何も捨てずに止める：退けた変更は stash に残り、次の書き込みは入口（write.ts）が止める。
 * setAside は git が残した stash のコミット。stash は全部の worktree で 1 つなので、先頭が取り込みの前と同じ（git が残していない）
 * なら呼び出し側は undefined を渡し、何も触らずに止める。戻すのは SHA で名指しし、外すのは先頭がその SHA のままのときだけにする
 * （人が積んだ stash を戻したり捨てたりしない）
 */
async function restoreSetAside(
  repo: GitRepo,
  before: string,
  setAside: string | undefined,
): Promise<void> {
  const failed = (detail: string) =>
    new OperationError(
      "SYNC_CONFLICT",
      `Uncommitted changes conflict with remote changes, and dg could not put the deguboard worktree back as it was before the sync. Nothing was pushed. ${UNRESOLVED_REMEDY}`,
      detail,
    );
  if (setAside === undefined)
    throw failed("git did not keep the changes it set aside in the stash");
  await resetHard(repo, before);
  // 先に、ステージした分も元のとおりに戻すことを試す（失敗したら何も変えずに終わるので、ステージを分けずに戻す）
  let applied = await git(repo, ["stash", "apply", "--quiet", "--index", setAside], {
    allowFailure: true,
  });
  if (applied.code !== 0)
    applied = await git(repo, ["stash", "apply", "--quiet", setAside], { allowFailure: true });
  if (applied.code !== 0)
    throw failed(
      `The uncommitted changes are kept in the stash entry ${setAside.slice(0, 12)} (git stash list). ${applied.stderr.trim()}`,
    );
  if ((await stashTip(repo)) === setAside)
    await git(repo, ["stash", "drop", "--quiet"], { allowFailure: true });
}

/**
 * 未 push（ahead）と未取り込み（behind）のコミット数を、追跡 ref（dataRemoteRef）と比べて 1 回の git で数える。
 * 数えられなかったとき（追跡 ref がまだない、など）は、git の失敗（GitError）を投げずに返す。
 * 投げるかは呼び出し側が決め、投げるために同じ git を呼び直さない
 */
async function aheadBehind(repo: GitRepo): Promise<{ ahead: number; behind: number } | GitError> {
  try {
    const counted = await git(repo, [
      "rev-list",
      "--left-right",
      "--count",
      `HEAD...${dataRemoteRef(repo)}`,
    ]);
    const [ahead = "0", behind = "0"] = counted.stdout.trim().split(/\s+/);
    return { ahead: Number(ahead), behind: Number(behind) };
  } catch (e) {
    // 返すのは git が 0 以外で終わった失敗だけ。git がない・時間切れは、今までどおりここから投げる
    if (e instanceof GitError && e.kind === "exit") return e;
    throw e;
  }
}

/**
 * 自動の取り込み（fastForwardIfClean）の結果。pulled は進めた、nothing は取り込むものがない（リモートがない・数えられないも含む）、
 * blocked は取り込むものがあるのに進めなかった（人の同期が要る）
 */
export type FastForwardResult = "pulled" | "nothing" | "blocked";

/**
 * 画面の自動の取り込み（UI-6）。追跡 ref（dataRemoteRef）へ fast-forward だけで進め、進めたら pulled。
 * 呼び出し側が書き込みのロックを持っていること（fetch と同じロックの中で呼ぶ）。
 * 人の同期に任せる状態では何もせずに blocked：未 push のコミットがある（fast-forward にならない）、未コミットの変更がある
 * （commit.mode が batch・manual のまとめ待ちも含む）、rebase の途中（SY-9。書き込みの入口と違い、取り消しも止めもしない）、
 * dg の外の変更がある（SY-7）、外の変更の基準がまだない。rebase も commit もしないので、競合せず、利用者の名前とメールも要らない。
 * git が失敗したときも blocked（作業ツリーの変更とぶつかるときは git が何も変えずに止まる）
 */
export async function fastForwardIfClean(repo: GitRepo): Promise<FastForwardResult> {
  if (!repo.dataRemote) return "nothing";
  const remote = dataRemoteRef(repo);
  // 取り込むものがあるかを先に 1 回で確かめる（ほとんどの呼び出しでは何もない）。追跡 ref がなければ数えられずに nothing
  const counted = await aheadBehind(repo);
  if (counted instanceof GitError || counted.behind === 0) return "nothing";
  if (counted.ahead !== 0) return "blocked";
  // 途中の rebase は rebasing で返る。state がないのは基準がまだないとき
  const { check, state } = await inspectOutsideLocked(repo);
  if (check.kind !== "clean" || !state || Object.keys(state.dirty).length > 0) return "blocked";
  const merged = await git(repo, ["merge", "--ff-only", "--quiet", remote], { allowFailure: true });
  if (merged.code !== 0) return "blocked";
  // 進めた HEAD を基準にする（記録できなくても、基準の HEAD は今の HEAD の祖先で、取り込んだコミットはリモートにあるので外の変更にならない）
  await recordBaseline(repo).catch(() => undefined);
  return "pulled";
}

/** 取り込みの途中でドライバが書き足すログ（localDir に置く。書き込みのロックの中でだけ使うので名前は 1 つ） */
const RESOLVE_LOG = "resolve-log.jsonl";

/**
 * integrate に、ドライバが自動で解いたフィールドのログを付けて呼ぶ。全ての書き込みと sync の取り込みはこれを使い、
 * 自動で解いた時刻を警告に出せるようにする（SY-4）。取り込みを中止したときは解いた分も捨てられたので、resolved は空にする
 */
export async function integrateLogged(
  repo: GitRepo,
  opts: { autostash?: boolean; resolve?: ResolveSide; known?: IntegrateKnown } = {},
): Promise<{ result: IntegrateResult; resolved: ResolvedFile[] }> {
  const log = path.join(repo.localDir, RESOLVE_LOG);
  await writeFile(log, "");
  try {
    const result = await integrate(repo, { ...opts, log });
    return { result, resolved: result.ok ? await readResolveLog(log) : [] };
  } finally {
    await rm(log, { force: true });
  }
}

/** ドライバが書き足した 1 行 1 件の JSON を読む */
async function readResolveLog(file: string): Promise<ResolvedFile[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ResolvedFile);
}

/** 競合したフィールド 1 件（dg sync の data.conflict_fields）。値がない（その側が消した）ときは null */
export interface ConflictField {
  file: string;
  field: string;
  base: unknown;
  local: unknown;
  remote: unknown;
}

/**
 * 競合したフィールドと両側の値（SY-4）。分岐点・ローカルの先頭（HEAD）・リモートの先頭の 3 つで、マージドライバと同じ判定
 * （mergeDocuments）を、採る側を渡さずに回して集める。rebase は止まったコミットで中止するので、git の報告する競合のファイルからは、
 * 後のコミットでぶつかる分が分からない。先頭どうしで比べれば、--resolve が積み直しの中で解く競合をまとめて示せる。
 * 中止した後（HEAD がローカルの先頭に戻った後）に呼ぶ。ドライバの対象でないファイル（merge.ts の isMergeDriverPath）と、
 * 片側にないファイル（add/add・削除）は行単位のマージなので入れない（両側が作った語彙のファイルだけは入れる）。
 * ローカルの途中のコミットで変えて先頭で分岐点の値に戻したフィールドは、先頭どうしではぶつからないので入らない。
 * manual でコミットしていない変更は HEAD にないので、opts.uncommitted を渡したときだけ入る：ローカルの側を HEAD ではなく
 * 作業ツリー（追跡しているファイルの今の中身）で比べる。コミットしていない変更がぶつかって取り込みを戻した後に使う
 */
export async function conflictFields(
  repo: GitRepo,
  opts: { uncommitted?: boolean } = {},
): Promise<ConflictField[]> {
  if (!repo.dataRemote) return [];
  const remote = dataRemoteRef(repo);
  const mb = await git(repo, ["merge-base", "HEAD", remote], { allowFailure: true });
  if (mb.code !== 0) return [];
  const base = mb.stdout.trim();
  // to を省くと、分岐点と作業ツリーを比べる
  const changed = async (to?: string) =>
    (await git(repo, ["diff", "--name-only", "--no-renames", base, ...(to ? [to] : [])])).stdout
      .split("\n")
      .filter(Boolean);
  const [local, upstream] = await Promise.all([
    changed(opts.uncommitted ? undefined : "HEAD"),
    changed(remote),
  ]);
  const both = local.filter((f) => upstream.includes(f) && isMergeDriverPath(f));
  const show = async (rev: string, file: string) => {
    const r = await git(repo, ["show", `${rev}:${file}`], { allowFailure: true });
    return r.code === 0 ? r.stdout : undefined;
  };
  const showLocal = (file: string) =>
    opts.uncommitted
      ? readFile(path.join(repo.dataDir, file), "utf8").catch(() => undefined)
      : show("HEAD", file);
  const fields: ConflictField[] = [];
  for (const file of both) {
    const [at, l, r] = await Promise.all([show(base, file), showLocal(file), show(remote, file)]);
    // 分岐点にない語彙のファイルは、ドライバと同じく空のマッピングとして比べる（mergeBase）
    const o = mergeBase(file, at);
    if (o === undefined || l === undefined || r === undefined) continue;
    // rebase と同じ向き：ours（%A）がリモート、theirs（%B）がローカル
    const outcome = await mergeDocuments(o, r, l);
    if (!outcome || outcome.ok) continue;
    for (const d of outcome.details) {
      fields.push({
        file,
        field: d.field,
        base: d.base ?? null,
        local: d.theirs ?? null,
        remote: d.ours ?? null,
      });
    }
  }
  return fields;
}

/** 警告に載せる値の上限の字数。全体は data.conflict_fields にある */
const VALUE_LIMIT = 80;

/** 警告の文に出すフィールドの名前。本文はぶつかった行の塊ごとに 1 件なので、行のまとまりとして言う */
function fieldLabel(field: string): string {
  return field === BODY_FIELD ? "body lines" : field;
}

/** 文に出す値の字数（JSON の書き方で、上限を超えたら … で切る）。全体は data にある */
export function showValue(value: unknown): string {
  const text = JSON.stringify(value) ?? "null";
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text;
}

/** sync の警告に足す、競合したフィールドと両側の値の文（先頭に空白を付ける）。1 件もなければ空 */
export function describeConflictFields(fields: readonly ConflictField[]): string {
  if (fields.length === 0) return "";
  const items = fields.map(
    (f) =>
      `${f.file} ${fieldLabel(f.field)} (local ${showValue(f.local)}, remote ${showValue(f.remote)}, base ${showValue(f.base)})`,
  );
  return ` Conflicting fields (full values in data.conflict_fields): ${items.join("; ")}.`;
}

/**
 * 警告に足す、自動で解いたフィールドの文（SAME_STATUS_TIMES の規則。ファイル・フィールド・採った値・捨てた値）。1 件もなければ空。
 * 自動で解いたのは人が確かめていないので、どの値を捨てたかを残す（--resolve と違い、取り消すのは人が値を直す）。
 * sync は data.resolved に全体の値を返すので inResult を true にする。書き込みの結果には data.resolved がないので false にする
 */
export function describeAutoResolved(fields: readonly ResolvedFile[], inResult: boolean): string {
  const auto = fields.filter((f) => f.auto);
  if (auto.length === 0) return "";
  const items = auto.map(
    (f) =>
      `${f.file} ${f.field} (taken ${showValue(f.taken)}, discarded ${showValue(f.discarded)})`,
  );
  // 文は場合ごとに 1 つの文字列で書く（画面が訳の表の鍵にする。packages/web の l10n-core.ts）
  return inResult
    ? `Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken; full values in data.resolved): ${items.join("; ")}.`
    : `Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken): ${items.join("; ")}.`;
}

/** 時間切れは、リモートに届かないときと同じ失敗にする（投げると CAS が自分のコミットを捨てずに抜ける。t753） */
async function remoteGit(repo: GitRepo, args: string[], timeoutMs: number): Promise<ExecResult> {
  try {
    return await git(repo, args, { allowFailure: true, timeoutMs });
  } catch (e) {
    if (e instanceof GitError && e.kind === "timeout")
      return {
        stdout: "",
        stderr: `git ${args[0]} did not finish in ${timeoutMs / 1000} seconds`,
        code: -1,
      };
    throw e;
  }
}

/** 手元の deguboard ブランチをデータのリモートのデータのブランチへ送る。結果は --porcelain の行で判定する（文言に依存しない） */
export async function push(repo: GitRepo): Promise<PushResult> {
  if (!repo.dataRemote) return { ok: false, reason: "unreachable", detail: "No remote" };
  const result = await remoteGit(
    repo,
    [
      "push",
      "--porcelain",
      "-u",
      repo.dataRemote,
      `refs/heads/${LOCAL_DATA_BRANCH}:refs/heads/${repo.dataBranch}`,
    ],
    60_000,
  );
  if (result.code === 0) return { ok: true };
  const rejected = result.stdout.split("\n").some((line) => line.startsWith("!"));
  return {
    ok: false,
    reason: rejected ? "rejected" : "unreachable",
    detail: (result.stderr || result.stdout).trim(),
  };
}

/** 指定したパスだけをコミットする（まとめ待ちの他の変更は残す）。コミットしたら true */
export async function commitPaths(
  repo: GitRepo,
  paths: string[],
  message: string,
): Promise<boolean> {
  await git(repo, ["add", "--", ...paths]);
  const staged = await git(repo, ["diff", "--cached", "--quiet", "--", ...paths], {
    allowFailure: true,
  });
  if (staged.code === 0) return false;
  await git(repo, [
    "commit",
    "--quiet",
    "--no-verify",
    "-m",
    message,
    "-m",
    DG_COMMIT_TRAILER,
    "--",
    ...paths,
  ]);
  return true;
}

/** まとめてコミットする。dg のコミットの印（DG_COMMIT_TRAILER）を末尾に付ける（dg の外のコミットと見分ける。SY-8） */
export async function commitAll(repo: GitRepo, message: string): Promise<boolean> {
  await git(repo, ["add", "-A"]);
  const staged = await git(repo, ["diff", "--cached", "--quiet"], { allowFailure: true });
  if (staged.code === 0) return false;
  await git(repo, ["commit", "--quiet", "--no-verify", "-m", message, "-m", DG_COMMIT_TRAILER]);
  return true;
}

export async function amendAll(repo: GitRepo): Promise<void> {
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "--quiet", "--no-verify", "--amend", "--no-edit"]);
}

export async function resetHard(repo: GitRepo, sha: string): Promise<void> {
  await git(repo, ["reset", "--hard", "--quiet", sha]);
}

/**
 * rebase で積み直した後の先頭が original（積み直す前のコミット）を積み直したものなら、捨てて true を返す。
 * rebase は SHA を変えるので、変えない作者・作者の時刻・メッセージで見分ける。積み直しで空になって落とされたとき
 * （同じ変更がリモートにあった）は先頭が別のコミットなので、何も捨てずに false。
 * 落とされた後の先頭が、original と同じ秒・同じメッセージの前からの手元のコミット（同じ操作を続けて実行して push できなかったもの）
 * だと、それだけでは original の積み直しと見分けられない。積み直す前（リモートの先端..original）と後（リモートの先端..HEAD）で
 * 同じ見分けのコミットの数が減っていたら、どれが落ちたか分からないので捨てない（利用者の変更を捨てるより、もう一度の実行で
 * 変更が重なる方を選ぶ）
 */
export async function dropRebasedTip(repo: GitRepo, original: string): Promise<boolean> {
  const identities = async (...revs: string[]) =>
    (await git(repo, ["log", "-z", "--format=%an%x1f%ae%x1f%at%x1f%B", ...revs])).stdout.split(
      "\0",
    );
  const [mine] = await identities("-1", original);
  const [tip] = await identities("-1", "HEAD");
  if (mine === undefined || tip !== mine) return false;
  // 追跡 ref があるかはここで聞く：取り込み直しの fetch が途中で止まっても呼ばれるので、呼び出し側の fetch の結果は使えない
  const has = await git(repo, ["show-ref", "--verify", "--quiet", dataRemoteRef(repo)], {
    allowFailure: true,
  });
  if (has.code === 0) {
    const twins = async (rev: string) =>
      (await identities(`${dataRemoteRef(repo)}..${rev}`)).filter((i) => i === mine).length;
    if ((await twins("HEAD")) < (await twins(original))) return false;
  }
  await resetHard(repo, "HEAD~1");
  return true;
}

/**
 * 同期状態。known.dirty は、呼び出し側が同じ書き込みのロックの中で読み、その後に作業ツリーを変えていない「未コミットの変更があるか」
 * （渡されれば status を聞き直さない。t1046）。書き込みのロックの外でも呼ばれる（画面の定期の状態・dg status）ので、
 * 読んでいる間に同時の書き込みが追跡 ref を作っても、古い失敗を投げずに今の状態を返す（sync-judge.ts）
 */
export async function syncStatus(
  repo: GitRepo,
  known: { dirty?: boolean } = {},
): Promise<SyncStatus> {
  const dirty = known.dirty ?? (await isDirty(repo));
  if (!repo.dataRemote) return { ahead: 0, behind: 0, dirty, remote: null };
  // 追跡 ref があるかを先に聞かず、数えられなかったときだけ聞く（ほとんどの呼び出しでは ref がある。t1046）。
  // 読んだことから次に何をするか（聞く・数え直す・ref がない扱い・投げる）は nextSyncCountStep が決める
  const count = async (): Promise<SyncCountAttempt<GitError>> => {
    const counted = await aheadBehind(repo);
    return counted instanceof GitError
      ? { ok: false, error: counted }
      : { ok: true, counts: counted };
  };
  const facts: SyncCountFacts<GitError> = { first: await count() };
  for (;;) {
    const step = nextSyncCountStep(facts);
    if (step.kind === "counted") return { ...step.counts, dirty, remote: repo.dataRemote };
    if (step.kind === "failed") throw step.error;
    if (step.kind === "no_ref") {
      const ahead = Number((await git(repo, ["rev-list", "--count", "HEAD"])).stdout.trim());
      return { ahead, behind: 0, dirty, remote: repo.dataRemote };
    }
    if (step.kind === "ask_ref") {
      const has = await git(repo, ["show-ref", "--verify", "--quiet", dataRemoteRef(repo)], {
        allowFailure: true,
      });
      facts.refExists = has.code === 0;
    } else {
      facts.second = await count();
    }
  }
}
