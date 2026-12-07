// PR のマージを見た後に、ローカルの base を取り込んだリモートの base の先端へ早送りする（config の merge.update_base。ST-4）。
// dg pr merge の成功の後と、dg sync の照合がチケットを done にした後に呼ぶ。追跡 ref（origin/main）だけが進んでローカルの base が
// 古いまま残ると、次の作業を古い base から始めてしまうため。ここは事実を集めて git を動かすだけで、進めるかは
// base-update-judge.ts の読まない関数が決める。dg merge（PR を使わない形）は自分で作った squash のコミットへ進めるので、ここを通らない

import { firstLine } from "../errors.js";
import { baseRefName, fetchBase, localTip } from "../git/facts.js";
import { GitError, runGit } from "../git/run.js";
import { advanceLocalBase, isAncestor } from "../git/squash.js";
import { findBranchWorktree, findRebasingWorktree } from "../git/worktree.js";
import { prUnused } from "../model/review-mode.js";
import { baseUpdateWarning, decideBaseUpdate, updatesBase } from "./base-update-judge.js";
import type { CommandContext } from "./define.js";

/** ローカルの base を早送りした結果。from は進める前の先端、to は進めた先（リモートの base の先端）、worktree は base を checkout していた worktree（ref だけを進めたら null） */
export interface BaseUpdated {
  branch: string;
  from: string;
  to: string;
  worktree: string | null;
}

/**
 * ローカルの base を、取り込んだリモートの base の先端へ早送りする。進めたら結果を、進めなかったら null を返す
 * （設定が false・進めるものがないときは黙って null、早送りにならない・git が拒んだときは理由と手で進めるコマンドを warnings に足す）。
 * 失敗は投げない：マージと照合は済んでいるので、呼んだコマンドは成功のままにする。
 * リモートを待つので、書き込みのロックの外で呼ぶ
 */
export async function updateLocalBase(
  ctx: CommandContext,
  warnings: string[],
): Promise<BaseUpdated | null> {
  const { repo } = ctx;
  const remote = repo.codeRemote || null;
  if (
    remote === null ||
    !updatesBase({ enabled: ctx.config.merge.update_base, remote, prUnused: prUnused(repo) })
  )
    return null;
  const branch = repo.baseBranch;
  let worktree: string | null = null;
  try {
    worktree = await findBranchWorktree(repo, branch);
    const fetchFailed = (await fetchBase(repo))?.reason;
    const tracking = await runGit(
      repo.dataDir,
      ["rev-parse", "--verify", "--quiet", `${baseRefName(repo)}^{commit}`],
      { allowFailure: true },
    );
    const remoteTip =
      tracking.code === 0 && tracking.stdout.trim() !== "" ? tracking.stdout.trim() : undefined;
    const local = await localTip(repo, branch);
    const comparable = local !== undefined && remoteTip !== undefined && local !== remoteTip;
    const decision = decideBaseUpdate({
      branch,
      remote,
      fetchFailed,
      remoteTip,
      localTip: local,
      behind: comparable ? await isAncestor(repo, local, remoteTip) : undefined,
      contains: comparable ? await isAncestor(repo, remoteTip, local) : undefined,
      worktree,
      rebasing: comparable ? await findRebasingWorktree(repo, branch) : null,
    });
    if (decision.kind === "none") return null;
    if (decision.kind === "warn") {
      warnings.push(decision.message);
      return null;
    }
    // 決めた後に動いていれば git が拒む（worktree の変更と重なる・マージの途中・ref が動いた）。拒まれたら何も変わっていない
    const advanced = await advanceLocalBase(repo, decision.to);
    if ("reason" in advanced) {
      warnings.push(baseUpdateWarning({ branch, remote, worktree }, advanced.reason));
      return null;
    }
    // advance と決めたのでローカルの base はあり、before は必ずある（?? は型を絞るためだけ）
    return { branch, from: advanced.before ?? decision.to, to: decision.to, worktree };
  } catch (error) {
    // git が見つからない・時間切れ。マージと照合は済んでいるので投げない
    if (!(error instanceof GitError)) throw error;
    warnings.push(baseUpdateWarning({ branch, remote, worktree }, firstLine(error.message)));
    return null;
  }
}
