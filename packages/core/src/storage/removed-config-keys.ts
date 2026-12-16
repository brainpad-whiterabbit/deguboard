// なくした config の項目が、前の版の書いたチームの config.yaml に残っているかを調べる（ファイルは読まない）。
// config はスキーマにない項目も通す（looseObject）ので、調べないと、書いた値が黙って効かなくなったことに気づけない。
// 同じ「前の版のキー」でも、retired-projects.ts の RETIRED_CONFIG_KEYS は dg が書くたびに自分で消すので知らせない。
// ここの項目は人が決めた値を持つので、勝手に消さずに知らせ、消すのは人に任せる

import type { Issue } from "./issue.js";
import { CONFIG_FILE } from "./paths.js";

/** なくした項目（ドット区切り）。項目をなくしたらここに足すだけで、警告とヘルプ（commands/setup.ts）に出る */
export const REMOVED_CONFIG_KEYS = [
  "git.label_bases",
  "git.label_prefixes",
  "git.promotions",
  "merge.base_methods",
] as const;

/**
 * チームの config の中身に残っている、なくした項目の警告（REMOVED_CONFIG_KEYS の順）。
 * 値は見ずに、書いてあれば知らせる：空の配列（前の版の config branching set が書いた `[]`）や null も、動きは変わらないが、
 * 残せば config を読む人が使える項目と取り違える。値で分けると「消すまで出る」という決まりも崩れる。
 * 個人の config.yaml は見ない：どの項目も前からチーム専用で、個人のファイルでは効いたことがなく、無視した項目の警告（Store.overlay）が既に名前を挙げる
 */
export function removedConfigIssues(teamConfig: unknown): Issue[] {
  return REMOVED_CONFIG_KEYS.filter((key) => hasKey(teamConfig, key.split("."))).map((key) => ({
    severity: "warning",
    code: "removed_config_key",
    path: CONFIG_FILE,
    message: `${key} is no longer used, and its value has no effect. Remove it with \`dg config unset ${key}\``,
  }));
}

function hasKey(value: unknown, keys: string[]): boolean {
  const [head, ...rest] = keys;
  if (head === undefined) return true;
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, head)) return false;
  return hasKey((value as Record<string, unknown>)[head], rest);
}
