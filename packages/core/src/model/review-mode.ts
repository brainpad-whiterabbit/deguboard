// 見直しとマージの進め方（config の review.mode。要件 5.10・SY-6、ADR-038）。
// pr は GitHub の PR を使う形（既定）、local は PR を使わない形で、local では dg は gh を呼ばない。
// 形は config に明示した値だけで決める：gh が PR を読めるかから自動では決めない。gh の一時的な失敗やログインの切れで
// local の形に落ちると、GitHub の PR の条件を素通りして進められるため。
// 値は openContext が repo.reviewMode に写し、gh を呼ぶ側はどれも prUnused だけを見る：
// git/facts.ts（PR を読む gh。照合・dg next・dg metrics もここを通る）・commands/gate.ts（品質ゲートの PR の事実）・
// commands/ready.ts・commands/merge.ts（dg ready・dg merge が、PR を使う形の処理か使わない形の処理かを選ぶ）

export const REVIEW_MODES = ["pr", "local"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

/** PR を使わない形か。gh を呼ぶ関数は呼ぶ前にここを見て、真なら gh を呼ばない（gh があるかも調べない） */
export function prUnused(repo: { reviewMode: ReviewMode }): boolean {
  return repo.reviewMode === "local";
}

/** PR を使わない形で gh を呼ばなかったときに返す理由の文 */
export const PR_UNUSED_REASON =
  "config's review.mode is local, so no pull request is used and gh is not called";
