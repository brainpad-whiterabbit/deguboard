// なくした config の項目が、前の版の書いたチームの config.yaml に残っているかを調べる（ファイルは読まない）。
// config はスキーマにない項目も通す（looseObject）ので、調べないと、書いた値が黙って効かなくなったことに気づけない。
// 同じ「前の版のキー」でも、retired-config-keys.ts の RETIRED_CONFIG_KEYS は dg が書くたびに自分で消すので知らせない。
// ここの項目は人が決めた値を持つので、勝手に消さずに知らせ、消すのは人に任せる

import { FORMER_MODEL_AGENTS } from "../agents/index.js";
import type { Issue } from "./issue.js";
import { CONFIG_FILE } from "./paths.js";

const LEAD = FORMER_MODEL_AGENTS.lead;

/** 前の版の agent ごとのモデル名の鍵 */
function agentModelKey(agent: string, tier: string): string {
  return `models.${agent}.${tier}`;
}

/**
 * agent ごとのモデル名（models.<agent>.<tier>）。t1465 でなくし、models.<tier> だけがどの agent にも効く。
 * 鍵を持っていた agent は agents/ の FORMER_MODEL_AGENTS が挙げる。値を models.<tier> へ移せば同じモデルを使い続けられるので、
 * 警告は消し方に移し方を添える（手順を進める agent のほかの値の扱いは moveNote）。空の文字列は前の版の既定（models.<tier> を使う）で、
 * 今と動きが同じなので知らせない
 */
const REMOVED_AGENT_MODEL_KEYS: readonly string[] = [
  LEAD.name,
  ...FORMER_MODEL_AGENTS.others,
].flatMap((agent) => ["light", "standard", "heavy"].map((tier) => agentModelKey(agent, tier)));

/**
 * 検査のコマンドの項目（actions.*）。どの場面で回すかが Core に固定だったのをやめ、コマンドは verify に名前を付けて置き、
 * 場面は Workflow の verify が名前で指す（model/verify.ts）。読み替えはしない：残った値は効かず、検証は割り当てた場面でだけ回る
 */
const REMOVED_ACTION_KEYS: readonly string[] = [
  "actions.test",
  "actions.light_test",
  "actions.light_paths",
  "actions.pre_review_test",
];

/** なくした項目（ドット区切り）。項目をなくしたらここに足すだけで、警告とヘルプ（commands/setup.ts の validate と commands/config.ts の config.show）に出る */
export const REMOVED_CONFIG_KEYS: readonly string[] = [
  "git.label_bases",
  "git.label_prefixes",
  "git.promotions",
  "merge.base_methods",
  ...REMOVED_ACTION_KEYS,
  ...REMOVED_AGENT_MODEL_KEYS,
];

/**
 * チームの config の中身に残っている、なくした項目の警告（REMOVED_CONFIG_KEYS の順）。
 * 空の一覧と null は知らせない：動きが変わらず、人が書いた値でもない。前の版の config set と config unset は、既定で補った節の
 * 全体を書き戻したので、同じ節のほかの項目を変えただけのカンバンにも `label_bases: []` や `<agent>: { heavy: "" }` などが残っている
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
 * 検査のコマンド（actions.*）は、名前を付けて verify に置き、Workflow の verify で場面に割り当てるよう案内する
 * （軽い検査のパスは移す先がない）。
 * models.<tier> は手順を進める agent（FORMER_MODEL_AGENTS.lead）にも効くので、ほかの agent の値をそのまま移すと、
 * そのモデル名を手順を進める agent に渡しうる。同じ tier に手順を進める agent の値があれば、ほかの agent の警告はそちらを移すよう案内し、
 * ほかの agent の値しかなければ、手順を進める agent が受け付けるモデル名のときだけ移すよう添える
 */
function moveNote(key: string, teamConfig: unknown): string {
  if (key === "actions.light_paths") return "";
  if (REMOVED_ACTION_KEYS.includes(key))
    return ". dg no longer runs its command anywhere: to keep running it, write it under a name with `dg config set verify.<name> <command>` and point a scene at that name in the Workflow's verify (dg gate --help)";
  if (!REMOVED_AGENT_MODEL_KEYS.includes(key)) return "";
  const [, agent, tier] = key.split(".");
  const to = `models.${tier}`;
  if (agent === LEAD.name)
    return `. To keep using its model, first move the value to ${to}, which applies to every agent: \`dg config set ${to} <model>\``;
  const leadKey = agentModelKey(LEAD.name, tier!);
  if (hasEffect(leadKey, valueAt(teamConfig, leadKey.split("."))))
    return `. Do not move this value: ${to} applies to every agent, including ${LEAD.label}, so move the ${leadKey} value there instead`;
  return `. ${to} applies to every agent, including ${LEAD.label}, so move the value there only if ${LEAD.label} accepts that model name: \`dg config set ${to} <model>\``;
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
