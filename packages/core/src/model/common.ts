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

/** 未完了（終端でない）の Status。ファイルから読んだ文字列のままでも引けるよう、要素は string にする */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(STATUSES.filter((s) => !isTerminal(s)));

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
 * チケット・Epic・Iteration・Plan が前に持っていた Project のキー（カンバンの中の区切りはやめた。requirements.md 5.3）。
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

// 依存のない time.ts に置き、PreToolUse の速い経路（zod を読まない）からも使う
export { toIsoDateTime } from "./time.js";
