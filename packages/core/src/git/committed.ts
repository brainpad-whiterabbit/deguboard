// データのブランチに「コミットし終えたか」を決めるための事実を読む（t1583。決めるのは run/running-judge.ts）

import { lockHeld } from "./lock.js";
import type { GitRepo } from "./repo.js";
import { runGit } from "./run.js";

/**
 * files（データのリポジトリの根からの相対パス）のうち、データのブランチの HEAD に入っているもの。git は 1 回だけ呼ぶ。
 * 作業ツリーにあるだけ（追跡していない・add しただけ）のファイルは入らない。
 * 読めなかったとき（HEAD がない・git が失敗した）は空を返す：呼び出し側は「コミットしていない」として、消す処理を見送る
 */
export async function committedFiles(
  repo: Pick<GitRepo, "dataDir" | "localDir">,
  files: readonly string[],
): Promise<Set<string>> {
  if (files.length === 0) return new Set();
  try {
    const out = await runGit(
      repo.dataDir,
      ["ls-tree", "-z", "--name-only", "HEAD", "--", ...files],
      {
        localDir: repo.localDir,
        allowFailure: true,
      },
    );
    if (out.code !== 0) return new Set();
    return new Set(out.stdout.split("\0").filter((name) => name !== ""));
  } catch {
    return new Set();
  }
}

/**
 * ほかの dg が書き込みの途中か（書き込みのロック git/write.ts の withWriteLock を、生きた持ち主が持っている）。取らずに見る。
 * 自分が書き込みのロックを持つときも true になるので、ロックの中から呼ぶ側は「途中の書き込みがある」として扱う
 */
export const writeInProgress = (repo: Pick<GitRepo, "localDir">): Promise<boolean> =>
  lockHeld(repo.localDir, "write");
