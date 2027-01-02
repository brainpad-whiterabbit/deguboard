// 設定画面（config.tsx）の 1 つの一覧で、項目の欄に出す値の出どころと、直したときの書き先を決める。
// 欄は効いている値（個人の上書きがあれば自分の値、なければチームの値）を出し、直すとその値の出どころに書く：
// 上書きがなければチームの config.yaml（config.set）、上書き中なら deguboard-local/config.yaml（config.set --local）。
// チームの欄に個人の値を黙って重ねると保存が効かなかったように見えるので、上書き中の行は画面が両方の値を並べて出す。
// 効いている方でない書き先には、行で開く欄から書く（openedWrite：上書きを始める「自分だけ変える」と、上書き中の「チームの値を変える」）。
// 検索欄の横の絞り込み（filterHit）も、行の印と同じ出どころで当てる。
// 値の短い書き方（formatValue）も、React に依存しない値の扱いとしてここに置く（React を読まない config-state.ts が使うため）。
// ここの関数は view を読むだけで、何も書かない（組み合わせは config-source.test.ts が網羅する）

import { tr } from "../l10n.js";
import type { ConfigField, ConfigScope } from "../types.js";

/** 保存した値の短い書き方。リストは [a, b]、空のリストは「空」 */
export function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? tr("空") : `[${value.join(", ")}]`;
  return String(value);
}

/** config（入れ子）から項目のキー（commit.mode）の値を引く */
export function valueAt(config: unknown, key: string): unknown {
  let cursor = config;
  for (const k of key.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[k];
  }
  return cursor;
}

/** config（入れ子）の項目のキー（commit.mode）の値を替えた写し */
export function withValueAt<T>(config: T, key: string, value: unknown): T {
  const [top, ...rest] = key.split(".") as [string, ...string[]];
  const node = (typeof config === "object" && config !== null ? config : {}) as Record<
    string,
    unknown
  >;
  return {
    ...node,
    [top]: rest.length === 0 ? value : withValueAt(node[top], rest.join("."), value),
  } as T;
}

/** 既定から変えたか。リストは中身で比べる */
export function isModified(value: unknown, defaultValue: unknown): boolean {
  return JSON.stringify(value) !== JSON.stringify(defaultValue);
}

/** 空の値か（空のときの動きを欄の下に出す・値のない差し込み先を行に出さない）。リストは中身がないとき */
export function isEmptyValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * 空にすると既定に戻る（core の config.set が値を消す）項目と値か。
 * どの項目がそうかは core の項目の定義（config.show の fields の clears_to_default）が決め、画面では型や既定値から判断しない
 */
export function clearsToDefault(
  field: Pick<ConfigField, "clears_to_default">,
  value: unknown,
): boolean {
  return field.clears_to_default && (value === "" || value === undefined || value === null);
}

/** 項目の欄に出す値と、その出どころ */
export interface FieldSource {
  /** 欄の値の出どころで、直したときの書き先。team はチームの config.yaml、local は個人の deguboard-local/config.yaml */
  layer: ConfigScope;
  /** 欄に出す、効いている値（上書き中は自分の値、ほかはチームの値。チームが書いていなければ core が入れた既定） */
  value: unknown;
  /** チームの値（上書き中の行に並べて出し、上書きを外すと効く値） */
  team: unknown;
  /** 上書き中で、自分の値がチームの値と同じ（外しても効く値は変わらないが、チームの値が変わっても追わない） */
  sameAsTeam: boolean;
  /** 上書きしていなくて、チームの値が既定と違う（「変更あり」と「既定に戻す」を出す） */
  modified: boolean;
}

/**
 * 項目の欄に出す値の出どころ。team は config.show の team（入れ子。既定を入れた値）、local は config.show の local
 * （ドット区切りのキー → 個人の上書き）。上書きがあるかはキーがあるかで決める（値が空や false でも上書き）
 */
export function fieldSource(
  field: Pick<ConfigField, "key" | "default">,
  team: unknown,
  local: Readonly<Record<string, unknown>>,
): FieldSource {
  const teamValue = valueAt(team, field.key);
  if (Object.hasOwn(local, field.key)) {
    const own = local[field.key];
    return {
      layer: "local",
      value: own,
      team: teamValue,
      sameAsTeam: !isModified(own, teamValue),
      modified: false,
    };
  }
  return {
    layer: "team",
    value: teamValue,
    team: teamValue,
    sameAsTeam: false,
    // 既定のない項目（verify.<名前>。名前ごと利用者が足す）は、既定から変えたものとして数えない
    modified: field.default !== undefined && isModified(teamValue, field.default),
  };
}

/**
 * 1 つの書き込み。set は layer に value を書く（config.set。local なら --local）。unset は個人の上書きを外す
 * （config.unset --local。value は外した後に効くチームの値）。confirm は書く前に欄の下で確かめるか。
 * none の reason は、人が値を変えたのに書かない理由（画面は欄の下に知らせる。黙って欄を戻すと保存が効かなかったように見える）。
 * clears_to_default は「自分だけ変える」で空にすると既定に戻る項目を空にした（core は上書きを作らない）
 */
export type FieldWrite =
  | { kind: "none"; reason?: "clears_to_default" }
  | { kind: "set"; layer: ConfigScope; value: unknown; confirm: boolean }
  | { kind: "unset"; value: unknown; confirm: boolean };

/**
 * 上書きを外す書き込み。外すと効く値がチームの値に変わるときは、戻る値を出して確かめる（どの項目でも）。
 * 自分の値がチームの値と同じなら効く値は変わらないので確かめない。上書きしていなければ何もしない
 */
export function unsetWrite(source: FieldSource): FieldWrite {
  if (source.layer !== "local") return { kind: "none" };
  return { kind: "unset", value: source.team, confirm: !source.sameAsTeam };
}

/**
 * 欄の値を value に直したときの書き込み。欄の値と同じなら何もしない。書き先は欄の値の出どころ（source.layer）。
 * 上書き中に、空にすると既定に戻る項目を空にすると、core は上書きを消す（config set --help）ので、外すのと同じに扱う。
 * confirmKey は保存の前に確かめる項目（config.tsx の CONFIRM_KEYS）か
 */
export function changeWrite(
  field: Pick<ConfigField, "clears_to_default">,
  source: FieldSource,
  value: unknown,
  confirmKey: boolean,
): FieldWrite {
  if (!isModified(value, source.value)) return { kind: "none" };
  if (source.layer === "local" && clearsToDefault(field, value)) return unsetWrite(source);
  return { kind: "set", layer: source.layer, value, confirm: confirmKey };
}

/**
 * 行で開いた欄の値を value に直したときの書き込み。layer は開いた欄の書き先で、local は上書きしていない行の「自分だけ変える」、
 * team は上書き中の行の「チームの値を変える」。どちらの欄もチームの値を入れて開くので、チームの値と比べる。
 * local は、チームの値と同じなら書かない（開いただけ・選び直しただけで、チームと同じ値の上書きを作らない。作るとチームの値が
 * 変わっても追わなくなる）。空にすると既定に戻る項目を空にするのも、core が上書きを作らない（config set --help）ので書かない。
 * team はチームの config.yaml に書き、自分の上書きは残す（効く値は自分の値のまま）
 */
export function openedWrite(
  field: Pick<ConfigField, "clears_to_default">,
  source: FieldSource,
  layer: ConfigScope,
  value: unknown,
  confirmKey: boolean,
): FieldWrite {
  if (!isModified(value, source.team)) return { kind: "none" };
  if (layer === "local" && clearsToDefault(field, value))
    return { kind: "none", reason: "clears_to_default" };
  return { kind: "set", layer, value, confirm: confirmKey };
}

/**
 * 設定の一覧の絞り込み（検索欄の横）。all はすべて、team はチームで変えた（「変更あり」の印の行）、
 * own は自分で変えている（「自分」の印の行）、overridable は自分で変えられる（scope が local。上書き中の行も入る）
 */
export type FieldFilter = "all" | "team" | "own" | "overridable";
/** 絞り込みを並べる順 */
export const FIELD_FILTERS: readonly FieldFilter[] = ["all", "team", "own", "overridable"];

/**
 * 項目が絞り込みに当たるか。team と own は行の左の線と節の見出しの数と同じ分け方にする（fieldSource の modified と layer）。
 * 上書き中の行はチームの値が既定と違っても team に入れない（その行に「変更あり」の印は出ず、見出しでも own にだけ数えるため）
 */
export function filterHit(
  filter: FieldFilter,
  field: Pick<ConfigField, "scope">,
  source: Pick<FieldSource, "layer" | "modified">,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "team":
      return source.modified;
    case "own":
      return source.layer === "local";
    case "overridable":
      return field.scope === "local";
  }
}
