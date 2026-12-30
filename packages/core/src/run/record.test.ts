// 見直しの回（record.ts の deguboard-local/review-findings/<ticket>.json）を読んで書き直す処理が、同じロックで直列になることを確かめる（t1554）。
// 競合は回数を重ねても示せないので、割り込む場所を決める：先の処理を「読んだ後、書く前」で止め、後の処理がロックに着くか終わるかを待ってから
// 先の処理を進める。時刻には頼らない。回の中身の判定（どの保留をまとめるか）は hook.test.ts・orphan-review.test.ts・run.test.ts が見る
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withLock } from "../git/lock.js";
import type { RunId, RunReview } from "../model/run.js";
import {
  adoptPendingRounds,
  linkHeldRounds,
  putReviewRound,
  readReviewRounds,
  type ReviewRound,
} from "./record.js";

/** テストが差し込む割り込み。beforeWrite は回のファイルを書く直前、onLock はロックを取りに行く直前に呼ばれる */
const seam = vi.hoisted(() => ({
  beforeWrite: undefined as ((file: string) => Promise<void>) | undefined,
  afterWrite: undefined as ((file: string) => void) | undefined,
  onLock: undefined as ((name: string) => void) | undefined,
}));

vi.mock("../storage/atomic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage/atomic.js")>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string) => {
      await seam.beforeWrite?.(file);
      await actual.writeFileAtomic(file, content);
      seam.afterWrite?.(file);
    },
  };
});

vi.mock("../git/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../git/lock.js")>();
  return {
    ...actual,
    withLock: ((localDir, name, fn, options) => {
      seam.onLock?.(name);
      return actual.withLock(localDir, name, fn, options);
    }) as typeof actual.withLock,
  };
});

const dirs: string[] = [];
afterEach(async () => {
  seam.beforeWrite = undefined;
  seam.afterWrite = undefined;
  seam.onLock = undefined;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeRepo() {
  const localDir = await mkdtemp(path.join(os.tmpdir(), "dg-review-rounds-"));
  dirs.push(localDir);
  await mkdir(path.join(localDir, "locks"));
  return { localDir };
}

const review: RunReview = { heavy: 0, light: 1, passed: true };
const T1 = "2026-11-09T01:00:00Z";
const T2 = "2026-11-09T02:00:00Z";
const RUN = "20261109T010000Z-aaaaaa" as RunId;
const OTHER = "20261109T000000Z-bbbbbb" as RunId;
const held = (at: string): ReviewRound => ({ run: null, at, review });

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Repo = { localDir: string };

const owned: ReviewRound = { run: OTHER, at: T1, review };
const replaced: ReviewRound = { run: OTHER, at: T1, review: { ...review, light: 2 } };

/**
 * 回を読んで書き直す処理と、[OTHER の回, T1 の保留の回] を書き直した後の回。どれも同じロックで囲む
 */
const rewrites: [string, (repo: Repo) => Promise<unknown>, ReviewRound[]][] = [
  [
    "adoptPendingRounds（フックが保留の回を Run にまとめる）",
    (repo) => adoptPendingRounds(repo, "t1", RUN, T1),
    [owned, { ...held(T1), run: RUN }],
  ],
  [
    "linkHeldRounds（コミットの後に保留の回を書いた記録に結び付ける）",
    (repo) => linkHeldRounds(repo, "t1", undefined, [{ id: RUN, started_at: T1 }]),
    [owned, { ...held(T1), run: RUN }],
  ],
  [
    "putReviewRound（run review-result が同じ Run の回を置き換える）",
    (repo) => putReviewRound(repo, "t1", replaced),
    [replaced, held(T1)],
  ],
];

describe("見直しの回を読んで書き直す処理のロック", () => {
  it.each(rewrites)(
    "%s が読んだ後、書く前に別の処理が新しい回を足しても、両方が残る",
    async (_name, rewrite, rewritten) => {
      const repo = await makeRepo();
      await putReviewRound(repo, "t1", owned);
      await putReviewRound(repo, "t1", held(T1));

      // 先の処理を、読んだ後の最初の書き込みの直前で止める
      const reachedWrite = deferred();
      const release = deferred();
      const writes: string[] = [];
      let first = true;
      seam.beforeWrite = async () => {
        writes.push("start");
        if (!first) return;
        first = false;
        reachedWrite.resolve();
        await release.promise;
      };
      seam.afterWrite = () => writes.push("end");
      const rewriting = rewrite(repo);
      await reachedWrite.promise;
      // 止まっている間、先の処理は回のロックを持っている
      expect(await exists(path.join(repo.localDir, "locks", "review-rounds"))).toBe(true);

      // 後の処理（新しい保留の回を足す）を始め、回のロックを取りに行くか、ロックなしに終わるかを待つ。
      // ロックで囲まれていなければ、ここで後の処理が書き終わり、先の処理が古い内容で上書きして足した回が消える
      const contended = deferred();
      seam.onLock = (name) => {
        if (name === "review-rounds") contended.resolve();
      };
      const adding = putReviewRound(repo, "t1", held(T2));
      await Promise.race([contended.promise, adding]);
      release.resolve();
      await Promise.all([rewriting, adding]);

      // 後の処理の書き込みは、先の処理が書き終わってから始まる
      expect(writes).toEqual(["start", "end", "start", "end"]);
      // 先の処理の書き直しも、足した回も残る
      expect((await readReviewRounds(repo, "t1"))!.rounds).toEqual([...rewritten, held(T2)]);
    },
  );

  it("書き込みのロックを持つ間も、回を書き直す処理は待たずに終わる（回のロックは末端で、書き込みのロックを取らない）", async () => {
    const repo = await makeRepo();
    const taken: string[] = [];
    seam.onLock = (name) => taken.push(name);
    // 自分のプロセスが持つロックも、取りに行けば待つ。書き込みのロックを取る処理が混じれば、待ち時間の上限で失敗する
    await withLock(repo.localDir, "write", async () => {
      await putReviewRound(repo, "t1", held(T1));
      await adoptPendingRounds(repo, "t1", OTHER, T1);
      await putReviewRound(repo, "t1", held(T2));
      await linkHeldRounds(repo, "t1", undefined, [{ id: RUN, started_at: T2 }]);
    });
    expect((await readReviewRounds(repo, "t1"))!.rounds.map((r) => r.run)).toEqual([OTHER, RUN]);
    // 書き込みのロックの後に取ったのは回のロックだけ
    expect(taken).toEqual(["write", ...Array<string>(4).fill("review-rounds")]);
  });
});
