// mise run screen:related の本体（mise run verify:related の最後の段）。変えたファイル（読み方は scripts/changed-files.mjs）から
// scripts/lib/screen-tests.mjs の planScreenRun が選んだ screen:browser と screen:vscode を、build のあとに順に回す（t1292）。
// 選び方は planScreenRun にあり、このファイルは git を読んで結果を写すだけにする
import { spawnSync } from "node:child_process";
import { readChangedFiles, root } from "./changed-files.mjs";
import { planScreenRun } from "./lib/screen-tests.mjs";

const { changed } = readChangedFiles("screen:related");
const plan = planScreenRun(changed);

for (const message of plan.messages) console.error(message);
if (plan.suites.length === 0) process.exit(0);

// screen:browser と screen:vscode の mise のタスクは build に依存するので、同じく先に 1 回だけ build する
for (const script of ["build", ...plan.suites]) {
  const result = spawnSync("pnpm", ["run", script], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
