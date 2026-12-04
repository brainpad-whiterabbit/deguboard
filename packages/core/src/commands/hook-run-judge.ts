// フックが閉じる実装の Run の結果の決め方（RN-7）。値を受け取って決めるだけで、git・gh・ファイルを読まない（import は型だけ）。
// 事実を読むのは hook.ts の resultOf で、組み合わせ（review.mode が pr か local・コミットの有無・コードのリモートの有無）は
// hook-run-judge.test.ts が git なしで確かめる

import type { RunResult } from "../model/run.js";

// dg とフックが Run を閉じるときに書く error。dg の出力なので英語で書き（CL-8）、画面は web の CORE_MESSAGES で表示言語に訳す（UI-11）

/** フックが実装の Run を閉じるとき、PR がなかったエラー（RN-7） */
export const NO_PR_ERROR = "No PR when the sub-agent ended";

/** PR を使わない形（review.mode が local）で、コードのリモートの作業ブランチに Run の開始より後のコミットがなかったエラー（RN-7） */
export const NO_PUSHED_COMMIT_ERROR =
  "No commit pushed to the work branch after the Run started, when the sub-agent ended";

/** PR を使わない形で、コードのリモートがなく、ローカルの作業ブランチに Run の開始より後のコミットがなかったエラー（RN-7） */
export const NO_LOCAL_COMMIT_ERROR =
  "No commit on the local work branch after the Run started, when the sub-agent ended";

/** 実装の Run を閉じるかを決める事実 */
export interface ImplementRunFacts {
  /** PR を使わない形か（model/review-mode.ts の prUnused） */
  local: boolean;
  /** コードのリモートがあるか。local の形で見る先端（reviewTip）と、コミットがないときの error の言い方が変わる */
  codeRemote: boolean;
  /** Run の開始（ISO、秒まで） */
  startedAt: string;
  /** PR を使う形で、PR があるか（チケットの記録か gh で読んだ事実）。local の形では見ない */
  hasPr: boolean;
  /**
   * local の形で、作業ブランチの先端（reviewTip。コードのリモートがあればリモートの先端、なければローカルの先端）のコミットの時刻
   * （ISO、秒まで）。ブランチがない・読めないときは undefined。PR を使う形では見ない
   */
  tipAt: string | undefined;
}

/**
 * 実装の Run の結果。PR を使う形は PR があれば success。PR を使わない形は PR の代わりに、作業ブランチの先端のコミットが
 * Run の開始と同じ秒か後なら success（手直しの Run が開始より後の push で success になるのと同じ比べ方。秒までしか残らないので同じ秒も含める）。
 * コミットの時刻はコミッタの時刻なので、rebase・amend したコミットも開始より後のコミットとみなす
 */
export function implementRunResult(f: ImplementRunFacts): { result: RunResult; error?: string } {
  if (!f.local) return f.hasPr ? { result: "success" } : { result: "failure", error: NO_PR_ERROR };
  if (f.tipAt !== undefined && f.tipAt >= f.startedAt) return { result: "success" };
  // error は定数の名前で書く（web の l10n.test.ts が `error: 定数` の形で拾い、訳の足し忘れに気づく）
  if (f.codeRemote) return { result: "failure", error: NO_PUSHED_COMMIT_ERROR };
  return { result: "failure", error: NO_LOCAL_COMMIT_ERROR };
}
