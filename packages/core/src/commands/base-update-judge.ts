// PR のマージを見た後に、ローカルの base を取り込んだリモートの base の先端へ早送りするかの決定（config の merge.update_base。ST-4）。
// 事実を受け取って決めるだけで、git・ファイルを読まない。事実を集めて git を動かすのは base-update.ts。
// 決定の組み合わせは base-update-judge.test.ts が git なしで確かめ、git を通すテスト（pr.test.ts・commands-flow-reconcile.test.ts）は
// 経路の代表だけを見る

import { shellQuote as q } from "../shell-quote.js";

const short = (sha: string) => sha.slice(0, 8);

/** ローカルの base に触れてよいか（git を読む前に決める）を決める事実 */
export interface BaseUpdateScope {
  /** config の merge.update_base */
  enabled: boolean;
  /** コードのリモート（なければ null。ローカルの base が base そのもので、進める先がない） */
  remote: string | null;
  /** PR を使わない形か（review.mode が local。ローカルの base は dg merge が進める） */
  prUnused: boolean;
}

/** ローカルの base を進めるか試すか。false なら base を取り込まず、何も読まない */
export function updatesBase(scope: BaseUpdateScope): boolean {
  return scope.enabled && scope.remote !== null && !scope.prUnused;
}

/** ローカルの base を早送りするかを決める事実（base を取り込んだ後に読んだもの） */
export interface BaseUpdateFacts {
  /** base のブランチ名 */
  branch: string;
  /** コードのリモートの名前 */
  remote: string;
  /** base を取り込めなかった理由（取り込めたら undefined） */
  fetchFailed: string | undefined;
  /** 取り込んだリモートの base の先端（追跡ブランチ。読めなければ undefined） */
  remoteTip: string | undefined;
  /** ローカルの base の先端（ブランチがなければ undefined） */
  localTip: string | undefined;
  /** ローカルの先端がリモートの先端の祖先か（同じコミットも真。読めなければ undefined） */
  behind: boolean | undefined;
  /** リモートの先端がローカルの先端の祖先か（ローカルがリモートを含む。同じコミットも真。読めなければ undefined） */
  contains: boolean | undefined;
  /** base を checkout している worktree（なければ null） */
  worktree: string | null;
  /** base を rebase している途中の worktree（なければ null） */
  rebasing: string | null;
}

export type BaseUpdateDecision =
  /** 何もしない（ローカルの base がない・もう最新） */
  | { kind: "none" }
  /** to へ早送りする（worktree があればそこで ff-only、なければ ref だけ） */
  | { kind: "advance"; to: string }
  /** 何も変えず、理由と手で進めるコマンドを警告する */
  | { kind: "warn"; message: string };

/**
 * 手で進めるコマンド。worktree があればそこで ff-only のマージ、なければ ref だけを進める fetch（どちらも早送りでなければ git が拒む）
 */
function baseUpdateByHand(f: Pick<BaseUpdateFacts, "branch" | "remote" | "worktree">): string {
  return f.worktree !== null
    ? `git -C ${q(f.worktree)} merge --ff-only ${q(`${f.remote}/${f.branch}`)}`
    : `git fetch ${q(f.remote)} ${q(`${f.branch}:${f.branch}`)}`;
}

/** 進めなかったときの警告の文。マージと照合は済んでいるので、マージし直さないように言う */
export function baseUpdateWarning(
  f: Pick<BaseUpdateFacts, "branch" | "remote" | "worktree">,
  reason: string,
  byHand: string = baseUpdateByHand(f),
): string {
  return `Local ${f.branch} was not fast-forwarded to ${f.remote}/${f.branch}: ${reason}. Local ${f.branch} was left as it is, and the merge is done (do not merge again). To bring it up to date by hand: ${byHand}`;
}

/**
 * ローカルの base を早送りするか。早送りにならないときは何も変えない：
 *   - base を取り込めない・リモートの先端を読めない・比べられないときは、古い ref を信じずに警告する
 *   - ローカルの base がなければ作らない（base を手元に持たない clone に、頼まれていないブランチを足さない）
 *   - ローカルの先端がリモートの先端を含む（同じか、取り込んだ後に手元で進めた）なら、進めるものがない
 *   - ローカルにだけあるコミット（未 push）があれば早送りにならないので、rebase かマージを人に任せる
 *   - base を rebase している途中の worktree があれば、ref を進めても rebase の終わりに書き戻されるので触れない
 */
export function decideBaseUpdate(f: BaseUpdateFacts): BaseUpdateDecision {
  const warn = (reason: string, byHand?: string): BaseUpdateDecision => ({
    kind: "warn",
    message: baseUpdateWarning(f, reason, byHand),
  });
  if (f.fetchFailed !== undefined) return warn(f.fetchFailed);
  if (f.remoteTip === undefined) return warn(`cannot read the tip of ${f.remote}/${f.branch}`);
  if (f.localTip === undefined) return { kind: "none" };
  if (f.localTip === f.remoteTip || f.contains === true) return { kind: "none" };
  if (f.rebasing !== null)
    return warn(
      `${f.branch} is being rebased in ${f.rebasing}`,
      `finish or abort the rebase, then git -C ${q(f.rebasing)} merge --ff-only ${q(`${f.remote}/${f.branch}`)}`,
    );
  if (f.behind === undefined)
    return warn(
      `cannot compare local ${f.branch} (${short(f.localTip)}) with ${f.remote}/${f.branch} (${short(f.remoteTip)})`,
    );
  if (!f.behind)
    return warn(
      `local ${f.branch} (${short(f.localTip)}) has commits that ${f.remote}/${f.branch} (${short(f.remoteTip)}) does not have (unpushed commits), so it cannot be fast-forwarded`,
      f.worktree !== null
        ? `git -C ${q(f.worktree)} rebase ${q(`${f.remote}/${f.branch}`)} (or merge ${f.remote}/${f.branch} there)`
        : `git rebase ${q(`${f.remote}/${f.branch}`)} ${q(f.branch)} (it checks out ${f.branch}; or merge ${f.remote}/${f.branch} into it)`,
    );
  return { kind: "advance", to: f.remoteTip };
}
