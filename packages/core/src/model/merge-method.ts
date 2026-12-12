// マージの方法を、マージの向き先（チケットの base）のブランチ名のパターンから決める（config の merge.base_methods。判断は ADR-039）。
// git もファイルも読まない：決まりの形の検査（スキーマが呼ぶ）と、base から方法を選ぶ判定だけを置き、
// dg pr merge と dg merge がここを呼ぶ（統合チケットの方法を決めるのは dg pr merge だけ。判断は ADR-040）。組み合わせは merge-method.test.ts が網羅する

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

/**
 * 決めたマージの方法と出どころ。pattern は当たった決まり（出どころが base_methods のときだけ）。
 * explicit は呼び手が渡した方法（dg pr merge の --method）、promote は統合チケット（ADR-040）
 */
export interface DecidedMergeMethod {
  method: MergeMethod;
  from: "explicit" | "promote" | "base_methods" | "default";
  pattern?: string;
}

/**
 * マージの方法を決める。順に、渡された方法（explicit）、統合チケットならマージコミット（merge）、決まり（merge.base_methods）を
 * 書いた順に見て base に最初に当たったもの、どれにも当たらなければ既定（merge.method）。形に合わない決まりは読み飛ばす
 * （スキーマが弾くので、ここに来るのは手で書いたファイルだけ）。
 * 統合チケットを決まりより先に merge にするのは、squash すると from の履歴が to に残らず、to の squash のコミットが from にない
 * 自分の変更になって、次の統合のたびに to を from に入れる PR が要るため（ADR-040）。merge.base_methods は base で選ぶので、
 * 普通のチケットも向かう main に merge を書けない。
 * 渡された方法は統合チケットでも拒まず警告もしない：決まり（merge.base_methods）に当たる base で --method を渡したときと同じに、
 * 人が選んだ方法を通す（squash して後の統合で from に to を入れ直す手間を、人が承知で選ぶことがある）
 */
export function decideMergeMethod(facts: {
  base: string;
  baseMethods: readonly string[];
  fallback: MergeMethod;
  /** 呼び手が渡した方法。省けば下の順で決める */
  explicit?: MergeMethod | undefined;
  /** 統合チケット（promote のあるチケット）か。dg merge（squash しか作らない）は渡さない */
  promote?: boolean;
}): DecidedMergeMethod {
  if (facts.explicit !== undefined) return { method: facts.explicit, from: "explicit" };
  if (facts.promote === true) return { method: "merge", from: "promote" };
  for (const entry of facts.baseMethods) {
    const rule = parseBaseMethod(entry);
    if (rule && branchMatchesPattern(rule.pattern, facts.base))
      return { method: rule.method, from: "base_methods", pattern: rule.pattern };
  }
  return { method: facts.fallback, from: "default" };
}
