// フックが閉じる Run の結果の決め方（RN-7）。値を受け取って決めるだけで、git・gh・ファイルを読まない（import は型と定数だけ）。
// 事実を読むのは hook.ts の resultOf で、組み合わせ（review.mode が pr か local・コードのリモートの有無・先端の時刻・工程）は
// hook-run-judge.test.ts が git なしで確かめる

import { OPENED_STEPS, REVIEW_STEP, type RunResult } from "../model/run.js";
import { REVIEW_UNRECORDED } from "./run.js";

// dg とフックが Run を閉じるときに書く error。dg の出力なので英語で書き（CL-8）、画面は web の CORE_MESSAGES で表示言語に訳す（UI-11）

/** フックが実装の Run を閉じるとき、PR がなかったエラー（RN-7） */
export const NO_PR_ERROR = "No PR when the sub-agent ended";

/** PR を使わない形（review.mode が local）で、コードのリモートの作業ブランチに Run の開始より後のコミットがなかったエラー（RN-7） */
export const NO_PUSHED_COMMIT_ERROR =
  "No commit pushed to the work branch after the Run started, when the sub-agent ended";

/** PR を使わない形で、コードのリモートがなく、ローカルの作業ブランチに Run の開始より後のコミットがなかったエラー（RN-7） */
export const NO_LOCAL_COMMIT_ERROR =
  "No commit on the local work branch after the Run started, when the sub-agent ended";

/** フックが閉じる Run の結果を決める事実。工程ごとに見る事実だけを読めばよく、見ない事実は何でもよい */
export interface HookRunFacts {
  /** Run の工程（記録の step。RunStep のほかの値もありうる） */
  step: string;
  /** PR を使わない形か（model/review-mode.ts の prUnused） */
  local: boolean;
  /** コードのリモートがあるか。見る先端（reviewTip）と、実装のコミットがないときの error の言い方が変わる */
  codeRemote: boolean;
  /** Run の開始（ISO、秒まで） */
  startedAt: string;
  /** 実装で PR を使う形のとき、PR があるか（チケットの記録か gh で読んだ事実） */
  hasPr: boolean;
  /**
   * 作業ブランチの先端（reviewTip。コードのリモートがあればリモートの先端、なければローカルの先端）のコミットの時刻
   * （ISO、秒まで）。ブランチがない・読めないときは undefined。local の形の実装と手直しで見る
   */
  tipAt: string | undefined;
  /** 見直しで、結果（run review-result）が記録されているか */
  reviewRecorded: boolean;
  /**
   * 統合チケット（TK-16。model/promote.ts の workHandlingOf）か。統合の実装にはコミットするものがなく、from は長く続くブランチで
   * コミットさせないので、PR を使わない形の実装は先端のコミットを待たずに success にする（t1345）。省けば普通のチケット
   */
  promote?: boolean;
}

/**
 * フックが閉じる Run の結果。見直しは結果が記録されていれば success（RN-9）。実装は、PR を使う形は PR があれば success、
 * PR を使わない形は作業ブランチの先端のコミットが開始と同じ秒か後なら success（統合チケットはコミットするものがないので、いつも success）。手直しは先端のコミットが開始と同じ秒か後なら success
 * （コードのリモートがあればリモートの先端なので push を、なければローカルの先端なのでコミットを見る。PR を使う形でリモートがないと
 * push できないので failure）。ほかの工程は success。
 * 時刻は秒までしか残らないので同じ秒も含める。コミットの時刻はコミッタの時刻なので、rebase・amend したコミットも開始より後とみなす
 */
export function hookRunResult(f: HookRunFacts): { result: RunResult; error?: string } {
  const committed = f.tipAt !== undefined && f.tipAt >= f.startedAt;
  // error は定数の名前で書く（web の l10n.test.ts が `error: 定数` の形で拾い、訳の足し忘れに気づく）
  if (f.step === REVIEW_STEP) return reviewRunResult(f.reviewRecorded);
  if (f.step === OPENED_STEPS.claim) {
    if (!f.local)
      return f.hasPr ? { result: "success" } : { result: "failure", error: NO_PR_ERROR };
    if (committed || f.promote) return { result: "success" };
    if (f.codeRemote) return { result: "failure", error: NO_PUSHED_COMMIT_ERROR };
    return { result: "failure", error: NO_LOCAL_COMMIT_ERROR };
  }
  if (f.step === OPENED_STEPS.reclaim) {
    // 手直しの failure は Run に書かない（SubagentStop は止まって待つ印を付け、SessionEnd は interrupted で閉じる）ので error を持たない
    return committed && (f.local || f.codeRemote) ? { result: "success" } : { result: "failure" };
  }
  return { result: "success" };
}

/** 見直しの Run の結果。結果（run review-result）が記録されていれば success（RN-9）。閉じる直前に読み直した記録でも決め直す（hook.ts） */
export function reviewRunResult(recorded: boolean): { result: RunResult; error?: string } {
  return recorded ? { result: "success" } : { result: "failure", error: REVIEW_UNRECORDED };
}
