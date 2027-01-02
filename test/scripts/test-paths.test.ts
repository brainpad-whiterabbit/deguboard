// scripts/test-paths.mjs（mise run test の本体）が、パスがなければテストを回さずに使うタスクを示して失敗し、パスがあれば
// 引数をそのまま vitest に渡すことを確かめる（t1669）。スクリプトはそれ自身の場所からルートを決めるので、一時ディレクトリに
// 写し、vitest は受け取った引数を出して決めたコードで終わる偽物を置く
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "test-paths-"));
  await mkdir(join(dir, "scripts"));
  await copyFile(join(ROOT, "scripts/test-paths.mjs"), join(dir, "scripts/test-paths.mjs"));
  await mkdir(join(dir, "node_modules/vitest"), { recursive: true });
  await writeFile(
    join(dir, "node_modules/vitest/vitest.mjs"),
    "console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exit(3);\n",
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(...args: string[]) {
  return spawnSync(process.execPath, [join(dir, "scripts/test-paths.mjs"), ...args], {
    cwd: dir,
    encoding: "utf8",
  });
}

describe("mise run test の本体（test-paths.mjs）", () => {
  it.each([
    { name: "引数がない", args: [] },
    { name: "空の引数", args: [""] },
    { name: "-u だけ", args: ["-u"] },
    { name: "パスが -u の値になる順", args: ["-u", "test/a.test.ts"] },
  ])("$name なら、vitest を起動せずに失敗し、使うタスクを示す", ({ args }) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    for (const command of [
      "mise run test:related",
      "mise run test -- <path>",
      "mise run test:all",
    ]) {
      expect(result.stderr).toContain(command);
    }
  });

  it("パスが先にあれば、引数をそのまま vitest に渡し、その終了コードで終わる", () => {
    const result = run("test/a.test.ts", "packages/core/src/model/", "-u");
    expect(JSON.parse(result.stdout)).toEqual([
      "run",
      "test/a.test.ts",
      "packages/core/src/model/",
      "-u",
    ]);
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
  });
});
