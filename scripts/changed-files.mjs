// mise run test:related（scripts/test-related.mjs）と mise run screen:related（scripts/test-screens.mjs）と
// mise run verify:fast のテストの段（scripts/test-fast.mjs）が使う、変えたファイルの読み方。
// config の <git.remote>/<git.base_branch>（dg config show で読む）との分岐点からの差分（コミット済み・ステージ・未ステージ）と
// 未追跡のファイルを変えたファイルとする。比べる相手の決め方は scripts/lib/related-tests.mjs の resolveBaseRef にある
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBaseRef } from "./lib/related-tests.mjs";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * git を引数の配列で呼び、-z の NUL 区切りの出力を項目の配列で返す。-z にするのは、既定の core.quotePath では
 * 非 ASCII のパスが引用符と 8 進のエスケープで出て、existsSync で落ちて黙って選ばれなくなるため
 * @param {string[]} args
 */
function gitPaths(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((entry) => entry !== "");
}

/** ビルド済みの dg の `--json config show` の出力。dg が動かなければ undefined（resolveBaseRef が既定に落とす） */
function readConfigOutput() {
  try {
    return execFileSync(
      process.execPath,
      [path.join(root, "packages", "cli", "bin", "dg.js"), "--json", "config", "show"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return undefined;
  }
}

/**
 * 変えたファイル（changed。消したファイルを含む）を読み、withFiles のときは今あるファイル（files。追跡しているものと
 * 未追跡のもの）も読む。files を使わない screen:related は、リポジトリ全体の一覧を作らないよう withFiles を渡さない。
 * 分岐点が取れなければ、label を頭に付けた 1 行を標準エラーに出して非 0 で終わる
 * @param {string} label 知らせの頭に付けるタスクの名前（test:related など）
 * @param {{ withFiles?: boolean }} [options]
 * @returns {{ changed: string[], files: string[] }} withFiles でなければ files は空
 */
export function readChangedFiles(label, { withFiles = false } = {}) {
  const baseRef = resolveBaseRef(readConfigOutput(), label);
  if (baseRef.message) console.error(baseRef.message);
  let base;
  try {
    base = execFileSync("git", ["merge-base", baseRef.ref, "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    console.error(
      `${label}: cannot find the merge base with ${baseRef.ref} (fetch the remote, or check git.remote and git.base_branch with dg config show)`,
    );
    process.exit(1);
  }
  const untracked = gitPaths(["ls-files", "-z", "--others", "--exclude-standard"]);
  const files = withFiles
    ? [...gitPaths(["ls-files", "-z"]), ...untracked].filter((file) =>
        existsSync(path.join(root, file)),
      )
    : [];
  return { changed: [...gitPaths(["diff", "-z", "--name-only", base]), ...untracked], files };
}
