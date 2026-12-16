import { describe, expect, it } from "vitest";
import type { ConfigField } from "../types.js";
import {
  configSections,
  fieldFilterCounts,
  filterCounts,
  filteredExtras,
  noteInRows,
  noteRows,
  noteShown,
  sectionCounts,
  type FieldFacts,
  type FieldMatch,
} from "./config-counts.js";
import type { FieldFilter, FieldSource } from "./config-source.js";

const field = (key: string, scope: ConfigField["scope"] = "team"): ConfigField => ({
  key,
  type: "string",
  summary: "",
  description: "",
  scope,
  default: "",
  clears_to_default: false,
});

/** 上書きしていなくて既定のまま（plain）・チームが既定から変えた（team）・自分で上書きしている（own） */
type Kind = "plain" | "team" | "own";
const source = (kind: Kind, value: unknown = "v"): FieldSource => ({
  layer: kind === "own" ? "local" : "team",
  value,
  team: value,
  sameAsTeam: false,
  modified: kind === "team",
});

const facts = (
  key: string,
  group: string,
  kind: Kind,
  match: FieldMatch = "shown",
  scope: ConfigField["scope"] = "team",
): FieldFacts => ({ field: field(key, scope), source: source(kind), group, match });

const GROUPS = [
  { id: "commit", label: "コミット" },
  { id: "branching", label: "ブランチ戦略" },
  { id: "other", label: "その他" },
];
const FOLDED = { group: "branching", has: (f: ConfigField) => f.key.startsWith("merge.") };

describe("sectionCounts（節の見出しの数）", () => {
  it.each<[string, Kind[], { count: number; changed: number; own: number }]>([
    ["項目がない", [], { count: 0, changed: 0, own: 0 }],
    ["既定のままだけ", ["plain", "plain"], { count: 2, changed: 0, own: 0 }],
    ["チームが変えた", ["plain", "team"], { count: 2, changed: 1, own: 0 }],
    ["上書きしている", ["own", "plain"], { count: 2, changed: 0, own: 1 }],
    ["混ざる", ["team", "own", "team", "plain"], { count: 4, changed: 2, own: 1 }],
  ])("%s", (_, kinds, expected) => {
    expect(sectionCounts(kinds.map((k) => source(k)))).toEqual(expected);
  });

  it("上書き中の行はチームの値が既定と違っても own にだけ数える（fieldSource は上書き中を modified にしない）", () => {
    expect(sectionCounts([{ layer: "local", modified: false }])).toEqual({
      count: 1,
      changed: 0,
      own: 1,
    });
  });
});

describe("configSections（節と出す項目と見出しの数）", () => {
  const ALL = [
    facts("commit.mode", "commit", "team"),
    facts("push.mode", "commit", "own", "detail", "local"),
    facts("git.base_branch", "branching", "plain", null),
    facts("merge.method", "branching", "team", "shown"),
    facts("git.data_branch", "branching", "own", null, "local"),
  ];

  it.each<[string, FieldFilter, Record<string, string[]>]>([
    [
      "すべて：検索に当たった項目を節ごとに出し、当たらない項目は出さない",
      "all",
      { commit: ["commit.mode", "push.mode"], branching: ["merge.method"] },
    ],
    ["チームで変えた", "team", { commit: ["commit.mode"], branching: ["merge.method"] }],
    ["自分で変えている：当たった項目がない節は出さない", "own", { commit: ["push.mode"] }],
    ["自分で変えられる", "overridable", { commit: ["push.mode"] }],
  ])("%s", (_, filter, expected) => {
    const { sections } = configSections(GROUPS, ALL, filter, FOLDED);
    expect(Object.fromEntries(sections.map((s) => [s.id, s.fields.map((f) => f.key)]))).toEqual(
      expected,
    );
  });

  it("見出しの数は検索と絞り込みの前の項目で数え、畳む項目の数は畳む節にだけ出す", () => {
    const { sections } = configSections(GROUPS, ALL, "team", FOLDED);
    expect(
      sections.map(({ id, label, count, changed, own, more }) => ({
        id,
        label,
        count,
        changed,
        own,
        more,
      })),
    ).toEqual([
      { id: "commit", label: "コミット", count: 2, changed: 1, own: 1, more: null },
      {
        id: "branching",
        label: "ブランチ戦略",
        count: 3,
        changed: 1,
        own: 1,
        // merge.method だけ（行を持たない項目も節の数には入れる）
        more: { count: 1, changed: 1, own: 0 },
      },
    ]);
  });

  it("「詳しく」にだけ当たった項目と、絞り込みの前の検索に当たった項目を返す", () => {
    const { detailHits, searchHits } = configSections(GROUPS, ALL, "own", FOLDED);
    expect([...detailHits]).toEqual(["push.mode"]);
    expect(searchHits.map((h) => h.field.key)).toEqual([
      "commit.mode",
      "push.mode",
      "merge.method",
    ]);
  });

  it("どの節にも当たらなければ節を出さない", () => {
    expect(configSections(GROUPS, [], "all", FOLDED).sections).toEqual([]);
  });
});

describe("noteShown と noteInRows（差し込み先を行に出すか）", () => {
  it.each<[string, Pick<FieldSource, "value" | "layer">, boolean, boolean]>([
    ["値がない", { value: "", layer: "team" }, false, false],
    ["値が null", { value: null, layer: "team" }, false, false],
    ["値が空のリスト", { value: [], layer: "team" }, false, false],
    ["値がある", { value: "メモ", layer: "team" }, false, true],
    ["自分の空の値で上書きしている", { value: "", layer: "local" }, false, true],
    ["値はないが画面が出したままにしている", { value: "", layer: "team" }, true, true],
  ])("%s", (_, src, held, expected) => {
    expect(noteShown(src, held)).toBe(expected);
  });

  it.each<[string, string, boolean, boolean]>([
    ["検索語がなく出さない差し込み先", "", false, false],
    ["検索語がなく出す差し込み先", "", true, true],
    ["検索語が空白だけ", "  ", false, false],
    ["検索語があれば当たった差し込み先をすべて出す", "plan", false, true],
  ])("%s", (_, query, shown, expected) => {
    expect(noteInRows(query, shown)).toBe(expected);
  });

  it("noteRows は行と「差し込み先を足す」の候補に、並びを保って分ける", () => {
    const shown = (n: string) => n === "b";
    expect(noteRows(["a", "b", "c"], "", shown)).toEqual({ rows: ["b"], candidates: ["a", "c"] });
    expect(noteRows(["a", "b", "c"], "x", shown)).toEqual({
      rows: ["a", "b", "c"],
      candidates: [],
    });
  });
});

describe("fieldFilterCounts（絞り込みごとの項目の数）", () => {
  const HITS = [
    { field: field("commit.mode"), source: source("team") },
    { field: field("push.mode", "local"), source: source("own") },
    { field: field("notify.approvals", "local"), source: source("plain") },
    { field: field("guide.notes.plan"), source: source("plain", "") },
  ];

  it.each<[string, (f: ConfigField) => boolean, Record<FieldFilter, number>]>([
    ["すべて行に出る", () => true, { all: 4, team: 1, own: 1, overridable: 2 }],
    [
      "行に出ない差し込み先は数えない",
      (f) => !f.key.startsWith("guide.notes."),
      { all: 3, team: 1, own: 1, overridable: 2 },
    ],
    ["どれも行に出ない", () => false, { all: 0, team: 0, own: 0, overridable: 0 }],
  ])("%s", (_, inRows, expected) => {
    expect(fieldFilterCounts(HITS, inRows)).toEqual(expected);
  });
});

describe("filteredExtras と filterCounts（絞り込みで出す観点と軸と、その数）", () => {
  const RETRO = [{ id: "flow" }, { id: "quality" }, { id: "mine" }];
  const CHANGED = { quality: {}, mine: "added" };
  const AXES = ["type", "area"];
  const FIELDS = { all: 5, team: 2, own: 1, overridable: 3 };

  it.each<[FieldFilter, string[], string[]]>([
    ["all", ["flow", "quality", "mine"], ["type", "area"]],
    ["team", ["quality", "mine"], []],
    ["own", [], []],
    ["overridable", [], []],
  ])("%s", (filter, retro, axes) => {
    const shown = filteredExtras(filter, RETRO, CHANGED, AXES);
    expect(shown.retro.map((r) => r.id)).toEqual(retro);
    expect(shown.axes).toEqual(axes);
  });

  it.each<[string, typeof RETRO, Record<string, unknown>, string[], Record<FieldFilter, number>]>([
    ["項目・観点・軸を足す", RETRO, CHANGED, AXES, { all: 10, team: 4, own: 1, overridable: 3 }],
    ["観点も軸も当たらない", [], {}, [], FIELDS],
    [
      "既定を知らない（変えた観点がない）",
      RETRO,
      {},
      [],
      { all: 8, team: 2, own: 1, overridable: 3 },
    ],
  ])("%s", (_, retro, changed, axes, expected) => {
    expect(filterCounts(FIELDS, retro, changed, axes)).toEqual(expected);
  });
});
