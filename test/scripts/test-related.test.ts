// scripts/test-related.mjs（mise run test:related の本体）が、比べる相手との分岐点を取れないときに 1 行を出して
// 非 0 で終わること（t1132）と、観点のデータで選んだテストを vitest に渡すこと（t1607）を確かめる。スクリプトはそれ自身の
// 場所からリポジトリのルートを決めるので、本物のリポジトリに触れないよう、origin も dg もない一時のリポジトリに
// スクリプトと選び方のファイルを写して動かす。vitest は、受け取った引数を出すだけの偽物を置く。比べる相手の決め方は
// related-tests.test.ts が resolveBaseRef で確かめる。回す・知らせる・何もしないの
// 組み合わせは test/scripts/related-tests.test.ts が planRelatedRun と planRelatedRunWithFrames で確かめる
import { execFile, execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NO_DG =
  "test:related: cannot read git.remote and git.base_branch from dg config show (run mise run build); comparing with origin/main";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "test-related-"));
  await mkdir(join(dir, "scripts", "lib"), { recursive: true });
  for (const file of [
    "scripts/test-related.mjs",
    "scripts/changed-files.mjs",
    "scripts/lib/related-tests.mjs",
    "scripts/lib/viewpoints.mjs",
  ]) {
    await copyFile(join(ROOT, file), join(dir, file));
  }
  await mkdir(join(dir, "node_modules"));
  await symlink(join(ROOT, "node_modules/yaml"), join(dir, "node_modules/yaml"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    execFile(
      process.execPath,
      [join(dir, "scripts/test-related.mjs"), ...args],
      { cwd: dir },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        done({ code, stdout, stderr });
      },
    );
  });
}

describe("mise run test:related の本体（test-related.mjs）", () => {
  it("dg がなければ origin/main と比べることを知らせ、分岐点が取れなければ 1 行を出して非 0 で終わる", async () => {
    expect(await run()).toEqual({
      code: 1,
      stdout: "",
      stderr: [
        NO_DG,
        "test:related: cannot find the merge base with origin/main (fetch the remote, or check git.remote and git.base_branch with dg config show)",
        "",
      ].join("\n"),
    });
  });

  describe("変えたテスト a と同じフレームに b、観点 B1 のフレームに c があるとき", () => {
    beforeEach(async () => {
      await writeFile(join(dir, ".gitignore"), "node_modules\n");
      await mkdir(join(dir, "test"));
      await writeFile(
        join(dir, "test/viewpoints.yaml"),
        [
          "viewpoints: { A1: {}, B1: {} }",
          "frames:",
          "  one: { viewpoints: [A1], tests: [test/a.test.ts, test/b.test.ts] }",
          "  two: { viewpoints: [B1], tests: [test/c.test.ts] }",
          "",
        ].join("\n"),
      );
      for (const name of ["b", "c", "d"]) await writeFile(join(dir, `test/${name}.test.ts`), "");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
      git("add", "-A");
      git("config", "user.name", "t");
      git("config", "user.email", "t@example.com");
      git("config", "commit.gpgsign", "false");
      git("commit", "-qm", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      await writeFile(join(dir, "test/a.test.ts"), "");
      await mkdir(join(dir, "node_modules/vitest"));
      await writeFile(
        join(dir, "node_modules/vitest/vitest.mjs"),
        "console.log(JSON.stringify(process.argv.slice(2)));\n",
      );
    });

    it("同じフレームのテストと、渡した観点のテストを足し、残りの引数と一緒に vitest に渡す", async () => {
      const result = await run("--viewpoint", "B1", "--bail=1");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([
        "run",
        "test/a.test.ts",
        "test/b.test.ts",
        "test/c.test.ts",
        "--bail=1",
      ]);
      expect(result.stderr.split("\n")).toEqual([
        NO_DG,
        "test:related: selected from the changed files: test/a.test.ts",
        "test:related: added from frame one (holds test/a.test.ts): test/b.test.ts",
        "test:related: added from frame two (uses viewpoint B1): test/c.test.ts",
        "",
      ]);
    });

    it("ない観点の ID・値のない --viewpoint・読めないデータは、vitest を起動せずに非 0 で終わる", async () => {
      const unknown = await run("--viewpoint", "Z9");
      expect(unknown).toMatchObject({ code: 1, stdout: "" });
      expect(unknown.stderr).toContain("test:related: no viewpoint Z9 in test/viewpoints.yaml");

      const missing = await run("--viewpoint");
      expect(missing).toMatchObject({ code: 1, stdout: "" });
      expect(missing.stderr).toContain("test:related: --viewpoint needs viewpoint IDs");

      await writeFile(join(dir, "test/viewpoints.yaml"), "frames: [\n");
      const broken = await run();
      expect(broken).toMatchObject({ code: 1, stdout: "" });
      expect(broken.stderr).toContain("test:related: cannot read test/viewpoints.yaml");
    });
  });
});
