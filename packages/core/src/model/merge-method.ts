// マージの方法を、マージの向き先（チケットの base）のブランチ名のパターンから決める（config の merge.base_methods。判断は ADR-039）。
// git もファイルも読まない：決まりの形の検査（スキーマが呼ぶ）と、base から方法を選ぶ判定だけを置き、
// dg pr merge と dg merge がここを呼ぶ（統合チケットに merge を選ぶのは dg pr merge だけ。dg merge は decideLocalMergeMethod）。組み合わせは merge-method.test.ts が網羅する

import { isSafeBranchName, keyValueListProblem, splitKeyValue } from "./common.js";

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
  const pair = splitKeyValue(entry, "last");
  if (!pair) return undefined;
  const { key: pattern, value: method } = pair;
  if (!isMergeMethod(method)) return undefined;
  if (pattern === "" || !isSafeBranchName(pattern.replaceAll("*", "x"))) return undefined;
  return { pattern, method };
}

/** 決まりの一覧（merge.base_methods）の誤り。なければ undefined。形に合わない項目と、同じパターンの 2 つ目を弾く */
export function baseMethodsProblem(entries: readonly string[]): string | undefined {
  return keyValueListProblem(entries, {
    parse: parseBaseMethod,
    keyOf: (rule) => rule.pattern,
    notInForm: (entry) =>
      `"${entry}" is not in the form <pattern>=<method>, where <pattern> is ${BASE_PATTERN_FORM} and <method> is ${PR_MERGE_METHODS.join(", ")}`,
    listedTwice: (pattern) => `The pattern ${pattern} is listed more than once`,
  });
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
 * explicit は呼び手が渡した方法（dg pr merge の --method）、promote は統合チケット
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
 * 自分の変更になって、次の統合のたびに to を from に入れる PR が要るため。merge.base_methods は base で選ぶので、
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

/**
 * review.mode が local のときの方法（dg merge が作るもの）。dg merge は squash しか作れないので、決まり（merge.base_methods）が
 * base に squash 以外を言うときは refused（dg merge が拒む）。決まりに当たらないときの merge.method は見ない（dg pr merge の
 * 既定で、dg merge には効かない）。統合チケットも同じに扱う（promote を渡さない）。
 * dg merge の拒否（commands/merge.ts）と config.branching のグラフ（branching-graph.ts）が同じ答えを読む
 */
export function decideLocalMergeMethod(facts: {
  base: string;
  baseMethods: readonly string[];
}): DecidedMergeMethod & { refused: boolean } {
  const decided = decideMergeMethod({ ...facts, fallback: "squash" });
  return { ...decided, refused: decided.method !== "squash" };
}
