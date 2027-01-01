// rebase の途中の状態（SY-9）。dg の取り込み（integrate）は時間切れや例外でも rebase --abort してから失敗を返すが、
// dg のプロセスごと殺されると途中の状態（rebase-merge）が残る。途中の HEAD を外の変更の基準に記録したり、その上でコミットしたりしないよう、
// 書き込みの入口（write のロックの中）で片付ける。dg が始めた rebase には印（deguboard-local/rebase-by-dg）を置き、
// 印があれば落ちた dg の残りとして取り消す。印がなければ人が始めた rebase（unresolvableRemedy の手順など）なので、取り消さずに止める

import { access, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import type { GitRepo } from "./repo.js";
import { runGit } from "./run.js";
import { settleSetAside } from "./set-aside.js";

const MARK_FILE = "rebase-by-dg";

const markPath = (repo: Pick<GitRepo, "localDir">) => path.join(repo.localDir, MARK_FILE);

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** git が途中の rebase の状態を置くディレクトリの名前（データの worktree の git dir の下） */
const REBASE_DIRS = ["rebase-merge", "rebase-apply"];

// 途中の rebase の状態の置き場所（絶対パス）を GitRepo ごとに覚える。場所は worktree の git dir で決まり、コマンドの途中で変わらないので、
// git（rev-parse --git-path）は 1 つの GitRepo につき 1 回だけ起動する（書くコマンドは rebaseInProgress を何度も呼ぶ。t1045）。
// 覚えるのは場所だけ。途中かどうかは、同じコマンドの中で dg が rebase を始めて終えるので、呼ばれるたびにファイルシステムで確かめる
const rebaseDirs = new WeakMap<GitRepo, Promise<string[]>>();

/** 途中の rebase の状態の置き場所。git が失敗したら空（途中でないとみなす）で、失敗は覚えずに次の呼び出しで引き直す */
function rebaseDirsOf(repo: GitRepo): Promise<string[]> {
  const known = rebaseDirs.get(repo);
  if (known) return known;
  const found = runGit(
    repo.dataDir,
    ["rev-parse", ...REBASE_DIRS.flatMap((name) => ["--git-path", name])],
    { allowFailure: true },
  ).then((r) =>
    r.code === 0
      ? r.stdout
          .split("\n")
          .filter(Boolean)
          .map((p) => path.resolve(repo.dataDir, p))
      : [],
  );
  rebaseDirs.set(repo, found);
  const forget = () => rebaseDirs.delete(repo);
  found.then((dirs) => dirs.length === REBASE_DIRS.length || forget(), forget);
  return found;
}

/** データの worktree で rebase が途中か（rebase-merge か rebase-apply があるか） */
export async function rebaseInProgress(repo: GitRepo): Promise<boolean> {
  for (const dir of await rebaseDirsOf(repo)) if (await exists(dir)) return true;
  return false;
}

/** 途中の rebase が dg の残したものか（印があるか） */
export const rebaseLeftByDg = (repo: GitRepo) => exists(markPath(repo));

/** dg が rebase を始める前に印を置く */
export const markRebase = (repo: GitRepo) => writeFile(markPath(repo), `${process.pid}\n`);

/**
 * rebase を中止する。中止の失敗（時間切れを含む）は投げず、途中の状態が残ったかは rebaseInProgress で確かめる。
 * マージドライバの途中で止められた git は、ドライバに渡す一時ファイル（.merge_file_*）を worktree の根に残すので消す
 * （残すと未コミットの外の変更に見える）
 */
export async function abortRebase(repo: GitRepo): Promise<void> {
  await runGit(repo.dataDir, ["rebase", "--abort"], {
    localDir: repo.localDir,
    allowFailure: true,
  }).catch(() => undefined);
  const names = await readdir(repo.dataDir).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.startsWith(".merge_file_")))
    await rm(path.join(repo.dataDir, name), { force: true });
}

/** rebase が途中でなければ印を外す（中止できずに残ったら、次の書き込みの入口が取り消せるよう印を残す） */
export async function unmarkRebase(repo: GitRepo): Promise<void> {
  if (!(await rebaseInProgress(repo))) await rm(markPath(repo), { force: true });
}

/** 人が始めた rebase の途中で止めるときの文（書き込みのエラーと、読むだけのコマンドの警告） */
export const REBASE_REMEDY =
  'Do not continue or abort it yourself; tell the human. If the human is resolving a conflict by the steps in "When sync stops" in dg guide overview, they finish it with git rebase --continue in the deguboard worktree and make the current state the baseline with dg adopt. Otherwise they cancel it with git rebase --abort';

/**
 * 書き込みの入口（write のロックの中）で、途中の rebase を片付ける。dg の残したものは中止して元の HEAD に戻し、その後に、
 * dg が取り込みの前に退けたままの変更（set-aside.ts）を作業ツリーに戻す。人が始めた rebase と中止できなかった rebase、
 * 戻せなかった変更は、書かずに SYNC_CONFLICT で止める（外の変更とは報告しない）。退けた変更を自分で戻したときだけ、
 * そのファイルを返す（settleSetAside）
 */
export async function settleRebase(repo: GitRepo): Promise<string[] | undefined> {
  const left = await rebaseLeftByDg(repo);
  if (!(await rebaseInProgress(repo))) {
    if (left) await rm(markPath(repo), { force: true });
    return settleSetAside(repo);
  }
  if (left) {
    await abortRebase(repo);
    await unmarkRebase(repo);
    if (!(await rebaseInProgress(repo))) return settleSetAside(repo);
    throw new OperationError(
      "SYNC_CONFLICT",
      `A rebase that an earlier dg left halfway (it was stopped or timed out) could not be aborted, so dg does not write. ${REBASE_REMEDY}`,
    );
  }
  throw new OperationError(
    "SYNC_CONFLICT",
    `A rebase started outside dg is in progress in the deguboard worktree, so dg does not write. ${REBASE_REMEDY}`,
  );
}
