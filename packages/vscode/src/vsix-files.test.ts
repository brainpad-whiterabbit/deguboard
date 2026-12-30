import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * VSIX に入れてよいファイルの許可リスト（パッケージ直下からの相対パス）。
 * ここにないファイルが入ると落ちる。足すときは、配布してよいものか（ソース・テスト・設定・秘密でないか）を確かめてから足す。
 * dist/web/assets の中のファイル名はビルドごとにハッシュが変わるので、拡張子で許す。
 * 拡張ホストのコードは extension.cjs の 1 ファイルなので、dist/assets は許さない（意図しない chunk ができたら落とす。t1544）。
 * dist が未ビルド・LICENSE が未コピーでも通るよう、「許可リストの全部が入っていること」は求めない。
 */
const allowed: RegExp[] = [
  /^package\.json$/,
  /^README\.md$/,
  /^LICENSE$/,
  /^dist\/extension\.cjs$/,
  // 拡張を消したときに VS Code が走らせる片付け（vite.uninstall.config.ts が 1 つに束ねる）
  /^dist\/uninstall\.mjs$/,
  // dg guide の本文。拡張は bundle の隣から読む（core の guide.ts）。本文は core の src/guide/ の guide-*.md を写したもの
  /^dist\/guide-[\w-]+\.md$/,
  /^dist\/THIRD_PARTY_LICENSES\.md$/,
  // 同梱した dg（vite.cli.config.ts が入口の dg.mjs と、本体の chunk と動的な import の先の dg-*.mjs に束ねる）と、
  // 束ねた依存のライセンス表示。
  // Web の画面と guide は拡張の本体の dist/web・dist/guide-*.md を共有するので、dist/cli/ の下には入れない
  /^dist\/cli\/dg\.mjs$/,
  /^dist\/cli\/dg-[\w-]+\.mjs$/,
  /^dist\/cli\/THIRD_PARTY_LICENSES\.md$/,
  /^dist\/web\/THIRD_PARTY_LICENSES\.md$/,
  /^dist\/web\/index\.html$/,
  /^dist\/web\/assets\/[\w.-]+\.(js|css)$/,
  /^media\/deguboard\.svg$/,
  // タイトル行のボタンの点付きのアイコン（attention.ts）。ライトとダークのテーマで 1 つずつ
  /^media\/[\w-]+-attention-(light|dark)\.svg$/,
  /^media\/icon\.png$/,
  /^media\/walkthrough\/[\w-]+(\.ja)?\.md$/,
  /^package\.nls(\.ja)?\.json$/,
  /^l10n\/bundle\.l10n(\.ja)?\.json$/,
];

/** 許可リストにないファイルを返す */
function unexpectedFiles(files: string[]): string[] {
  return files.filter((f) => !allowed.some((re) => re.test(f)));
}

describe("VSIX に入るファイル", () => {
  it("vsce ls の結果がすべて許可リストにある", async () => {
    const { stdout } = await run("pnpm", ["exec", "vsce", "ls", "--no-dependencies"], {
      cwd: packageDir,
    });
    const files = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(files).toContain("package.json");
    // 表示言語ごとの文言がないと、manifest は %鍵% のまま、通知は鍵のまま出る
    expect(files).toEqual(
      expect.arrayContaining([
        "package.nls.json",
        "package.nls.ja.json",
        "l10n/bundle.l10n.json",
        "l10n/bundle.l10n.ja.json",
        "media/walkthrough/init.md",
        "media/walkthrough/init.ja.md",
        "media/walkthrough/instructions.md",
        "media/walkthrough/instructions.ja.md",
      ]),
    );
    expect(unexpectedFiles(files)).toEqual([]);
    // 拡張をビルドしてあれば、同梱の dg も入っている（ビルドの前の dist がないときは見ない）
    if (files.includes("dist/extension.cjs")) {
      expect(files).toEqual(expect.arrayContaining(["dist/cli/dg.mjs", "dist/guide-overview.md"]));
      // 入口の dg.mjs が読む本体の chunk も入っている（t767）
      expect(files.some((f) => /^dist\/cli\/dg-main-[\w-]+\.mjs$/.test(f))).toBe(true);
      // 束ねた依存のライセンス表示（Vite の build.license が拡張・同梱の dg・Web の画面のビルドごとに作る）も入っている。
      // 許可リストは入っていないことを見逃すので、生成が止まったときにここで落とす（t1215）
      expect(files).toEqual(
        expect.arrayContaining([
          "dist/THIRD_PARTY_LICENSES.md",
          "dist/cli/THIRD_PARTY_LICENSES.md",
          "dist/web/THIRD_PARTY_LICENSES.md",
        ]),
      );
    }
  });

  it("許可リストにないファイルは見つける", () => {
    expect(
      unexpectedFiles([
        "package.json",
        "src/extension.ts",
        ".env",
        "dist/extension.cjs.map",
        "dist/assets/zod-abc123.cjs",
        "README.ja.md",
        "dist/cli/web/index.html",
        "dist/cli/guide-overview.md",
      ]),
    ).toEqual([
      "src/extension.ts",
      ".env",
      "dist/extension.cjs.map",
      "dist/assets/zod-abc123.cjs",
      "README.ja.md",
      "dist/cli/web/index.html",
      "dist/cli/guide-overview.md",
    ]);
  });
});
