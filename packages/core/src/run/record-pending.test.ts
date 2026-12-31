// 保留の見直しの結果とやり直しの理由（record.ts の deguboard-local/reviews/・retry-reasons/）を、Run に書き終えるまで消さないことと、
// やり直しても二重に書かないことを確かめる（t1593）。失敗は場所を決めて差し込む：ロックを取りに行く直前と、保留のファイルを消す直前。
// 理由のどれを書いてどれを残すかの組み合わせは、何も読まない planRetryReasonBinding で確かめる。
// フックを通した流れ（次のフック・セッションの終わり・次の見直しの起動が書き終えること）は hook.test.ts、照合が閉じる流れは sync-reconcile.test.ts が見る
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "../errors.js";
import type { RunReview } from "../model/run.js";
import {
  appendRetryReasons,
  bindPendingRetryReasons,
  dropPendingReview,
  peekRunningRuns,
  planRetryReasonBinding,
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
const T3 = "2026-12-31T03:00:00Z";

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
  /** 保留のファイルの中身 */
  const heldIn = async (repo: { localDir: string }) =>
    JSON.parse(await readFile(pendingFile(repo), "utf8")) as unknown;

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

  it("Run に書いた後に保留を消せず、その Run に別の理由が直接足されても、やり直しは同じ理由を書き足さない", async () => {
    const { repo, run } = await makeRepo();
    await putPendingRetryReasons(repo, "t1", ["型の誤り"], T2);
    seam.failUnlink = (file) => file === pendingFile(repo);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 1,
    });
    // 保留には、書いた先（Run と位置）が残っている
    expect(await heldIn(repo)).toEqual([
      { reason: "型の誤り", at: T2, to: { run: run.id, index: 0 } },
    ]);
    // 再開したサブエージェントの run retry-reason が、開いたままの Run に直接書き足す（保留は見ない）
    await appendRetryReasons(repo, run.id, ["名前"]);

    seam.failUnlink = undefined;
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 0,
    });
    expect(await reasonsOf(repo)).toEqual({ retries: 2, retry_reasons: ["型の誤り", "名前"] });
    expect(await exists(pendingFile(repo))).toBe(false);
  });

  it("書く先を保留に残した後、Run に書く前に止まったやり直しは、その間に別の理由が直接足されていても 1 回だけ書く", async () => {
    const { repo, run } = await makeRepo();
    // 書く先（位置 0）を残したところで止まった形。Run にはまだ書いていない
    await mkdir(path.dirname(pendingFile(repo)), { recursive: true });
    await writeFile(
      pendingFile(repo),
      JSON.stringify([{ reason: "型の誤り", at: T2, to: { run: run.id, index: 0 } }]),
    );
    await appendRetryReasons(repo, run.id, ["名前"]);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at)).toMatchObject({
      added: 1,
    });
    expect(await reasonsOf(repo)).toEqual({ retries: 2, retry_reasons: ["名前", "型の誤り"] });
    expect(await exists(pendingFile(repo))).toBe(false);
  });

  it("閉じる区切り（until）を渡すと、区切りより前に置いた理由だけを書き、区切り以降の次の手直しの理由は保留に残す", async () => {
    const { repo, run } = await makeRepo();
    await putPendingRetryReasons(repo, "t1", ["前の回"], T0);
    await putPendingRetryReasons(repo, "t1", ["型の誤り"], T2);
    await putPendingRetryReasons(repo, "t1", ["次の手直し"], T3);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at, T3)).toMatchObject({
      added: 1,
      run: { retry_reasons: ["型の誤り"] },
    });
    expect(await heldIn(repo)).toEqual([{ reason: "次の手直し", at: T3 }]);

    // 区切りより前の理由がなければ、Run のロックを取らず、次の手直しの理由を残したまま終わる
    const taken: string[] = [];
    seam.onLock = (name) => void taken.push(name);
    expect(await bindPendingRetryReasons(repo, run.id, "t1", run.started_at, T3)).toBeUndefined();
    expect(taken).toEqual(["retry-reasons"]);
    expect(await heldIn(repo)).toEqual([{ reason: "次の手直し", at: T3 }]);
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

describe("保留の理由のどれを書き、どれを残すか（planRetryReasonBinding）", () => {
  const RUN = "r20261231-010000-aaaa";
  const held = (reason: string, at: string, to?: { run: string; index: number }) => ({
    reason,
    at,
    ...(to ? { to } : {}),
  });
  const plan = (
    reasons: Parameters<typeof planRetryReasonBinding>[0],
    over: { until?: string; recorded?: string[] } = {},
  ) => planRetryReasonBinding(reasons, { run: RUN, since: T1, recorded: [], ...over });

  it("Run の開始より前の理由は捨て、開始と同じ秒からの理由を、Run の今の末尾からの位置を書く先にして書く", () => {
    const reasons = [held("前の回", T0), held("A", T1), held("B", T2)];
    expect(plan(reasons, { recorded: ["直接"] })).toEqual({
      inRange: true,
      write: ["A", "B"],
      marked: [held("A", T1, { run: RUN, index: 1 }), held("B", T2, { run: RUN, index: 2 })],
      rest: [],
    });
    expect(plan([held("前の回", T0)])).toEqual({ inRange: false, write: [], marked: [], rest: [] });
  });

  it("区切りと同じ秒か後の理由は次の手直しのものとして、書かずに残す", () => {
    const reasons = [held("A", T2), held("同じ秒", T3), held("後", "2026-12-31T04:00:00Z")];
    expect(plan(reasons, { until: T3 })).toMatchObject({
      inRange: true,
      write: ["A"],
      rest: [reasons[1], reasons[2]],
    });
    expect(plan(reasons.slice(1), { until: T3 })).toMatchObject({ inRange: false, write: [] });
  });

  it("書く先がこの Run で、その位置に同じ理由があるものだけを書いたとみなす。位置が違う・別の Run・書く先が壊れている理由は書く", () => {
    const recorded = ["A", "直接", "C"];
    const written = [held("A", T2, { run: RUN, index: 0 }), held("C", T2, { run: RUN, index: 2 })];
    expect(plan(written, { recorded })).toMatchObject({ inRange: true, write: [], rest: [] });
    // 同じ文が Run にあっても、書く先の位置になければ書いていない（文の一致では推し量らない）
    const unwritten = [
      held("直接", T2),
      held("A", T2, { run: RUN, index: 1 }),
      held("C", T2, { run: "r20261231-000000-bbbb", index: 2 }),
      { ...held("C", T2), to: "壊れた値" as unknown as { run: string; index: number } },
    ];
    expect(plan([...written, ...unwritten], { recorded })).toMatchObject({
      write: ["直接", "A", "C", "C"],
      marked: [
        ...written,
        ...unwritten.map((p, n) => ({ ...p, to: { run: RUN, index: recorded.length + n } })),
      ],
    });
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
