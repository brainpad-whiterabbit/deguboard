// コミットしていない変更を、取り込み（rebase）の間だけ退ける（SY-10）。git rebase --autostash には頼らない：
// 戻すときにぶつかると、git は競合の印をファイルに書いて終了コード 0 で終わり、退けた変更を共有の stash（リポジトリの全部の
// worktree で 1 つ。人がコードの作業で積んだものと並ぶ）に残すので、どれが dg の分かを確かに見分けられない。
// dg は自分で退ける：
//   1. git stash create で、追跡しているファイルの変更（ステージした分を含む）をコミットにする。stash の一覧（refs/stash）には
//      触れない。追跡していないファイルは入らず、作業ツリーに残る（--autostash と同じ）
//   2. そのコミットを dg だけの ref（SET_ASIDE_REF。回収されないように）と、deguboard-local の印（set-aside.json）に残す
//   3. git reset --hard で作業ツリーを HEAD に戻す
//   4. 呼び出し側（sync.ts の integrate）が rebase し、putBack で戻す。戻せたら clearSetAside で印と ref を消す。
//      ぶつかったら restoreSetAside で取り込む前の状態に戻す
// 印がある間、退けた変更は作業ツリーに戻っていないかもしれない。dg が途中で落ちても、戻すのに失敗しても、印と ref が残り、
// 次の書き込みの入口（settleSetAside。rebase.ts の settleRebase が、途中の rebase を片付けた後に呼ぶ）が戻すか、戻せなければ
// 書かずに止めて戻し方を示す。外の変更の基準（outside.ts の recordBaseline）は、印がある間は記録し直さない
// （退けて空になった作業ツリーを基準にすると、戻した変更が dg の外の変更に見える）

import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { pathExists } from "../storage/exists.js";
import type { GitRepo } from "./repo.js";
import { runGit } from "./run.js";
import { judgePutBack, judgeSetAsideLeft, type NonEmpty } from "./unresolved-judge.js";

const MARK_FILE = "set-aside.json";

/** dg が退けた変更のコミットを指す ref。stash の一覧（refs/stash）とは別で、fetch と push の既定の対象にもならない */
export const SET_ASIDE_REF = "refs/deguboard/set-aside";

/** 退けた変更：stash は git stash create が作ったコミット、head は退けたときの HEAD（そのコミットの第 1 親） */
export interface SetAside {
  stash: string;
  head: string;
}

const markPath = (repo: Pick<GitRepo, "localDir">) => path.join(repo.localDir, MARK_FILE);

const git = (repo: GitRepo, args: string[], allowFailure = true) =>
  runGit(repo.dataDir, args, { localDir: repo.localDir, allowFailure });

/** 退けたままの変更があるか（印があるか） */
export const setAsidePending = (repo: Pick<GitRepo, "localDir">) => pathExists(markPath(repo));

async function readMark(repo: GitRepo): Promise<SetAside | undefined> {
  const text = await readFile(markPath(repo), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const d = JSON.parse(text) as Partial<SetAside>;
    return typeof d.stash === "string" && typeof d.head === "string"
      ? { stash: d.stash, head: d.head }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 追跡しているファイルの変更を退け、作業ツリーを head（今の HEAD）に戻す。退ける変更がなければ（追跡していないファイルだけ）
 * 何もせず undefined。ref → 印 → reset の順に書くので、どこで落ちても、印があれば退けた変更のコミットは ref で守られている
 */
export async function setAside(repo: GitRepo, head: string): Promise<SetAside | undefined> {
  const stash = (await git(repo, ["stash", "create"], false)).stdout.trim();
  if (stash === "") return undefined;
  const aside: SetAside = { stash, head };
  await git(repo, ["update-ref", SET_ASIDE_REF, stash], false);
  await writeFileAtomic(markPath(repo), `${JSON.stringify(aside)}\n`);
  await git(repo, ["reset", "--hard", "--quiet", head], false);
  return aside;
}

/** 印と ref を消す。退けた変更が作業ツリーに戻ったと確かめた後にだけ呼ぶ。印を先に消す（印がなければ、ref は残っても読まない） */
export async function clearSetAside(repo: GitRepo): Promise<void> {
  await rm(markPath(repo), { force: true });
  await git(repo, ["update-ref", "-d", SET_ASIDE_REF]);
}

/** git が未解決（unmerged）とするファイル */
export async function unmergedFiles(repo: GitRepo): Promise<string[]> {
  return (await git(repo, ["diff", "--name-only", "--diff-filter=U"])).stdout
    .split("\n")
    .filter(Boolean);
}

/** 退けた変更が変えたファイル */
async function changedIn(repo: GitRepo, aside: SetAside): Promise<string[]> {
  return (await git(repo, ["diff", "--name-only", "--no-renames", aside.head, aside.stash])).stdout
    .split("\n")
    .filter(Boolean);
}

/** 退けた変更を今の作業ツリーに当てる。先に、ステージした分も元のとおりに戻すことを試す（失敗したら何も変えずに終わる） */
async function apply(repo: GitRepo, aside: SetAside) {
  const indexed = await git(repo, ["stash", "apply", "--quiet", "--index", aside.stash]);
  return indexed.code === 0 ? indexed : git(repo, ["stash", "apply", "--quiet", aside.stash]);
}

/** 作業ツリーの追跡しているファイルの中身が、退けた変更のコミットと同じか */
async function sameAsWorktree(repo: GitRepo, aside: SetAside): Promise<boolean> {
  return (await git(repo, ["diff", "--quiet", aside.stash, "--"])).code === 0;
}

/**
 * 取り込んだ後の作業ツリーに、退けた変更を戻す。戻ったら印と ref を消して undefined。取り込んだ変更とぶつかったら、
 * 印を残したまま、ぶつかったファイルを返す（作業ツリーには当てかけが残る。呼び出し側が restoreSetAside で取り込む前に戻す）
 */
export async function putBack(
  repo: GitRepo,
  aside: SetAside,
): Promise<NonEmpty<string> | undefined> {
  const applied = await apply(repo, aside);
  const unmerged = applied.code === 0 ? [] : await unmergedFiles(repo);
  const outcome = judgePutBack({
    code: applied.code,
    unmerged,
    changed: applied.code === 0 ? [] : await changedIn(repo, aside),
  });
  if (outcome.kind === "back") {
    await clearSetAside(repo);
    return undefined;
  }
  if (outcome.kind === "conflict") return outcome.files;
  throw setAsideError(aside, applied.stderr.trim());
}

/**
 * 取り込む前の状態に戻す：HEAD を退けたときの HEAD に戻し、退けた変更を作業ツリーに当てる。退けた変更はその HEAD の上で作ったものなので、
 * ぶつからずに戻る。作業ツリーが退けた変更と同じ中身になったと確かめてから、印と ref を消す。戻せなかったときは、印と ref を
 * 残したまま投げる（次の書き込みの入口が、戻すか止める）
 */
export async function restoreSetAside(repo: GitRepo, aside: SetAside): Promise<void> {
  const reset = await git(repo, ["reset", "--hard", "--quiet", aside.head]);
  if (reset.code !== 0) throw setAsideError(aside, reset.stderr.trim());
  const applied = await apply(repo, aside);
  if (applied.code !== 0 || !(await sameAsWorktree(repo, aside)))
    throw setAsideError(aside, applied.stderr.trim());
  await clearSetAside(repo);
}

/**
 * 書き込みの入口で、前の dg が退けたままの変更（印）を片付ける。途中の rebase を片付けた後に呼ぶ（settleRebase）。
 * 戻せたら印と ref を消す。戻すと取り込んだ変更とぶつかるとき（rebase の後、戻す前に落ちた）は、競合の印の入ったファイルとして
 * 作業ツリーに戻して印を消す（両側の中身が作業ツリーにあり、この後の未解決の確かめが書かずに止めて直し方を示す）。
 * 戻せないときは、印と ref を残したまま、書かずに止める
 */
export async function settleSetAside(repo: GitRepo): Promise<void> {
  if (!(await setAsidePending(repo))) return;
  const aside = await readMark(repo);
  // 読めない印は、退けた変更を指せない。ref が残っていれば、そこから戻し方を示す
  const kept = (await git(repo, ["rev-parse", "--verify", "--quiet", SET_ASIDE_REF])).stdout.trim();
  if (!aside) {
    if (kept === "") return rm(markPath(repo), { force: true });
    throw setAsideError({ stash: kept, head: "" }, "The record of the set-aside changes is broken");
  }
  const refKept = kept === aside.stash;
  const inWorktree = refKept && (await sameAsWorktree(repo, aside));
  const dirty =
    refKept &&
    !inWorktree &&
    (await git(repo, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim() !== "";
  const todo = judgeSetAsideLeft({ refKept, inWorktree, dirty });
  if (todo === "clear") return clearSetAside(repo);
  if (todo === "stop")
    throw setAsideError(aside, "The deguboard worktree has other uncommitted changes");
  const applied = await apply(repo, aside);
  if (applied.code === 0 || (await unmergedFiles(repo)).length > 0) return clearSetAside(repo);
  throw setAsideError(aside, applied.stderr.trim());
}

/**
 * 退けた変更を作業ツリーに戻せなかったので書かない、という失敗。退けた変更は共有の stash の一覧ではなく dg の ref にあるので、
 * stash を捨てる案内はしない。人が示されたコマンドで戻すと、次の dg が作業ツリーに戻っていることを確かめて印を消す。
 * 別のやり方で片付けたときは、人が ref を消して伝える（judgeSetAsideLeft）
 */
export function setAsideError(aside: SetAside, detail: string): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `Uncommitted changes that dg set aside for a sync are not back in the deguboard worktree, and dg could not put them back, so dg does not write, commit, or push. Nothing is lost: they are kept in the commit that ${SET_ASIDE_REF} points to (not in git stash list). Do not restore them yourself; tell the human. In the deguboard worktree, the human removes what blocks the restore (the detail gives the reason from git), puts the changes back with git stash apply --index ${aside.stash}, and then runs dg sync (dg sees that they are back and goes on). If the human has put them back another way or decides to discard them, they say so by deleting the ref with git update-ref -d ${SET_ASIDE_REF}`,
    detail,
  );
}
