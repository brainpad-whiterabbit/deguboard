// scripts/lib/unused-exports.mjs（mise run check:exports が、ほかのファイルの使わない関数と定数の export をどう見つけるか）を確かめる（t1527）。
// 何を数え、何を使っているとみなすかの理由は、そのファイルの冒頭のコメント

import { describe, expect, it } from "vitest";
import { findUnusedExports, isCodeFile } from "../../scripts/lib/unused-exports.mjs";

const A = "packages/core/src/a.ts";
const B = "packages/core/src/b.ts";

/** A に source を置き、others のファイルと合わせて調べた指摘（「名前」か「名前（中でも使わない）」） */
function findingsOf(source: string, others: Record<string, string> = {}, file = A): string[] {
  const files = new Map([[file, source], ...Object.entries(others)]);
  return findUnusedExports(files, []).findings.map(
    (found) => `${found.name}${found.usedInFile ? "" : "（中でも使わない）"}`,
  );
}

describe("export と数えるもの", () => {
  it.each([
    ["関数", "export function foo() {}"],
    ["async の関数", "export async function foo() {}"],
    ["ジェネレーター", "export function* foo() {}"],
    ["async のジェネレーター", "export async function* foo() {}"],
    ["定数", "export const foo = 1;"],
    ["let", "export let foo = 1;"],
    ["from のない一覧", "const foo = 1;\nexport { foo };"],
  ])("%s を見つける", (_, source) => {
    expect(findingsOf(source)).toEqual(["foo（中でも使わない）"]);
  });

  it.each([
    ["型", "export type Foo = string;"],
    ["interface", "export interface Foo {}"],
    ["class", "export class Foo {}"],
    ["export default", "export default function foo() {}"],
    ["名前を挙げる再 export", 'export { foo } from "./c.js";'],
    ["一覧の中の型", "type Foo = string;\nexport { type Foo };"],
    ["行頭にない export（文字列の中など）", "const text = `\n  export const foo = 1;\n`;"],
    ["export のない宣言", "function foo() {}"],
    ["オブジェクトの分割代入", "export const { foo, bar } = make();"],
    ["配列の分割代入", "export const [foo, bar] = make();"],
  ])("%s は見ない", (_, source) => {
    expect(findingsOf(source)).toEqual([]);
  });

  it("一覧の `a as b` は、外から呼ぶ名前 b で見る", () => {
    const source = "const inner = 1;\nexport { inner as outer };";
    expect(findingsOf(source)).toEqual(["outer（中でも使わない）"]);
    expect(findingsOf(source, { [B]: "outer;" })).toEqual([]);
    expect(findingsOf(source, { [B]: "inner;" })).toEqual(["outer（中でも使わない）"]);
  });

  it("1 つのファイルの複数の export を、行の番号つきで返す", () => {
    const files = new Map([[A, "export const one = 1;\n\nexport function two() {}\n"]]);
    expect(findUnusedExports(files, [])).toEqual({
      checked: 2,
      findings: [
        { file: A, name: "one", line: 1, usedInFile: false },
        { file: A, name: "two", line: 3, usedInFile: false },
      ],
      staleExceptions: [],
    });
  });
});

describe("調べるファイル", () => {
  it.each([
    ["packages の .tsx", "packages/web/src/a.tsx", ["foo（中でも使わない）"]],
    ["packages のテストの補助", "packages/core/test/helpers/a.ts", ["foo（中でも使わない）"]],
    ["packages の設定", "packages/web/vite.config.ts", ["foo（中でも使わない）"]],
    ["テストのファイル", "packages/core/src/a.test.ts", []],
    ["型だけのファイル", "packages/vscode/src/globals.d.ts", []],
    ["packages の外", "scripts/lib/a.mjs", []],
    ["packages の .mjs", "packages/cli/bin/a.mjs", []],
  ])("%s", (_, file, expected) => {
    expect(findingsOf("export const foo = 1;", {}, file)).toEqual(expected);
  });

  it("名前が出てくるかを見るのは、コードの拡張子のファイル", () => {
    expect(
      ["a.ts", "a.tsx", "a.d.mts", "a.mjs", "a.js", "a.cjs"].filter((file) => !isCodeFile(file)),
    ).toEqual([]);
    expect(["a.md", "a.json", "a.css", "a.ts.snap"].filter(isCodeFile)).toEqual([]);
    expect(findingsOf("export const foo = 1;", { "docs/a.md": "foo" })).toEqual([
      "foo（中でも使わない）",
    ]);
  });
});

describe("使っているとみなすもの", () => {
  const source = "export const foo = 1;";

  it.each([
    ["ほかのソース", B, 'import { foo } from "./a.js";'],
    ["テストのファイル", "packages/core/src/a.test.ts", "expect(foo).toBe(1);"],
    ["ルートのテスト", "test/e2e/a.test.ts", "foo();"],
    ["scripts", "scripts/a.mjs", "foo();"],
    ["入口の名前を挙げる再 export", "packages/core/src/index.ts", 'export { foo } from "./a.js";'],
    ["名前空間ごしの参照", B, "core.foo();"],
    ["コードの後ろに続くコメント", B, "bar(); // foo を呼ぶ"],
    ["同じ名前の別のもの（見落としを受け入れる）", B, "const foo = 2;"],
    ["テンプレート文字列の中の * で始まる行の ${}", B, "const text = `\n* ${foo}\n`;"],
    ["テンプレート文字列の中の // で始まる行の ${}", B, "const text = `\n// ${bar} ${foo}\n`;"],
    ["入れ子の括弧を含む ${}", B, "const text = `\n * ${bar({ a: 1 }) + foo}\n`;"],
    ["次の行に続く ${}", B, "const text = `\n * ${bar(foo,\n1)}\n`;"],
  ])("%s に名前が出れば指摘しない", (_, file, text) => {
    expect(findingsOf(source, { [file]: text })).toEqual([]);
  });

  it.each([
    ["名前のない再 export", 'export * from "./a.js";'],
    ["別の語の一部", "const foobar = 1; const $foo = 2; const foo_ = 3;"],
    ["行のコメント", "  // foo を呼ぶ"],
    ["JSDoc", "/**\n * {@link foo} と同じ\n */\nconst bar = foo2;"],
    ["塊のコメントの 1 行目", "/* foo */"],
    ["テンプレート文字列の中の * で始まる行の、${} より前の文", "const text = `\n* foo ${bar}\n`;"],
    ["行頭が * の計算式（誤った指摘を受け入れる）", "const bar = 2\n  * foo;"],
  ])("%s にしか名前が出なければ指摘する", (_, text) => {
    expect(findingsOf(source, { [B]: text })).toEqual(["foo（中でも使わない）"]);
  });

  it("宣言したファイルの中でだけ使うものは指摘し、中で使っていると伝える", () => {
    expect(findingsOf("export const foo = 1;\nconst bar = foo + 1;")).toEqual(["foo"]);
    expect(findingsOf("const foo = 1;\nexport { foo };\nconst bar = foo + 1;")).toEqual(["foo"]);
    expect(findingsOf("// foo は定数\nexport const foo = 1;")).toEqual(["foo（中でも使わない）"]);
  });
});

describe("例外", () => {
  const exception = { file: A, name: "fixtureEntry", reason: "道具が名前で呼ぶ" };

  it("例外に書いた export は指摘しない", () => {
    const files = new Map([[A, "export function fixtureEntry() {}\nexport function other() {}"]]);
    const result = findUnusedExports(files, [exception]);
    expect(result.findings.map((found) => found.name)).toEqual(["other"]);
    expect(result.staleExceptions).toEqual([]);
  });

  it("同じ名前でも、別のファイルの export は指摘する", () => {
    const files = new Map([[B, "export function fixtureEntry() {}"]]);
    const result = findUnusedExports(files, [exception]);
    expect(result.findings.map((found) => found.file)).toEqual([B]);
    expect(result.staleExceptions).toEqual([exception]);
  });

  it.each([
    ["export が消えた", { [A]: "function fixtureEntry() {}" }],
    ["ファイルが消えた", {}],
    [
      "ほかのファイルが使うようになった",
      { [A]: "export function fixtureEntry() {}", [B]: "fixtureEntry();" },
    ],
  ])("%s例外は、要らなくなった例外として返す", (_, sources) => {
    const result = findUnusedExports(new Map(Object.entries(sources)), [exception]);
    expect(result.findings).toEqual([]);
    expect(result.staleExceptions).toEqual([exception]);
  });
});
