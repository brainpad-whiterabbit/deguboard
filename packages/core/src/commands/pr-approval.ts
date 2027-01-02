// フックの速い経路でも読むため、依存を持たず承認で越えられない条件の案内を共有する。
export const NEVER_OVERRIDDEN = "pr, mergeable, head, and base are never overridden";

/**
 * PR を使わない形（config の review.mode が local）の同じ案内。この形のゲートは head を判定せず（PR の先端がない。dg merge は
 * 判定した作業ブランチの先端に固定する）、pr は作業ブランチがあること、mergeable は手元で base と衝突しないこと
 */
export const NEVER_OVERRIDDEN_LOCAL =
  "pr (the ticket has a work branch), mergeable, and base are never overridden";

/**
 * 人がマージを承認したとき（dg pr merge --approved-by。PR を使わない形は dg merge --approved-by）に、満たさなくても越える品質ゲートの条件。Core に固定で、設定では変えられない
 * （workflow/resolve.ts の CORE_FIXED の merge_over_gate、WF-7）。PR が開いていること（pr）・衝突（mergeable）・判定した先端（head）は
 * 入れない：越えると gh がマージできないか、判定していないコミットをマージすることになる。base の今の先端を含むこと（base）も
 * 入れない：base を取り込んで push し直せば満たせ、人が決めることがない（越えると、誰も見ていない組み合わせが base に入る）
 */
export const APPROVAL_OVERRIDES = ["verify", "review", "fix_rounds", "acceptance"] as const;
