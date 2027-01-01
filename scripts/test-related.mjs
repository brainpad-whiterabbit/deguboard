// mise run test:related の本体。変えたファイル（読み方は scripts/changed-files.mjs）と観点のデータ（test/viewpoints.yaml）から、
// scripts/lib/related-tests.mjs の planRelatedRunWithFrames で選んだテストだけを vitest で回す（t1127・t1607）。
// 回す・知らせる・何もしないの決め方はそこにあり、このファイルは git とファイルを読んで結果を写すだけにする（t1132）。
// --viewpoint <観点の ID> は選び方に使い、ほかの引数はそのまま vitest run に渡す
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { readChangedFiles, root } from "./changed-files.mjs";
import { RELATED_ENV, parseRelatedArgs, planRelatedRunWithFrames } from "./lib/related-tests.mjs";
import { readFrames } from "./lib/viewpoints.mjs";

/**
 * 1 行を出して非 0 で終わる
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(message);
  process.exit(1);
}

/** 観点のデータ。読めないまま足さずに回すと、選ばれるはずのテストが黙って抜けるので止まる */
function loadFrames() {
  try {
    return readFrames(readFileSync(path.join(root, "test", "viewpoints.yaml"), "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return fail(
      `test:related: cannot read test/viewpoints.yaml: ${reason} (mise run lint:viewpoints shows where it is broken)`,
    );
  }
}

const args = parseRelatedArgs(process.argv.slice(2));
if (args.error) fail(args.error);

const { changed, files } = readChangedFiles("test:related", { withFiles: true });
// 消したファイル（差分にあって今ないもの）は planRelatedRunWithFrames が外す
const plan = planRelatedRunWithFrames(changed, files, loadFrames(), args.ids);
if (plan.error !== undefined) fail(plan.error);

for (const message of plan.messages) console.error(message);
if (plan.tests.length === 0) process.exit(0);

const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", ...plan.tests, ...args.rest], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, [RELATED_ENV]: "1" },
});
process.exit(result.status ?? 1);
