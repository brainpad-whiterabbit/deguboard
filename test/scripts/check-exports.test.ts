// scripts/check-exports.mjs（mise run check:exports）が、ほかのファイルの使わない関数と定数の export を足すと落ちることを確かめる（t1527）。
// 判定の組み合わせは unused-exports.test.ts が見るので、ここは git から読んで結果を写す経路の代表だけにする。
// 調べるファイルは git の追跡と無視の規則で決まるので、一時ディレクトリは git init する。
// check と check:pre-review から呼ぶことも見て、タスクを書き換えて黙って検査が外れるのを防ぐ

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts/check-exports.mjs");
const EXCEPTIONS = "scripts/check-exports-exceptions.json";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "check-exports-"));
  await execFileAsync("git", ["init", "-q"], { cwd: dir });
  // ほかのファイルが使う export だけのリポジトリ
  await write("packages/core/src/a.ts", "export function used() {}\n");
  await write("packages/cli/src/main.ts", 'import { used } from "@x/core";\nused();\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(rel: string, text: string) {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), text);
}

/** 一時ディレクトリを根として検査を動かす */
function run(): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [SCRIPT, dir], (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

describe("check-exports.mjs", () => {
  it("どの export もほかのファイルが使っていれば通り、調べた数を出す", async () => {
    const result = await run();
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("export 1 件");
  });

  it("ほかのファイルが使わない関数と定数の export を足すと、場所と直し方を出して落ちる", async () => {
    await write(
      "packages/core/src/a.ts",
      "export function used() {}\nexport function helper() {}\nexport const LIMIT = 3;\nhelper();\n",
    );
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("check:exports の指摘");
    expect(result.stderr).toContain(
      "packages/core/src/a.ts:2: helper の export をほかのファイルが使っていない（ファイルの中では使っているので export を外す）",
    );
    expect(result.stderr).toContain(
      "packages/core/src/a.ts:3: LIMIT の export をほかのファイルが使っていない（ファイルの中でも使っていないので消す）",
    );
  });

  it("無視されたファイル（ビルドの成果物）は読まない", async () => {
    await write(".gitignore", "dist/\n");
    await write("packages/core/dist/a.ts", "export function built() {}\n");
    await write("packages/core/src/b.ts", "export function onlyInDist() {}\n");
    await write("packages/cli/dist/main.js", "onlyInDist();\n");
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("onlyInDist の export");
    expect(result.stderr).not.toContain("built");
  });

  it("例外に理由つきで書いた export は通り、要らなくなった例外と理由のない例外では落ちる", async () => {
    await write("packages/vscode/src/extension.ts", "export function fixtureEntry() {}\n");
    const exception = { file: "packages/vscode/src/extension.ts", name: "fixtureEntry" };
    await write(EXCEPTIONS, JSON.stringify([{ ...exception, reason: "VS Code が名前で呼ぶ" }]));
    expect(await run()).toMatchObject({ code: 0 });

    await write(EXCEPTIONS, JSON.stringify([{ ...exception, reason: " " }]));
    const noReason = await run();
    expect(noReason.code).toBe(1);
    expect(noReason.stderr).toContain("fixtureEntry の例外に理由（reason）がない");

    await write("packages/vscode/src/extension.ts", "function fixtureEntry() {}\n");
    await write(EXCEPTIONS, JSON.stringify([{ ...exception, reason: "VS Code が名前で呼ぶ" }]));
    const stale = await run();
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain(
      "packages/vscode/src/extension.ts の fixtureEntry の例外が要らなくなっている",
    );
  });
});

describe("検査を呼ぶところ", () => {
  it("mise run check と check:pre-review が check:exports を回す", async () => {
    const mise = await readFile(join(ROOT, "mise.toml"), "utf8");
    const runOf = (task: string) =>
      new RegExp(`^\\[tasks\\.${task}\\]\\n(?:.*\\n)*?run = \\[([^\\]]*)\\]`, "m").exec(mise)?.[1];
    expect(runOf("check")).toContain('"pnpm run check:exports"');
    expect(runOf('"check:pre-review"')).toContain('"pnpm run check:exports"');
    const scripts = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).scripts;
    expect(scripts["check:exports"]).toBe("node scripts/check-exports.mjs");
  });
});
