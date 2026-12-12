// チケットの base（作業ブランチの元で、マージの向き先になるブランチ）を決める（TK-15。判断は ADR-039）。
// git もファイルも読まない：事実（チケットの指定・ラベル・ラベルの決まり・Epic と Iteration の base・既定）を受けて結果を返すだけで、
// claim・update・config set はここを呼ぶ。優先順の組み合わせは ticket-base.test.ts が網羅する

import { isSafeBranchName } from "./common.js";

/**
 * base を決めた出どころ（チケットの `base_from`）。優先順はこの並びで、前のものほど強い：
 * promote（統合チケットの `promote.to`。model/promote.ts）＞ ticket（チケットの指定 `ticket update --base`）＞
 * label（config の git.label_bases）＞ epic（Epic の base）＞ iteration（Iteration の base）＞ default（config の git.base_branch）
 */
export const BASE_SOURCES = ["promote", "ticket", "label", "epic", "iteration", "default"] as const;
export type BaseSource = (typeof BASE_SOURCES)[number];

/** ラベルの決まりの 1 つ（config の git.label_bases の 1 項目 `<label>=<branch>` を読んだもの） */
export interface LabelBase {
  label: string;
  base: string;
}

/** `--base` と git.label_bases のブランチ名に使えない値のときの案内（ヘルプとエラーで同じ文を使う） */
export const BASE_VALUE_FORM = "a branch name without the remote name (such as release/1.x)";

/**
 * ラベルの決まりの 1 項目（`<label>=<branch>`）を読む。形に合わなければ undefined。
 * 最初の `=` で分ける（ブランチ名は `=` を含められるので、ラベルの側を `=` なしに限る）。ラベルは小文字にそろえる（チケットのラベルと同じ。TK-13）
 */
export function parseLabelBase(entry: string): LabelBase | undefined {
  const at = entry.indexOf("=");
  if (at <= 0) return undefined;
  const label = entry.slice(0, at).trim().toLowerCase();
  const base = entry.slice(at + 1).trim();
  if (label === "" || !isSafeBranchName(base)) return undefined;
  return { label, base };
}

/** ラベルの決まりの一覧（git.label_bases）の誤り。なければ undefined。形に合わない項目と、同じラベルの 2 つ目を弾く */
export function labelBasesProblem(entries: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const entry of entries) {
    const rule = parseLabelBase(entry);
    if (!rule)
      return `"${entry}" is not in the form <label>=<branch>, where <branch> is ${BASE_VALUE_FORM}`;
    if (seen.has(rule.label)) return `The label ${rule.label} is listed more than once`;
    seen.add(rule.label);
  }
  return undefined;
}

/** base を決める事実。どれも呼び手が読んで渡す */
export interface TicketBaseFacts {
  /** 統合チケットの統合する先（`promote.to`。普通のチケットは undefined） */
  promote?: string | undefined;
  /** チケットの指定（designatedBase。なければ undefined） */
  ticket?: string | undefined;
  /** チケットのラベル */
  labels: readonly string[];
  /** config の git.label_bases（`<label>=<branch>` の一覧。チームの値） */
  labelBases: readonly string[];
  /** チケットの Epic の base（Epic がないか、Epic に base がなければ undefined） */
  epic?: string | undefined;
  /** チケットの Iteration の base（同上） */
  iteration?: string | undefined;
  /** config の git.base_branch */
  fallback: string;
}

/** 決めた base と出どころ。label は当たったラベル（出どころが label のときだけ） */
export interface TicketBase {
  base: string;
  from: BaseSource;
  label?: string;
}

/**
 * チケットの base を優先順（BASE_SOURCES）で決める。ラベルの決まりは git.label_bases の並びの順に見て、
 * チケットが持つラベルに最初に当たったものを使う（チケットのラベルの並びは見ない。決まりの並びをチームが決める）。
 * 形に合わない決まりは読み飛ばす（スキーマが弾くので、ここに来るのは手で書いたファイルだけ）
 */
export function decideTicketBase(facts: TicketBaseFacts): TicketBase {
  if (facts.promote !== undefined) return { base: facts.promote, from: "promote" };
  if (facts.ticket !== undefined) return { base: facts.ticket, from: "ticket" };
  const labels = new Set(facts.labels.map((l) => l.toLowerCase()));
  for (const entry of facts.labelBases) {
    const rule = parseLabelBase(entry);
    if (rule && labels.has(rule.label))
      return { base: rule.base, from: "label", label: rule.label };
  }
  if (facts.epic !== undefined) return { base: facts.epic, from: "epic" };
  if (facts.iteration !== undefined) return { base: facts.iteration, from: "iteration" };
  return { base: facts.fallback, from: "default" };
}

type BaseFields = { base?: string | undefined; base_from?: string | undefined };

/**
 * チケットの指定した base（`ticket create`・`ticket update` の `--base` で付けたもの）。claim が決まりから記録した base は指定ではない。
 * `base_from` のない `base`（手で書いたファイル）は指定として読む
 */
export function designatedBase(ticket: BaseFields): string | undefined {
  if (ticket.base === undefined) return undefined;
  return (ticket.base_from ?? "ticket") === "ticket" ? ticket.base : undefined;
}

/**
 * 作業をやめて todo に戻すときの base の扱い（unclaim と ticket move の todo）。チケットの指定は残し、
 * claim が決まりから記録した base は消す（次の claim が、そのときの決まりで決め直す）
 */
export function releasedBasePatch(ticket: BaseFields): {
  base: string | undefined;
  base_from: string | undefined;
} {
  const base = designatedBase(ticket);
  return { base, base_from: base === undefined ? undefined : "ticket" };
}

/**
 * チケットが使う base：記録した base、なければ既定（config の git.base_branch。base を記録する前の版で claim したチケットと、
 * まだ claim していないチケット）。作業ブランチを切る元・品質ゲート・マージ・照合・片付けは、どれもこの値で判定する
 */
export function ticketBaseOf(ticket: { base?: string | undefined }, fallback: string): string {
  return ticket.base ?? fallback;
}

/**
 * 照合の前に取り込む base：作業ブランチを持つ終わっていないチケットが使う base を、重複なく名前の順に並べる。
 * sync はこの一覧を 1 回でまとめて取り込む（チケットごとに取り込まない）
 */
export function basesInUse(
  tickets: Iterable<{ status: string; branch?: string | undefined; base?: string | undefined }>,
  fallback: string,
): string[] {
  const bases = new Set<string>();
  for (const t of tickets) {
    if (t.branch === undefined || t.status === "done" || t.status === "abandoned") continue;
    bases.add(ticketBaseOf(t, fallback));
  }
  return [...bases].sort();
}

/**
 * 既定の base（git.base_branch）を変える前に、前の値を書き込むチケットか：作業中（in_progress・review）で base の記録がないもの
 * （base を記録する前の版で claim したチケットと、ticket move で着手したチケット）。書かないと、変えた後の既定を base として読んでしまう
 */
export function needsBasePin(ticket: { status: string; base?: string | undefined }): boolean {
  return (
    (ticket.status === "in_progress" || ticket.status === "review") && ticket.base === undefined
  );
}
