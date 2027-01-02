// dg merge（merge.ts、ADR-038）の決定：PR を使わない形の手元のマージと、その形では意味のないオプションの扱い。事実を受け取って決めるだけで、git・ファイルを読まない
// （import は型と、同じく読まない gate-judge.ts の baseMet と shell-quote.ts・short-sha.ts だけ）。事実を集めて git を動かすのは merge.ts と git/squash.ts。
// 決定の組み合わせは merge-judge.test.ts が git なしで確かめ、git を通すテスト（merge.test.ts）は経路の代表だけを見る

import type { PromoteBaseRead } from "../git/promotion.js";
import type { SquashRead } from "../git/squash.js";
import type { MergeRecord } from "../model/ticket.js";
import { shellQuote as q } from "../shell-quote.js";
import { short } from "../short-sha.js";
import { baseMet } from "./gate-judge.js";

/** 品質ゲートを通った作業ブランチの先端を、base に squash してよいかを決める事実 */
export interface SquashFacts {
  ticket: string;
  /** base のブランチ名（文に出す） */
  baseBranch: string;
  /** 品質ゲートが判定した作業ブランチの先端 */
  head: string;
  /** 段が、先端が base の今の先端を含むことを条件にするか（検証を判定する high・low。gate-judge.ts の gateReads の base） */
  requiresBase: boolean;
  /** ゲートの後に読み直した、先端を base の今の先端にマージした結果（git/squash.ts の readSquash） */
  squash: SquashRead;
  /**
   * 統合チケットの先端が base（to）の今の先端を含まないときの、to の側の事実（git/promotion.ts の readPromoteBase。品質ゲートの
   * base の条件と同じ読み）。普通のチケットと、含むときは持たない
   */
  promote?: PromoteBaseRead | undefined;
  /**
   * ローカルの base の先端（tip）と、それが squash の親にする base の先端の祖先か（behind。同じコミットも真、読めなければ undefined）。
   * ローカルの base がなければ undefined（squash のコミットで作る）
   */
  localBase: { tip: string; behind: boolean | undefined } | undefined;
}

export type SquashDecision =
  /** tree を中身に、base を親に持つ squash のコミットを作って、ローカルの base を早送りする */
  | { kind: "merge"; base: string; tree: string }
  /** マージせずに止める（何も変えていない） */
  | { kind: "stop"; code: "GATE_FAILED" | "REJECTED"; message: string; detail: string };

/**
 * ゲートを通った先端を squash するか、止めるか。ゲートの判定から squash までの間に base が進むことがあるので、squash の親にする
 * base を読み直した事実で決め直す（PR を使う形は gh に base の先端を固定する引数がなく閉じられないが、手元のマージは閉じられる）：
 *   - base を読めない・衝突する（mergeable）と、検証を判定する段で先端が base の条件を満たさない（base）は、GATE_FAILED。
 *     base の条件は品質ゲートと同じ関数（gate-judge.ts の baseMet）で決める：base の今の先端を含むか、統合チケットで to に
 *     from 以外の変更がない。含むかだけで決めると、ゲートを通った 2 回目からの統合チケットがここで毎回止まる
 *   - ローカルの base に、squash の親にする base（リモートがあればリモートの base）にないコミットがあれば、早送りできないので REJECTED。
 *     そのコミットはゲートが見ていないので、巻き込んでマージしない
 */
export function decideSquash(f: SquashFacts): SquashDecision {
  const gateStop = (line: string, how: string): SquashDecision => ({
    kind: "stop",
    code: "GATE_FAILED",
    message: `${f.ticket} stopped meeting the quality gate (dg gate merge ${f.ticket}) between the judgment and the merge, so the work branch is not merged`,
    detail: `${line}\n${how}, then run dg merge ${f.ticket} again. Nothing was merged`,
  });
  const { squash } = f;
  if (squash.kind === "unreadable")
    return gateStop(
      `mergeable: Cannot read the current tip of base, so conflicts cannot be checked (${squash.reason})`,
      "Resolve what stops base from being read",
    );
  if (f.requiresBase && !baseMet({ contained: squash.contained, promote: f.promote }))
    return f.promote === undefined
      ? gateStop(
          `base: The latest commit of the work branch (${short(f.head)}) does not contain the current tip of base (${short(squash.base)}); base moved on after the gate judged it`,
          "Merge base into the work branch and commit (push it when the code has a remote)",
        )
      : // 統合チケットの作業ブランチ（from）には直に merge も push もしないので、次の手は dg next の手順に任せる（gate-judge.ts の baseCondition と同じ）
        gateStop(
          `base: The latest commit of the work branch (${short(f.head)}) does not contain the current tip of base (${short(squash.base)}), and ${
            f.promote.kind === "unreadable"
              ? `what base has that the branch lacks cannot be read (${f.promote.reason})`
              : f.promote.ownCommits > 0
                ? `base has ${f.promote.ownCommits} commit(s) of its own that the branch lacks (merge commits not counted)`
                : `merging the branch into base ${f.promote.merge === "differs" ? "does not give the tree of the branch's latest commit" : "conflicts or could not be made"}`
          } (a promote ticket); base moved on after the gate judged it`,
          `Bring base into the branch as dg next ${f.ticket} says`,
        );
  if (squash.tree === null)
    return gateStop(
      `mergeable: The latest commit of the work branch (${short(f.head)}) conflicts with the current tip of base (${short(squash.base)})`,
      "Merge base into the work branch, resolve the conflict, and commit (push it when the code has a remote)",
    );
  if (f.localBase !== undefined && f.localBase.behind !== true)
    return {
      kind: "stop",
      code: "REJECTED",
      message: `Local ${f.baseBranch} (${short(f.localBase.tip)}) has commits that are not in the tip of base that the gate judged (${short(squash.base)}), so the squash commit cannot be put on it and the work branch is not merged`,
      detail: `The merge would carry those commits, which the gate has not seen, into ${f.baseBranch}. Push them or take them off local ${f.baseBranch} (a person decides which), then run dg merge ${f.ticket} again. Nothing was merged`,
    };
  return { kind: "merge", base: squash.base, tree: squash.tree };
}

/**
 * squash のコミットのメッセージ。1 行目は渡された件名か、チケットのタイトルと ID。本文には、まとめた作業ブランチのコミットの件名を
 * 並べる（2 つ以上のとき。1 つなら件名と同じことが多いので並べない）。承認者と越えた条件は書かない（チケットの merged に置く）
 */
export function squashMessage(
  ticket: { id: string; title: string },
  subjects: readonly string[],
  subject?: string,
): string {
  const first = subject?.trim() || `${ticket.title} (${ticket.id})`;
  return subjects.length > 1 ? `${first}\n\n${subjects.map((s) => `* ${s}`).join("\n")}\n` : first;
}

/** チケットに置くマージの記録（merged）。承認の要らない値でマージしたときは承認者を、越えなければ越えた条件を持たない */
export function mergeRecordOf(input: {
  commit: string;
  head: string;
  at: string;
  by: string;
  approver: string | null;
  auto: boolean;
  overridden: readonly string[];
}): MergeRecord {
  return {
    commit: input.commit,
    head: input.head,
    at: input.at,
    by: input.by,
    ...(input.approver !== null ? { approved_by: input.approver } : {}),
    ...(input.approver !== null && input.auto ? { auto: true as const } : {}),
    ...(input.overridden.length > 0 ? { overridden: [...input.overridden] } : {}),
  };
}

/** 記録の済んだマージ（チケットに merged がある）の残りを決める事実 */
export interface ResumeFacts {
  ticket: string;
  baseBranch: string;
  /** 記録した squash のコミット */
  commit: string;
  /** コードのリモートの名前（なければ undefined） */
  remote: string | undefined;
  /** squash のコミットがローカルの base に入っているか（読めなければ undefined） */
  onLocalBase: boolean | undefined;
  /** squash のコミットがリモートの base（取り込んだ追跡ブランチ）に入っているか（リモートがない・読めなければ undefined） */
  onRemoteBase: boolean | undefined;
}

export type ResumeDecision =
  /** 残りを済ませる。push は、ローカルの base をリモートへ push するか */
  { kind: "finish"; push: boolean } | { kind: "stop"; message: string; detail: string };

/**
 * 記録の済んだマージをもう一度 dg merge で呼ばれたときの残り。判定とマージはやり直さない（記録が、済んだことの事実）：
 *   - リモートの base にもう入っていれば、push は要らない（片付けだけ）
 *   - ローカルの base に入っていて、リモートがあってまだ入っていなければ、base を push する（前の push が拒まれた後の続き）
 *   - どちらにも入っていなければ止める（base を push できなかった別の clone でマージされた）
 */
export function decideResume(f: ResumeFacts): ResumeDecision {
  if (f.remote !== undefined && f.onRemoteBase === true) return { kind: "finish", push: false };
  if (f.onLocalBase === true) return { kind: "finish", push: f.remote !== undefined };
  return {
    kind: "stop",
    message: `${f.ticket} is recorded as merged at ${short(f.commit)}, but that commit is not in ${f.baseBranch} here, so there is nothing to push from this clone`,
    detail: `It was merged with dg merge in another clone whose ${f.baseBranch} has not been pushed: run dg merge ${f.ticket} there, which pushes it, and then dg sync. If that commit is lost, tell a person: the record (merged of dg ticket show ${f.ticket}) is removed when the ticket is moved back to todo or its branch is changed, and the work is then merged again`,
  };
}

/**
 * dg merge のオプションのうち、今の形（config の review.mode）では意味のないものを渡されたときの誤りの文。なければ undefined。
 * --method は PR を使う形だけ（PR を使わない形はいつも squash）、--message は PR を使わない形だけ（PR を使う形のメッセージは gh が PR から作る）。
 * 黙って捨てると、渡した方法やメッセージでマージされたと読めてしまうので、何も判定する前に使い方の誤りにする
 * （コマンドが 2 つだったときは、その形のコマンドにないオプションとして入口が拒んでいた）
 */
export function misplacedMergeOption(
  local: boolean,
  given: { method?: unknown; message?: unknown },
): { message: string; detail: string } | undefined {
  if (local && given.method !== undefined)
    return {
      message: "--method applies only when config's review.mode is pr, and it is local here",
      detail:
        "With review.mode local, dg merge always merges the work branch on this machine as one squash commit. Run it again without --method",
    };
  if (!local && given.message !== undefined)
    return {
      message: "--message applies only when config's review.mode is local, and it is pr here",
      detail:
        "With review.mode pr, dg merge merges the pull request with gh, which takes the commit message from the pull request. Run it again without --message",
    };
  return undefined;
}

/**
 * base の push を拒まれたときの文。手元のマージと記録は残っているので、やり直さずに続ける手を示す：原因を除いて dg merge を
 * もう一度呼べば、判定もマージもせずに base を push して片付ける（decideResume）。リモートの base が進んでいたときに rebase すると、
 * 記録した squash のコミットの SHA が変わって照合が見つけられなくなるので、マージで取り込むように言う
 */
export function pushRefused(f: {
  ticket: string;
  baseBranch: string;
  remote: string;
  commit: string;
  reason: string;
}): { message: string; detail: string } {
  return {
    message: `The work branch of ${f.ticket} is merged into local ${f.baseBranch} (${short(f.commit)}) and recorded on the ticket, but pushing ${f.baseBranch} to ${f.remote} was refused`,
    detail: `${f.reason}\nThe local merge and the record stand: do not merge again, and do not undo them. Resolve what refused the push and run dg merge ${f.ticket} again, which only pushes ${f.baseBranch} and cleans up (nothing is judged or merged again). If ${f.baseBranch} moved on at ${f.remote}, first bring it into local ${f.baseBranch} with a merge, not a rebase (git pull --no-rebase ${q(f.remote)} ${q(f.baseBranch)} in the worktree of ${f.baseBranch}; a rebase would replace the recorded commit, and reconcile would no longer find it). Until ${f.baseBranch} is pushed, dg sync does not move ${f.ticket} to done, and the work branch and its worktree are kept`,
  };
}
