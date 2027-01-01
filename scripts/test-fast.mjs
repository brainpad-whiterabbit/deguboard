// mise run verify:fast のテストの段の本体。git を使わないテストの全部・git を使うか見分けられないテスト・E2E・
// 変えたファイルに関わるテスト（mise run test:related が変えたファイルから選ぶものと同じ。観点のデータで足すものは含まない）を vitest で回す。
// どれを回すかの決め方は scripts/lib/fast-tests.mjs の planFastRun にあり、このファイルは git とファイルを読んで結果を写すだけにする。
// 回す数と回さない数は、毎回 1 行で標準エラーに出す（黙って回さないテストを作らないため）。
// --list を渡すと、テストを回さずに、分け方ごとのファイルと見分けた根拠を標準出力に出す。ほかの引数はそのまま vitest run に渡す
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { readChangedFiles, root } from "./changed-files.mjs";
import { planFastRun } from "./lib/fast-tests.mjs";
import { isTestFile, planRelatedRun } from "./lib/related-tests.mjs";

const args = process.argv.slice(2);
const list = args.includes("--list");

const { changed, files } = readChangedFiles("verify:fast", { withFiles: true });
// 対になるテストがないファイルの知らせ（planRelatedRun の messages）は、見直しの前の検査の test:related が出すので、ここでは出さない
const related = planRelatedRun(changed, files).tests;

/** @type {Map<string, string | undefined>} */
const cache = new Map();
/**
 * ルートからのパスの中身。ファイルがなければ undefined
 * @param {string} file
 */
function read(file) {
  if (!cache.has(file)) {
    const full = path.join(root, file);
    cache.set(file, existsSync(full) ? readFileSync(full, "utf8") : undefined);
  }
  return cache.get(file);
}

const plan = planFastRun(files.filter(isTestFile), related, read);

if (list) {
  for (const [group, entries] of Object.entries(plan.groups)) {
    console.log(`${group} (${entries.length})${group === "skipped" ? " - not run" : ""}`);
    for (const entry of entries) console.log(`  ${entry.file}: ${entry.reason}`);
  }
  process.exit(0);
}

console.error(plan.message);
const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", ...plan.run, ...args], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
