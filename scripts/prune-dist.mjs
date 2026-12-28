// mise run build（pnpm run build）の tsc -b と guide の写しのあとで、core・server・cli の dist/ から
// 今のソースに対応しない出力を消す（t871）。tsc は消えたソースや名前を変えたソースの出力を dist/ に残すため。
// dist/ を先に丸ごと消さないのは、ビルド中も main の checkout の dg（フックが絶対パスで呼ぶ）が動き続けるようにし、
// tsbuildinfo による増分のビルドを残すため。
// dist/x.js・x.d.ts・x.js.map・x.d.ts.map は src/x.ts か src/x.tsx（テストの *.test.ts(x) を除く）があれば残す。
// dist/guide/ は src/guide/ の guide-*.md にあるものだけを残す。dist/build-info.json（ビルドの最後に
// scripts/write-build-info.mjs が書く、ビルドしたコミット。t973）は残す。消すと、途中で失敗したビルドのあとに古いと分からなくなる。
// dist/tsconfig.build.tsbuildinfo（tsc -b の増分の記録。置き場所は各パッケージの tsconfig.build.json の tsBuildInfoFile）も残す。
// 消すと毎回すべてを作り直す。記録を dist/ の外に置かないのは、dist/ だけを消したときに記録が残ると、
// tsc -b が最新と判断して何も出さず、dg が案内する mise run build で直らないため（t1508）。
// それ以外のファイルと空になったディレクトリは消す。
// 引数でパッケージのディレクトリを変えられる（テスト用。既定は packages/core・server・cli）

import { existsSync } from "node:fs";
import { readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_INFO_FILE } from "../packages/cli/bin/build-info.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packages =
  process.argv.length > 2
    ? process.argv.slice(2).map((p) => path.resolve(p))
    : ["core", "server", "cli"].map((name) => path.join(root, "packages", name));

const OUTPUT_EXTENSIONS = [".d.ts.map", ".js.map", ".d.ts", ".js"];

/** ソースはないが、dist/ の直下に残すビルドの記録 */
const BUILD_RECORDS = [BUILD_INFO_FILE, "tsconfig.build.tsbuildinfo"];

/**
 * dist/ の中の相対パスが、今のソースから作る出力か、残すビルドの記録かを返す
 * @param {string} pkg
 * @param {string} rel
 */
function shouldKeep(pkg, rel) {
  const src = path.join(pkg, "src");
  if (BUILD_RECORDS.includes(rel)) return true;
  if (rel.startsWith(`guide${path.sep}`) && rel.endsWith(".md")) {
    const name = rel.slice("guide".length + 1);
    return /^guide-[^/\\]*\.md$/.test(name) && existsSync(path.join(src, "guide", name));
  }
  const ext = OUTPUT_EXTENSIONS.find((e) => rel.endsWith(e));
  if (ext === undefined) return false;
  const base = rel.slice(0, -ext.length);
  if (base.endsWith(".test")) return false;
  return existsSync(path.join(src, `${base}.ts`)) || existsSync(path.join(src, `${base}.tsx`));
}

/**
 * dir の下を消して回り、dir が空になったかを返す
 * @param {string} pkg
 * @param {string} dist
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
async function prune(pkg, dist, dir) {
  let empty = true;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await prune(pkg, dist, full)) await rmdir(full);
      else empty = false;
    } else if (shouldKeep(pkg, path.relative(dist, full))) {
      empty = false;
    } else {
      await rm(full, { force: true });
    }
  }
  return empty;
}

for (const pkg of packages) {
  const dist = path.join(pkg, "dist");
  if (existsSync(dist)) await prune(pkg, dist, dist);
}
