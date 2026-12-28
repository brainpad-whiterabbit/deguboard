// 片付けの警告の選び方（stackedWarningOf）と手で消すコマンド（cleanupByHand）を、git を読まずに確かめる。片付けそのもの（git を通す
// 経路）は pr.test.ts・merge.test.ts・promote.test.ts の結合テストが代表を通す
import { describe, expect, it } from "vitest";
import { cleanupByHand, stackedWarningOf } from "./branch-cleanup.js";
import {
  promoteBranchInUseWarning,
  stackedBranchKeptWarning,
  stackedBranchNotRetargetedWarning,
} from "./reconcile-judge.js";

describe("手で消すコマンド（cleanupByHand）", () => {
  it("残っているものだけを、worktree・ローカル・リモートの順に並べる", () => {
    expect(
      cleanupByHand({
        worktree: { dir: "/work/t1-one", force: false },
        localBranch: "t1-one",
        remoteBranch: { remote: "origin", branch: "t1-one" },
      }),
    ).toBe(
      "git worktree remove /work/t1-one, git branch -D t1-one, git push origin --delete t1-one",
    );
    expect(cleanupByHand({ worktree: null, localBranch: "t1-one", remoteBranch: null })).toBe(
      "git branch -D t1-one",
    );
  });

  it("空白や $ を含むパスとブランチ名は、そのまま打てるように囲む（t1525）", () => {
    expect(
      cleanupByHand({
        worktree: { dir: "/my work/t1-$one", force: true },
        localBranch: "t1-$one",
        remoteBranch: { remote: "origin", branch: "t1-$one" },
      }),
    ).toBe(
      "git worktree remove --force '/my work/t1-$one', git branch -D 't1-$one', git push origin --delete 't1-$one'",
    );
  });
});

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
