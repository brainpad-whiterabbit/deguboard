import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

// 拡張に同梱する dg を、小さな入口（dist/cli/dg.mjs）と、core・server・cli と MCP SDK などの依存を束ねた本体の chunk
// （dist/cli/dg-main-<hash>.mjs）の ESM に分ける。入口はコンパイルキャッシュを有効にしてから、PreToolUse と Stop の速い経路（dg-fast-<hash>.mjs）か本体を読む（packages/cli/src/bundle.ts）。
// 本体の中の動的な import（dg serve の server・dg mcp など）も本体の chunk に入れる。動的な import の先ごとに、本体から名前を
// 写すだけの小さな chunk（dg-<name>-<hash>.mjs）ができる。ネイティブのモジュールはないので、プラットフォームごとの VSIX に分けない。
// 拡張の本体（vite.config.ts）の後に走り、dist を消さない。Web の画面（dist/web）と guide（dist/guide-*.md）は拡張の本体と共有する。
// 本体の chunk は dg.mjs の隣にあるので、../web と bundleLayout の guideDir で引ける（packages/cli/src/bundle-main.ts）。
// 束ねた依存のライセンス表示は dist/cli/ に集める
const cliPkg = JSON.parse(
  readFileSync(new URL("../cli/package.json", import.meta.url), "utf8"),
) as {
  version: string;
};

const entryPath = "/cli/src/bundle.ts";

// PreToolUse と Stop の速い経路（t769・t786）が静的に読むファイル（packages/ からの相対）。入口の dg.mjs はこれだけを読み、本体の chunk を読まない
// （Stop が config のリモートの名前を要るときだけ、core/src/fast-hook.ts が config を読むファイルを動的に読み、本体の chunk を読む）。
// 一覧は fast-path-files.json の 1 か所に置き、fast-hook.test.ts が速い経路の静的な import とこの一覧の揃いを確かめる
// （bundle-cli.test.ts が、本体の chunk を読まずに判定することを確かめる）
const FAST_PATH_FILES = (
  JSON.parse(
    readFileSync(new URL("../cli/src/fast-path-files.json", import.meta.url), "utf8"),
  ) as string[]
).map((f) => `/packages/${f}`);
// 2 つの入口に共通の流れ（packages/cli/bin/run-entry.mjs）。入口の dg.mjs に入れ、本体の chunk に入れない
const ENTRY_FILES = [entryPath, "/cli/bin/run-entry.mjs"];

const LICENSE_FILE = "THIRD_PARTY_LICENSES.md";
// 依存の配布物に、その依存が先に束ねて入れているパッケージ（MCP SDK の中の ajv など）の印
const INLINED_REGION =
  /^\/\/#region \S*node_modules\/\.pnpm\/([^/\s]+)\/node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm;

/**
 * 依存が先に束ねて入れているパッケージのライセンス表示を、一覧の後ろに足す。Vite の build.license は
 * node_modules のパッケージの単位で集めるので、これらは一覧に出ない。
 * 文は inlined-licenses.txt に置く（lockfile に入らず、導入もされないので、ビルドのときに読めない）。
 * 中身と版が印と食い違えばビルドを止め、依存を上げたときに直し忘れないようにする
 */
function inlinedLicenses(): Plugin {
  const inlinedBy = new Map<string, Set<string>>();
  return {
    name: "dg-inlined-licenses",
    transform(code, id) {
      const found = [...code.matchAll(INLINED_REGION)].map(([, dir, name]) => {
        const version = dir!.slice(name!.length + 1).split("_")[0];
        return `${name} - ${version}`;
      });
      if (found.length > 0) inlinedBy.set(id, new Set(found));
    },
    // Vite が一覧を書いた後に足す
    writeBundle(options, bundle) {
      const actual = new Set<string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        for (const [id, module] of Object.entries(output.modules)) {
          if (module.renderedLength > 0) for (const p of inlinedBy.get(id) ?? []) actual.add(p);
        }
      }
      const text = readFileSync(new URL("./inlined-licenses.txt", import.meta.url), "utf8");
      const listed = [...text.matchAll(/^## (.+) \([^()]+\)$/gm)].map((m) => m[1]!);
      const missing = [...actual].filter((p) => !listed.includes(p));
      const extra = listed.filter((p) => !actual.has(p));
      if (missing.length > 0 || extra.length > 0) {
        this.error(
          `packages/vscode/inlined-licenses.txt を、束ねた依存の中身に合わせてください（足りない: ${missing.join(", ") || "なし"}、余分: ${extra.join(", ") || "なし"}）`,
        );
      }
      appendFileSync(path.join(options.dir!, LICENSE_FILE), `\n${text}`);
    },
  };
}

export default defineConfig({
  plugins: [inlinedLicenses()],
  ssr: { noExternal: true, resolve: { conditions: ["development", "node"] } },
  define: { __DG_VERSION__: JSON.stringify(cliPkg.version) },
  build: {
    ssr: `..${entryPath}`,
    target: "node24",
    outDir: "dist/cli",
    emptyOutDir: true,
    license: { fileName: LICENSE_FILE },
    rollupOptions: {
      output: {
        format: "esm",
        entryFileNames: "dg.mjs",
        chunkFileNames: "dg-[name]-[hash].mjs",
        // 入口（と共通の流れ）のほかのモジュールをすべて 1 つの本体の chunk に集める（既定の分け方では依存ごとに chunk が散る）。
        // ただし速い経路のファイルは、本体より先の group に入れて小さな chunk（dg-fast-*.mjs）にする
        codeSplitting: {
          groups: [
            { name: "fast", test: (id: string) => FAST_PATH_FILES.some((f) => id.endsWith(f)) },
            { name: "main", test: (id: string) => !ENTRY_FILES.some((f) => id.endsWith(f)) },
          ],
        },
      },
    },
  },
});
