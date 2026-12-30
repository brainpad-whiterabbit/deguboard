// mise run check:exports の本体。宣言したファイルの外から使わない関数と定数の export があれば、場所を出して失敗する（t1527）。
// 何を export と数え、何を「使っている」とみなすかは scripts/lib/unused-exports.mjs にあり、このファイルは
// git が追跡しているか無視されていないコードを読んで結果を写すだけにする（ビルドの成果物は読まない）。
// 名前で呼ばれるために残す export は、scripts/check-exports-exceptions.json に理由（reason）つきで書く。
// 要らなくなった例外と、理由のない例外も指摘する。
// 引数でリポジトリの根を変えられる（テスト用。既定はこのファイルの親のディレクトリ）
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findUnusedExports, isCodeFile } from "./lib/unused-exports.mjs";

const EXCEPTIONS_FILE = "scripts/check-exports-exceptions.json";

const root = path.resolve(
  process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);

const tracked = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .split("\0")
  .filter((file) => file !== "" && isCodeFile(file) && existsSync(path.join(root, file)));

/** @type {Map<string, string>} */
const files = new Map();
for (const file of tracked) files.set(file, readFileSync(path.join(root, file), "utf8"));

/** @type {import("./lib/unused-exports.mjs").ExportException[]} */
const exceptions = existsSync(path.join(root, EXCEPTIONS_FILE))
  ? JSON.parse(readFileSync(path.join(root, EXCEPTIONS_FILE), "utf8"))
  : [];

const { checked, findings, staleExceptions } = findUnusedExports(files, exceptions);

const errors = [];
for (const found of findings) {
  const fix = found.usedInFile
    ? "ファイルの中では使っているので export を外す"
    : "ファイルの中でも使っていないので消す";
  errors.push(
    `${found.file}:${found.line}: ${found.name} の export をほかのファイルが使っていない（${fix}）`,
  );
}
for (const stale of staleExceptions) {
  errors.push(
    `${EXCEPTIONS_FILE}: ${stale.file} の ${stale.name} の例外が要らなくなっている（export がないか、ほかのファイルが使っている）。例外から消す`,
  );
}
for (const e of exceptions) {
  if (typeof e.reason !== "string" || e.reason.trim() === "") {
    errors.push(`${EXCEPTIONS_FILE}: ${e.file} の ${e.name} の例外に理由（reason）がない`);
  }
}

if (errors.length > 0) {
  console.error("check:exports の指摘");
  for (const e of errors) console.error(`  - ${e}`);
  console.error(
    `  名前で呼ばれるために残す export は、${EXCEPTIONS_FILE} に理由つきで書く（検査の範囲は scripts/lib/unused-exports.mjs の冒頭のコメント）`,
  );
  process.exit(1);
}
console.log(
  `check:exports: packages の関数と定数の export ${checked} 件に、ほかのファイルが使わないものなし（例外 ${exceptions.length} 件）`,
);
