import { describe, expect, it } from "vitest";
import { judgePrBase } from "./pr-base.js";

describe("judgePrBase（PR の向き先と git.base_branch の一致）", () => {
  it("向き先が base と同じなら通す", () => {
    expect(judgePrBase(7, { base: "develop" }, "develop")).toEqual({ ok: true });
  });

  it("向き先が base と違えば、理由と gh pr edit --base の直し方を示して拒む", () => {
    const judged = judgePrBase(7, { base: "main" }, "develop");
    expect(judged.ok).toBe(false);
    if (judged.ok) return;
    expect(judged.message).toContain("PR #7 targets main, not develop");
    expect(judged.message).toContain("git.base_branch");
    expect(judged.detail).toContain("gh pr edit 7 --base develop");
    expect(judged.detail).toContain("dg pr ready again");
  });

  it("名前は大文字と小文字を区別する（Git のブランチ名として別のもの）", () => {
    expect(judgePrBase(7, { base: "Main" }, "main").ok).toBe(false);
  });

  it("向き先を読めなければ、読めない理由と確かめ方を示して拒む（通すと違う向き先を見直しへ出しうる）", () => {
    const judged = judgePrBase(7, { reason: "gh is not installed" }, "main");
    expect(judged.ok).toBe(false);
    if (judged.ok) return;
    expect(judged.message).toContain("Could not read the base branch of PR #7");
    expect(judged.message).toContain("gh is not installed");
    expect(judged.detail).toContain("gh pr edit 7 --base main");
  });
});
