import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../l10n.js";
import {
  changeWrite,
  FIELD_FILTERS,
  fieldSource,
  filterHit,
  formatValue,
  isEmptyValue,
  openedWrite,
  unsetWrite,
  type FieldFilter,
  type FieldSource,
  withValueAt,
} from "./config-source.js";

/** チームの値（config.show の team。入れ子で、書いていない値は core が既定で補ってある） */
const TEAM = {
  commit: { mode: "each" },
  push: { mode: "auto" },
  notify: { approvals: true },
  models: { light: "", sample: "inherit" },
  worktree: { setup: ["mise", "run", "check"] },
};

const field = (key: string, defaultValue: unknown, clears = false) => ({
  key,
  default: defaultValue,
  clears_to_default: clears,
});
const COMMIT = field("commit.mode", "batch");
const PUSH = field("push.mode", "auto");
const NOTIFY = field("notify.approvals", true);
const LIGHT = field("models.light", "");
const SAMPLE = field("models.sample", "inherit", true);
const TEST = field("worktree.setup", []);

afterEach(() => setLanguage("ja"));

describe("isEmptyValue（空の値か）", () => {
  it.each([
    [undefined, true],
    [null, true],
    ["", true],
    [[], true],
    // 空でないリスト・空白だけの文字列・false・0 は値がある（空のときの動きを出さない・差し込み先の行を出す）
    [["a"], false],
    [[""], false],
    [" ", false],
    ["x", false],
    [false, false],
    [0, false],
    [{}, false],
  ])("%j は空か: %s", (value, empty) => {
    expect(isEmptyValue(value)).toBe(empty);
  });
});

describe("値の短い書き方（formatValue）", () => {
  it("リストは [a, b]、空のリストは「空」、ほかは文字列にする", () => {
    expect(formatValue([])).toBe("空");
    expect(formatValue(["a", "b"])).toBe("[a, b]");
    expect(formatValue(false)).toBe("false");
    expect(formatValue(3)).toBe("3");
  });

  it("英語の表示では空のリストを訳で書く", () => {
    setLanguage("en");
    expect(formatValue([])).toBe("Empty");
  });
});

describe("fieldSource（欄に出す値とその出どころ）", () => {
  it("上書きがなければチームの値を出し、書き先はチーム。既定と違うときだけ modified", () => {
    expect(fieldSource(COMMIT, TEAM, {})).toEqual({
      layer: "team",
      value: "each",
      team: "each",
      sameAsTeam: false,
      modified: true,
    });
    expect(fieldSource(PUSH, TEAM, {})).toEqual({
      layer: "team",
      value: "auto",
      team: "auto",
      sameAsTeam: false,
      modified: false,
    });
    // リストは中身で比べる
    expect(fieldSource(TEST, TEAM, {}).modified).toBe(true);
    expect(fieldSource(TEST, { worktree: { setup: [] } }, {}).modified).toBe(false);
    // 既定のない項目（verify.<名前>）は、値があっても既定から変えたものとして数えない
    const verify = { key: "verify.fast", default: undefined };
    expect(fieldSource(verify, { verify: { fast: ["mise", "run", "check"] } }, {}).modified).toBe(
      false,
    );
  });

  it("上書きがあれば自分の値を出し、書き先は自分の設定。チームの値を並べて持ち、modified にはしない", () => {
    expect(fieldSource(COMMIT, TEAM, { "commit.mode": "manual" })).toEqual({
      layer: "local",
      value: "manual",
      team: "each",
      sameAsTeam: false,
      modified: false,
    });
  });

  it("自分の値がチームの値と同じでも上書きは上書き（sameAsTeam）。空や false の値でも、キーがあれば上書き", () => {
    expect(fieldSource(PUSH, TEAM, { "push.mode": "auto" })).toMatchObject({
      layer: "local",
      sameAsTeam: true,
    });
    expect(fieldSource(NOTIFY, TEAM, { "notify.approvals": false })).toMatchObject({
      layer: "local",
      value: false,
      team: true,
      sameAsTeam: false,
    });
    expect(fieldSource(LIGHT, TEAM, { "models.light": "" })).toMatchObject({
      layer: "local",
      value: "",
      sameAsTeam: true,
    });
    // ほかの項目の上書きは関わらない。Object の持ち前の名前（toString など）を上書きと読まない
    expect(fieldSource(PUSH, TEAM, { "commit.mode": "manual" }).layer).toBe("team");
    expect(fieldSource(field("toString", ""), {}, {}).layer).toBe("team");
  });
});

describe("changeWrite（欄を直したときの書き込み）", () => {
  const team = (f: typeof COMMIT) => fieldSource(f, TEAM, {});
  const own = (f: typeof COMMIT, value: unknown) => fieldSource(f, TEAM, { [f.key]: value });

  it.each<[string, typeof COMMIT, FieldSource, unknown, boolean, ReturnType<typeof changeWrite>]>([
    // 欄の値と同じなら書かない（上書きの有無によらない。確かめる項目でも）
    ["チームの値と同じ", COMMIT, team(COMMIT), "each", false, { kind: "none" }],
    ["チームの値と同じ（確かめる項目）", COMMIT, team(COMMIT), "each", true, { kind: "none" }],
    ["自分の値と同じ", COMMIT, own(COMMIT, "manual"), "manual", false, { kind: "none" }],
    ["同じ中身のリスト", TEST, team(TEST), ["mise", "run", "check"], false, { kind: "none" }],
    // 上書きがなければチームに書く
    [
      "チームの値を変える",
      COMMIT,
      team(COMMIT),
      "manual",
      false,
      { kind: "set", layer: "team", value: "manual", confirm: false },
    ],
    [
      "チームの値を変える（確かめる項目）",
      COMMIT,
      team(COMMIT),
      "manual",
      true,
      { kind: "set", layer: "team", value: "manual", confirm: true },
    ],
    // 空にすると既定に戻る項目をチームで空にするのは、そのまま set（値を消すのは core）
    [
      "チームの値を空にする（既定に戻る項目）",
      SAMPLE,
      team(SAMPLE),
      "",
      false,
      { kind: "set", layer: "team", value: "", confirm: false },
    ],
    // 上書き中は自分の設定に書く。チームの値と同じ値を選んでも、上書きは残して自分に書く
    [
      "自分の値を変える",
      COMMIT,
      own(COMMIT, "manual"),
      "batch",
      false,
      { kind: "set", layer: "local", value: "batch", confirm: false },
    ],
    [
      "自分の値を変える（確かめる項目）",
      COMMIT,
      own(COMMIT, "manual"),
      "batch",
      true,
      { kind: "set", layer: "local", value: "batch", confirm: true },
    ],
    [
      "自分の値をチームの値と同じにする",
      COMMIT,
      own(COMMIT, "manual"),
      "each",
      false,
      { kind: "set", layer: "local", value: "each", confirm: false },
    ],
    // 空にしても既定に戻らない項目は、上書き中に空にしても空の値を自分に書く
    [
      "自分の値を空にする（既定に戻らない項目）",
      LIGHT,
      own(LIGHT, "sonnet"),
      "",
      false,
      { kind: "set", layer: "local", value: "", confirm: false },
    ],
    // 空にすると既定に戻る項目を上書き中に空にすると、外すのと同じ。効く値が変わるので確かめる（確かめる項目でなくても）
    [
      "自分の値を空にする（既定に戻る項目）",
      SAMPLE,
      own(SAMPLE, "mine"),
      "",
      false,
      { kind: "unset", value: "inherit", confirm: true },
    ],
    [
      "自分の値を空にする（既定に戻る項目。確かめる項目）",
      SAMPLE,
      own(SAMPLE, "mine"),
      "",
      true,
      { kind: "unset", value: "inherit", confirm: true },
    ],
    [
      "チームの値と同じ自分の値を空にする（既定に戻る項目）",
      SAMPLE,
      own(SAMPLE, "inherit"),
      "",
      false,
      { kind: "unset", value: "inherit", confirm: false },
    ],
  ])("%s", (_name, f, source, value, confirmKey, expected) => {
    expect(changeWrite(f, source, value, confirmKey)).toEqual(expected);
  });
});

describe("unsetWrite（「外す」の書き込み）", () => {
  it("効く値が変わるときは、戻るチームの値を持って確かめる", () => {
    expect(unsetWrite(fieldSource(NOTIFY, TEAM, { "notify.approvals": false }))).toEqual({
      kind: "unset",
      value: true,
      confirm: true,
    });
  });

  it("自分の値がチームの値と同じなら、効く値は変わらないので確かめない", () => {
    expect(unsetWrite(fieldSource(PUSH, TEAM, { "push.mode": "auto" }))).toEqual({
      kind: "unset",
      value: "auto",
      confirm: false,
    });
  });

  it("上書きしていなければ何もしない", () => {
    expect(unsetWrite(fieldSource(PUSH, TEAM, {}))).toEqual({ kind: "none" });
  });
});

describe("openedWrite（行で開いた欄の書き込み）", () => {
  const team = (f: typeof COMMIT) => fieldSource(f, TEAM, {});
  const own = (f: typeof COMMIT, value: unknown) => fieldSource(f, TEAM, { [f.key]: value });

  it.each<
    [
      string,
      typeof COMMIT,
      FieldSource,
      "team" | "local",
      unknown,
      boolean,
      ReturnType<typeof openedWrite>,
    ]
  >([
    // 「自分だけ変える」：チームの値を入れて開く。チームの値と同じなら書かない（同じ値の上書きを作らない）
    [
      "自分だけ変える：チームの値のまま",
      COMMIT,
      team(COMMIT),
      "local",
      "each",
      false,
      { kind: "none" },
    ],
    [
      "自分だけ変える：同じ中身のリスト",
      TEST,
      team(TEST),
      "local",
      ["mise", "run", "check"],
      false,
      { kind: "none" },
    ],
    [
      "自分だけ変える：値を変える",
      COMMIT,
      team(COMMIT),
      "local",
      "manual",
      false,
      { kind: "set", layer: "local", value: "manual", confirm: false },
    ],
    [
      "自分だけ変える：値を変える（確かめる項目）",
      COMMIT,
      team(COMMIT),
      "local",
      "manual",
      true,
      { kind: "set", layer: "local", value: "manual", confirm: true },
    ],
    [
      "自分だけ変える：空にする（既定に戻らない項目）",
      PUSH,
      team(PUSH),
      "local",
      "",
      false,
      { kind: "set", layer: "local", value: "", confirm: false },
    ],
    // 空にすると既定に戻る項目を空にしても、core は上書きを作らないので書かない。画面が欄の下に知らせる理由を返す
    [
      "自分だけ変える：空にする（既定に戻る項目）",
      SAMPLE,
      team(SAMPLE),
      "local",
      "",
      true,
      { kind: "none", reason: "clears_to_default" },
    ],
    // 「チームの値を変える」：上書き中の行で、チームの値と比べてチームに書く。自分の値とは比べない
    [
      "チームの値を変える：チームの値のまま",
      COMMIT,
      own(COMMIT, "manual"),
      "team",
      "each",
      false,
      { kind: "none" },
    ],
    [
      "チームの値を変える：自分の値と同じ値にする",
      COMMIT,
      own(COMMIT, "manual"),
      "team",
      "manual",
      false,
      { kind: "set", layer: "team", value: "manual", confirm: false },
    ],
    [
      "チームの値を変える（確かめる項目）",
      COMMIT,
      own(COMMIT, "manual"),
      "team",
      "batch",
      true,
      { kind: "set", layer: "team", value: "batch", confirm: true },
    ],
    // チームで空にするのはそのまま set（値を消して既定に戻すのは core。確かめの文は既定に戻ることを出す）
    [
      "チームの値を変える：空にする（既定に戻る項目）",
      SAMPLE,
      own(SAMPLE, "mine"),
      "team",
      "",
      false,
      { kind: "set", layer: "team", value: "", confirm: false },
    ],
  ])("%s", (_name, f, source, layer, value, confirmKey, expected) => {
    expect(openedWrite(f, source, layer, value, confirmKey)).toEqual(expected);
  });
});

describe("filterHit（検索欄の横の絞り込み）", () => {
  // commit.mode はチームが既定（batch）から変えた（each）。push.mode はチームは既定のまま
  const cases: [string, FieldSource, "team" | "local", Record<FieldFilter, boolean>][] = [
    [
      "上書きできて、チームが既定のまま",
      fieldSource(PUSH, TEAM, {}),
      "local",
      { all: true, team: false, own: false, overridable: true },
    ],
    [
      "上書きできず、チームが既定から変えた",
      fieldSource(COMMIT, TEAM, {}),
      "team",
      { all: true, team: true, own: false, overridable: false },
    ],
    [
      "チームが既定から変えて、自分も上書きしている（チームで変えたには入れない）",
      fieldSource(COMMIT, TEAM, { "commit.mode": "manual" }),
      "local",
      { all: true, team: false, own: true, overridable: true },
    ],
    [
      "チームと同じ値で上書きしている",
      fieldSource(PUSH, TEAM, { "push.mode": "auto" }),
      "local",
      { all: true, team: false, own: true, overridable: true },
    ],
  ];
  it.each(cases)("%s", (_name, source, scope, expected) => {
    const hits = Object.fromEntries(FIELD_FILTERS.map((f) => [f, filterHit(f, { scope }, source)]));
    expect(hits).toEqual(expected);
  });
});

describe("withValueAt（キーの値を替えた写し）", () => {
  it("入れ子のキーだけを替え、ほかの値と元の config は変えない。途中がなければ作る", () => {
    const config = { git: { remote: "origin", branching: { mode: "github-flow", unit: "epic" } } };
    const next = withValueAt(config, "git.branching.mode", "feature");
    expect(next).toEqual({
      git: { remote: "origin", branching: { mode: "feature", unit: "epic" } },
    });
    expect(config.git.branching.mode).toBe("github-flow");
    expect(withValueAt({}, "git.branching.mode", "feature")).toEqual({
      git: { branching: { mode: "feature" } },
    });
  });
});
