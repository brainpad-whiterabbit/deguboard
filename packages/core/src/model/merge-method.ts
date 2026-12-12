// マージの方法を、マージの向き先（チケットの base）のブランチ名のパターンから決める（config の merge.base_methods。判断は ADR-039）。
// git もファイルも読まない：決まりの形の検査（スキーマが呼ぶ）と、base から方法を選ぶ判定だけを置き、
// dg pr merge と dg merge がここを呼ぶ。組み合わせは merge-method.test.ts が網羅する

import { isSafeBranchName } from "./common.js";

/** gh pr merge のマージの方法。merge.method・merge.base_methods・dg pr merge がここを読む */
export const PR_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof PR_MERGE_METHODS)[number];

/** merge.base_methods のパターンの形の案内（ヘルプとエラーで同じ文を使う） */
export const BASE_PATTERN_FORM =
  "a branch name without the remote name, where * stands for any run of characters, / included (such as feature/* or main)";

/** 決まりの 1 つ（merge.base_methods の 1 項目 `<pattern>=<method>` を読んだもの） */
export interface BaseMethod {
  pattern: string;
  method: MergeMethod;
}

function isMergeMethod(value: string): value is MergeMethod {
  return (PR_MERGE_METHODS as readonly string[]).includes(value);
}

/**
 * 決まりの 1 項目（`<pattern>=<method>`）を読む。形に合わなければ undefined。
 * 最後の `=` で分ける（ブランチ名は `=` を含められ、方法は含まない）。パターンは `*` を 1 文字に置き換えて
 * ブランチ名に使える形かを確かめる（`*` は git のブランチ名に使えないので、そのままでは確かめられない）
 */
export function parseBaseMethod(entry: string): BaseMethod | undefined {
  const at = entry.lastIndexOf("=");
  if (at <= 0) return undefined;
  const pattern = entry.slice(0, at).trim();
  const method = entry.slice(at + 1).trim();
  if (!isMergeMethod(method)) return undefined;
  if (pattern === "" || !isSafeBranchName(pattern.replaceAll("*", "x"))) return undefined;
  return { pattern, method };
}

/** 決まりの一覧（merge.base_methods）の誤り。なければ undefined。形に合わない項目と、同じパターンの 2 つ目を弾く */
export function baseMethodsProblem(entries: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const entry of entries) {
    const rule = parseBaseMethod(entry);
    if (!rule)
      return `"${entry}" is not in the form <pattern>=<method>, where <pattern> is ${BASE_PATTERN_FORM} and <method> is ${PR_MERGE_METHODS.join(", ")}`;
    if (seen.has(rule.pattern)) return `The pattern ${rule.pattern} is listed more than once`;
    seen.add(rule.pattern);
  }
  return undefined;
}

/**
 * ブランチ名がパターンに当たるか。`*` は `/` を含む任意の長さの文字の並びに当たり、ほかの文字は書いたとおりに当たる
 * （大文字と小文字を分ける。git のブランチ名と同じ）。名前の全体が当たるときだけ真
 */
export function branchMatchesPattern(pattern: string, branch: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === branch;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (branch.length < first.length + last.length) return false;
  if (!branch.startsWith(first) || !branch.endsWith(last)) return false;
  // 間の固定の部分を、前から順に最も早い位置で探す（* が任意の並びなので、早く当てるほど後に余地が残る）
  let at = first.length;
  const end = branch.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const found = branch.indexOf(part, at);
    if (found === -1 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

/** 決めたマージの方法と出どころ。pattern は当たった決まり（出どころが base_methods のときだけ） */
export interface DecidedMergeMethod {
  method: MergeMethod;
  from: "base_methods" | "default";
  pattern?: string;
}

/**
 * マージの向き先（base）からマージの方法を決める。決まり（merge.base_methods）を書いた順に見て、base に最初に当たった
 * ものを使い、どれにも当たらなければ既定（merge.method）を使う。形に合わない決まりは読み飛ばす（スキーマが弾くので、
 * ここに来るのは手で書いたファイルだけ）
 */
export function decideMergeMethod(facts: {
  base: string;
  baseMethods: readonly string[];
  fallback: MergeMethod;
}): DecidedMergeMethod {
  for (const entry of facts.baseMethods) {
    const rule = parseBaseMethod(entry);
    if (rule && branchMatchesPattern(rule.pattern, facts.base))
      return { method: rule.method, from: "base_methods", pattern: rule.pattern };
  }
  return { method: facts.fallback, from: "default" };
}
