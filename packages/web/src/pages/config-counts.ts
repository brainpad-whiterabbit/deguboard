// 設定画面（config.tsx）の「設定」のタブで、節の見出しの数（count・changed・own と「マージの設定」の数）、節に出す項目、
// 検索欄の横の絞り込みの数と当たり（項目・振り返りの観点・ラベルの軸）、guide.notes.* の表に行で出す差し込み先を決める。
// ここの関数は画面が先に決めた事実（項目の出どころ・まとまり・検索の当たり方、観点と軸の当たり）だけを受け取り、
// view や画面の状態を読まない（組み合わせは config-counts.test.ts が網羅する）。数え方の分け方は config-source.ts の filterHit と同じ

import type { ConfigField } from "../types.js";
import {
  FIELD_FILTERS,
  filterHit,
  isEmptyValue,
  type FieldFilter,
  type FieldSource,
} from "./config-source.js";

/**
 * 項目に検索語が当たったところ（config.tsx の fieldMatch）。shown は出している文に当たった（検索語が空のときも）、
 * detail は「詳しく」に畳んだ文にだけ当たった、null は当たらない
 */
export type FieldMatch = "shown" | "detail" | null;

/** 一覧の 1 項目について画面が決めた事実。並びは config.show の fields の順 */
export interface FieldFacts {
  field: ConfigField;
  source: FieldSource;
  /** 項目のまとまりの ID（config.tsx の groupOf） */
  group: string;
  match: FieldMatch;
}

/**
 * 節の見出しに出す数。count は項目の数、changed はそのうち上書きしていなくてチームが既定から変えた項目の数、
 * own は自分で上書きしている項目の数（行の左の線と同じ分け方。上書き中の行はチームの値が既定と違っても own にだけ数える）
 */
export interface SectionCounts {
  count: number;
  changed: number;
  own: number;
}

/** 項目の出どころから節の見出しの数を数える */
export function sectionCounts(
  sources: readonly Pick<FieldSource, "layer" | "modified">[],
): SectionCounts {
  return {
    count: sources.length,
    changed: sources.filter((s) => s.modified).length,
    own: sources.filter((s) => s.layer === "local").length,
  };
}

/** 画面に出す 1 つの節。数は検索と絞り込みの前の項目で数え、fields は検索と絞り込みの両方に当たった項目 */
export type ConfigSection<G> = G &
  SectionCounts & {
    /** 畳む項目（「マージの設定」）の数。畳む項目を持たない節は null */
    more: SectionCounts | null;
    fields: ConfigField[];
  };

/** 節の中で畳む項目。group の節で、has が真の項目を畳む（ブランチ戦略の節の「マージの設定」） */
export interface FoldedFields {
  group: string;
  has: (field: ConfigField) => boolean;
}

export interface ConfigSections<G> {
  /** 出す節（groups の順）。検索と絞り込みに当たった項目がない節は出さない */
  sections: ConfigSection<G>[];
  /** 「詳しく」に畳んだ文にだけ検索語が当たった項目のキー（画面は「詳しく」を開いて出す） */
  detailHits: Set<string>;
  /** 検索に当たった項目（絞り込みの前。絞り込みごとの数を数える） */
  searchHits: { field: ConfigField; source: FieldSource }[];
}

/**
 * 節と、節に出す項目、見出しの数を決める。項目はまとまり（facts の group）で groups の節に振り分け、
 * 検索に当たり（match が null でない）、絞り込み（filterHit）にも当たった項目を出す
 */
export function configSections<G extends { id: string }>(
  groups: readonly G[],
  facts: readonly FieldFacts[],
  filter: FieldFilter,
  folded: FoldedFields,
): ConfigSections<G> {
  const detailHits = new Set<string>();
  const searchHits: { field: ConfigField; source: FieldSource }[] = [];
  const shown = new Set<string>();
  for (const { field, source, match } of facts) {
    if (match === null) continue;
    if (match === "detail") detailHits.add(field.key);
    searchHits.push({ field, source });
    if (filterHit(filter, field, source)) shown.add(field.key);
  }
  const sections = groups
    .map((g) => {
      const all = facts.filter((x) => x.group === g.id);
      return {
        ...g,
        ...sectionCounts(all.map((x) => x.source)),
        more:
          g.id === folded.group
            ? sectionCounts(all.filter((x) => folded.has(x.field)).map((x) => x.source))
            : null,
        fields: all.filter((x) => shown.has(x.field.key)).map((x) => x.field),
      };
    })
    .filter((g) => g.fields.length > 0);
  return { sections, detailHits, searchHits };
}

/**
 * guide.notes.* の差し込み先を、検索語がないときにも行に出すか。効いている値があるか、上書きしているか（自分の空の値で
 * 隠れたチームの値を見失わない）、画面がその行を出したままにしている（held：「足す」で足した、入力中・確かめ待ち・開いた欄・
 * 保存中・項目の下のメッセージがある。出したものを行ごと隠さない）
 */
export function noteShown(source: Pick<FieldSource, "value" | "layer">, held: boolean): boolean {
  return !isEmptyValue(source.value) || source.layer === "local" || held;
}

/**
 * guide.notes.* の差し込み先を行に出すか。検索語があれば当たった差し込み先をすべて行に出し（値のない差し込み先を名前で探して、
 * そのまま書けるように）、なければ shown（noteShown）の差し込み先だけを出す。出さないものは「差し込み先を足す」の候補にする
 */
export function noteInRows(query: string, shown: boolean): boolean {
  return query.trim() !== "" || shown;
}

/** guide.notes.* の表の行と「差し込み先を足す」の候補に分ける（notes は検索と絞り込みに当たった差し込み先） */
export function noteRows<F>(
  notes: readonly F[],
  query: string,
  shown: (note: F) => boolean,
): { rows: F[]; candidates: F[] } {
  const rows: F[] = [];
  const candidates: F[] = [];
  for (const n of notes) (noteInRows(query, shown(n)) ? rows : candidates).push(n);
  return { rows, candidates };
}

/**
 * 検索に当たった項目の絞り込みごとの数。数えるのは行に出る項目（inRows）だけで、行に出ない差し込み先
 * （「差し込み先を足す」の候補）は数えない（ボタンの数と、押して出る行の数を揃える）
 */
export function fieldFilterCounts(
  hits: readonly { field: ConfigField; source: Pick<FieldSource, "layer" | "modified"> }[],
  inRows: (field: ConfigField) => boolean,
): Record<FieldFilter, number> {
  const counts: Record<FieldFilter, number> = { all: 0, team: 0, own: 0, overridable: 0 };
  for (const { field, source } of hits) {
    if (!inRows(field)) continue;
    for (const k of FIELD_FILTERS) if (filterHit(k, field, source)) counts[k]++;
  }
  return counts;
}

/**
 * 絞り込みで出す観点と軸（retro・axes は検索に当たったもの）。観点はチームだけが持つので、「チームで変えた」には既定と違う観点
 * （changed にある ID）を出し、自分の 2 つには出さない。軸は既定を持たず（書いていないのが既定）チームだけが持つので、「すべて」のときだけ出す
 */
export function filteredExtras<R extends { id: string }, A>(
  filter: FieldFilter,
  retro: readonly R[],
  changed: Readonly<Record<string, unknown>>,
  axes: readonly A[],
): { retro: R[]; axes: A[] } {
  return {
    retro:
      filter === "all"
        ? [...retro]
        : filter === "team"
          ? retro.filter((m) => Object.hasOwn(changed, m.id))
          : [],
    axes: filter === "all" ? [...axes] : [],
  };
}

/**
 * 絞り込みのボタンに出す数。検索に当たったもの（項目・観点・軸）を数え、観点と軸は filteredExtras で出すものと同じ分け方にする
 * （fields は fieldFilterCounts の数）
 */
export function filterCounts<R extends { id: string }>(
  fields: Readonly<Record<FieldFilter, number>>,
  retro: readonly R[],
  changed: Readonly<Record<string, unknown>>,
  axes: readonly unknown[],
): Record<FieldFilter, number> {
  const counts = { ...fields };
  for (const k of FIELD_FILTERS) {
    const extras = filteredExtras(k, retro, changed, axes);
    counts[k] += extras.retro.length + extras.axes.length;
  }
  return counts;
}
