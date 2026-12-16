// dg pr merge のマージの方法を決める判定（model/merge-method.ts）。ファイルも git も読まない。
// コマンドを通す経路は commands/pr.test.ts

import { describe, expect, it } from "vitest";
import { decideMergeMethod } from "./merge-method.js";

describe("マージの方法を決める（decideMergeMethod）", () => {
  it.each([
    // [渡した方法, 統合チケットか, 既定, 方法]
    // 統合チケットは、既定が squash でも rebase でも merge（t1347）
    [undefined, true, "squash", "merge"],
    [undefined, true, "rebase", "merge"],
    // 普通のチケットは既定（merge.method）
    [undefined, false, "squash", "squash"],
    [undefined, false, "rebase", "rebase"],
    // 渡した方法は、統合チケットでもそのまま使う
    ["squash", true, "merge", "squash"],
    ["rebase", false, "squash", "rebase"],
  ] as const)("渡した方法 %s・統合 %s・既定 %s なら %s", (explicit, promote, fallback, method) => {
    expect(decideMergeMethod({ fallback, explicit, promote })).toBe(method);
  });
});
