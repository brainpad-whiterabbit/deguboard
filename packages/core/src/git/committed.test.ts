// コミットし終えたかを決める事実の読み（t1583）：HEAD に入ったファイルと、書き込みのロック
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { committedFiles, writeInProgress } from "./committed.js";
import { withLock } from "./lock.js";
import { runGit } from "./run.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeRepo() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "dg-committed-"));
  const localDir = await mkdtemp(path.join(os.tmpdir(), "dg-committed-local-"));
  dirs.push(dataDir, localDir);
  await mkdir(path.join(localDir, "locks"));
  await runGit(dataDir, ["init", "-q"]);
  await runGit(dataDir, ["config", "user.name", "test"]);
  await runGit(dataDir, ["config", "user.email", "test@example.com"]);
  await mkdir(path.join(dataDir, "runs"));
  return { dataDir, localDir };
}

describe("committedFiles", () => {
  it("HEAD に入ったファイルだけを返す。追跡していない・add しただけ・ないファイルは返さない", async () => {
    const repo = await makeRepo();
    const write = (name: string) => writeFile(path.join(repo.dataDir, "runs", name), "{}\n");
    await write("a.json");
    await runGit(repo.dataDir, ["add", "-A"]);
    await runGit(repo.dataDir, ["commit", "-q", "-m", "a"]);
    await write("staged.json");
    await runGit(repo.dataDir, ["add", "-A"]);
    await write("untracked.json");
    expect(
      await committedFiles(repo, [
        "runs/a.json",
        "runs/staged.json",
        "runs/untracked.json",
        "runs/none.json",
      ]),
    ).toEqual(new Set(["runs/a.json"]));
    // コミットを捨てれば（reset）、HEAD にないものに戻る
    await runGit(repo.dataDir, ["commit", "-q", "-m", "staged"]);
    expect(await committedFiles(repo, ["runs/staged.json"])).toEqual(new Set(["runs/staged.json"]));
    await runGit(repo.dataDir, ["reset", "-q", "--hard", "HEAD~1"]);
    expect(await committedFiles(repo, ["runs/staged.json"])).toEqual(new Set());
  });

  it("読めないとき（コミットのないリポジトリ・git のリポジトリでない・ディレクトリがない）は空を返す。聞くファイルがなければ git を呼ばない", async () => {
    const repo = await makeRepo();
    await writeFile(path.join(repo.dataDir, "runs", "a.json"), "{}\n");
    expect(await committedFiles(repo, ["runs/a.json"])).toEqual(new Set());
    const plain = await mkdtemp(path.join(os.tmpdir(), "dg-committed-plain-"));
    dirs.push(plain);
    expect(
      await committedFiles({ dataDir: plain, localDir: repo.localDir }, ["runs/a.json"]),
    ).toEqual(new Set());
    const missing = path.join(plain, "missing");
    expect(
      await committedFiles({ dataDir: missing, localDir: repo.localDir }, ["runs/a.json"]),
    ).toEqual(new Set());
    expect(await committedFiles({ dataDir: missing, localDir: repo.localDir }, [])).toEqual(
      new Set(),
    );
  });
});

describe("writeInProgress", () => {
  it("書き込みのロックを生きた持ち主が持つ間だけ true", async () => {
    const repo = await makeRepo();
    expect(await writeInProgress(repo)).toBe(false);
    await withLock(repo.localDir, "write", async () => {
      expect(await writeInProgress(repo)).toBe(true);
    });
    expect(await writeInProgress(repo)).toBe(false);
    // ほかの名前のロック（Run のロック）は書き込みの途中とみなさない
    await withLock(repo.localDir, "runs", async () => {
      expect(await writeInProgress(repo)).toBe(false);
    });
  });
});
