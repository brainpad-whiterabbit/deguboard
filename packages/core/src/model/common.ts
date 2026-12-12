// モデルで共通に使う語彙（Status、日時、slug）。

import { z } from "zod";

/** 全ワークフロー共通の 5 つの Status（WF-1） */
export const STATUSES = ["todo", "in_progress", "review", "done", "abandoned"] as const;
export type Status = (typeof STATUSES)[number];
export const statusSchema = z.enum(STATUSES);

/** 前進の順。abandoned は前進の軸の外なので null */
const FORWARD_ORDER: Record<Status, number | null> = {
  todo: 1,
  in_progress: 2,
  review: 3,
  done: 4,
  abandoned: null,
};

/** 終端の Status。照合はここに触れない */
export function isTerminal(status: Status): boolean {
  return status === "done" || status === "abandoned";
}

/**
 * 「終わった」の判定（Epic・Plan・Iteration の中のチケット）。流れ・lint・ask はこれだけを使う。
 * 数えるのは今あるチケットだけで、消したチケット（undefined）は集まりにないものとして扱う（plan close と同じ）。
 * 数えたものが 1 件以上あり、すべて done か abandoned なら終わり。abandoned だけの集まりも終わりに入れる（閉じられる Epic と同じ）
 */
export function isFinishedSet(statuses: readonly (Status | undefined)[]): boolean {
  const counted = statuses.filter((st): st is Status => st !== undefined);
  return counted.length > 0 && counted.every(isTerminal);
}

/** a から b への移動が前進（順が増える）か */
export function isForward(from: Status, to: Status): boolean {
  const a = FORWARD_ORDER[from];
  const b = FORWARD_ORDER[to];
  return a !== null && b !== null && b > a;
}

/** 日時は ISO 8601 の文字列のまま持つ。Date にしない（YAML の往復で形を変えないため） */
export const isoDateTime = z.iso.datetime({ offset: true });

/**
 * Epic・Iteration の base のブランチを dg が作った記録（`base_created`。EP-6・IT-5。決定は commands/base-create-judge.ts）。その base を使う最初の claim が、
 * リモートにない base を作ったときに書く。人が先に用意したブランチにはない（dg が作ったブランチだけを見分ける根拠）。
 * branch は作ったブランチ名で、後で base を変えても記録は作ったブランチを指す。作るたびに書き換え、前の記録は残さない
 */
export const baseCreatedSchema = z.looseObject({
  branch: z.string().min(1),
  at: isoDateTime,
  /** 作った claim の主体（`eiki` か `eiki/agent`） */
  by: z.string().min(1),
  /** 作った claim のチケット */
  ticket: z.string().min(1),
});
export type BaseCreated = z.output<typeof baseCreatedSchema>;

/**
 * チケット・Epic・Iteration・Plan が前に持っていた Project のキー（カンバンの中の区切りはやめた。理由は storage/retired-projects.ts の先頭）。
 * 読むときは値に出さず、書くたびにファイルから消す（Store の retired）
 */
export const RETIRED_PROJECT_KEYS = ["project"] as const;

/** Workflow の ID に使う slug */
export const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "A slug of lowercase letters, digits and hyphens");

/**
 * `git check-ref-format --branch` 相当の検査。先頭の `-` を拒み、git にオプションとして読まれないようにする
 * （`--upload-pack=<コマンド>` のような注入で任意のコマンドを実行させない）。
 * config のスキーマ（git.data_branch）も使うので、git の層でなくモデルに置く
 */
export function isSafeBranchName(name: string): boolean {
  if (name === "" || name === "@" || name.startsWith("-")) return false;
  // 制御文字・空白・~ ^ : ? * [ \ と、`..`・`@{`・`//` を含むもの
  // oxlint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\//.test(name)) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * config の `<key>=<value>` の 1 項目を分ける（git.label_bases・git.label_prefixes・git.promotions・merge.base_methods）。
 * splitAt は最初と最後のどちらの `=` で分けるか（`=` を含められるのが値の側なら first、キーの側なら last）。
 * 両側は前後の空白を除く。`=` がないか先頭にあれば undefined。値の形はそれぞれの読み手が確かめる
 */
export function splitKeyValue(
  entry: string,
  splitAt: "first" | "last",
): { key: string; value: string } | undefined {
  const at = splitAt === "first" ? entry.indexOf("=") : entry.lastIndexOf("=");
  if (at <= 0) return undefined;
  return { key: entry.slice(0, at).trim(), value: entry.slice(at + 1).trim() };
}

/**
 * `<key>=<value>` の一覧の誤り（スキーマが呼ぶ）。なければ undefined。parse が読めない項目は notInForm の文を、
 * keyOf が同じになる 2 つ目は listedTwice の文を返す
 */
export function keyValueListProblem<T>(
  entries: readonly string[],
  rule: {
    parse: (entry: string) => T | undefined;
    keyOf: (parsed: T) => string;
    notInForm: (entry: string) => string;
    listedTwice: (key: string) => string;
  },
): string | undefined {
  const seen = new Set<string>();
  for (const entry of entries) {
    const parsed = rule.parse(entry);
    if (parsed === undefined) return rule.notInForm(entry);
    const key = rule.keyOf(parsed);
    if (seen.has(key)) return rule.listedTwice(key);
    seen.add(key);
  }
  return undefined;
}

// 依存のない time.ts に置き、PreToolUse の速い経路（zod を読まない）からも使う
export { toIsoDateTime } from "./time.js";
