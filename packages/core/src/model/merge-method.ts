// dg pr merge のマージの方法を決める（判断は ADR-039）。git もファイルも読まない。
// 組み合わせは merge-method.test.ts が網羅する。dg merge（review.mode が local）は squash だけを作るので、ここを呼ばない

/** gh pr merge のマージの方法。merge.method・dg pr merge がここを読む */
export const PR_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof PR_MERGE_METHODS)[number];

/**
 * マージの方法を決める。順に、渡された方法（explicit）、統合チケットならマージコミット（merge）、既定（merge.method）。
 * 統合チケットを既定より先に merge にするのは、squash すると from の履歴が to に残らず、to の squash のコミットが from にない
 * 自分の変更になって、次の統合のたびに to を from に入れる PR が要るため。
 * 渡された方法は統合チケットでも拒まず警告もしない：人が選んだ方法を通す（squash して後の統合で from に to を入れ直す手間を、
 * 人が承知で選ぶことがある）
 */
export function decideMergeMethod(facts: {
  /** config の merge.method */
  fallback: MergeMethod;
  /** 呼び手が渡した方法（dg pr merge の --method）。省けば下の順で決める */
  explicit?: MergeMethod | undefined;
  /** 統合チケット（promote のあるチケット）か */
  promote: boolean;
}): MergeMethod {
  return facts.explicit ?? (facts.promote ? "merge" : facts.fallback);
}
