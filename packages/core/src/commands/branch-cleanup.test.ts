// 片付けの警告の選び方（stackedWarningOf）を、git を読まずに確かめる。消す対象と残す理由の判定は branch-cleanup-judge.test.ts。
// 片付けそのもの（git を通す経路）は pr.test.ts・merge.test.ts・promote.test.ts の結合テストが代表を通す
import { describe, expect, it } from "vitest";
import { stackedWarningOf } from "./branch-cleanup.js";
import {
  promoteBranchInUseWarning,
  stackedBranchKeptWarning,
  stackedBranchNotRetargetedWarning,
} from "./reconcile-judge.js";

describe("積み上げた作業のために残したときの警告を選ぶ（stackedWarningOf）", () => {
  const promote = { promote: { from: "feature/x", to: "main" } };

  it("普通のチケットは、渡した usual（省けばマージの警告）を選ぶ", () => {
    expect(stackedWarningOf({})).toBe(stackedBranchKeptWarning);
    expect(stackedWarningOf({}, stackedBranchNotRetargetedWarning)).toBe(
      stackedBranchNotRetargetedWarning,
    );
  });

  it("統合チケットは、usual を渡しても promoteBranchInUseWarning を選ぶ（照合が付け替えないので、sync を待たせない）", () => {
    expect(stackedWarningOf(promote)).toBe(promoteBranchInUseWarning);
    expect(stackedWarningOf(promote, stackedBranchNotRetargetedWarning)).toBe(
      promoteBranchInUseWarning,
    );
  });
});
