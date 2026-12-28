// .oxlintrc.json のパッケージの import の制限が効いていることを確かめる（ADR-033）。
// 制限は設定の書き方しだいで黙って効かなくなる（t176：patterns のどれかの否定に当たると、ほかの patterns でも制限しなかった）ので、
// 本物の設定を一時ディレクトリに写し、各パッケージの本体とテストの位置に置いた見本に oxlint をかけて結果を見る

import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OXLINT = join(ROOT, "node_modules/oxlint/bin/oxlint");

const importOf = (spec: string): string => `import { x } from "${spec}";\nexport const y = x;\n`;

/** server・vscode・cli・web の依存の見本：[置く位置, import 先, 落ちるか] */
const DEPENDENCIES: [path: string, spec: string, restricted: boolean][] = [
  ["packages/server/src/dep-core.ts", "@deguboard/core", false],
  ["packages/server/src/dep-cli.ts", "@deguboard/cli", true],
  ["packages/server/src/dep-vscode.ts", "deguboard-vscode", true],
  ["packages/server/src/dep-cli.test.ts", "@deguboard/cli", true],
  ["packages/vscode/src/dep-core.ts", "@deguboard/core", false],
  ["packages/vscode/src/dep-server.ts", "@deguboard/server", true],
  ["packages/vscode/src/dep-server.test.ts", "@deguboard/server", true],
  ["packages/cli/src/dep-core.ts", "@deguboard/core/fast-hook", false],
  ["packages/cli/src/dep-server.ts", "@deguboard/server", false],
  ["packages/cli/src/dep-web.ts", "@deguboard/web", true],
  ["packages/cli/src/dep-vscode.ts", "deguboard-vscode", true],
  ["packages/cli/src/dep-web.test.ts", "@deguboard/web", true],
  // ほかのパッケージへの相対パス。依存してよいパッケージでも、本体からは落ちる
  ["packages/server/src/rel-core.ts", "../../core/src/index.js", true],
  ["packages/server/src/rel-cli.ts", "../../cli/src/main.js", true],
  ["packages/server/src/rel-packages-cli.ts", "../../../packages/cli/src/main.js", true],
  ["packages/vscode/src/rel-cli.ts", "../../cli/src/main.js", true],
  ["packages/cli/src/rel-server.ts", "../../server/src/index.js", true],
  ["packages/web/src/rel-cli.ts", "../../cli/src/main.js", true],
  ["packages/web/src/pages/rel-core.tsx", "../../../core/src/index.js", true],
  // 自分のパッケージの中の相対パスと、テストからの相対パスは通る
  ["packages/vscode/src/rel-own.ts", "./server.js", false],
  ["packages/server/src/rel-core.test.ts", "../../core/test/helpers/git-fixture.js", false],
  ["packages/vscode/src/rel-core.test.ts", "../../core/test/helpers/git-fixture.js", false],
  ["packages/cli/src/rel-core.test.ts", "../../core/test/helpers/git-fixture.js", false],
  ["packages/web/src/rel-core.test.tsx", "../../core/test/helpers/workflow.js", false],
];

/** 見本のファイル。path は設定の overrides の files と照らす、リポジトリの根からの位置 */
const SAMPLES: Record<string, string> = {
  ...Object.fromEntries(DEPENDENCIES.map(([path, spec]) => [path, importOf(spec)])),
  "packages/web/src/fast-hook-value-import.ts": importOf("@deguboard/core/fast-hook"),
  "packages/web/src/value-import.ts":
    'import { progressOf } from "@deguboard/core";\nexport const f = progressOf;\n',
  "packages/web/src/type-import.ts":
    'import type { Ticket } from "@deguboard/core";\nexport type T = Ticket;\n',
  "packages/web/src/server-import.ts":
    'import type { Server } from "@deguboard/server";\nexport type S = Server;\n',
  "packages/web/src/value-import.test.ts":
    'import { progressOf } from "@deguboard/core";\nexport const f = progressOf;\n',
  "packages/web/src/server-import.test.ts":
    'import type { Server } from "@deguboard/server";\nexport type S = Server;\n',
  "packages/web/src/value-import.test.tsx":
    'import { progressOf } from "@deguboard/core";\nexport const f = progressOf;\n',
  "packages/core/src/node-http-import.ts":
    'import { createServer } from "node:http";\nexport const s = createServer;\n',
  "packages/core/src/commands/bare-http-import.ts":
    'import { createServer } from "http";\nexport const s = createServer;\n',
  "packages/core/src/node-path-import.ts":
    'import { join } from "node:path";\nexport const j = join;\n',
};

interface Diagnostic {
  code: string;
  filename: string;
}

let dir: string;
/** oxlint が対象にしたファイルの数 */
let linted = 0;
/** ファイルごとの no-restricted-imports の指摘の数 */
const restricted = new Map<string, number>();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dg-oxlint-"));
  await copyFile(join(ROOT, ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
  for (const [path, content] of Object.entries(SAMPLES)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  // 指摘があると oxlint は 1 で終わるので、失敗しても標準出力の JSON を読む。JSON がなければ標準エラーを添えて投げる
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [OXLINT, "-c", ".oxlintrc.json", "-f", "json", "packages"],
    { cwd: dir },
  ).catch((e: { stdout?: string; stderr?: string }) => ({
    stdout: e.stdout ?? "",
    stderr: e.stderr ?? "",
  }));
  let result: { diagnostics: Diagnostic[]; number_of_files: number };
  try {
    result = JSON.parse(stdout) as typeof result;
  } catch {
    throw new Error(`oxlint の出力を JSON として読めない\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
  const { diagnostics } = result;
  linted = result.number_of_files;
  for (const d of diagnostics) {
    if (d.code !== "eslint(no-restricted-imports)") continue;
    const file = d.filename.replaceAll("\\", "/");
    restricted.set(file, (restricted.get(file) ?? 0) + 1);
  }
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("web の import の制限（.oxlintrc.json）", () => {
  it("見本がすべて oxlint の対象になる（外れると「通る」の確かめが空振りする）", () => {
    expect(linted).toBe(Object.keys(SAMPLES).length);
  });

  it("web の本体で core から値を import すると落ちる", () => {
    expect(restricted.get("packages/web/src/value-import.ts")).toBe(1);
  });

  it("web の本体で core の下の入口（fast-hook）から値を import すると落ちる", () => {
    expect(restricted.get("packages/web/src/fast-hook-value-import.ts")).toBe(1);
  });

  it("web の本体で core から import type するのは通る", () => {
    expect(restricted.get("packages/web/src/type-import.ts")).toBeUndefined();
  });

  it("web の本体で core 以外の @deguboard/* を import すると落ちる", () => {
    expect(restricted.get("packages/web/src/server-import.ts")).toBe(1);
  });

  it("web のテストのファイルでは core から値を import しても通る", () => {
    expect(restricted.get("packages/web/src/value-import.test.ts")).toBeUndefined();
    expect(restricted.get("packages/web/src/value-import.test.tsx")).toBeUndefined();
  });

  it("web のテストのファイルでも core 以外の @deguboard/* を import すると落ちる", () => {
    expect(restricted.get("packages/web/src/server-import.test.ts")).toBe(1);
  });
});

describe("パッケージの依存の向きと相対パスの制限（.oxlintrc.json）", () => {
  it.each(DEPENDENCIES)("%s から %s の import が落ちる：%s", (path, _spec, expected) => {
    expect(restricted.get(path) ?? 0).toBe(expected ? 1 : 0);
  });
});

describe("core の import の制限（.oxlintrc.json）", () => {
  it("core の本体で node:http を import すると落ちる", () => {
    expect(restricted.get("packages/core/src/node-http-import.ts")).toBe(1);
  });

  it("core/commands で素の http を import すると落ちる", () => {
    expect(restricted.get("packages/core/src/commands/bare-http-import.ts")).toBe(1);
  });

  it("core で node:path など HTTP 以外の node モジュールを import しても通る", () => {
    expect(restricted.get("packages/core/src/node-path-import.ts")).toBeUndefined();
  });
});
