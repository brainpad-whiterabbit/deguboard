// 向き先のブランチ名のパターンからマージの方法を決める判定（model/merge-method.ts）。ファイルも git も読まない。
// コマンドを通す経路は、dg pr merge が commands/pr.test.ts、dg merge が commands/merge.test.ts

import { describe, expect, it } from "vitest";
import { configSchema } from "./config.js";
import {
  baseMethodsProblem,
  branchMatchesPattern,
  decideLocalMergeMethod,
  decideMergeMethod,
  parseBaseMethod,
} from "./merge-method.js";

describe("ブランチ名をパターンに当てる（branchMatchesPattern）", () => {
  it.each([
    // [パターン, ブランチ, 当たるか]
    ["main", "main", true],
    ["main", "main2", false],
    ["main", "x/main", false],
    ["feature/*", "feature/login", true],
    ["feature/*", "feature/a/b", true],
    ["feature/*", "feature/", true],
    ["feature/*", "feature", false],
    ["feature/*", "features/login", false],
    ["*", "anything/at/all", true],
    ["release/*.x", "release/1.x", true],
    ["release/*.x", "release/1.y", false],
    ["*/hotfix", "release/1.x/hotfix", true],
    ["*/hotfix", "hotfix", false],
    ["a*b*c", "abc", true],
    ["a*b*c", "aXbYc", true],
    ["a*b*c", "acb", false],
    // 間の固定の部分が末尾の固定の部分と重なるときは当てない
    ["ab*bc*cd", "abcd", false],
    ["ab*b*bc", "abbc", false],
    ["Main", "main", false],
  ])("%s に %s は %s", (pattern, branch, expected) => {
    expect(branchMatchesPattern(pattern, branch)).toBe(expected);
  });
});

describe("決まりの 1 項目を読む（parseBaseMethod）と一覧の誤り（baseMethodsProblem）", () => {
  it("<pattern>=<method> を読み、前後の空白を除く。最後の = で分ける", () => {
    expect(parseBaseMethod("feature/*=squash")).toEqual({ pattern: "feature/*", method: "squash" });
    expect(parseBaseMethod(" main = merge ")).toEqual({ pattern: "main", method: "merge" });
    expect(parseBaseMethod("a=b=rebase")).toEqual({ pattern: "a=b", method: "rebase" });
  });

  it.each([
    "main",
    "=squash",
    "main=",
    "main=Squash",
    "main=fast-forward",
    "origin/../main=merge",
    "feature//*=squash",
    "-x=merge",
    "feature/=squash",
  ])("形に合わない %s は読まない", (entry) => {
    expect(parseBaseMethod(entry)).toBeUndefined();
  });

  it("形に合わない項目と、同じパターンの 2 つ目を誤りにする", () => {
    expect(baseMethodsProblem(["feature/*=squash", "main=merge"])).toBeUndefined();
    expect(baseMethodsProblem([])).toBeUndefined();
    expect(baseMethodsProblem(["main=ff"])).toContain('"main=ff" is not in the form');
    expect(baseMethodsProblem(["main=merge", "main=squash"])).toBe(
      "The pattern main is listed more than once",
    );
  });

  it("スキーマは merge.base_methods を既定で空にし、形に合わない一覧を弾く", () => {
    expect(configSchema.parse({}).merge.base_methods).toEqual([]);
    expect(
      configSchema.parse({ merge: { base_methods: ["feature/*=squash"] } }).merge.base_methods,
    ).toEqual(["feature/*=squash"]);
    expect(configSchema.safeParse({ merge: { base_methods: ["main=ff"] } }).success).toBe(false);
  });
});

describe("base からマージの方法を決める（decideMergeMethod）", () => {
  const baseMethods = ["feature/*=squash", "main=merge", "release/*=rebase", "*=merge"];

  it("書いた順に見て、base に最初に当たった決まりの方法を使う", () => {
    expect(decideMergeMethod({ base: "feature/x", baseMethods, fallback: "rebase" })).toEqual({
      method: "squash",
      from: "base_methods",
      pattern: "feature/*",
    });
    expect(decideMergeMethod({ base: "main", baseMethods, fallback: "squash" })).toEqual({
      method: "merge",
      from: "base_methods",
      pattern: "main",
    });
    expect(decideMergeMethod({ base: "release/2", baseMethods, fallback: "squash" })).toEqual({
      method: "rebase",
      from: "base_methods",
      pattern: "release/*",
    });
    // 後ろの * はほかに当たらないものを拾う
    expect(decideMergeMethod({ base: "develop", baseMethods, fallback: "squash" }).pattern).toBe(
      "*",
    );
  });

  it("どれにも当たらなければ merge.method を使う。決まりがなくても同じ", () => {
    expect(
      decideMergeMethod({ base: "develop", baseMethods: ["main=merge"], fallback: "rebase" }),
    ).toEqual({ method: "rebase", from: "default" });
    expect(decideMergeMethod({ base: "main", baseMethods: [], fallback: "squash" })).toEqual({
      method: "squash",
      from: "default",
    });
  });

  it.each([
    // [渡した方法, 統合チケットか, 決まり, 既定, 方法, 出どころ]
    // 統合チケットは、決まりが to に squash を当てても、既定が rebase でも merge（t1347）
    [undefined, true, ["main=squash"], "squash", "merge", "promote"],
    [undefined, true, [], "rebase", "merge", "promote"],
    // 普通のチケットは今までどおり決まり、なければ既定
    [undefined, false, ["main=squash"], "rebase", "squash", "base_methods"],
    [undefined, false, [], "rebase", "rebase", "default"],
    // 渡した方法は、統合チケットでも決まりに当たっても、そのまま使う
    ["squash", true, ["main=merge"], "merge", "squash", "explicit"],
    ["rebase", false, ["main=merge"], "squash", "rebase", "explicit"],
  ] as const)(
    "渡した方法 %s・統合 %s・決まり %j・既定 %s なら %s（%s）",
    (explicit, promote, baseMethods, fallback, method, from) => {
      expect(decideMergeMethod({ base: "main", baseMethods, fallback, explicit, promote })).toEqual(
        { method, from, ...(from === "base_methods" ? { pattern: "main" } : {}) },
      );
    },
  );

  it("形に合わない決まり（手で書いたファイル）は読み飛ばして、次の決まりを見る", () => {
    expect(
      decideMergeMethod({
        base: "main",
        baseMethods: ["main=ff", "main=rebase"],
        fallback: "squash",
      }),
    ).toEqual({ method: "rebase", from: "base_methods", pattern: "main" });
  });
});

describe("review.mode が local のときの方法（decideLocalMergeMethod。dg merge の拒否と config.branching のグラフが読む）", () => {
  it("決まりに当たらなければ squash で、merge.method は見ない", () => {
    expect(decideLocalMergeMethod({ base: "main", baseMethods: [] })).toEqual({
      method: "squash",
      from: "default",
      refused: false,
    });
  });

  it("決まりが squash を言えば通し、squash 以外を言えば拒む", () => {
    expect(decideLocalMergeMethod({ base: "main", baseMethods: ["main=squash"] })).toEqual({
      method: "squash",
      from: "base_methods",
      pattern: "main",
      refused: false,
    });
    expect(decideLocalMergeMethod({ base: "feature/x", baseMethods: ["feature/*=merge"] })).toEqual(
      { method: "merge", from: "base_methods", pattern: "feature/*", refused: true },
    );
  });
});
