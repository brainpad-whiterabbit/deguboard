// コミットしていない変更を、取り込み（rebase）の間だけ退ける（SY-10）。git rebase --autostash には頼らない：
// 戻すときにぶつかると、git は競合の印をファイルに書いて終了コード 0 で終わり、退けた変更を共有の stash（リポジトリの全部の
// worktree で 1 つ。人がコードの作業で積んだものと並ぶ）に残すので、どれが dg の分かを確かに見分けられない。
// dg は自分で退ける：
//   1. git stash create で、追跡しているファイルの変更（ステージした分を含む）をコミットにする。stash の一覧（refs/stash）には
//      触れない。追跡していないファイルは入らず、作業ツリーに残る（--autostash と同じ）
//   2. そのコミットを dg だけの ref（SET_ASIDE_REF。回収されないように）に残し、deguboard-local に印（set-aside）を置く。
//      退けた変更は ref から読む（印は、退けたままかを git を起動せずに確かめるためのもの）
//   3. git reset --hard で作業ツリーを今の HEAD に戻す
//   4. 呼び出し側（sync.ts の integrate）が rebase し、putBack で戻す。戻せたら clearSetAside で印と ref を消す。
//      ぶつかったら restoreSetAside で取り込む前の状態に戻す
// 印がある間、退けた変更は作業ツリーに戻っていないかもしれない。dg が途中で落ちても、戻すのに失敗しても、印と ref が残り、
// 次の書き込みの入口（settleSetAside。rebase.ts の settleRebase が、途中の rebase を片付けた後に呼ぶ）が戻すか、戻せなければ
// 書かずに止めて戻し方を示す。外の変更の基準（outside.ts の recordBaseline）は、印がある間は記録し直さない
// （退けて空になった作業ツリーを基準にすると、戻した変更が dg の外の変更に見える）。入口が自分で戻したときは、戻した分だけ
// 基準を進める（outside.ts の acceptPutBack）

import { rm } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { pathExists } from "../storage/exists.js";
import type { GitRepo } from "./repo.js";
import { runGit } from "./run.js";
import { judgePutBack, judgeSetAsideLeft, type NonEmpty } from "./unresolved-judge.js";

const MARK_FILE = "set-aside";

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

/** dg の ref が指す、退けた変更。ref がなければ（人が消した）undefined */
async function readKept(repo: GitRepo): Promise<SetAside | undefined> {
  const r = await git(repo, ["rev-parse", "--quiet", SET_ASIDE_REF, `${SET_ASIDE_REF}^1`]);
  const [stash, head] = r.stdout.split("\n");
  return r.code === 0 && stash && head ? { stash, head } : undefined;
}

/**
 * 追跡しているファイルの変更を退け、作業ツリーを今の HEAD に戻す。退ける変更がなければ（追跡していないファイルだけ）
 * 何もせず undefined。ref → 印 → reset の順に書くので、どこで落ちても、印があれば退けた変更のコミットは ref で守られている。
 * reset に SHA は渡さない：呼び出し側が前に読んだ HEAD に戻すと、その後に dg の外で積まれたコミット（fetch の間に人が
 * 直接コミットした）をブランチから外す。退けたときの HEAD は、退けた変更のコミットの第 1 親から読む
 */
export async function setAside(repo: GitRepo): Promise<SetAside | undefined> {
  const stash = (await git(repo, ["stash", "create"], false)).stdout.trim();
  if (stash === "") return undefined;
  const head = (await git(repo, ["rev-parse", `${stash}^1`], false)).stdout.trim();
  await git(repo, ["update-ref", SET_ASIDE_REF, stash], false);
  await writeFileAtomic(markPath(repo), `${stash}\n`);
  await git(repo, ["reset", "--hard", "--quiet"], false);
  return { stash, head };
}

/** 印と ref を消す。退けた変更が作業ツリーに戻ったと確かめた後にだけ呼ぶ。印を先に消す（印がなければ、ref は残っても読まない） */
async function clearSetAside(repo: GitRepo): Promise<void> {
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

/**
 * 退けた変更を今の作業ツリーに当てる。先に、ステージした分も元のとおりに戻すことを試す。--index の失敗は、git が統合を始める前に
 * 何も変えずに終わるので、当て直してもマージドライバは 1 回しか動かない（env のログに同じ項目が 2 回載らない）
 */
async function apply(repo: GitRepo, aside: SetAside, env?: Record<string, string>) {
  const run = (args: string[]) =>
    runGit(repo.dataDir, ["stash", "apply", "--quiet", ...args, aside.stash], {
      localDir: repo.localDir,
      allowFailure: true,
      ...(env ? { env } : {}),
    });
  const indexed = await run(["--index"]);
  return indexed.code === 0 ? indexed : run([]);
}

/** 作業ツリーの追跡しているファイルの中身が、退けた変更のコミットと同じか */
async function sameAsWorktree(repo: GitRepo, aside: SetAside): Promise<boolean> {
  return (await git(repo, ["diff", "--quiet", aside.stash, "--"])).code === 0;
}

/**
 * 取り込んだ後の作業ツリーに、退けた変更を戻す。戻ったら印と ref を消して undefined。取り込んだ変更とぶつかったら、
 * 印を残したまま、ぶつかったファイルを返す（作業ツリーには当てかけが残る。呼び出し側が restoreSetAside で取り込む前に戻す）。
 * env は rebase に渡したのと同じ環境変数（sync.ts の integrate）：戻すときの統合もマージドライバが解くので、自動で解いた項目を
 * 同じログに書かせる（渡さないと、捨てた時刻が警告にも data.resolved にも出ない。SY-4）。向きも rebase と同じで、
 * ours が取り込んだ後の HEAD（リモートの側）、theirs が退けた変更（ローカルの側）
 */
export async function putBack(
  repo: GitRepo,
  aside: SetAside,
  env?: Record<string, string>,
): Promise<NonEmpty<string> | undefined> {
  const applied = await apply(repo, aside, env);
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
  throw setAsideError(applied.stderr.trim());
}

/**
 * 取り込む前の状態に戻す：HEAD を退けたときの HEAD に戻し、退けた変更を作業ツリーに当てる。退けた変更はその HEAD の上で作ったものなので、
 * ぶつからずに戻る（統合は要らず、マージドライバも動かない）。作業ツリーが退けた変更と同じ中身になったと確かめてから、印と ref を消す。
 * 戻せなかったときは、印と ref を残したまま投げる（次の書き込みの入口が、戻すか止める）
 */
export async function restoreSetAside(repo: GitRepo, aside: SetAside): Promise<void> {
  const reset = await git(repo, ["reset", "--hard", "--quiet", aside.head]);
  if (reset.code !== 0) throw setAsideError(reset.stderr.trim());
  const applied = await apply(repo, aside);
  if (applied.code !== 0 || !(await sameAsWorktree(repo, aside)))
    throw setAsideError(applied.stderr.trim());
  await clearSetAside(repo);
}

/**
 * 書き込みの入口で、前の dg が退けたままの変更（印）を片付ける。途中の rebase を片付けた後に呼ぶ（settleRebase）。
 * 自分で作業ツリーに戻せたら、印と ref を消して、戻した変更のファイルを返す（呼び出し側が、その分だけ外の変更の基準を進める。
 * outside.ts の acceptPutBack）。ほかは undefined を返すか投げる：
 *   - 戻すと取り込んだ変更とぶつかるとき（rebase の後、戻す前に落ちた）は、競合の印の入ったファイルとして作業ツリーに戻して
 *     印を消す（両側の中身が作業ツリーにあり、この後の未解決の確かめが書かずに止めて直し方を示す）
 *   - 戻せないとき（追跡しているファイルに別の変更がある・git が当てられない）は、印と ref を残したまま、書かずに止める。
 *     じゃまがなくなれば、次の入口が戻す。戻した直後、印を消す前に落ちたときも、作業ツリーの変更（退けた変更そのもの）が
 *     じゃまになってここで止まる：取り込みの後は HEAD が進んでいて、退けた変更のコミットと比べても戻っているかを見分けられない。
 *     人がその変更を捨てても、ref から戻るので失わない
 */
export async function settleSetAside(repo: GitRepo): Promise<string[] | undefined> {
  if (!(await setAsidePending(repo))) return undefined;
  const aside = await readKept(repo);
  const inWorktree = aside !== undefined && (await sameAsWorktree(repo, aside));
  const dirty =
    aside !== undefined &&
    !inWorktree &&
    (await git(repo, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim() !== "";
  const todo = judgeSetAsideLeft({ refKept: aside !== undefined, inWorktree, dirty });
  if (!aside || todo === "clear") return void (await clearSetAside(repo));
  if (todo === "stop") throw setAsideError("The deguboard worktree has other uncommitted changes");
  const applied = await apply(repo, aside);
  if (applied.code !== 0 && (await unmergedFiles(repo)).length === 0)
    throw setAsideError(applied.stderr.trim());
  const files = applied.code === 0 ? await changedIn(repo, aside) : undefined;
  await clearSetAside(repo);
  return files;
}

/**
 * 退けた変更を作業ツリーに戻せなかったので書かない、という失敗。退けた変更は共有の stash の一覧ではなく dg の ref にあるので、
 * stash を捨てる案内はしない。人はじゃまを除いて dg sync を動かすだけで、戻すのは dg（settleSetAside）：人に git stash apply で
 * 戻させると、取り込みの後は HEAD が進んでいるので、dg は戻ったかを確かめられない。作業ツリーの変更を捨てる手順を示してよいのは、
 * 退けた変更が ref にあるから（戻した直後に落ちて、作業ツリーにあるのが退けた変更そのものでも失わない）。
 * 人が別のやり方で戻したか捨てると決めたときだけ、ref を消して伝え（judgeSetAsideLeft）、今の状態を dg adopt で基準にする
 */
function setAsideError(detail: string): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `Uncommitted changes that dg set aside for a sync are not back in the deguboard worktree, and dg could not put them back, so dg does not write, commit, or push. Nothing is lost: they are kept in the commit that ${SET_ASIDE_REF} points to (not in git stash list). Do not restore them yourself; tell the human. In the deguboard worktree, the human removes what blocks the restore (the detail gives the reason from git; uncommitted changes there are reverted with git restore --staged --worktree <file>, which loses nothing that dg set aside, or moved elsewhere to keep them), and then runs dg sync: dg puts the set-aside changes back by itself. Only when the human has put them back another way or decides to discard them, they say so by deleting the ref with git update-ref -d ${SET_ASIDE_REF}, make the current state the baseline with dg adopt, and then run dg sync`,
    detail,
  );
}
