// mise run test の本体。渡したパスのテストだけを vitest で回し、パスがなければ回さずに、どのタスクを使うかを示して失敗する（t1669）。
// 作業の途中に引数なしで打つと全部のテストが数分回っていたため。全部を回すのは mise run test:all。
// 最初の引数がパスのときだけ回す。-u のように次の語を値に取る選択肢が先にあると、後ろのパスが値になって全部のテストが回り、
// -u なら全部の snapshot を書き直すため。引数はそのまま vitest run に渡す。振る舞いは test/scripts/test-paths.test.ts が確かめる
import { spawnSync } from "node:child_process";
import path from "node:path";

const args = process.argv.slice(2);
const first = args[0] ?? "";
if (first.trim() === "" || first.startsWith("-")) {
  console.error(
    [
      "test: give the path of a test file or a directory first. No tests were run. Use one of:",
      "  mise run test:related          the tests related to the files you changed (while you work)",
      "  mise run test -- <path>        the tests under a path (options go after it, e.g. mise run test -- <path> -u)",
      "  mise run test:all              all the tests except the screen tests (takes minutes)",
    ].join("\n"),
  );
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, "..");
const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", ...args], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
