// scripts/check-doc-commands.mjs（mise run lint:docs の後半）が、今のコマンドの木と文書を照らし、ない名前で落ちることを確かめる（t1618）。
// 取り出し方と照らし方の組み合わせは doc-commands.test.ts が見るので、ここは経路の代表だけにする。
// 文書は git の追跡と無視の規則で選ぶので、一時ディレクトリは git init する。検査を呼ぶタスクは check-tasks.test.ts が見る

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RETIRED_MARK } from "../../scripts/lib/doc-commands.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts/check-doc-commands.mjs");

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "check-doc-commands-"));
  await execFileAsync("git", ["init", "-q"], { cwd: dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(rel: string, text: string) {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), text);
}

/** 一時ディレクトリの文書を、このリポジトリのコマンドと照らす */
function run(): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", SCRIPT, dir],
      (error, stdout, stderr) => {
        done({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

describe("check-doc-commands.mjs", () => {
  it("core のコマンド・CLI だけのコマンド・エイリアス・共通のオプションの例は通り、見た数を出す", async () => {
    await write(
      "README.md",
      "`dg --json --actor agent ticket show t12`・`dg hooks install --dry-run`・`dg sprint list`・`dg sync --help`\n",
    );
    await write("docs/usage.md", `\`dg zz-gone\` は今はない ${RETIRED_MARK}\n`);
    const result = await run();
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("文書 2 件の dg の例 4 件");
  });

  it("どの種類の文書でも、ない名前の場所を出して落ち、印の書き方を案内する", async () => {
    const files = [
      "README.md",
      "README.ja.md",
      "CLAUDE.md",
      "docs/usage.md",
      "docs/guide-notes/plan.md",
      "packages/core/src/guide/guide-work.md",
    ];
    for (const file of files) await write(file, "\n`mise run dg -- ticket show t12 --zz-gone`\n");
    await write("docs/adr/a.md", "```sh\ndg ticket zz-gone\n```\n");
    const { code, stderr } = await run();
    expect(code).toBe(1);
    for (const file of files) {
      expect(stderr).toContain(`- ${file}:2: dg ticket show に --zz-gone がない\n`);
    }
    expect(stderr).toContain("- docs/adr/a.md:2: dg ticket に zz-gone がない\n");
    expect(stderr).toContain(RETIRED_MARK);
  });

  it("やめた入力として受けるだけで、ヘルプに出さないオプションの例でも落ちる", async () => {
    await write("README.md", "`dg epic create login --label x`\n");
    const { code, stderr } = await run();
    expect(code).toBe(1);
    expect(stderr).toContain("README.md:1: dg epic create に --label がない");
  });
});
