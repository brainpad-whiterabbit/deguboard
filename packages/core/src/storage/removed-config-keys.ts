// なくした config の項目が、前の版の書いたチームの config.yaml に残っているかを調べる（ファイルは読まない）。
// config はスキーマにない項目も通す（looseObject）ので、調べないと、書いた値が黙って効かなくなったことに気づけない。
// 同じ「前の版のキー」でも、retired-projects.ts の RETIRED_CONFIG_KEYS は dg が書くたびに自分で消すので知らせない。
// ここの項目は人が決めた値を持つので、勝手に消さずに知らせ、消すのは人に任せる

import type { Issue } from "./issue.js";
import { CONFIG_FILE } from "./paths.js";

/**
 * agent ごとのモデル名（models.<agent>.<tier>）。t1465 でなくし、models.<tier> だけがどの agent にも効く。
 * 鍵を作れたのは、呼んだ agent を判定できた Adapter（claude-code・codex）だけだった。値を models.<tier> へ移せば同じモデルを使い続けられるので、
 * 警告は消し方に移し方を添える（codex の値の扱いは moveNote）。空の文字列は前の版の既定（models.<tier> を使う）で、今と動きが同じなので知らせない
 */
const REMOVED_AGENT_MODEL_KEYS: readonly string[] = ["claude-code", "codex"].flatMap((agent) =>
  ["light", "standard", "heavy"].map((tier) => `models.${agent}.${tier}`),
);

/** なくした項目（ドット区切り）。項目をなくしたらここに足すだけで、警告とヘルプ（commands/setup.ts）に出る */
export const REMOVED_CONFIG_KEYS: readonly string[] = [
  "git.label_bases",
  "git.label_prefixes",
  "git.promotions",
  "merge.base_methods",
  ...REMOVED_AGENT_MODEL_KEYS,
];

/**
 * チームの config の中身に残っている、なくした項目の警告（REMOVED_CONFIG_KEYS の順）。
 * 空の一覧と null は知らせない：動きが変わらず、人が書いた値でもない。前の版の config set と config unset は、既定で補った節の
 * 全体を書き戻したので、同じ節のほかの項目を変えただけのカンバンにも `label_bases: []` や `claude-code: { heavy: "" }` などが残っている
 * （今は頼んだ項目だけを書く）。それ以外の値は、人が決めた値が黙って効かなくなったことになるので、消すまで知らせる
 * 個人の config.yaml は見ない：models.<agent>.<tier> のほかは前からチーム専用で個人のファイルでは効いたことがなく、
 * どの項目も、個人のファイルに残れば無視した項目の警告（Store.overlay）が既に名前を挙げる
 */
export function removedConfigIssues(teamConfig: unknown): Issue[] {
  return REMOVED_CONFIG_KEYS.filter((key) =>
    hasEffect(key, valueAt(teamConfig, key.split("."))),
  ).map((key) => ({
    severity: "warning",
    code: "removed_config_key",
    path: CONFIG_FILE,
    message: `${key} is no longer used, and its value has no effect. Remove it with \`dg config unset ${key}\`${moveNote(key, teamConfig)}`,
  }));
}

/**
 * 値を移せる項目への案内。移す先のない項目は空。
 * models.<tier> は Claude Code にも効くので、codex の値をそのまま移すと Codex のモデル名を Claude Code に渡しうる。
 * 手順を進めるのは Claude Code だけ（ADR-028）なので、同じ tier に claude-code の値があれば codex の警告はそちらを移すよう案内し、
 * codex の値しかなければ、Claude Code が受け付けるモデル名のときだけ移すよう添える
 */
function moveNote(key: string, teamConfig: unknown): string {
  if (!REMOVED_AGENT_MODEL_KEYS.includes(key)) return "";
  const [, agent, tier] = key.split(".");
  const to = `models.${tier}`;
  if (agent === "claude-code")
    return `. To keep using its model, first move the value to ${to}, which applies to every agent: \`dg config set ${to} <model>\``;
  const claudeKey = `models.claude-code.${tier}`;
  if (hasEffect(claudeKey, valueAt(teamConfig, claudeKey.split("."))))
    return `. Do not move this value: ${to} applies to every agent, including Claude Code, so move the ${claudeKey} value there instead`;
  return `. ${to} applies to every agent, including Claude Code, so move the value there only if Claude Code accepts that model name: \`dg config set ${to} <model>\``;
}

/** 人が決めた値として知らせるか。models.<agent>.<tier> の空の文字列は前の版の既定（REMOVED_AGENT_MODEL_KEYS） */
function hasEffect(key: string, value: unknown): boolean {
  if (value === "" && REMOVED_AGENT_MODEL_KEYS.includes(key)) return false;
  return hasValue(value);
}

/** 入れ子をたどった先の値。途中がなければ undefined */
function valueAt(value: unknown, keys: string[]): unknown {
  const [head, ...rest] = keys;
  if (head === undefined) return value;
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, head)) return undefined;
  return valueAt((value as Record<string, unknown>)[head], rest);
}

/** 書いていない・null・空の一覧のどれでもない */
function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
}
