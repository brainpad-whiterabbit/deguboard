// 長く続くブランチ from に、to にない変更があるかを git から読む（dg next が統合チケットの起票を勧める根拠。EX-13）。
// ここは読むだけで、勧めるかは commands/promote-next.ts の読まない関数が決める

import { baseRef, fetchBase } from "./facts.js";
import { onBase, type GitRepo } from "./repo.js";
import { GitError, runGit } from "./run.js";
import { autoMergeTree } from "./tip-merge.js";

/**
 * from と to の今の先端を比べる。commits は to にない from のコミットの数、changes は from を to にマージすると to が変わるか。
 * コミットの数だけで見ないのは、squash で統合した from には to にないコミットが残り続けるため：マージの結果の tree が to の
 * tree と同じなら、入れる変更はない。競合してマージの tree を作れないときは、変更があるとする（入れるものがあるから競合する）。
 * リモートがあれば 2 つとも取り込んでから比べ、取り込めない・ブランチがない・読めないときは undefined（手元の古い ref で
 * 「変更がある」と答えない）
 */
export async function readPromotionPending(
  repo: GitRepo,
  from: string,
  to: string,
): Promise<{ commits: number; changes: boolean } | undefined> {
  try {
    const tips: string[] = [];
    for (const branch of [from, to]) {
      const on = onBase(repo, branch);
      if (await fetchBase(on)) return undefined;
      const ref = await baseRef(on);
      if (!ref) return undefined;
      tips.push((await runGit(repo.dataDir, ["rev-parse", ref])).stdout.trim());
    }
    const [fromTip, toTip] = tips as [string, string];
    const counted = await runGit(repo.dataDir, ["rev-list", "--count", `${toTip}..${fromTip}`], {
      allowFailure: true,
    });
    const commits = Number(counted.stdout.trim());
    if (counted.code !== 0 || !Number.isInteger(commits)) return undefined;
    if (commits === 0) return { commits, changes: false };
    const merged = await autoMergeTree(repo, toTip, fromTip);
    if (merged === null) return { commits, changes: true };
    const toTree = (await runGit(repo.dataDir, ["rev-parse", `${toTip}^{tree}`])).stdout.trim();
    return { commits, changes: merged !== toTree };
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}
