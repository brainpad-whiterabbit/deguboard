// mise run lint:docs の後半。文書の dg の例が、ないコマンド・下位コマンド・オプションを使っていれば、場所を出して失敗する（t1618）。
// 例の取り出し方と照らし方は scripts/lib/doc-commands.mjs にあり、このファイルは読んで結果を写すだけにする。
// 名前は、CLI が組み立てる commander の木（packages/cli/src/program.ts の buildProgram）から一度に得る。名前の一覧をここに書かない。
// dist ではなく src を読む：検査はビルドの前に回るので、dist では名前を変えた直後に古い名前と照らしてしまう。
// check-docs.mjs と分けるのは、あちらを依存なし（node_modules なし）で動かせるままにするため。
// 引数で文書のリポジトリの根を変えられる（テスト用。既定はこのファイルの親のディレクトリ）。コマンドはいつもこのリポジトリのもの
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDocCommands, commandSpec, RETIRED_MARK } from "./lib/doc-commands.mjs";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(process.argv[2] ?? here);

/** 調べる文書。docs は guide-notes と ADR を含む */
const isDoc = (/** @type {string} */ file) =>
  /^(?:README(?:\.ja)?\.md|CLAUDE\.md|docs\/.+\.md|packages\/core\/src\/guide\/guide-[^/]+\.md)$/.test(
    file,
  );

const docs = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((file) => isDoc(file) && existsSync(path.join(root, file)));

const spec = commandSpec(await loadProgram());
const errors = [];
let count = 0;
for (const file of docs) {
  const { examples, findings } = checkDocCommands(
    readFileSync(path.join(root, file), "utf8"),
    spec,
  );
  count += examples;
  for (const { line, message } of findings) errors.push(`${file}:${line}: ${message}`);
}

if (errors.length > 0) {
  console.error("lint:docs の指摘（dg の例）");
  for (const e of errors) console.error(`  - ${e}`);
  console.error(
    `  今の名前は dg <コマンド> --help で見る。なくなったコマンドを説明する所は、その行の中か、表・段落・コードブロックのすぐ上の行に ${RETIRED_MARK} を書く`,
  );
  process.exit(1);
}
console.log(
  `lint:docs: 文書 ${docs.length} 件の dg の例 ${count} 件に、ないコマンドとオプションなし`,
);

/** packages の TypeScript をビルドせずに読み、CLI の commander の木を返す */
async function loadProgram() {
  const isSource = (/** @type {string | undefined} */ url) =>
    /\/packages\/[^/]+\/src\//.test(url ?? "");
  registerHooks({
    resolve(specifier, context, next) {
      // package.json の exports の development が src を指す（vitest.config.ts と同じ読み方）
      const conditions = [...context.conditions, "development"];
      const source =
        isSource(context.parentURL) && /^\.\.?\//.test(specifier)
          ? specifier.replace(/\.js$/, ".ts")
          : specifier;
      return next(source, { ...context, conditions });
    },
    load(url, context, next) {
      if (!isSource(url) || !url.endsWith(".ts")) return next(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: withoutTypes(readFileSync(fileURLToPath(url), "utf8")),
      };
    },
  });
  const entry = pathToFileURL(path.join(here, "packages/cli/src/program.ts")).href;
  const { buildProgram } = await import(entry);
  return buildProgram({ env: {} });
}

/** 型を消す。コンストラクタの引数のプロパティのように消すだけでは済まない構文のあるファイルだけ、遅い変換に回す */
function withoutTypes(/** @type {string} */ text) {
  try {
    return stripTypeScriptTypes(text);
  } catch {
    return stripTypeScriptTypes(text, { mode: "transform" });
  }
}
