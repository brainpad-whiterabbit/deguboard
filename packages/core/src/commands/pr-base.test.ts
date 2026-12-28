import { describe, expect, it } from "vitest";
import { judgePrBase } from "./pr-base.js";

describe("judgePrBase（PR の向き先とチケットの base の一致）", () => {
  it("向き先がチケットの base と同じなら通す", () => {
    expect(judgePrBase(7, { base: "develop" }, { ticket: "t12", base: "develop" })).toEqual({
      ok: true,
    });
  });

  it("向き先がチケットの base と違えば、どのチケットの base かと gh pr edit --base の直し方を示して拒む", () => {
    const judged = judgePrBase(7, { base: "main" }, { ticket: "t12", base: "release/1.x" });
    expect(judged.ok).toBe(false);
    if (judged.ok) return;
    expect(judged.message).toContain("PR #7 targets main, not release/1.x (the base of t12)");
    expect(judged.detail).toContain("gh pr edit 7 --base release/1.x");
    expect(judged.detail).toContain("dg pr ready again");
    // PR の向き先のほうが正しいときの手（base の付け替えは人が決める）
    expect(judged.detail).toContain("dg ticket update t12 --base main");
  });

  it("直し方のコマンドは、$ を含むブランチ名をそのまま打てるように囲む（t1525）", () => {
    const judged = judgePrBase(7, { base: "old/$y" }, { ticket: "t12", base: "rel/$x" });
    if (judged.ok) throw new Error("拒まない");
    expect(judged.detail).toContain("gh pr edit 7 --base 'rel/$x' (");
    expect(judged.detail).toContain("pulls/7 -f 'base=rel/$x')");
    expect(judged.detail).toContain("dg ticket update t12 --base 'old/$y'");
  });

  it("名前は大文字と小文字を区別する（Git のブランチ名として別のもの）", () => {
    expect(judgePrBase(7, { base: "Main" }, { ticket: "t12", base: "main" }).ok).toBe(false);
  });

  it("向き先を読めなければ、読めない理由と確かめ方を示して拒む（通すと違う向き先を見直しへ出しうる）", () => {
    const judged = judgePrBase(
      7,
      { reason: "gh is not installed" },
      { ticket: "t12", base: "main" },
    );
    expect(judged.ok).toBe(false);
    if (judged.ok) return;
    expect(judged.message).toContain("Could not read the base branch of PR #7");
    expect(judged.message).toContain("gh is not installed");
    expect(judged.message).toContain("the base of t12");
    expect(judged.detail).toContain("gh pr edit 7 --base main");
  });
});
