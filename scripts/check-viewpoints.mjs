// mise run check:viewpoints の本体。test/viewpoints.yaml の観点・フレーム・テストファイル・要件の ID の対応に食い違いがあれば、
// 場所を出して失敗する（t1606）。何を食い違いと数えるかは scripts/lib/viewpoints.mjs にあり、このファイルは読んで写すだけにする。
// どのフレームにも属さないテストファイル・テストファイルのないフレーム・どの観点にも当たらない要件は、出すだけで落とさない。
// 引数でリポジトリの根を変えられる（テスト用。既定はこのファイルの親のディレクトリ）
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkViewpoints, isFrameTestFile } from "./lib/viewpoints.mjs";

const VIEWPOINTS_FILE = "test/viewpoints.yaml";

const root = path.resolve(
  process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);

const testFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .split("\0")
  .filter((file) => isFrameTestFile(file) && existsSync(path.join(root, file)));

const { findings, unassignedTests, framesWithoutTests, unassignedRequirements } = checkViewpoints({
  text: readFileSync(path.join(root, VIEWPOINTS_FILE), "utf8"),
  requirementsText: readFileSync(path.join(root, "docs/requirements.md"), "utf8"),
  testFiles,
});

console.log(
  `check:viewpoints: どのフレームにも属さないテストファイル ${unassignedTests.length} 件、テストファイルのないフレーム ${framesWithoutTests} 件、どの観点にも当たらない要件 ${unassignedRequirements.length} 件（${unassignedRequirements.join("・") || "なし"}）`,
);
if (findings.length > 0) {
  console.error("check:viewpoints の指摘");
  for (const { line, message } of findings) {
    console.error(`  - ${VIEWPOINTS_FILE}:${line}: ${message}`);
  }
  console.error(`  項目の意味は ${VIEWPOINTS_FILE} の先頭のコメント`);
  process.exit(1);
}
console.log("check:viewpoints: 対応に食い違いなし");
