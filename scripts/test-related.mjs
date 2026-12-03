// mise run test:related の本体。変えたファイル（読み方は scripts/changed-files.mjs）から、scripts/lib/related-tests.mjs の
// planRelatedRun で選んだテストだけを vitest で回す（t1127）。
// 回す・知らせる・何もしないの決め方は planRelatedRun にあり、このファイルは git を読んで結果を写すだけにする（t1132）。
// 引数はそのまま vitest run に渡す
import { spawnSync } from "node:child_process";
import path from "node:path";
import { readChangedFiles, root } from "./changed-files.mjs";
import { RELATED_ENV, planRelatedRun } from "./lib/related-tests.mjs";

const { changed, files } = readChangedFiles("test:related", { withFiles: true });
// 消したファイル（差分にあって今ないもの）は planRelatedRun が外す
const plan = planRelatedRun(changed, files);

for (const message of plan.messages) console.error(message);
if (plan.tests.length === 0) process.exit(0);

const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(
  process.execPath,
  [vitest, "run", ...plan.tests, ...process.argv.slice(2)],
  { cwd: root, stdio: "inherit", env: { ...process.env, [RELATED_ENV]: "1" } },
);
process.exit(result.status ?? 1);
