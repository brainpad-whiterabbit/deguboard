// 照合が base を付け替えたチケット（積み上げた作業の後のチケット。TK-15）の、PR の向き先を新しい base に変え、新しい base を
// 作業ブランチへ merge で取り込む（dg sync。ST-4）。どのチケットをどこへ付け替えるか・どの先端へ取り込むか・警告の文は、
// 何も読まない reconcile-judge.ts（decideBaseRetargets・decideBaseTakeIn）が決め、ここは gh と git を動かすだけ。
// sync は、done にした前のチケットの作業ブランチを消す前にここを呼ぶ：PR が向いているブランチを先に消すと、GitHub がその PR を閉じる。
// rebase ではなく merge で取り込むのは、push 済みの作業ブランチの履歴を書き換えないため（見直した SHA が残り、base を取り込んだ
// だけのマージコミットは前の見直しを数える。RN-10）。squash でマージされた前のチケットの変更は、両側で同じ中身なので競合しない

import { firstLine } from "../errors.js";
import {
  baseRefName,
  editPrBase,
  fetchBase,
  localTip,
  remoteTip,
  shortRefName,
  trackedBaseTip,
} from "../git/facts.js";
import { onBase } from "../git/repo.js";
import { GitError, runGit } from "../git/run.js";
import { advanceLocalBase, createTreeCommit, isAncestor } from "../git/squash.js";
import { autoMergeTree } from "../git/tip-merge.js";
import { prUnused } from "../model/review-mode.js";
import type { CommandContext } from "./define.js";
import { prBaseEditHow } from "./pr-base.js";
import {
  decideBaseTakeIn,
  retargetConflictWarning,
  retargetLocalBehindWarning,
  retargetNotMergedWarning,
  retargetPrWarning,
  type BaseRetarget,
  type RetargetStepFacts,
} from "./reconcile-judge.js";

/** 照合が base を付け替えたチケットと、その後に行ったこと（sync の data.retargeted の 1 件） */
export interface RetargetedBase {
  id: string;
  /** 前の base（done になった前のチケットの作業ブランチ） */
  from: string;
  /** 新しい base */
  to: string;
  /** from を作業ブランチにして done になったチケット */
  via: string[];
  /** PR の向き先を新しい base に変えたか。PR がない・PR を使わない形は null、変えられなければ false（理由は warnings） */
  pr_retargeted: boolean | null;
  /**
   * 新しい base を作業ブランチへ取り込んだマージコミット。取り込むものがない（作業ブランチがまだない・もう含んでいる）ときと、
   * 取り込めなかった（競合など。理由は warnings）ときは null
   */
  merge_commit: string | null;
}

/**
 * 付け替えた 1 件の、PR の向き先を変え、新しい base を作業ブランチへ取り込む。失敗は投げない：base の記録はもう書いてあり、
 * 照合は成功のままにする。進まなかった手順は、理由と手で行うコマンドを warnings に足す（PR の向き先が違えば dg pr ready が拒み、
 * base を含まなければ dg next が取り込む手を返すので、どちらも後で気づける）。
 * リモートを待つので、書き込みのロックの外で呼ぶ
 */
export async function retargetWork(
  ctx: CommandContext,
  retarget: BaseRetarget,
  warnings: string[],
): Promise<RetargetedBase> {
  const result: RetargetedBase = {
    id: retarget.ticket,
    from: retarget.from,
    to: retarget.to,
    via: retarget.via,
    pr_retargeted: null,
    merge_commit: null,
  };
  if (retarget.pr !== undefined && !prUnused(ctx.repo)) {
    const failed = await editPrBase(ctx.repo, retarget.pr, retarget.to);
    result.pr_retargeted = failed === undefined;
    if (failed)
      warnings.push(
        retargetPrWarning(
          retarget,
          retarget.pr,
          failed.reason,
          prBaseEditHow(retarget.pr, retarget.to),
        ),
      );
  }
  if (retarget.branch !== undefined)
    result.merge_commit = await takeInBase(ctx, retarget, retarget.branch, warnings);
  return result;
}

/**
 * 新しい base を作業ブランチへ取り込む。取り込んだマージコミットを返す（取り込むものがない・取り込めなかったら null）。
 * 作業ツリーを使わずにマージコミットを作る（git/tip-merge.ts の autoMergeTree。作業中の worktree の変更に触れない）ので、
 * 競合したら何も変わらない。リモートに作業ブランチがあればそこへ push し（強制しない。その間に push されていれば拒まれる）、
 * 手元のブランチは早送りできるときだけ進める
 */
async function takeInBase(
  ctx: CommandContext,
  retarget: BaseRetarget,
  branch: string,
  warnings: string[],
): Promise<string | null> {
  const repo = onBase(ctx.repo, retarget.to);
  const remote = repo.codeRemote || null;
  const facts: RetargetStepFacts = {
    retarget,
    branch,
    mergeRef: shortRefName(baseRefName(repo)),
  };
  const notMerged = (reason: string): null => {
    warnings.push(retargetNotMergedWarning(facts, reason));
    return null;
  };
  try {
    const target = decideBaseTakeIn({
      // リモートで消えたブランチの古い追跡 ref へ取り込まないよう、作業ブランチを取り込み直して読む
      remote: (await remoteTip(repo, branch, { fetch: true }))?.sha,
      local: await localTip(repo, branch),
    });
    if (!target) return null;
    // 前のチケットのマージを含む base へ取り込むために、新しい base を取り込み直す（照合の前の取り込みより後にマージされうる）
    const fetchFailed = (await fetchBase(repo))?.reason;
    if (fetchFailed !== undefined) return notMerged(fetchFailed);
    const base = await trackedBaseTip(repo);
    if (base === undefined) return notMerged(`cannot read the tip of ${facts.mergeRef}`);
    if ((await isAncestor(repo, base, target.onto)) === true) return null;
    const tree = await autoMergeTree(repo, target.onto, base);
    if (tree === null) {
      warnings.push(retargetConflictWarning(facts));
      return null;
    }
    const created = await createTreeCommit(repo, {
      tree,
      parents: [target.onto, base],
      message: `Merge ${facts.mergeRef} into ${branch}\n\ndg sync: the base of ${retarget.ticket} changed from ${retarget.from} to ${retarget.to}.`,
    });
    if ("reason" in created) return notMerged(created.reason);
    if (target.push && remote !== null) {
      // 利用者の pre-push のフックは回す（作業ブランチへの push を止めるフックは、その意図のとおりに止める）
      const pushed = await runGit(
        repo.topLevel,
        ["push", remote, `${created.commit}:refs/heads/${branch}`],
        { allowFailure: true, timeoutMs: 120_000 },
      );
      if (pushed.code !== 0)
        return notMerged(`git push was refused: ${firstLine(pushed.stderr) || "git push failed"}`);
    }
    // 手元のブランチ（あれば）を、取り込んだコミットへ早送りする。worktree があればそこで ff-only（作業ツリーも進む）、なければ ref だけ。
    // 未 push のコミットがある・worktree の変更と重なるときは git が拒み、何も変わらない
    if ((await localTip(repo, branch)) !== undefined) {
      const advanced = await advanceLocalBase(onBase(ctx.repo, branch), created.commit);
      if ("reason" in advanced) {
        if (!target.push) return notMerged(advanced.reason);
        warnings.push(retargetLocalBehindWarning(facts, advanced.reason, `${remote}/${branch}`));
      }
    }
    return created.commit;
  } catch (error) {
    // git が見つからない・時間切れ。base の記録は済んでいるので投げない
    if (!(error instanceof GitError)) throw error;
    return notMerged(firstLine(error.message));
  }
}
