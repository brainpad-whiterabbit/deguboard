// 保留の見直しの結果とやり直しの理由（record.ts の deguboard-local/reviews/・retry-reasons/）を、Run に書き終えるまで消さないことと、
// やり直しても二重に書かないことを確かめる（t1593）。失敗は場所を決めて差し込む：ロックを取りに行く直前と、保留のファイルを消す直前。
// フックを通した流れ（次のフックとセッションの終わりが書き終えること）は hook.test.ts が見る
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "../errors.js";
import type { RunReview } from "../model/run.js";
import {
  bindPendingRetryReasons,
  dropPendingReview,
  peekRunningRuns,
  putPendingRetryReasons,
  putPendingReview,
  readPendingReview,
  startRun,
} from "./record.js";

/** テストが差し込む割り込み。onLock はロックを取りに行く直前、failUnlink はファイルを消す直前に呼ばれる */
const seam = vi.hoisted(() => ({
  onLock: undefined as ((name: string) => Promise<void> | void) | undefined,
  failUnlink: undefined as ((file: string) => boolean) | undefined,
}));

vi.mock("../git/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../git/lock.js")>();
  return {
    ...actual,
    withLock: (async (localDir, name, fn, options) => {
      await seam.onLock?.(name);
      return actual.withLock(localDir, name, fn, options);
    }) as typeof actual.withLock,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: (async (file) => {
      if (typeof file === "string" && seam.failUnlink?.(file))
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return actual.unlink(file);
    }) as typeof actual.unlink,
  };
});

const dirs: string[] = [];
afterEach(async () => {
  seam.onLock = undefined;
  seam.failUnlink = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const T0 = "2026-12-31T00:00:00Z";
const T1 = "2026-12-31T01:00:00Z";
const T2 = "2026-12-31T02:00:00Z";

/** 一時ディレクトリの置き場所と、T1 に始めた t1 の手直しの Run */
async function makeRepo() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dg-pending-"));
  dirs.push(root);
  const repo = { localDir: path.join(root, "local"), dataDir: path.join(root, "data") };
  const run = await startRun(repo, {
    ticket: "t1",
    step: "fix",
    agent: "claude-code",
    now: new Date(T1),
  });
  return { repo, run };
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

const lockTimeout = () => new OperationError("GIT_ERROR", "Another dg is writing (test)");

describe("保留のやり直しの理由を Run に結び付ける（bindPendingRetryReasons）", () => {
  const pendingFile = (repo: { localDir: string }) =>
    path.join(repo.localDir, "retry-reasons", "t1.json");
  const reasonsOf = async (repo: { localDir: string; dataDir: string }) => {
    const [run] = await peekRunningRuns(repo);
    return { retries: run!.retries, retry_reasons: run!.retry_reasons };
  };

  it("Run の開始より後に置いた理由を Run に書き足して保留を消し、前に置いた理由は使わずに消す", async () => {
    const { repo, run } = await makeRepo();
    await putPendingRetryReasons(repo, "t1", ["前の回"], T0);
    await putPendingRetryReasons(repo, "t1", ["型の誤り", "名前"], T2);
    const bound = await bindPendingRetryReasons(repo, run.id, "t1", run.started_at);
    expect(bound).toMatchObject({ added: 2, run: { retry_reasons: ["型の誤り", "名前"] } });
    expect(await reasonsOf(repo)).toEqual({ retries: 2, retry_reasons: ["型の誤り", "名前"] });
    expect(await exists(pendingFile(repo))).toBe(false);

    // 前の回の理由だけなら、Run のロックを取らずに消して終わる
    await putPendingRetryReasons(repo, "t1", ["前の回"], T0);
    const taken: string[] = [];
    seam.onLock = (name) => void taken.push(name);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toBeUndefined();
    expect(taken).toEqual(["retry-reasons"]);
    expect(await exists(pendingFile(repo))).toBe(false);
  });

  it.each(["runs", "retry-reasons"])(
    "Run に書く前に %s のロックを取れなければ、保留を残して失敗し、やり直しが 1 回だけ書く",
    async (lock) => {
      const { repo, run } = await makeRepo();
      await putPendingRetryReasons(repo, "t1", ["型の誤り"], T2);
      // 保留があるかを読む最初の保留のロックは通し、Run に書く段のロックを失敗させる
      let peeked = false;
      seam.onLock = (name) => {
        if (peeked && name === lock) throw lockTimeout();
        if (name === "retry-reasons") peeked = true;
      };
      await expect(
        bindPendingRetryReasons(repo, run.id, "t1", run.started_at),
      ).rejects.toMatchObject({ code: "GIT_ERROR" });
      expect(await reasonsOf(repo)).toEqual({ retries: 0, retry_reasons: [] });
      expect(await exists(pendingFile(repo))).toBe(true);

      seam.onLock = undefined;
      expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
        added: 1,
      });
      expect(await reasonsOf(repo)).toEqual({ retries: 1, retry_reasons: ["型の誤り"] });
      expect(await exists(pendingFile(repo))).toBe(false);
    },
  );

  it("Run に書いた後に保留を消せなくても、やり直しは同じ理由を書き足さず、後から足された理由だけを書く", async () => {
    const { repo, run } = await makeRepo();
    await putPendingRetryReasons(repo, "t1", ["型の誤り", "名前"], T2);
    seam.failUnlink = (file) => file === pendingFile(repo);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 2,
    });
    expect(await exists(pendingFile(repo))).toBe(true);

    // 消せないまま、もう一度結び付ける
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 0,
    });
    expect(await reasonsOf(repo)).toEqual({ retries: 2, retry_reasons: ["型の誤り", "名前"] });

    // 残った保留に新しい理由が足されたら、その理由だけを書く
    await putPendingRetryReasons(repo, "t1", ["文書のずれ"], T2);
    seam.failUnlink = undefined;
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 1,
    });
    expect(await reasonsOf(repo)).toEqual({
      retries: 3,
      retry_reasons: ["型の誤り", "名前", "文書のずれ"],
    });
    expect(await exists(pendingFile(repo))).toBe(false);
  });

  it("並んだ 2 つの結び付けがどちらも同じ保留を読んだ後でも、Run に書くのは片方だけ", async () => {
    const { repo, run } = await makeRepo();
    await putPendingRetryReasons(repo, "t1", ["型の誤り"], T2);
    // 両方が保留を読み終えて Run のロックに着くまで、どちらも進めない
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => {
      release = r;
    });
    seam.onLock = async (name) => {
      if (name !== "runs") return;
      if (++arrived === 2) release();
      await both;
    };
    const bound = await Promise.all([
      bindPendingRetryReasons(repo, run.id, "t1", run.started_at),
      bindPendingRetryReasons(repo, run.id, "t1", run.started_at),
    ]);
    expect(arrived).toBe(2);
    expect(bound.map((b) => b?.added).sort()).toEqual([0, 1]);
    expect(await reasonsOf(repo)).toEqual({ retries: 1, retry_reasons: ["型の誤り"] });
    expect(await exists(pendingFile(repo))).toBe(false);
  });
});

describe("保留の見直しの結果を読んでから消す（readPendingReview・dropPendingReview）", () => {
  const review: RunReview = { heavy: 0, light: 1, passed: true };
  const pendingFile = (repo: { localDir: string }) =>
    path.join(repo.localDir, "reviews", "t1.json");

  it("読むだけでは消さず、読んだ結果を渡して消す。読んだ後に置き換わった結果は消さない", async () => {
    const { repo } = await makeRepo();
    await putPendingReview(repo, "t1", { review, at: T2 });
    const read = await readPendingReview(repo, "t1", T1);
    expect(read).toEqual({ review, at: T2 });
    expect(await exists(pendingFile(repo))).toBe(true);

    // 読んだ後に見直し役が結果を書き直した。Run に書いていない新しい結果は残す
    const rewritten = { review: { ...review, light: 2 }, at: T2 };
    await putPendingReview(repo, "t1", rewritten);
    await dropPendingReview(repo, "t1", read!);
    expect(await readPendingReview(repo, "t1", T1)).toEqual(rewritten);

    await dropPendingReview(repo, "t1", rewritten);
    expect(await exists(pendingFile(repo))).toBe(false);
  });

  it("Run の開始より前に置いた前の回の結果は、使わずに消す", async () => {
    const { repo } = await makeRepo();
    await putPendingReview(repo, "t1", { review, at: T0 });
    expect(await readPendingReview(repo, "t1", T1)).toBeUndefined();
    expect(await exists(pendingFile(repo))).toBe(false);
  });
});
