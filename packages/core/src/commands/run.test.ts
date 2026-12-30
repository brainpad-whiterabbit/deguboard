import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import {
  createFixtureFrom,
  git,
  removeRemotes,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { slowLock } from "../../test/helpers/slow-lock.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { NO_PR_ERROR } from "./hook-run-judge.js";
import {
  OPEN_AT_SESSION_END_ERROR,
  REVIEW_UNRECORDED,
  runFinish,
  runList,
  runPruneTranscripts,
  runRecent,
  runRefresh,
  reviewOfFindings,
  runReviewResult,
  runStart,
  UNCLAIMED_ERROR,
  type RunRefreshItem,
  type RunView,
  type TicketRunsView,
} from "./run.js";
import { fixRunFinishedAt, STALE_SESSION_ERROR } from "./run-close-judge.js";
import { configSet } from "./config.js";
import { commit, init, validate } from "./setup.js";
import { sync } from "./sync.js";
import { asHuman, openForInit } from "../../test/helpers/commands-context.js";
import { workflowValidate } from "./workflow.js";
import { metricsShow } from "./metrics.js";
import { iterationAdd, iterationCreate } from "./iteration.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketList, type TicketRow } from "./ticket.js";
import {
  amendRunning,
  finishRun,
  peekRunningRuns,
  readReviewRounds,
  TRANSCRIPT_RETENTION_DAYS,
} from "../run/record.js";
import { readReviewFindings } from "../run/review-list.js";
import { recordBaseline } from "../git/outside.js";
import {
  emptyCauseCounts,
  FINDING_CAUSES,
  OPENED_STEPS,
  RUN_STEPS,
  type ReviewFinding,
  type Run,
} from "../model/run.js";

declare module "vitest" {
  /** vitest.config.ts の provide。HOME を一時ディレクトリにする前の、開発者の本物のホーム */
  export interface ProvidedContext {
    realHome: string;
  }
}

vi.mock("node:fs/promises", async (importOriginal) =>
  (await import("../../test/helpers/slow-lock.js")).withSlowLock(await importOriginal()),
);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  slowLock.enabled = false;
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

/** init してチケット t1・t2 を起票した雛形の準備（テストファイルで 1 度だけ走る） */
async function prepareRepo(f: Layout): Promise<void> {
  const actor = { kind: "agent" as const, user: "eiki" };
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
  await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
}

/**
 * prepareRepo を済ませた雛形から写した文脈（チケット t1・t2 がある）。既定はデータのリモートのない雛形で、Run の記録と集計を
 * 書き込みのたびの取り込みと push なしで確かめる（SY-6）。withRemote は push.mode auto の push（finish の pushed）を確かめるテストだけが使う
 */
async function prepared(withRemote = false): Promise<CommandContext> {
  const f = withRemote
    ? await createFixtureFrom("prepared", prepareRepo)
    : await createFixtureFrom("prepared-local", async (l) => {
        await prepareRepo(l);
        await removeRemotes(l.cloneA);
      });
  cleanups.push(f.cleanup);
  return openContext({ cwd: f.cloneA, actor: { kind: "agent" as const, user: "eiki" } });
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

const start = async (ctx: CommandContext, ticket: string, step = "implement") =>
  (await runCommand(runStart, ctx, { ticket, step, agent: "claude-code" })).data as Run;

/**
 * Run の開始の順を決めるために文脈の今を進めるテストの基準の時刻。Date.now() を呼ぶたびに読むと、進めた秒と時計の秒が
 * 重なって開始の秒（Run の ID）の並びが揺れうるので、テストが決めた固定の時刻から進める（t1135）
 */
const T0 = Date.parse("2026-11-01T00:00:00Z");

describe("run", () => {
  it("start は deguboard-local/runs/ にだけ記録を置き、finish が runs/ に 1 ファイルをコミットする（RN-3）", async () => {
    const ctx = await prepared(true);
    await runCommand(configSet, asHuman(ctx), { key: "commit.mode", value: "each" });
    await runCommand(commit, ctx, {});
    ctx.config = ctx.store.config;
    const before = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    const run = await start(ctx, "t1");
    expect(run).toMatchObject({
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
      model: null,
      finished_at: null,
      result: null,
      retries: 0,
      retry_reasons: [],
      usage: { input: null, output: null, cache_read: null, cache_write: null },
    });
    const localFile = path.join(ctx.repo.localDir, "runs", `${run.id}.json`);
    expect(await exists(localFile)).toBe(true);
    // 実行中は Git に何も書かない
    expect(await exists(path.join(ctx.repo.dataDir, "runs"))).toBe(false);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(before);

    const finished = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(finished.write).toMatchObject({ committed: true, pushed: true });
    expect(finished.data).toMatchObject({ id: run.id, result: "success", error: null });
    expect((finished.data as Run).finished_at).not.toBeNull();
    // 使用量は渡されなければ null のまま（0 で補わない）
    expect((finished.data as Run).usage).toEqual({
      input: null,
      output: null,
      cache_read: null,
      cache_write: null,
    });
    const changed = (
      await git(ctx.repo.dataDir, ["show", "--name-only", "--format=%s", "HEAD"])
    ).stdout.trim();
    expect(changed.split("\n")).toEqual([
      `Record Run ${run.id}: t1 implement success`,
      "",
      `runs/${run.id}.json`,
    ]);
    expect(await readdir(path.join(ctx.repo.dataDir, "runs"))).toEqual([`${run.id}.json`]);
    expect(await exists(localFile)).toBe(false);
    // チケットには書き足さない
    expect(await readFile(path.join(ctx.repo.dataDir, "tickets/t1.md"), "utf8")).not.toContain(
      "runs",
    );
  });

  it("同じチケットと step の Run を二重に start すると拒否し、別の step やチケットは始められる（SY-5）", async () => {
    const ctx = await prepared();
    const first = await start(ctx, "t1");
    await expect(start(ctx, "1")).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await expect(start(ctx, "t1", "review")).resolves.toMatchObject({ step: "review" });
    await expect(start(ctx, "t2")).resolves.toMatchObject({ ticket: "t2" });
    await expect(start(ctx, "t9")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // 閉じれば同じ step をまた始められる
    await runCommand(runFinish, ctx, { run: first.id, result: "failure", error: "テストが落ちた" });
    await expect(start(ctx, "t1")).resolves.toMatchObject({ step: "implement" });
  });

  it("list はチケットで絞れ、実行時間 duration_seconds を返す（実行中は null）", async () => {
    const ctx = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    const t1 = await start(ctx, "t1");
    const t3 = await start(ctx, "t3");
    await finishRun(ctx, t1.id, {
      result: "success",
      now: new Date(Date.parse(t1.started_at) + 90_000),
    });
    const listed = async (input: Record<string, unknown>) =>
      (await runCommand(runList, ctx, input)).data as RunView[];
    expect(
      (await listed({ ticket: "t1" })).map((r) => [r.id, r.running, r.duration_seconds]),
    ).toEqual([[t1.id, false, 90]]);
    expect(
      (await listed({ ticket: "t3" })).map((r) => [r.id, r.running, r.duration_seconds]),
    ).toEqual([[t3.id, true, null]]);
    expect(await listed({ ticket: "t2" })).toEqual([]);
    // ほかの絞り込みと重ねられる
    expect((await listed({ ticket: "t1", running: true })).map((r) => r.id)).toEqual([]);
    expect((await listed({ running: true })).map((r) => r.id)).toEqual([t3.id]);
  });

  it("閉じた Run に待った秒数 waited_seconds を、渡された区間を started_at から finished_at の範囲で切って書き、list は作業時間 active_seconds も返す。区間のない Run は 0 でなく null（t958）", async () => {
    const ctx = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    const t1 = await start(ctx, "t1");
    const t2 = await start(ctx, "t2");
    const t3 = await start(ctx, "t3");
    const from = Date.parse(t1.started_at);
    const closed = await finishRun(ctx, t1.id, {
      result: "success",
      now: new Date(from + 600_000),
      waits: [
        { from: from - 60_000, to: from + 30_000 }, // 開始の前から：30 秒だけ
        { from: from + 100_000, to: from + 160_000 }, // 60 秒
        { from: from + 590_000, to: from + 900_000 }, // 終了の後まで：10 秒だけ
      ],
    });
    expect(closed.run.waited_seconds).toBe(100);
    // 区間を渡さない（数えられない）Run と、待たなかった Run
    await finishRun(ctx, t2.id, { result: "success", now: new Date(from + 90_000) });
    const none = await finishRun(ctx, t3.id, {
      result: "success",
      now: new Date(from + 90_000),
      waits: [],
    });
    expect(none.run.waited_seconds).toBe(0);
    const listed = (await runCommand(runList, ctx, {})).data as RunView[];
    // 実行時間（duration_seconds）は待ちを含む経過時間のまま。同じ秒に開いた Run の並びは ID の乱数で決まるので、チケットの順に並べて比べる
    expect(
      listed
        .map((r) => [r.ticket, r.duration_seconds, r.waited_seconds, r.active_seconds])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["t1", 600, 100, 500],
      ["t2", expect.any(Number), null, null],
      ["t3", expect.any(Number), 0, expect.any(Number)],
    ]);
    // 数えられない Run もキーを省かずに null で書く（RN-1）
    expect(ctx.store.runs.get(t2.id)!.raw).toHaveProperty("waited_seconds", null);
    // 実行中の Run は待ちも作業時間も null
    const t4 = await start(ctx, "t1");
    const running = ((await runCommand(runList, ctx, { running: true })).data as RunView[])[0]!;
    expect([running.id, running.waited_seconds, running.active_seconds]).toEqual([
      t4.id,
      null,
      null,
    ]);
  });

  it("list は Iteration（チケットの今の値）で絞れ、番号だけの指定も読む", async () => {
    const ctx = await prepared();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"], approved_by: "human" });
    const t1 = await start(ctx, "t1");
    await start(ctx, "t2");
    const listed = async (input: Record<string, unknown>) =>
      ((await runCommand(runList, ctx, input)).data as RunView[]).map((r) => r.id);
    expect(await listed({ iteration: "s1" })).toEqual([t1.id]);
    expect(await listed({ iteration: "1" })).toEqual([t1.id]);
    // 今ない Iteration はエラーにせず空で返す（ticket.list の --iteration・--epic と同じ）
    expect(await listed({ iteration: "s9" })).toEqual([]);
    expect(
      ((await runCommand(ticketList, ctx, { iteration: "s9" })).data as unknown[]).length,
    ).toBe(0);
    expect(((await runCommand(ticketList, ctx, { epic: "e9" })).data as unknown[]).length).toBe(0);
    await expect(runCommand(runList, ctx, { iteration: "x" })).rejects.toMatchObject({
      name: "UsageError",
    });
  });

  it("recent はチケットごとに、全部の Run の件数 total と、実行中の記録と閉じた Run を合わせた新しい順 3 件の要約を返す", async () => {
    const ctx = await prepared();
    // Run の ID は開始の秒までなので、開始の順が決まるように文脈の今を進める
    let seconds = 0;
    const startLater = (ticket: string, step: string) => {
      const at = T0 + (seconds += 5) * 1000;
      ctx.now = () => new Date(at);
      return start(ctx, ticket, step);
    };
    const oldest = await startLater("t1", "implement");
    await runCommand(runFinish, ctx, { run: oldest.id, result: "success" });
    const reviewed = await startLater("t1", "review");
    await amendRunning(ctx.repo, reviewed.id, { review: { heavy: 1, light: 0, passed: false } });
    await runCommand(runFinish, ctx, { run: reviewed.id, result: "success" });
    const failed = await startLater("t1", "implement");
    await runCommand(runFinish, ctx, {
      run: failed.id,
      result: "failure",
      error: "テストが落ちた",
      retries: 2,
    });
    const waiting = await startLater("t1", "review");
    const waitingSince = "2026-11-14T00:00:00Z";
    await amendRunning(ctx.repo, waiting.id, { waiting_since: waitingSince });
    const other = await startLater("t2", "implement");

    const recent = await runCommand(runRecent, ctx, {});
    expect(recent.warnings).toEqual([]);
    const closed = ctx.store.runs;
    // 閉じた Run の時間は run.list と同じ値（ここでは待ちを数えていないので作業時間は null）
    const timesOf = (id: Run["id"]) => {
      const data = closed.get(id)!.data;
      expect(data.waited_seconds).toBeNull();
      return {
        waited_seconds: null,
        duration_seconds: (Date.parse(data.finished_at!) - Date.parse(data.started_at)) / 1000,
        active_seconds: null,
      };
    };
    const runningTimes = { waited_seconds: null, duration_seconds: null, active_seconds: null };
    expect(recent.data).toEqual([
      {
        ticket: "t1",
        total: 4,
        running: true,
        runs: [
          {
            id: waiting.id,
            step: "review",
            result: null,
            started_at: waiting.started_at,
            finished_at: null,
            review: null,
            retries: 0,
            error: null,
            ...runningTimes,
            running: true,
            waiting_since: waitingSince,
            settling_since: null,
          },
          // 閉じた Run には、止まって待っている印と書き終わりを待つ印のキーを置かない
          {
            id: failed.id,
            step: "implement",
            result: "failure",
            started_at: failed.started_at,
            finished_at: closed.get(failed.id)!.data.finished_at,
            review: null,
            retries: 2,
            error: "テストが落ちた",
            ...timesOf(failed.id),
            running: false,
          },
          {
            id: reviewed.id,
            step: "review",
            result: "success",
            started_at: reviewed.started_at,
            finished_at: closed.get(reviewed.id)!.data.finished_at,
            review: { heavy: 1, light: 0, passed: false },
            retries: 0,
            error: null,
            ...timesOf(reviewed.id),
            running: false,
          },
        ],
      },
      {
        ticket: "t2",
        total: 1,
        running: true,
        runs: [
          {
            id: other.id,
            step: "implement",
            result: null,
            started_at: other.started_at,
            finished_at: null,
            review: null,
            retries: 0,
            error: null,
            ...runningTimes,
            running: true,
            waiting_since: null,
            settling_since: null,
          },
        ],
      },
    ]);
    expect(closed.get(failed.id)!.data.finished_at).not.toBeNull();
  });

  it("recent の running は、新しい 3 件の外にある実行中の Run も数える（並行の Run が後から 3 件閉じた場合）", async () => {
    const ctx = await prepared();
    let seconds = 0;
    const startLater = (ticket: string, step: string) => {
      const at = T0 + (seconds += 5) * 1000;
      ctx.now = () => new Date(at);
      return start(ctx, ticket, step);
    };
    const long = await startLater("t1", "implement");
    for (let i = 0; i < 3; i++) {
      const r = await startLater("t1", "review");
      await runCommand(runFinish, ctx, { run: r.id, result: "success" });
    }
    const [t1] = (await runCommand(runRecent, ctx, {})).data as TicketRunsView[];
    expect(t1).toMatchObject({ ticket: "t1", total: 4, running: true });
    expect(t1!.runs.map((r) => [r.step, r.running])).toEqual([
      ["review", false],
      ["review", false],
      ["review", false],
    ]);
    await runCommand(runFinish, ctx, { run: long.id, result: "success" });
    const [after] = (await runCommand(runRecent, ctx, {})).data as TicketRunsView[];
    expect(after).toMatchObject({ total: 4, running: false });
  });

  it("recent は Iteration（チケットの今の値）で絞れ、Run のないチケットは返さない", async () => {
    const ctx = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationAdd, ctx, {
      iteration: "s1",
      tickets: ["t1", "t2"],
      approved_by: "human",
    });
    const t1 = await start(ctx, "t1");
    await runCommand(runFinish, ctx, { run: t1.id, result: "success" });
    await start(ctx, "t3");
    const recent = async (input: Record<string, unknown>) =>
      ((await runCommand(runRecent, ctx, input)).data as TicketRunsView[]).map((t) => [
        t.ticket,
        t.total,
        t.runs.map((r) => r.running),
      ]);
    expect(await recent({})).toEqual([
      ["t1", 1, [false]],
      ["t3", 1, [true]],
    ]);
    // t2 は s1 にあるが Run がないので出ない
    expect(await recent({ iteration: "s1" })).toEqual([["t1", 1, [false]]]);
    expect(await recent({ iteration: "1" })).toEqual([["t1", 1, [false]]]);
    // 今ない Iteration はエラーにせず空で返す（run.list と同じ）
    expect(await recent({ iteration: "s9" })).toEqual([]);
    await expect(runCommand(runRecent, ctx, { iteration: "x" })).rejects.toMatchObject({
      name: "UsageError",
    });
  });

  it("並行して start しても、同じチケットと step の Run は 1 つしか始まらない", async () => {
    const ctx = await prepared();
    // ロックの取得を遅らせ、解放の直後に別の待ち手が取り直す競合を起こしやすくする。
    // 同じロックを取る list を混ぜ、最初の start がロックを取る前にも解放が起きるようにする。
    // 窓は乱数の待ちで開くので、閉じては始め直して何回か繰り返す
    for (let round = 0; round < 4; round++) {
      slowLock.enabled = true;
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => [runCommand(runList, ctx, {}), start(ctx, "t1")]).flat(),
      );
      slowLock.enabled = false;
      const started = results.flatMap((r) =>
        r.status === "fulfilled" && (r.value as Run).ticket === "t1" ? [r.value as Run] : [],
      );
      expect(started).toHaveLength(1);
      expect(await readdir(path.join(ctx.repo.localDir, "runs"))).toHaveLength(1);
      await runCommand(runFinish, ctx, { run: started[0]!.id, result: "failure", error: "テスト" });
    }
  });

  it("終わっていない Run が list に出て、finish --result interrupted で閉じられる（EX-2）", async () => {
    const ctx = await prepared();
    const a = await start(ctx, "t1");
    const b = await start(ctx, "t2");
    const listed = async (input: Record<string, unknown> = {}) =>
      (await runCommand(runList, ctx, input)).data as RunView[];
    expect((await listed()).map((r) => [r.id, r.running])).toEqual(
      [a.id, b.id].sort().map((id) => [id, true]),
    );
    const closed = await runCommand(runFinish, ctx, {
      run: a.id,
      result: "interrupted",
      error: "セッションが切れた",
    });
    expect(closed.data).toMatchObject({ result: "interrupted", error: "セッションが切れた" });
    expect((await listed({ running: true })).map((r) => r.id)).toEqual([b.id]);
    expect((await listed({ ticket: "t1" })).map((r) => [r.id, r.running, r.result])).toEqual([
      [a.id, false, "interrupted"],
    ]);
    // 閉じた Run への finish は記録を変えずに警告して返す（RN-4・RN-6）。知らない Run は見つからない
    const head = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    const again = await runCommand(runFinish, ctx, { run: a.id, result: "success" });
    expect(again.data).toMatchObject({ result: "interrupted", error: "セッションが切れた" });
    expect(again.warnings).toEqual([
      expect.stringMatching(/^Run .* is already closed with interrupted/),
    ]);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
    await expect(
      runCommand(runFinish, ctx, { run: "r20261031-000000-0000", result: "success" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      runCommand(runFinish, ctx, { run: "r1", result: "success" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("finish は commit.mode が batch なら作業ツリーに残し、dg commit でコミットされる（CL-3）", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1");
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success", retries: 2 });
    expect(r.write).toMatchObject({ committed: false });
    expect(r.data).toMatchObject({ retries: 2 });
    await runCommand(commit, ctx, {});
    const tracked = (await git(ctx.repo.dataDir, ["ls-files", "runs"])).stdout.trim();
    expect(tracked).toBe(`runs/${run.id}.json`);
  });

  it("finish はリトライの理由を retry_reasons に残し、回数を省けば理由の数を回数にし、空の理由の配列は省いたのと同じに扱う。回数と理由の数が食い違うか、理由が 1 行でなければ拒否し、Run を開けたままにする", async () => {
    const ctx = await prepared();
    const reasons = ["型の検査が落ちた", "見直しで境界の扱いを指摘された"];
    const first = await start(ctx, "t1");
    const r = await runCommand(runFinish, ctx, {
      run: first.id,
      result: "success",
      retry_reasons: reasons,
    });
    expect(r.data).toMatchObject({ retries: 2, retry_reasons: reasons });
    await runCommand(commit, ctx, {});
    const saved = JSON.parse(
      await readFile(path.join(ctx.repo.dataDir, "runs", `${first.id}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(saved).toMatchObject({ retries: 2, retry_reasons: reasons });

    // 理由を渡さなければ空の配列。回数だけも受ける
    const second = await start(ctx, "t2");
    const plain = await runCommand(runFinish, ctx, {
      run: second.id,
      result: "success",
      retries: 1,
    });
    expect(plain.data).toMatchObject({ retries: 1, retry_reasons: [] });

    // 空の理由の配列は省いたのと同じに扱い、回数だけを記録する
    const third = await start(ctx, "t1");
    const empty = await runCommand(runFinish, ctx, {
      run: third.id,
      result: "success",
      retries: 1,
      retry_reasons: [],
    });
    expect(empty.data).toMatchObject({ retries: 1, retry_reasons: [] });

    // 回数と理由の数が食い違うか、理由が 1 行でなければ拒否し、Run を開けたままにする
    const run = await start(ctx, "t2");
    await expect(
      runCommand(runFinish, ctx, {
        run: run.id,
        result: "success",
        retries: 1,
        retry_reasons: ["検査が落ちた", "見直しの指摘"],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/do not match/),
    });
    await expect(
      runCommand(runFinish, ctx, {
        run: run.id,
        result: "success",
        retry_reasons: ["1 行目\n2 行目"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      runCommand(runFinish, ctx, { run: run.id, result: "success", retry_reasons: ["  "] }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const running = (await runCommand(runList, ctx, { running: true })).data as RunView[];
    expect(running.map((r) => r.id)).toEqual([run.id]);
    // 数が合えば閉じられる
    const closed = await runCommand(runFinish, ctx, {
      run: run.id,
      result: "failure",
      retries: 1,
      retry_reasons: ["検査が落ちた"],
    });
    expect(closed.data).toMatchObject({ retries: 1, retry_reasons: ["検査が落ちた"] });
  });

  it("retry_reasons と session のない古い実行中の記録も finish で閉じられ、空の配列と null で記録する", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1");
    const localFile = path.join(ctx.repo.localDir, "runs", `${run.id}.json`);
    const {
      retry_reasons: _reasons,
      session: _session,
      ...old
    } = JSON.parse(await readFile(localFile, "utf8")) as Record<string, unknown>;
    await writeFile(localFile, `${JSON.stringify(old, null, 2)}\n`);
    const listed = (await runCommand(runList, ctx, { running: true })).data as RunView[];
    expect(listed[0]).toMatchObject({ id: run.id, retry_reasons: [], session: null });
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(r.data).toMatchObject({ retries: 0, retry_reasons: [], session: null });
    await runCommand(commit, ctx, {});
    const saved = JSON.parse(
      await readFile(path.join(ctx.repo.dataDir, "runs", `${run.id}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(saved["retry_reasons"]).toEqual([]);
    expect(saved["session"]).toBeNull();
  });

  it("start は transcript を agent の会話記録の置き場所の下だけ受け付け、外のパス（相対パスを含む）と、シンボリックリンクを解くと置き場所の下から外を指すリンクは拒否する（RN-1）", async () => {
    const ctx = await prepared();
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    ctx.env = { HOME: home };
    const inside = path.join(home, ".claude", "projects", "d", "s1", "subagents", "agent-a.jsonl");
    const run = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "implement",
        agent: "claude-code",
        transcript: inside,
      })
    ).data as Run;
    const local = JSON.parse(
      await readFile(path.join(ctx.repo.localDir, "transcripts", `${run.id}.json`), "utf8"),
    ) as { path: string };
    expect(local.path).toBe(inside);
    for (const outside of [
      "rel/agent-a.jsonl",
      path.join(home, ".ssh", "id_rsa"),
      path.join(home, ".claude", "projects"),
    ]) {
      await expect(
        runCommand(runStart, ctx, {
          ticket: "t2",
          step: "implement",
          agent: "claude-code",
          transcript: outside,
        }),
      ).rejects.toThrow(/accepts only files under the place where/);
    }

    // シンボリックリンクを解いて比べ、置き場所の下から外を指すリンクを拒否する
    const projects = path.join(home, ".claude", "projects", "d");
    await mkdir(projects, { recursive: true });
    await mkdir(path.join(home, ".ssh"), { recursive: true });
    await symlink(path.join(home, ".ssh"), path.join(projects, "link"));
    await expect(
      runCommand(runStart, ctx, {
        ticket: "t2",
        step: "implement",
        agent: "claude-code",
        transcript: path.join(projects, "link", "id_rsa"),
      }),
    ).rejects.toThrow(/accepts only files under the place where/);
  });

  it("手直しの Run を区切りで閉じる時刻は、開始より後で区切りまでの最後の push、なければ区切りの時刻、マージの時刻、今の順（RN-6）", () => {
    const startedAt = "2026-11-06T01:00:00Z";
    // 期間の中の push が先
    expect(
      fixRunFinishedAt({
        pushedAt: "2026-11-06T01:30:00Z",
        startedAt,
        boundaryAt: "2026-11-06T02:00:00Z",
        fallback: "2026-11-06T03:00:00Z",
      }),
    ).toEqual({ finishedAt: "2026-11-06T01:30:00Z", pushed: true });
    // 開始より前か区切りより後の push は使わず、区切りの時刻
    for (const pushedAt of ["2026-11-06T00:30:00Z", "2026-11-06T02:30:00Z"]) {
      expect(fixRunFinishedAt({ pushedAt, startedAt, boundaryAt: "2026-11-06T02:00:00Z" })).toEqual(
        { finishedAt: "2026-11-06T02:00:00Z", pushed: false },
      );
    }
    // 区切りの時刻がなければ PR のマージ時刻、それもなければ今（undefined）
    expect(fixRunFinishedAt({ startedAt, fallback: "2026-11-06T03:00:00Z" })).toEqual({
      finishedAt: "2026-11-06T03:00:00Z",
      pushed: false,
    });
    expect(fixRunFinishedAt({ startedAt })).toEqual({ finishedAt: undefined, pushed: false });
  });

  it("start と claim は、session と transcript を省けばフックが環境に入れた DEGUBOARD_SESSION・DEGUBOARD_TRANSCRIPT を使う", async () => {
    const ctx = await prepared();
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const parent = path.join(home, ".claude", "projects", "d", "s1.jsonl");
    ctx.env = { HOME: home, DEGUBOARD_SESSION: "s1", DEGUBOARD_TRANSCRIPT: parent };
    const run = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "claude-code" })
    ).data as Run;
    expect(run.session).toBe("s1");
    const local = JSON.parse(
      await readFile(path.join(ctx.repo.localDir, "transcripts", `${run.id}.json`), "utf8"),
    ) as { path: string };
    expect(local.path).toBe(parent);
    // 明示した値が先
    const other = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "implement",
        agent: "claude-code",
        session: "s2",
      })
    ).data as Run;
    expect(other.session).toBe("s2");
  });

  it("DEGUBOARD_SESSION のないサブエージェントの Bash では、Claude Code が環境に付ける CLAUDE_CODE_SESSION_ID をセッションに使い、Claude Code と判定できない環境では使わない（AG-5）", async () => {
    const ctx = await prepared();
    ctx.env = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s-parent" };
    const run = (await runCommand(runStart, ctx, { ticket: "t1", step: "implement" })).data as Run;
    expect(run.session).toBe("s-parent");
    ctx.env = { CLAUDE_CODE_SESSION_ID: "s-parent" };
    const other = (
      await runCommand(runStart, ctx, { ticket: "t2", step: "implement", agent: "claude-code" })
    ).data as Run;
    expect(other.session).toBeNull();
  });

  it("Adapter が渡した使用量だけを集計に入れ、渡さなかった値と中の未知のキーを残す", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1");
    const { run: done } = await finishRun(ctx, run.id, {
      result: "success",
      // undefined のキーは重ねない（null のまま残る）
      usage: { input: 100, output: 20, cache_read: undefined, estimated: true },
      now: new Date(),
    });
    expect(done.usage).toEqual({
      input: 100,
      output: 20,
      cache_read: null,
      cache_write: null,
      estimated: true,
    });
  });

  it("集計のコミットの後、実行中の記録を消す前に止まっても、start・finish・list がその記録を消して進め、一覧の表示も実行中に数えない", async () => {
    const ctx = await prepared();
    // 止まった finish の残りを作る：集計を書いてコミットした後に、実行中の記録を戻す
    // （コミットの前の集計の記録は消さない。record-running.test.ts）
    const leftover = async (): Promise<{ run: Run; file: string }> => {
      const run = await start(ctx, "t1");
      const file = path.join(ctx.repo.localDir, "runs", `${run.id}.json`);
      const text = await readFile(file, "utf8");
      await runCommand(runFinish, ctx, { run: run.id, result: "success" });
      await runCommand(commit, ctx, {});
      await writeFile(file, text);
      return { run, file };
    };

    // start：同じチケットと step でも拒否せず、残りを消して始める
    const a = await leftover();
    const next = await start(ctx, "t1");
    expect(next.id).not.toBe(a.run.id);
    expect(await exists(a.file)).toBe(false);
    await runCommand(runFinish, ctx, { run: next.id, result: "success" });

    // finish：終わっていると警告して集計をそのまま返し、残りは消す
    const b = await leftover();
    const finished = await runCommand(runFinish, ctx, { run: b.run.id, result: "interrupted" });
    expect(finished.data).toMatchObject({ id: b.run.id, result: "success" });
    expect(finished.warnings).toEqual([expect.stringContaining("is already closed with success")]);
    expect(await exists(b.file)).toBe(false);

    // 一覧の表示（ticket.list の run_agent）：readRunningRuns と同じくファイルで確かめて実行中に数えず、ロックを取らないので残りは消さない
    const c = await leftover();
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);
    expect(await exists(c.file)).toBe(true);

    // list：実行中として出さず、残りを消す
    const listed = (await runCommand(runList, ctx, { running: true })).data as RunView[];
    expect(listed).toEqual([]);
    expect(await exists(c.file)).toBe(false);
    const all = (await runCommand(runList, ctx, {})).data as RunView[];
    expect(all.filter((r) => r.id === c.run.id)).toMatchObject([{ running: false }]);
  });

  it("ticket.list の run_agent は実行中の Run の agent、なければ最後の Run の agent、Run がなければ null（RN-1）", async () => {
    const ctx = await prepared();
    // Run の ID は秒までの開始の時刻で並ぶので、呼ぶたびに時計を 1 分進める
    let clock = Date.parse("2026-11-02T00:00:00Z");
    ctx.now = () => new Date((clock += 60_000));
    const agents = async () =>
      ((await runCommand(ticketList, ctx, {})).data as TicketRow[]).map((t) => [t.id, t.run_agent]);
    expect(await agents()).toEqual([
      ["t1", null],
      ["t2", null],
    ]);
    const begin = async (ticket: string, step: string, agent: string) =>
      (await runCommand(runStart, ctx, { ticket, step, agent })).data as Run;
    // t1：終わった Run が 2 つなら後に始めた方
    const a = await begin("t1", "implement", "codex");
    expect(await agents()).toEqual([
      ["t1", "codex"],
      ["t2", null],
    ]);
    await runCommand(runFinish, ctx, { run: a.id, result: "success" });
    const b = await begin("t1", "review", "claude-code");
    await runCommand(runFinish, ctx, { run: b.id, result: "success" });
    // t2：実行中の Run は、後に始めて終わった Run より優先する
    await begin("t2", "implement", "codex");
    const c = await begin("t2", "review", "my-bot");
    await runCommand(runFinish, ctx, { run: c.id, result: "success" });
    expect(await agents()).toEqual([
      ["t1", "claude-code"],
      ["t2", "codex"],
    ]);
  });

  it("step と agent は空白・改行を含まない 1 語でなければ使い方の誤り", async () => {
    const ctx = await prepared();
    for (const input of [
      { ticket: "t1", step: "imple ment", agent: "claude-code" },
      { ticket: "t1", step: "implement\nreview", agent: "claude-code" },
      { ticket: "t1", step: "implement", agent: "" },
      { ticket: "t1", step: "implement", agent: "claude code" },
    ]) {
      await expect(runCommand(runStart, ctx, input)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  });

  it("start は --agent を省くと環境変数から判定した agent で始め、判定できなければ使い方の誤りにする（AG-5）", async () => {
    const ctx = await prepared();
    ctx.env = { CLAUDECODE: "1" };
    const detected = await runCommand(runStart, ctx, { ticket: "t1", step: "implement" });
    expect(detected.data).toMatchObject({ ticket: "t1", agent: "claude-code" });
    // --agent を渡せば判定より先に使う
    const given = await runCommand(runStart, ctx, {
      ticket: "t2",
      step: "implement",
      agent: "my-bot",
    });
    expect(given.data).toMatchObject({ agent: "my-bot" });
    // Adapter のない製品（Codex など）の変数だけでは判定しない
    for (const env of [{}, { CODEX_THREAD_ID: "t" }]) {
      ctx.env = env;
      await expect(
        runCommand(runStart, ctx, { ticket: "t1", step: "review" }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("--agent"),
      });
    }
    expect(await peekRunningRuns(ctx.repo)).toHaveLength(2);
  });

  it("start は Core の step の語彙（investigate・implement・review・fix・merge）にない step を拒否し、workflow.yaml に steps を書いても語彙は変わらない（WF-5）", async () => {
    const ctx = await prepared();
    await expect(start(ctx, "t1", "deploy")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("investigate, implement, review, fix, merge"),
    });
    for (const step of RUN_STEPS.map((s) => s.id)) {
      const run = await start(ctx, "t1", step);
      expect(run.step).toBe(step);
      await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    }
    // 前の形の steps は未知の項目として読まれず、語彙を足せない
    await ctx.store.writeWorkflow({ steps: [{ id: "deploy" }] });
    await recordBaseline(ctx.repo);
    await expect(start(ctx, "t1", "deploy")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // workflow.yaml に誤りがあって読めなくても、語彙は Core が持つので同じに確かめる
    ctx.store.workflow = undefined;
    await expect(start(ctx, "t2", "anything")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(start(ctx, "t2", "investigate")).resolves.toMatchObject({ step: "investigate" });
  });

  it("Run を開く操作は Core が決める：agent の claim は implement、もう一度の claim は fix", () => {
    expect(OPENED_STEPS).toEqual({ claim: "implement", reclaim: "fix" });
  });

  it("Core の語彙にない step（前の版が記録した plan の Run）があっても、validate・workflow.validate・run list・metrics show は警告も失敗も出さない", async () => {
    const ctx = await prepared();
    // 前の版が記録した plan の Run（今は run start が拒否する step）を、閉じた Run として置く
    const old = await start(ctx, "t1", "investigate");
    await runCommand(runFinish, ctx, { run: old.id, result: "success" });
    const file = path.join(ctx.repo.dataDir, `runs/${old.id}.json`);
    await writeFile(file, (await readFile(file, "utf8")).replace('"investigate"', '"plan"'));
    await recordBaseline(ctx.repo);
    await ctx.store.rescan();
    const validated = await runCommand(workflowValidate, ctx, {});
    expect(validated.warnings).toEqual([]);
    const all = await runCommand(validate, ctx, {});
    expect(all.data).toMatchObject({ ok: true, issues: [] });
    expect(all.warnings).toEqual([]);
    const listed = await runCommand(runList, ctx, {});
    expect(listed.warnings).toEqual([]);
    expect((listed.data as RunView[]).map((r) => r.step)).toEqual(["plan"]);
    const metrics = await runCommand(metricsShow, ctx, { ticket: "t1" });
    expect(metrics.warnings).toEqual([]);
  });
});

describe("run review-result（見直しの結果。RN-9）", () => {
  /** 文脈の今を固定の時刻 T0 から seconds 秒だけ先にする。Run を始める前に laterBy(ctx, 0) で基準に合わせる */
  const laterBy = (ctx: CommandContext, seconds: number) => {
    ctx.now = () => new Date(T0 + seconds * 1000);
  };

  const record = (
    ctx: CommandContext,
    ticket: string,
    heavy: number,
    light: number,
    passed?: boolean,
  ) =>
    runCommand(runReviewResult, ctx, {
      ticket,
      heavy,
      light,
      ...(passed === undefined ? {} : { passed }),
    });

  it("実行中の見直しの Run に結果だけを書き、呼び直せば置き換え、finish の集計に残る", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    await record(ctx, "t1", 2, 1);
    const written = await record(ctx, "1", 0, 3, true);
    expect(written.data).toMatchObject({
      id: run.id,
      review: { heavy: 0, light: 3, passed: true },
    });
    // 結果は実行中の記録に書く。数だけの呼び方は置く一覧がないので、データのブランチには何も書かない
    expect(written.write).toMatchObject({ committed: false });
    expect(await exists(path.join(ctx.repo.dataDir, "reviews"))).toBe(false);
    const closed = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect((closed.data as Run).review).toEqual({ heavy: 0, light: 3, passed: true });
  });

  it("見直し以外の step の Run には書かず、見直しの Run がなければ結果を保留にする（RN-9）", async () => {
    const ctx = await prepared();
    await start(ctx, "t1", "implement");
    const held = await record(ctx, "t1", 0, 0, true);
    expect(held.data).toMatchObject({ ticket: "t1", pending: true, review: { passed: true } });
    expect(held.warnings).toEqual([
      expect.stringContaining("--findings-file"),
      expect.stringContaining("the result is held"),
    ]);
    const [run] = await peekRunningRuns(ctx.repo);
    expect(run!.review).toBeNull();
  });

  it("実行中のものがなければ閉じた最新の見直しの Run に 1 回だけ書き、結果の記録がなくて failure なら success に直す", async () => {
    const ctx = await prepared();
    laterBy(ctx, 0);
    const older = await start(ctx, "t1", "review");
    await runCommand(runFinish, ctx, { run: older.id, result: "success" });
    // ID は開始の秒で並ぶので、次の Run は後の秒に始める
    laterBy(ctx, 5);
    const latest = await start(ctx, "t1", "review");
    await runCommand(runFinish, ctx, {
      run: latest.id,
      result: "failure",
      error: REVIEW_UNRECORDED,
    });
    const written = await record(ctx, "t1", 1, 0);
    expect(written.data).toMatchObject({
      id: latest.id,
      result: "success",
      error: null,
      review: { heavy: 1, light: 0, passed: false },
    });
    expect(ctx.store.runs.get(older.id)!.data.review).toBeNull();
    // 閉じた Run の結果は書き換えず（RN-4）、前の回の見直しとして保留にする（RN-9）
    expect((await record(ctx, "t1", 0, 0, true)).data).toMatchObject({ pending: true });
    expect(ctx.store.runs.get(latest.id)!.data.review).toEqual({
      heavy: 1,
      light: 0,
      passed: false,
    });
  });

  it("dg が Run を閉じるときに書く error は英語で、前の版が日本語で書いた error は書いたまま出す（CL-8、t943）", async () => {
    for (const error of [
      REVIEW_UNRECORDED,
      STALE_SESSION_ERROR,
      NO_PR_ERROR,
      OPEN_AT_SESSION_END_ERROR,
      UNCLAIMED_ERROR,
    ])
      expect(error).not.toMatch(/[ぁ-んァ-ヶ一-龠（）]/);
    const ctx = await prepared();
    const old = await start(ctx, "t1", "fix");
    const japanese = "サブエージェントが終わったとき手直しの push がない";
    await runCommand(runFinish, ctx, { run: old.id, result: "failure", error: japanese });
    const [listed] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(listed).toMatchObject({ id: old.id, result: "failure", error: japanese });
  });

  it("閉じた見直しの Run の後に別の Run（手直しなど）が始まっていれば、前の回の見直しなので書かずに保留にする", async () => {
    const ctx = await prepared();
    laterBy(ctx, 0);
    const review = await start(ctx, "t1", "review");
    await runCommand(runFinish, ctx, {
      run: review.id,
      result: "failure",
      error: REVIEW_UNRECORDED,
    });
    laterBy(ctx, 5);
    await start(ctx, "t1", "fix");
    expect((await record(ctx, "t1", 0, 0, true)).data).toMatchObject({ pending: true });
    expect(ctx.store.runs.get(review.id)!.data).toMatchObject({ result: "failure", review: null });
  });

  it("実行中の記録を読んだ後に閉じられていたら（集計がある）、実行中の記録に書かず閉じた Run に書く", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    const localFile = path.join(ctx.repo.localDir, "runs", `${run.id}.json`);
    const kept = await readFile(localFile, "utf8");
    await runCommand(runFinish, ctx, { run: run.id, result: "failure", error: REVIEW_UNRECORDED });
    // 集計を書いた後、実行中の記録を消す前の形にする
    await writeFile(localFile, kept);
    const written = await record(ctx, "t1", 0, 1, true);
    expect(written.data).toMatchObject({ id: run.id, result: "success", review: { light: 1 } });
    expect(ctx.store.runs.get(run.id)!.data.review).toEqual({ heavy: 0, light: 1, passed: true });
  });

  it("finish の decide は、ロックの中で読み直した記録から結果を決める（読んだ後に書かれた見直しの結果を落とさない）", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    // 閉じる側が古い記録（結果なし）で failure と決めた後に、結果が書かれる
    await amendRunning(ctx.repo, run.id, { review: { heavy: 0, light: 0, passed: true } });
    const { run: closed } = await finishRun(ctx, run.id, {
      result: "failure",
      error: REVIEW_UNRECORDED,
      decide: (local) =>
        local.review !== null
          ? { result: "success" }
          : { result: "failure", error: REVIEW_UNRECORDED },
      now: new Date(),
    });
    expect(closed).toMatchObject({ result: "success", error: null, review: { passed: true } });
  });

  it("amendRunning は集計のある Run（閉じた後に実行中の記録が残ったもの）に書かず REJECTED", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    const localFile = path.join(ctx.repo.localDir, "runs", `${run.id}.json`);
    const kept = await readFile(localFile, "utf8");
    await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    await writeFile(localFile, kept);
    await expect(
      amendRunning(ctx.repo, run.id, { review: { heavy: 0, light: 0, passed: true } }),
    ).rejects.toMatchObject({ code: "REJECTED" });
  });

  it("閉じた見直しの Run が別の理由で failure なら、結果を書いても failure のまま", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    await runCommand(runFinish, ctx, { run: run.id, result: "failure", error: "落ちた" });
    const written = await record(ctx, "t1", 0, 0, true);
    expect(written.data).toMatchObject({
      result: "failure",
      error: "落ちた",
      review: { passed: true },
    });
  });

  it("重い指摘があるのに --passed なら使い方の誤りで、何も書かない", async () => {
    const ctx = await prepared();
    await start(ctx, "t1", "review");
    await expect(record(ctx, "t1", 1, 0, true)).rejects.toMatchObject({ name: "UsageError" });
    expect((await peekRunningRuns(ctx.repo))[0]!.review).toBeNull();
  });

  it("run list と metrics show に見直しの結果が出る", async () => {
    const ctx = await prepared();
    let n = 0;
    for (const [heavy, passed] of [
      [2, false],
      [0, true],
    ] as const) {
      laterBy(ctx, 5 * ++n);
      const run = await start(ctx, "t1", "review");
      await record(ctx, "t1", heavy, 1, passed);
      await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    }
    laterBy(ctx, 15);
    const impl = await start(ctx, "t1", "implement");
    await runCommand(runFinish, ctx, { run: impl.id, result: "success" });
    const listed = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(listed.map((r) => r.review)).toEqual([
      { heavy: 2, light: 1, passed: false },
      { heavy: 0, light: 1, passed: true },
      null,
    ]);
    const shown = await runCommand(metricsShow, ctx, { ticket: "t1", by: "step" });
    const view = shown.data as {
      total: { reviews: unknown; missing: { review_causes: number } };
      groups: Array<{ key: string; reviews: unknown }>;
    };
    // 数だけを渡した結果には原因の数がないので、足さずに missing に数える（t915）
    expect(view.total.reviews).toEqual({
      recorded: 2,
      passed: 1,
      heavy: 2,
      light: 2,
      causes: null,
    });
    expect(view.total.missing.review_causes).toBe(2);
    expect(view.groups.find((g) => g.key === "implement")!.reviews).toEqual({
      recorded: 0,
      passed: 0,
      heavy: 0,
      light: 0,
      causes: null,
    });
    // 一覧で渡した見直しの原因ごとの数は合計に入る
    laterBy(ctx, 20);
    const third = await start(ctx, "t1", "review");
    await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: [
        finding({ severity: "heavy", cause: "ticket" }),
        finding({ severity: "heavy", cause: "ticket" }),
        finding({ cause: "documents" }),
      ],
    });
    await runCommand(runFinish, ctx, { run: third.id, result: "success" });
    const total = (await runCommand(metricsShow, ctx, { ticket: "t1" })).data.total;
    expect(total.reviews).toEqual({
      recorded: 3,
      passed: 1,
      heavy: 4,
      light: 3,
      causes: {
        heavy: { ...emptyCauseCounts(), ticket: 2 },
        light: { ...emptyCauseCounts(), documents: 1 },
      },
    });
    expect(total.missing.review_causes).toBe(2);
  });

  const finding = (over: Partial<ReviewFinding> = {}) => ({
    severity: "light" as const,
    category: "言い回し",
    cause: "implementation" as const,
    file: "docs/a.md",
    line: 3,
    reason: "読みにくい",
    fix: "短くする",
    ...over,
  });

  it("指摘の一覧から重い・軽いの数と通ったかを dg が求めて Run に書き、一覧はデータのブランチの reviews/<ticket>.yaml に、Run との結び付きは deguboard-local に置く（RN-9）", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1", "review");
    const findings = [
      finding({ severity: "heavy", category: "不具合", cause: "ticket" }),
      finding(),
      // file・line・fix を省けば null にそろえる
      {
        severity: "light" as const,
        category: "参考節との食い違い",
        cause: "plan" as const,
        reason: "広がり",
      },
    ];
    const written = await runCommand(runReviewResult, ctx, { ticket: "t1", findings });
    // 原因ごとの数は重い・軽いに分けて数え、指摘のない原因も 0 で持つ（t915）
    const causes = {
      heavy: { ...emptyCauseCounts(), ticket: 1 },
      light: { ...emptyCauseCounts(), implementation: 1, plan: 1 },
    };
    expect(written.data).toMatchObject({ id: run.id });
    expect((written.data as Run).review).toEqual({ heavy: 1, light: 2, passed: false, causes });
    expect(written.warnings).toEqual([]);
    // Run との結び付きと数は deguboard-local に置き、指摘の文は置かない
    const linked = (await readReviewRounds(ctx.repo, "t1"))!.rounds.at(-1)!;
    expect(linked).toMatchObject({ run: run.id, review: { heavy: 1, light: 2 } });
    expect(Object.keys(linked)).not.toContain("findings");
    // 一覧はデータのブランチに置く。回は deguboard-local の回と同じ時刻で、Run・セッション・先端の SHA は書かない
    const listed = await readFile(path.join(ctx.repo.dataDir, "reviews", "t1.yaml"), "utf8");
    expect(listed).toContain("広がり");
    expect(listed).not.toContain(run.id);
    const stored = (await readReviewFindings(ctx.repo, "t1"))!.rounds.at(-1)!;
    expect(Object.keys(stored).sort()).toEqual(["at", "findings"]);
    expect(stored.at).toBe(linked.at);
    expect(stored.findings![2]).toEqual({
      severity: "light",
      category: "参考節との食い違い",
      cause: "plan",
      file: null,
      line: null,
      reason: "広がり",
      fix: null,
    });
    // 一覧は Git の Run に入れない。入るのは数と原因ごとの数だけで、指摘の文は入らない
    const closed = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(Object.keys(closed.data as Run)).not.toContain("findings");
    expect((closed.data as Run).review).toEqual({ heavy: 1, light: 2, passed: false, causes });
    const committed = await readFile(path.join(ctx.repo.dataDir, "runs", `${run.id}.json`), "utf8");
    expect(JSON.parse(committed).review).toEqual({ heavy: 1, light: 2, passed: false, causes });
    expect(committed).not.toContain("広がり");
    expect(committed).not.toContain("読みにくい");
    // metrics show も数と原因ごとの数だけを出し、指摘の文とパスは出さない（一覧をデータのブランチに置いても変わらない）
    const metrics = JSON.stringify((await runCommand(metricsShow, ctx, { ticket: "t1" })).data);
    expect(metrics).toContain('"ticket":1');
    expect(metrics).not.toContain("広がり");
    expect(metrics).not.toContain("読みにくい");
    // 空の一覧は通った（重い指摘なし）
    const again = await start(ctx, "t2", "review");
    const empty = await runCommand(runReviewResult, ctx, { ticket: "t2", findings: [] });
    expect(empty.data).toMatchObject({
      id: again.id,
      review: { heavy: 0, light: 0, passed: true },
    });
  });

  it("review.heavy_categories の category は severity によらず重いとみなす", async () => {
    const ctx = await prepared();
    await runCommand(configSet, asHuman(ctx), {
      key: "review.heavy_categories",
      value: "参考節との食い違い",
    });
    const reopened = await openContext({ cwd: ctx.repo.topLevel, actor: ctx.actor });
    await start(reopened, "t1", "review");
    const written = await runCommand(runReviewResult, reopened, {
      ticket: "t1",
      findings: [finding({ category: "参考節との食い違い" }), finding()],
    });
    expect(written.data).toMatchObject({ review: { heavy: 1, light: 1, passed: false } });
    // 原因ごとの数も同じ判定で重い側に数える（それぞれの合計が heavy・light と合う）
    expect(reviewOfFindings([finding({ category: "x", cause: "tests" })], ["x"])).toEqual({
      heavy: 1,
      light: 0,
      passed: false,
      causes: { heavy: { ...emptyCauseCounts(), tests: 1 }, light: emptyCauseCounts() },
    });
  });

  it("cause のない指摘と 7 種類にない cause は INVALID_INPUT で拒否し、何も書かない（t915）", async () => {
    const ctx = await prepared();
    await start(ctx, "t1", "review");
    const { cause: _cause, ...without } = finding();
    for (const bad of [without, { ...finding(), cause: "reviewer" }, { ...finding(), cause: "" }]) {
      const rejected = runCommand(runReviewResult, ctx, {
        ticket: "t1",
        findings: [finding(), bad] as never,
      });
      await expect(rejected).rejects.toMatchObject({ code: "INVALID_INPUT" });
      const detail = String(
        ((await rejected.catch((e: unknown) => e)) as { detail?: unknown }).detail,
      );
      expect(detail).toContain("findings[1].cause");
    }
    expect(await readReviewFindings(ctx.repo, "t1")).toBeUndefined();
    expect((await peekRunningRuns(ctx.repo))[0]!.review).toBeNull();
    expect(FINDING_CAUSES).toEqual([
      "ticket",
      "plan",
      "implementation",
      "tests",
      "documents",
      "environment",
      "unknown",
    ]);
    // どの種類も受け付ける
    const all = await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: FINDING_CAUSES.map((cause) => finding({ cause })),
    });
    expect((all.data as Run).review!.causes!.light).toEqual(
      Object.fromEntries(FINDING_CAUSES.map((c) => [c, 1])),
    );
  });

  it("一覧の誤りは場所（何件目のどの項目か）を示して INVALID_INPUT で拒否し、何も書かない", async () => {
    const ctx = await prepared();
    await start(ctx, "t1", "review");
    const bad = [finding(), { ...finding(), severity: "medium" }, { ...finding(), line: 0 }];
    const rejected = runCommand(runReviewResult, ctx, { ticket: "t1", findings: bad as never });
    await expect(rejected).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // 場所は error の detail（zod の prettifyError）に出る
    const detail = String(
      ((await rejected.catch((e: unknown) => e)) as { detail?: unknown }).detail,
    );
    expect(detail).toContain("findings[1].severity");
    expect(detail).toContain("findings[2].line");
    // 知らない項目（書き間違い）も誤り
    await expect(
      runCommand(runReviewResult, ctx, {
        ticket: "t1",
        findings: [{ ...finding(), resaon: "x" }] as never,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await readReviewFindings(ctx.repo, "t1")).toBeUndefined();
    const [run] = await peekRunningRuns(ctx.repo);
    expect(run!.review).toBeNull();
  });

  it("数だけの呼び方は残して警告し、一覧は置かない。一覧と数を一緒に渡す・どちらも渡さないのは使い方の誤り", async () => {
    const ctx = await prepared();
    // 前の回（保留）の一覧を置いてから、見直しの Run に数だけを書く
    laterBy(ctx, 0);
    await runCommand(runReviewResult, ctx, { ticket: "t1", findings: [finding()] });
    laterBy(ctx, 60);
    await start(ctx, "t1", "review");
    const counted = await record(ctx, "t1", 0, 1, true);
    expect(counted.data).toMatchObject({ review: { heavy: 0, light: 1, passed: true } });
    expect(counted.warnings).toEqual([expect.stringContaining("--findings-file")]);
    // 数だけの回は一覧を null で置く（前の回の一覧を最新として使わせない。t600）。前の回の直さなかった軽い指摘は残る
    expect((await readReviewFindings(ctx.repo, "t1"))!.rounds).toMatchObject([
      { findings: [finding()] },
      { findings: null },
    ]);
    await expect(
      runCommand(runReviewResult, ctx, { ticket: "t1", findings: [], heavy: 0 }),
    ).rejects.toMatchObject({ name: "UsageError" });
    await expect(runCommand(runReviewResult, ctx, { ticket: "t1" })).rejects.toMatchObject({
      name: "UsageError",
    });
  });

  it("見直しの Run がなく保留にしたときも一覧を置き、run は null", async () => {
    const ctx = await prepared();
    const held = await runCommand(runReviewResult, ctx, { ticket: "t1", findings: [finding()] });
    expect(held.data).toMatchObject({
      pending: true,
      review: { heavy: 0, light: 1, passed: true },
    });
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.at(-1)).toMatchObject({ run: null });
    expect((await readReviewFindings(ctx.repo, "t1"))!.rounds.at(-1)).toMatchObject({
      findings: [finding()],
    });
  });

  it("読めない見直しの一覧は読む側を止めず、dg validate が警告で報告する（DT-1）", async () => {
    const ctx = await prepared();
    await runCommand(runReviewResult, ctx, { ticket: "t1", findings: [finding()] });
    await writeFile(path.join(ctx.repo.dataDir, "reviews", "t1.yaml"), "rounds: [\n");
    expect(await readReviewFindings(ctx.repo, "t1")).toBeUndefined();
    const checked = (await runCommand(validate, ctx, {})).data;
    expect(checked.ok).toBe(true);
    expect(checked.issues).toContainEqual(
      expect.objectContaining({ severity: "warning", path: "reviews/t1.yaml" }),
    );
  });
});

describe("run finish の使用量の取り込み（MT-1・MT-2・MT-4）", () => {
  /**
   * read_transcripts を決めてコミットごとに push する文脈。HOME は一時ディレクトリにして本物の ~/.claude を読まない。
   * read を省けば config に書かず、既定のまま
   */
  async function withTranscripts(read?: boolean, env: Record<string, string> = {}) {
    const ctx = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "commit.mode", value: "each" });
    if (read !== undefined)
      await runCommand(configSet, asHuman(ctx), {
        key: "metrics.read_transcripts",
        value: String(read),
      });
    await runCommand(commit, ctx, {});
    ctx.config = ctx.store.config;
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    ctx.env = { HOME: home, ...env };
    // 会話記録の置き場所の名前は作業ツリーのパスの英数字以外を - にしたもの（agents の Adapter が正本）
    const name = ctx.repo.topLevel.replace(/[^A-Za-z0-9]/g, "-");
    const projectDir = path.join(home, ".claude", "projects", name);
    return { ctx, home, projectDir };
  }

  /** 会話の中身・コマンド・リポジトリの外のパスを含む偽の会話記録（Run の期間内） */
  async function transcript(projectDir: string, run: Run): Promise<void> {
    const t = (ms: number) => new Date(Date.parse(run.started_at) + ms).toISOString();
    const usage = (n: number) => ({
      input_tokens: n,
      output_tokens: n * 2,
      cache_read_input_tokens: n * 100,
      cache_creation_input_tokens: n * 10,
    });
    const lines = [
      { type: "user", timestamp: t(0), message: { content: `秘密のプロンプト ${run.id}` } },
      {
        type: "assistant",
        timestamp: t(100),
        cwd: "/home/someone/secret-project",
        message: {
          id: "m1",
          model: "model-from-transcript",
          content: [
            { type: "tool_use", id: "u1", name: "Grep", input: { pattern: "secret-command" } },
            {
              type: "tool_use",
              id: "u2",
              name: "Edit",
              input: { file_path: "/etc/secret-command" },
            },
            {
              type: "tool_use",
              id: "u3",
              name: "Read",
              input: { file_path: "/etc/secret-command" },
            },
            {
              type: "tool_use",
              id: "u4",
              name: "Bash",
              input: { command: "cat /etc/secret-command" },
            },
          ],
          usage: usage(3),
        },
      },
      {
        // ツールの結果。失敗の印（is_error）だけを数え、結果の文は読まない
        type: "user",
        timestamp: t(150),
        toolUseResult: { stdout: "", stderr: "secret-result-stderr" },
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "u1", content: "secret-result-grep" },
            {
              type: "tool_result",
              tool_use_id: "u2",
              is_error: true,
              content: "secret-result: String to replace not found in /etc/secret-command",
            },
            { type: "tool_result", tool_use_id: "u3", is_error: false, content: "secret-result" },
            {
              type: "tool_result",
              tool_use_id: "u4",
              is_error: true,
              content: "Exit code 1\ncat /etc/secret-command: secret-result",
            },
          ],
        },
      },
      {
        type: "assistant",
        timestamp: t(200),
        message: { id: "m2", model: "model-from-transcript", content: "答え", usage: usage(4) },
      },
    ];
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, "session.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
  }

  /** transcript の tool_use の回数。Grep・Edit・Read・Bash の順なので、書くまでは探す 1 回だけ。失敗の印は Edit と Bash の 2 つ */
  const TOOLS = {
    read: 1,
    search: 1,
    write: 1,
    bash: 1,
    other: 0,
    read_before_write: 0,
    search_before_write: 1,
    errors: 2,
  };

  it("Claude Code の Run は会話記録から input・output・cache_read・cache_write とモデル名とツールの回数が埋まる", async () => {
    const { ctx, projectDir } = await withTranscripts(true);
    const run = await start(ctx, "t1");
    await transcript(projectDir, run);
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(r.warnings).toEqual([]);
    expect(r.data).toMatchObject({
      model: "model-from-transcript",
      usage: { input: 7, output: 14, cache_read: 700, cache_write: 70 },
      tools: TOOLS,
    });
  });

  it("config に metrics.read_transcripts を書いていないリポジトリでも、既定で会話記録から使用量を読む（MT-2）", async () => {
    const { ctx, projectDir } = await withTranscripts();
    expect(ctx.store.config.metrics.read_transcripts).toBe(true);
    const run = await start(ctx, "t1");
    await transcript(projectDir, run);
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(r.warnings).toEqual([]);
    expect(r.data).toMatchObject({
      model: "model-from-transcript",
      usage: { input: 7, output: 14, cache_read: 700, cache_write: 70 },
    });
  });

  it("finish は、数えるコマンド（dg gate --only check と metrics.check_commands）を前景で回していた秒数を check_seconds に残し、コマンドの文字列は残さない。会話記録を読まない Run は null（t1128）", async () => {
    const { ctx, projectDir } = await withTranscripts(true);
    await runCommand(configSet, asHuman(ctx), {
      key: "metrics.check_commands",
      value: "make secret-test",
    });
    ctx.config = ctx.store.config;
    const t0 = Date.parse("2026-01-01T10:00:00Z");
    const t = (seconds: number) => new Date(t0 + seconds * 1000);
    ctx.now = () => t(0);
    const run = await start(ctx, "t1");
    const bash = (id: string, seconds: number, command: string, input: object = {}) => ({
      type: "assistant",
      timestamp: t(seconds).toISOString(),
      message: {
        id: `m-${id}`,
        model: "m",
        content: [{ type: "tool_use", id, name: "Bash", input: { command, ...input } }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const result = (id: string, seconds: number) => ({
      type: "user",
      timestamp: t(seconds).toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id }] },
    });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, "session.jsonl"),
      [
        { type: "user", timestamp: t(0).toISOString(), message: { content: run.id } },
        bash("u1", 1, "cd /tmp && make secret-test 2>&1 | tail"),
        result("u1", 11),
        bash("u2", 12, "dg gate t1 --only check"),
        result("u2", 42),
        bash("u3", 43, "git status"), // 数えないコマンド
        result("u3", 50),
        bash("u4", 51, "make secret-test", { run_in_background: true }), // 背後で回したコマンド
        result("u4", 55),
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    ctx.now = () => t(60);
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(r.warnings).toEqual([]);
    // 10 秒（足したコマンド）+ 30 秒（dg gate --only check）
    expect(r.data).toMatchObject({ check_seconds: 40, tools: { bash: 4 } });
    const committed = (await git(ctx.repo.dataDir, ["show", "--format=", "HEAD", "--", "runs"]))
      .stdout;
    expect(committed).toContain('"check_seconds": 40');
    expect(committed).not.toContain("secret-test");

    const off = await withTranscripts(false);
    const unread = await start(off.ctx, "t1");
    const closed = await runCommand(runFinish, off.ctx, { run: unread.id, result: "success" });
    expect((closed.data as Run).check_seconds).toBeNull();
  });

  it("start は Adapter のない agent 名でも記録し、使用量とモデル名を取り込めないと警告する。Adapter のある名前では警告しない", async () => {
    const { ctx } = await withTranscripts(true, {});
    const ok1 = await runCommand(runStart, ctx, {
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
    });
    expect(ok1.warnings).toEqual([]);
    const r = await runCommand(runStart, ctx, {
      ticket: "t1",
      step: "review",
      agent: "no-such-reviewer",
    });
    expect((r.data as Run).agent).toBe("no-such-reviewer");
    expect(r.warnings).toEqual([
      expect.stringMatching(/no-such-reviewer.*no Adapter.*claude-code/),
    ]);
  });

  it("start はこのマシンで同じ agent の Run が開いたままなら警告して記録し、finish は重なった応答を後に始めた Run にだけ数える", async () => {
    const { ctx, projectDir } = await withTranscripts(true, {});
    const t0 = Date.parse("2026-01-01T10:00:00Z");
    const t = (minutes: number) => new Date(t0 + minutes * 60_000);
    ctx.now = () => t(0);
    const a = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "claude-code" })
    ).data as Run;
    ctx.now = () => t(10);
    const other = await runCommand(runStart, ctx, { ticket: "t2", step: "review", agent: "codex" });
    // 違う agent の Run は開いたままと警告しない（codex は Adapter がないので、その警告だけが出る）
    expect(other.warnings).toEqual([expect.stringContaining("has no Adapter")]);
    const started = await runCommand(runStart, ctx, {
      ticket: "t2",
      step: "implement",
      agent: "claude-code",
    });
    const b = started.data as Run;
    expect(started.warnings).toEqual([
      expect.stringMatching(new RegExp(`claude-code Run ${a.id} \\(t1 implement\\) is still open`)),
    ]);
    const reply = (id: string, minutes: number, output: number) => ({
      type: "assistant",
      timestamp: t(minutes).toISOString(),
      message: {
        id,
        model: "m",
        content: "答え",
        usage: { input_tokens: 0, output_tokens: output },
      },
    });
    const mention = (id: string, minutes: number) => ({
      type: "user",
      timestamp: t(minutes).toISOString(),
      message: { content: id },
    });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, "s1.jsonl"),
      [mention(a.id, 0), reply("m1", 1, 1), mention(b.id, 10), reply("m2", 12, 10)]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    ctx.now = () => t(20);
    const fa = await runCommand(runFinish, ctx, { run: a.id, result: "success" });
    ctx.now = () => t(30);
    const fb = await runCommand(runFinish, ctx, { run: b.id, result: "success" });
    expect((fa.data as Run).usage.output).toBe(1);
    expect((fb.data as Run).usage.output).toBe(10);
  });

  it("config に read_transcripts を false と書くか DEGUBOARD_NO_TRANSCRIPTS=1 なら（config が既定のままでも）会話記録を読まず、null にして警告する", async () => {
    for (const [read, env] of [
      [false, {}],
      [true, { DEGUBOARD_NO_TRANSCRIPTS: "1" }],
      [undefined, { DEGUBOARD_NO_TRANSCRIPTS: "1" }],
    ] as const) {
      const { ctx, projectDir } = await withTranscripts(read, env);
      const run = await start(ctx, "t1");
      await transcript(projectDir, run);
      const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
      expect((r.data as Run).usage).toEqual({
        input: null,
        output: null,
        cache_read: null,
        cache_write: null,
      });
      expect((r.data as Run).model).toBeNull();
      expect((r.data as Run).tools).toBeNull();
      expect(r.warnings).toEqual([expect.stringMatching(/conversation record is not read/)]);
    }
  });

  it("Git に入る記録は数とモデル名だけで、会話の中身・コマンド・ツールの結果の中身・リポジトリの外のパスを写さない（MT-4）", async () => {
    const { ctx, home, projectDir } = await withTranscripts(true);
    const run = await start(ctx, "t1");
    await transcript(projectDir, run);
    await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    const committed = (await git(ctx.repo.dataDir, ["show", "--format=", "HEAD"])).stdout;
    // os.homedir() は vitest.config.ts が一時ディレクトリにしたもので、本物のホームではない。本物のホームは
    // vitest.config.ts が書き換える前に取って inject("realHome") で渡す（テストの作業ディレクトリはその下にありうる）
    for (const text of [
      "秘密のプロンプト",
      "答え",
      "secret-command",
      // 失敗したツールの結果の文（落ちたコマンドの出力、当たらなかった Edit の文）。数えるのは失敗の印だけ（t920）
      "secret-result",
      "Exit code",
      "String to replace",
      "secret-project",
      "/etc/",
      home,
      ctx.repo.topLevel,
      os.homedir(),
      inject("realHome"),
      ".jsonl",
    ]) {
      expect(committed).not.toContain(text);
    }
    const saved = JSON.parse(
      await readFile(path.join(ctx.repo.dataDir, "runs", `${run.id}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(
      [
        "id",
        "ticket",
        "step",
        "agent",
        "model",
        "started_at",
        "finished_at",
        "result",
        "error",
        "retries",
        "retry_reasons",
        "usage",
        "tools",
        "session",
        "review",
        "waited_seconds",
        "check_seconds",
      ].sort(),
    );
    expect(saved["usage"]).toEqual({ input: 7, output: 14, cache_read: 700, cache_write: 70 });
    expect(saved["tools"]).toEqual(TOOLS);
    expect(saved["session"]).toBeNull();
  });

  describe("会話記録の場所（MT-2）", () => {
    /** Run の ID を含まないサブエージェントの会話記録（見直しを終えた後に run start した見直し役など）。期間の応答 2 つ */
    async function subagentTranscript(projectDir: string, run: Run, n: number): Promise<string> {
      const t = (ms: number) => new Date(Date.parse(run.started_at) + ms).toISOString();
      const file = path.join(projectDir, "s1", "subagents", "agent-a.jsonl");
      const line = (id: string, ms: number) => ({
        type: "assistant",
        timestamp: t(ms),
        message: {
          id,
          model: "model-from-transcript",
          content: "答え",
          usage: {
            input_tokens: n,
            output_tokens: n,
            cache_read_input_tokens: n,
            cache_creation_input_tokens: n,
          },
        },
      });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        [line("m1", -500), line("m2", 100)].map((l) => JSON.stringify(l)).join("\n") + "\n",
      );
      return file;
    }

    it("start は session を Run に、transcript をこのマシンの deguboard-local/transcripts/ に置き、finish はそのファイルの先頭から数えて Git にはパスを入れない", async () => {
      const { ctx, home, projectDir } = await withTranscripts(true);
      const file = path.join(projectDir, "s1", "subagents", "agent-a.jsonl");
      const run = (
        await runCommand(runStart, ctx, {
          ticket: "t1",
          step: "review",
          agent: "claude-code",
          session: "s1",
          transcript: file,
        })
      ).data as Run;
      expect(run.session).toBe("s1");
      await subagentTranscript(projectDir, run, 5);
      const local = JSON.parse(
        await readFile(path.join(ctx.repo.localDir, "transcripts", `${run.id}.json`), "utf8"),
      ) as unknown;
      expect(local).toEqual({ path: file });
      const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
      // ID の出ていない記録でも、場所のファイルの先頭から数える（開始の前の応答も入る）
      expect(r.data).toMatchObject({ session: "s1", usage: { input: 10, output: 10 } });
      const committed = (await git(ctx.repo.dataDir, ["show", "--format=", "HEAD"])).stdout;
      for (const text of [home, ".jsonl", "subagents", "transcripts"]) {
        expect(committed).not.toContain(text);
      }
      // 閉じても場所は残し、refresh も同じファイルから数える
      await subagentTranscript(projectDir, run, 7);
      const refreshed = await runCommand(runRefresh, ctx, { runs: [run.id], dry_run: true });
      expect((refreshed.data as RunRefreshItem[])[0]!.changes).toContainEqual({
        field: "usage.input",
        from: 10,
        to: 14,
      });
    });

    it("場所のファイルがこのマシンで読めなければ、推測に落とさず使用量を null にして警告する", async () => {
      const { ctx, projectDir } = await withTranscripts(true);
      const run = (
        await runCommand(runStart, ctx, {
          ticket: "t1",
          step: "implement",
          agent: "claude-code",
          transcript: path.join(projectDir, "gone", "subagents", "agent-x.jsonl"),
        })
      ).data as Run;
      // 推測なら見つかる記録（ID を含む）があっても使わない
      await transcript(projectDir, run);
      const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
      expect(r.data).toMatchObject({ usage: { input: null, output: null } });
      expect(r.warnings).toEqual([expect.stringContaining("Cannot read")]);
    });

    it("agent の claim は session と transcript を開く Run に渡し、人の claim と no_run では使い方の誤りにする", async () => {
      const { ctx, projectDir } = await withTranscripts(true);
      const file = path.join(projectDir, "s1.jsonl");
      const claimed = await runCommand(ticketClaim, ctx, {
        no_worktree: true,
        ticket: "t1",
        agent: "claude-code",
        session: "s1",
        transcript: file,
        approved_by: "human",
      });
      const id = (claimed.data as { run: string }).run;
      const running = (await runCommand(runList, ctx, { running: true })).data as RunView[];
      expect(running.find((r) => r.id === id)?.session).toBe("s1");
      await expect(
        runCommand(ticketClaim, ctx, {
          no_worktree: true,
          ticket: "t2",
          no_run: true,
          session: "s1",
        }),
      ).rejects.toThrow(/session and transcript/);
      const human = { ...ctx, actor: { ...ctx.actor, kind: "human" as const } };
      await expect(
        runCommand(ticketClaim, human, { no_worktree: true, ticket: "t2", transcript: file }),
      ).rejects.toThrow(/session and transcript/);
    });
  });
});

describe("deguboard-local/runs/ の壊れた記録", () => {
  /** 読めない実行中の記録を置く。JSON でないもの・スキーマに合わないもの・ファイル名と中の id が違うもの */
  async function broken(ctx: CommandContext) {
    const dir = path.join(ctx.repo.localDir, "runs");
    await mkdir(dir, { recursive: true });
    const files = {
      json: "r20261101-000000-0001",
      schema: "r20261101-000000-0002",
      mismatch: "r20261101-000000-0003",
    };
    await writeFile(path.join(dir, `${files.json}.json`), "{ 壊れた");
    await writeFile(
      path.join(dir, `${files.schema}.json`),
      JSON.stringify({ id: files.schema, ticket: "t1", step: "implement" }),
    );
    const valid = await start(ctx, "t2", "review");
    const text = (await readFile(path.join(dir, `${valid.id}.json`), "utf8")).replace(
      valid.id,
      "r20261101-999999-9999",
    );
    await runCommand(runFinish, ctx, { run: valid.id, result: "interrupted" });
    await writeFile(path.join(dir, `${files.mismatch}.json`), text);
    // Run の ID の形でないファイルは記録として読まない
    await writeFile(path.join(dir, "notes.txt"), "メモ");
    return { dir, files };
  }

  it("list は読めない記録を飛ばして警告に出し、記録は消さない", async () => {
    const ctx = await prepared();
    const { dir, files } = await broken(ctx);
    const running = await start(ctx, "t1");
    const r = await runCommand(runList, ctx, {});
    expect((r.data as RunView[]).filter((v) => v.running).map((v) => v.id)).toEqual([running.id]);
    expect(r.warnings).toEqual([
      `deguboard-local/runs/${files.json}.json: Cannot parse JSON`,
      `deguboard-local/runs/${files.schema}.json: Does not match the schema`,
      `deguboard-local/runs/${files.mismatch}.json: The ID ${files.mismatch} in the file name differs from the id r20261101-999999-9999 inside`,
    ]);
    const recent = await runCommand(runRecent, ctx, {});
    expect(recent.warnings).toEqual(r.warnings);
    expect(
      (recent.data as TicketRunsView[]).flatMap((v) => v.runs.map((run) => run.id)).sort(),
    ).toEqual((r.data as RunView[]).map((run) => run.id).sort());
    for (const id of Object.values(files))
      expect(await exists(path.join(dir, `${id}.json`))).toBe(true);
  });

  it("start は読めない記録があっても止まらず、同じチケットと step でも始められる", async () => {
    const ctx = await prepared();
    const { dir, files } = await broken(ctx);
    // スキーマに合わない記録は t1 の implement を名乗るが、読めないので重複とはみなさない
    const r = await runCommand(runStart, ctx, {
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
    });
    expect(r.data).toMatchObject({ ticket: "t1", step: "implement", result: null });
    expect(r.warnings).toEqual([]);
    for (const id of Object.values(files))
      expect(await exists(path.join(dir, `${id}.json`))).toBe(true);
  });

  it("finish は読めない記録を VALIDATION_FAILED で拒否し、記録も runs/ も書き換えない", async () => {
    const ctx = await prepared();
    const { dir, files } = await broken(ctx);
    for (const id of Object.values(files)) {
      const before = await readFile(path.join(dir, `${id}.json`), "utf8");
      await expect(
        runCommand(runFinish, ctx, { run: id, result: "interrupted" }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringContaining(`Cannot read the record of running Run ${id}`),
      });
      expect(await readFile(path.join(dir, `${id}.json`), "utf8")).toBe(before);
      expect(await exists(path.join(ctx.repo.dataDir, "runs", `${id}.json`))).toBe(false);
    }
  });
});

describe("run finish のモデル名と finished_at", () => {
  /** 会話記録（モデル名 model-from-transcript）を読める文脈 */
  async function withModelTranscript() {
    const ctx = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "metrics.read_transcripts", value: "true" });
    await runCommand(commit, ctx, {});
    ctx.config = ctx.store.config;
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    ctx.env = { HOME: home };
    const projectDir = path.join(
      home,
      ".claude",
      "projects",
      ctx.repo.topLevel.replace(/[^A-Za-z0-9]/g, "-"),
    );
    const startWith = async (ticket: string, model?: string) => {
      const run = (
        await runCommand(runStart, ctx, {
          ticket,
          step: "implement",
          agent: "claude-code",
          ...(model ? { model } : {}),
        })
      ).data as Run;
      const at = new Date(Date.parse(run.started_at) + 100).toISOString();
      const line = {
        type: "assistant",
        timestamp: at,
        message: {
          id: `m-${run.id}`,
          model: "model-from-transcript",
          content: "答え",
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      };
      // 数えるのは Run の ID が出た後の行
      const intro = { type: "user", timestamp: run.started_at, message: { content: run.id } };
      await mkdir(projectDir, { recursive: true });
      const file = path.join(projectDir, `${run.id}.jsonl`);
      await writeFile(file, [intro, line].map((l) => JSON.stringify(l)).join("\n") + "\n");
      return run;
    };
    return { ctx, startWith };
  }

  it("モデル名は会話記録の名前 > finish で明示した名前 > start の記録の名前の順に採る", async () => {
    const { ctx, startWith } = await withModelTranscript();
    const finish = async (run: Run, model?: string) =>
      (
        await runCommand(runFinish, ctx, {
          run: run.id,
          result: "success",
          ...(model ? { model } : {}),
        })
      ).data as Run;

    // 会話記録から取れれば、start・finish の別名より先
    expect((await finish(await startWith("t1", "sonnet"), "opus")).model).toBe(
      "model-from-transcript",
    );
    expect((await finish(await startWith("t1", "sonnet"))).model).toBe("model-from-transcript");
    expect((await finish(await startWith("t2"))).model).toBe("model-from-transcript");
  });

  it("会話記録からモデル名が取れないときは、finish で明示した名前 > start の記録の名前を使う", async () => {
    const ctx = await prepared();
    const finish = async (ticket: string, startModel?: string, model?: string) => {
      const run = (
        await runCommand(runStart, ctx, {
          ticket,
          step: "implement",
          agent: "claude-code",
          ...(startModel ? { model: startModel } : {}),
        })
      ).data as Run;
      return (
        await runCommand(runFinish, ctx, {
          run: run.id,
          result: "success",
          ...(model ? { model } : {}),
        })
      ).data as Run;
    };
    expect((await finish("t1", "model-at-start", "model-explicit")).model).toBe("model-explicit");
    expect((await finish("t1", "model-at-start")).model).toBe("model-at-start");
    expect((await finish("t2", undefined, "model-explicit")).model).toBe("model-explicit");
  });

  it("finish の時刻が start より前（時計のずれ）なら finished_at を started_at に揃え、実行時間は 0 になる", async () => {
    const ctx = await prepared();
    const run = await start(ctx, "t1");
    ctx.now = () => new Date(Date.parse(run.started_at) - 60_000);
    const r = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect((r.data as Run).finished_at).toBe(run.started_at);
    const listed = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(listed.map((v) => [v.id, v.duration_seconds])).toEqual([[run.id, 0]]);

    // 遅れていなければ finish の時刻のまま
    const later = await start(ctx, "t2");
    const at = new Date(Date.parse(later.started_at) + 30_000);
    ctx.now = () => at;
    const done = await runCommand(runFinish, ctx, { run: later.id, result: "success" });
    expect((done.data as Run).finished_at).toBe(at.toISOString().replace(/\.\d{3}Z$/, "Z"));
  });
});

describe("run refresh の取り直し（RN-4・MT-5）", () => {
  /** 会話記録を読める・書き込みのたびにコミットする（commit.mode: each）文脈（データのリモートはない）。会話記録は finish の後に置き、閉じた Run を取り直す */
  async function closedRuns() {
    const ctx = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "commit.mode", value: "each" });
    await runCommand(configSet, asHuman(ctx), { key: "metrics.read_transcripts", value: "true" });
    await runCommand(commit, ctx, {});
    ctx.config = ctx.store.config;
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    ctx.env = { HOME: home };
    const projectDir = path.join(
      home,
      ".claude",
      "projects",
      ctx.repo.topLevel.replace(/[^A-Za-z0-9]/g, "-"),
    );
    /** Run の期間の応答 1 つを持つ会話記録。usage のキーを省けばその値は取れない */
    const transcriptFor = async (run: Run, usage: Record<string, number>) => {
      const at = new Date(Date.parse(run.started_at) + 100);
      const intro = { type: "user", timestamp: run.started_at, message: { content: run.id } };
      const line = {
        type: "assistant",
        timestamp: at.toISOString(),
        message: {
          id: `m-${run.id}`,
          model: "claude-opus-from-transcript",
          content: "答え",
          usage,
        },
      };
      await mkdir(projectDir, { recursive: true });
      const file = path.join(projectDir, `${run.id}.jsonl`);
      await writeFile(file, [intro, line].map((l) => JSON.stringify(l)).join("\n") + "\n");
    };
    /** 会話記録のないまま閉じた Run（使用量は null、モデル名は start の別名） */
    const closedRun = async (ticket: string, model = "opus") => {
      const run = (
        await runCommand(runStart, ctx, { ticket, step: "implement", agent: "claude-code", model })
      ).data as Run;
      return (await runCommand(runFinish, ctx, { run: run.id, result: "success" })).data as Run;
    };
    const saved = async (id: string) =>
      readFile(path.join(ctx.repo.dataDir, "runs", `${id}.json`), "utf8");
    const head = async () => (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    return { ctx, transcriptFor, closedRun, saved, head, projectDir };
  }

  const full = {
    input_tokens: 3,
    output_tokens: 4,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 6,
  };

  it("閉じた Run の別名のモデル名と null の使用量を会話記録の値で書き換え、1 回の書き込みでコミットする", async () => {
    const { ctx, transcriptFor, closedRun, saved } = await closedRuns();
    const a = await closedRun("t1");
    const b = await closedRun("t2");
    await transcriptFor(a, full);
    await transcriptFor(b, full);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id, b.id] });
    expect(r.warnings).toEqual([]);
    expect(r.write).toMatchObject({ committed: true, pushed: false });
    const items = r.data as RunRefreshItem[];
    expect(items.map((i) => [i.id, i.updated])).toEqual([
      [a.id, true],
      [b.id, true],
    ]);
    expect(items[0]?.changes).toEqual([
      { field: "model", from: "opus", to: "claude-opus-from-transcript" },
      { field: "usage.input", from: null, to: 3 },
      { field: "usage.output", from: null, to: 4 },
      { field: "usage.cache_read", from: null, to: 50 },
      { field: "usage.cache_write", from: null, to: 6 },
    ]);
    const after = JSON.parse(await saved(a.id)) as Run;
    // 取り直すのはモデル名と使用量だけで、ほかの値は変えない
    expect(after).toEqual({
      ...a,
      // 止まって待っている印は閉じた Run に書かない（RN-3）
      waiting_since: undefined,
      settling_since: undefined,
      model: "claude-opus-from-transcript",
      usage: { input: 3, output: 4, cache_read: 50, cache_write: 6 },
    });
    const changed = (
      await git(ctx.repo.dataDir, ["show", "--name-only", "--format=%s", "HEAD"])
    ).stdout.trim();
    expect(changed.split("\n")).toEqual([
      `Re-read Runs from transcripts: ${a.id} ${b.id}`,
      "",
      // git は名前の順に並べる
      ...[`runs/${a.id}.json`, `runs/${b.id}.json`].sort(),
    ]);
    // 同じ値なら差分はなく、書かない
    const again = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect((again.data as RunRefreshItem[])[0]).toMatchObject({ changes: [], updated: false });
    expect(again.write).toBeUndefined();
  });

  it("--dry-run は書き換える差分を返し、記録もコミットも変えない", async () => {
    const { ctx, transcriptFor, closedRun, saved, head } = await closedRuns();
    const a = await closedRun("t1");
    await transcriptFor(a, full);
    const before = await saved(a.id);
    const sha = await head();
    const r = await runCommand(runRefresh, ctx, { runs: [a.id], dry_run: true });
    expect(r.write).toBeUndefined();
    expect((r.data as RunRefreshItem[])[0]).toMatchObject({
      id: a.id,
      updated: false,
      changes: expect.arrayContaining([
        { field: "model", from: "opus", to: "claude-opus-from-transcript" },
        { field: "usage.cache_read", from: null, to: 50 },
      ]),
    });
    expect(await saved(a.id)).toBe(before);
    expect(await head()).toBe(sha);
  });

  it("取れなかった値は今の値を消さずに残し、値の名前を挙げて警告する", async () => {
    const { ctx, transcriptFor, saved } = await closedRuns();
    // 使用量の一部が記録済みの閉じた Run
    const started = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "implement",
        agent: "claude-code",
        model: "opus",
      })
    ).data as Run;
    await finishRun(ctx, started.id, {
      result: "success",
      usage: { cache_read: 900, cache_write: 90 },
      now: new Date(),
    });
    // 会話記録には cache の値がない
    await transcriptFor(started, { input_tokens: 3, output_tokens: 4 });
    const r = await runCommand(runRefresh, ctx, { runs: [started.id] });
    expect((r.data as RunRefreshItem[])[0]).toMatchObject({
      kept: ["usage.cache_read", "usage.cache_write"],
      updated: true,
    });
    expect(r.warnings).toEqual([
      `Run ${started.id}: usage.cache_read, usage.cache_write could not be read from the conversation record, so the current values are kept`,
    ]);
    expect((JSON.parse(await saved(started.id)) as Run).usage).toEqual({
      input: 3,
      output: 4,
      cache_read: 900,
      cache_write: 90,
    });

    // 会話記録がなければ何も書き換えず、Adapter の理由を「今の値を残す」で 1 回だけ出す
    const lost = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "implement",
        agent: "claude-code",
        model: "opus",
      })
    ).data as Run;
    await runCommand(runFinish, ctx, { run: lost.id, result: "success" });
    const before = await saved(lost.id);
    const none = await runCommand(runRefresh, ctx, { runs: [lost.id] });
    expect(none.write).toBeUndefined();
    expect(none.warnings).toEqual([
      `Run ${lost.id}: Run ${lost.id} not found in the Claude Code conversation record. Keep the current value`,
    ]);
    expect((none.data as RunRefreshItem[])[0]?.kept).toHaveLength(5);
    expect(await saved(lost.id)).toBe(before);
  });

  it("Adapter のない agent の Run も、警告の末尾は「今の値を残す」になる", async () => {
    const { ctx, saved } = await closedRuns();
    const started = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "no-such-agent" })
    ).data as Run;
    await runCommand(runFinish, ctx, { run: started.id, result: "success" });
    const before = await saved(started.id);
    const r = await runCommand(runRefresh, ctx, { runs: [started.id] });
    expect(r.warnings).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Run ${started.id}: There is no Adapter for agent no-such-agent \\(.*\\)\\. Keep the current value$`,
        ),
      ),
    ]);
    expect(await saved(started.id)).toBe(before);
  });

  it("Adapter を消した codex・copilot の Run（前の版が使用量を取り込んだ記録）も一覧と集計で読め、取り直しは今の値を残す（t1466）", async () => {
    const { ctx, saved, projectDir } = await closedRuns();
    const recorded = async (ticket: string, agent: string) => {
      const s = (await runCommand(runStart, ctx, { ticket, step: "implement", agent })).data as Run;
      await finishRun(ctx, s.id, {
        result: "success",
        usage: { input: 10, output: 20, cache_read: 30, cache_write: 40 },
        now: new Date(),
      });
      return s;
    };
    const codex = await recorded("t1", "codex");
    const copilot = await recorded("t2", "copilot");
    // 同じ期間に Claude Code の会話記録があっても、codex・copilot の Run には取り込まない
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, "s.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: codex.started_at,
        message: { content: codex.id },
      }) + "\n",
    );
    const before = [await saved(codex.id), await saved(copilot.id)];
    const listed = (await runCommand(runList, ctx, {})).data as RunView[];
    expect(listed.map((r) => [r.agent, r.usage.input])).toEqual(
      expect.arrayContaining([
        ["codex", 10],
        ["copilot", 10],
      ]),
    );
    const byAgent = await runCommand(metricsShow, ctx, { by: "agent" });
    expect(byAgent.data.groups.map((g) => [g.key, g.runs, g.input])).toEqual(
      expect.arrayContaining([
        ["codex", 1, 10],
        ["copilot", 1, 10],
      ]),
    );
    const r = await runCommand(runRefresh, ctx, { runs: [codex.id, copilot.id] });
    expect(r.write).toBeUndefined();
    expect(r.warnings).toEqual([
      `Run ${codex.id}: There is no Adapter for agent codex (only claude-code can be imported). Keep the current value`,
      `Run ${copilot.id}: There is no Adapter for agent copilot (only claude-code can be imported). Keep the current value`,
    ]);
    expect([await saved(codex.id), await saved(copilot.id)]).toEqual(before);
  });

  it("使用量の 4 つをすべて取り直せたら usage.estimated を外し、一部だけなら残す（RN-2）", async () => {
    const { ctx, transcriptFor, saved } = await closedRuns();
    const closeEstimated = async (ticket: string) => {
      const s = (
        await runCommand(runStart, ctx, { ticket, step: "implement", agent: "claude-code" })
      ).data as Run;
      await finishRun(ctx, s.id, {
        result: "success",
        usage: { input: 1, output: 1, cache_read: 1, cache_write: 1, estimated: true },
        now: new Date(),
      });
      return s;
    };
    const a = await closeEstimated("t1");
    await transcriptFor(a, full);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect((r.data as RunRefreshItem[])[0]?.changes).toContainEqual({
      field: "usage.estimated",
      from: true,
      to: null,
    });
    expect((JSON.parse(await saved(a.id)) as Run).usage).toEqual({
      input: 3,
      output: 4,
      cache_read: 50,
      cache_write: 6,
    });

    const b = await closeEstimated("t2");
    await transcriptFor(b, { input_tokens: 3, output_tokens: 4 });
    await runCommand(runRefresh, ctx, { runs: [b.id] });
    expect((JSON.parse(await saved(b.id)) as Run).usage).toMatchObject({
      input: 3,
      cache_read: 1,
      estimated: true,
    });
  });

  it("read_transcripts が false なら会話記録を読まず、今の値を残して警告する（MT-2）", async () => {
    const { ctx, transcriptFor, closedRun, saved } = await closedRuns();
    const a = await closedRun("t1");
    await transcriptFor(a, full);
    await runCommand(configSet, asHuman(ctx), { key: "metrics.read_transcripts", value: "false" });
    ctx.config = ctx.store.config;
    const before = await saved(a.id);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect(r.warnings[0]).toMatch(/conversation record is not read\. Keep the current value$/);
    expect(await saved(a.id)).toBe(before);
  });

  it("終了の時刻から 30 日を過ぎた Run は、会話記録があっても読まずに今の値を残して警告する（MT-5）", async () => {
    const { ctx, transcriptFor, closedRun, saved } = await closedRuns();
    const a = await closedRun("t1");
    await transcriptFor(a, full);
    const before = await saved(a.id);
    const finished = Date.parse(a.finished_at!);
    // 期間の中（30 日の直前）なら取り直す
    ctx.now = () => new Date(finished + TRANSCRIPT_RETENTION_DAYS * 86400_000 - 1000);
    const inside = await runCommand(runRefresh, ctx, { runs: [a.id], dry_run: true });
    expect((inside.data as RunRefreshItem[])[0]!.changes).not.toEqual([]);
    ctx.now = () => new Date(finished + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect(r.warnings).toEqual([
      `Run ${a.id}: A Run more than 30 days past its end time (finished_at) is not read again, because its conversation record location is cleaned up. Keep the current value`,
    ]);
    expect(r.data).toMatchObject([{ id: a.id, changes: [], updated: false }]);
    expect(await saved(a.id)).toBe(before);
  });

  it("閉じた Run の waited_seconds を閉じるときと同じ関数で数え直し、何度数えても同じ値で、数えられなければ・期間を過ぎれば今の値を残して警告する（MT-5・t960）", async () => {
    const { ctx, saved, projectDir } = await closedRuns();
    const t0 = Date.parse("2026-11-10T00:00:00Z");
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    /** サブエージェントの記録。62 秒目に親の続きの依頼が来るので、直前の行（2 秒目）からの 60 秒が待ち */
    const record = async (file: string, origin: object = { kind: "coordinator" }) => {
      const usage = {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 1,
      };
      const use = (s: number, id: string) => ({
        type: "assistant",
        timestamp: at(s),
        message: {
          id: `m-${id}`,
          model: "claude-opus-from-transcript",
          content: [{ type: "tool_use", id, name: "Bash", input: {} }],
          usage,
        },
      });
      const user = (s: number, content: unknown, over: object = {}) => ({
        type: "user",
        timestamp: at(s),
        message: { role: "user", content },
        ...over,
      });
      const result = (s: number, id: string) =>
        user(s, [{ type: "tool_result", tool_use_id: id, content: "結果" }]);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        [
          user(0, "依頼"),
          use(1, "u1"),
          result(2, "u1"),
          user(62, "続きの依頼", { isMeta: true, origin }),
          use(63, "u2"),
          result(64, "u2"),
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
      );
    };
    const closedAt = async (ticket: string, file: string) => {
      ctx.now = () => new Date(t0);
      const run = (
        await runCommand(runStart, ctx, {
          ticket,
          step: "implement",
          agent: "claude-code",
          session: "s1",
          transcript: file,
        })
      ).data as Run;
      ctx.now = () => new Date(t0 + 120_000);
      return (await runCommand(runFinish, ctx, { run: run.id, result: "success" })).data as Run;
    };

    // 記録が閉じた後に置かれた Run は、閉じたときには待ちを数えられず null
    const late = path.join(projectDir, "s1", "subagents", "agent-a.jsonl");
    const a = await closedAt("t1", late);
    expect(a.waited_seconds).toBeNull();
    await record(late);
    // 閉じるときに記録があった Run は、閉じるときに 60 秒と数える
    const early = path.join(projectDir, "s1", "subagents", "agent-b.jsonl");
    await record(early);
    const b = await closedAt("t2", early);
    expect(b.waited_seconds).toBe(60);

    ctx.now = () => new Date(t0 + 86400_000);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id, b.id] });
    expect(r.warnings).toEqual([]);
    const items = r.data as RunRefreshItem[];
    // 閉じるときと同じ値に数え直し、閉じるときに数えた Run は変えない
    expect(items[0]!.changes).toContainEqual({ field: "waited_seconds", from: null, to: 60 });
    expect(items[1]!.changes.map((c) => c.field)).not.toContain("waited_seconds");
    expect((JSON.parse(await saved(a.id)) as Run).waited_seconds).toBe(60);
    // 何度数えても同じ値で、書かない
    const again = await runCommand(runRefresh, ctx, { runs: [a.id, b.id] });
    expect(again.data).toMatchObject([
      { changes: [], updated: false },
      { changes: [], updated: false },
    ]);
    expect(again.write).toBeUndefined();

    // 知らない形の入力で数えられなければ、今の値を残し、Adapter の理由を「今の値を残す」で出す
    await record(late, { kind: "no-such-origin" });
    const unknown = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect((unknown.data as RunRefreshItem[])[0]).toMatchObject({
      changes: [],
      kept: ["waited_seconds"],
    });
    expect(unknown.warnings).toEqual([
      `Run ${a.id}: The Claude Code conversation record has an input of an unknown form, so the waits are not counted. Keep the current value`,
    ]);
    expect((JSON.parse(await saved(a.id)) as Run).waited_seconds).toBe(60);

    // 期間を過ぎた Run は、待ちの区間が変わる記録があっても読まずに今の値を残す
    await writeFile(late, "");
    ctx.now = () => new Date(t0 + 120_000 + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const expired = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect((expired.data as RunRefreshItem[])[0]).toMatchObject({
      changes: [],
      kept: expect.arrayContaining(["waited_seconds"]),
    });
    expect(expired.warnings).toEqual([expect.stringContaining("is not read again")]);
    expect((JSON.parse(await saved(a.id)) as Run).waited_seconds).toBe(60);
  });

  it("待ちを数えない Run（親のセッションの記録で開いた Run）は、waited_seconds に触れず警告もしない（t960）", async () => {
    const { ctx, transcriptFor, closedRun, saved } = await closedRuns();
    const a = await closedRun("t1");
    await transcriptFor(a, full);
    const r = await runCommand(runRefresh, ctx, { runs: [a.id] });
    expect(r.warnings).toEqual([]);
    const item = (r.data as RunRefreshItem[])[0]!;
    expect(item.kept).toEqual([]);
    expect(item.changes.map((c) => c.field)).not.toContain("waited_seconds");
    expect(ctx.store.runs.get(a.id)!.raw).toHaveProperty("waited_seconds", null);
    expect((JSON.parse(await saved(a.id)) as Run).waited_seconds).toBeNull();
  });

  it("実行中・見つからない・ID の形でない Run は、ほかの Run も書き換えずに拒否する", async () => {
    const { ctx, transcriptFor, closedRun, saved } = await closedRuns();
    const a = await closedRun("t1");
    await transcriptFor(a, full);
    const before = await saved(a.id);
    const running = await start(ctx, "t2");
    await expect(runCommand(runRefresh, ctx, { runs: [a.id, running.id] })).rejects.toMatchObject({
      code: "REJECTED",
      message: expect.stringContaining("is still running"),
    });
    await expect(
      runCommand(runRefresh, ctx, { runs: [a.id, "r20261101-000000-0000"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(runCommand(runRefresh, ctx, { runs: ["nope"] })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await saved(a.id)).toBe(before);
  });
});

describe("run prune-transcripts（会話記録の場所の片付け。RN-3・MT-5）", () => {
  /** HOME を一時ディレクトリにした文脈と、会話記録の置き場所の下のパス */
  async function located() {
    const ctx = await prepared();
    const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    ctx.env = { HOME: home };
    const projectDir = path.join(
      home,
      ".claude",
      "projects",
      ctx.repo.topLevel.replace(/[^A-Za-z0-9]/g, "-"),
    );
    const dir = path.join(ctx.repo.localDir, "transcripts");
    const startAt = async (ticket: string, step: string, file: string) =>
      (
        await runCommand(runStart, ctx, {
          ticket,
          step,
          agent: "claude-code",
          transcript: path.join(projectDir, file),
        })
      ).data as Run;
    const finish = async (run: Run) =>
      (await runCommand(runFinish, ctx, { run: run.id, result: "success" })).data as Run;
    const entries = async () => (await readdir(dir)).sort();
    return { ctx, dir, startAt, finish, entries };
  }

  it("終了の時刻から 30 日を過ぎた Run と Run のない ID の場所を消し、実行中の Run と同じファイルを指すものとほかのファイルは残す", async () => {
    const { ctx, dir, startAt, finish, entries } = await located();
    const old = await finish(await startAt("t1", "implement", "s1/subagents/agent-a.jsonl"));
    const shared = await finish(await startAt("t1", "review", "s1/subagents/agent-b.jsonl"));
    // 続けて頼んだサブエージェントは同じファイルに書き足す。前の Run の場所は数え始めに要る
    const running = await startAt("t2", "implement", "s1/subagents/agent-b.jsonl");
    const orphan = "r20200101-000000-abcd";
    await writeFile(path.join(dir, `${orphan}.json`), `${JSON.stringify({ path: "/x" })}\n`);
    await writeFile(path.join(dir, "notes.txt"), "手で置いたファイル\n");
    const all = await entries();

    // 期間の中なら、消すのは Run のない ID だけ。--dry-run は消さない
    const dry = await runCommand(runPruneTranscripts, ctx, { dry_run: true });
    expect(dry.data).toEqual({ removed: [{ id: orphan, reason: "orphan" }], kept: 3 });
    expect(await entries()).toEqual(all);

    const finished = Math.max(Date.parse(old.finished_at!), Date.parse(shared.finished_at!));
    ctx.now = () => new Date(finished + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const r = await runCommand(runPruneTranscripts, ctx, {});
    expect(r.data).toEqual({
      removed: [
        { id: orphan, reason: "orphan" },
        { id: old.id, reason: "expired" },
      ],
      kept: 2,
    });
    expect(r.write).toBeUndefined();
    expect(await entries()).toEqual(
      ["notes.txt", `${running.id}.json`, `${shared.id}.json`].sort(),
    );

    // 同じファイルを指す Run が閉じても、期間の中なら残す。どちらも期間を過ぎたら消す
    const later = await finish(running);
    expect((await runCommand(runPruneTranscripts, ctx, {})).data).toEqual({ removed: [], kept: 2 });
    ctx.now = () =>
      new Date(Date.parse(later.finished_at!) + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const again = await runCommand(runPruneTranscripts, ctx, {});
    expect(again.data).toEqual({
      removed: [shared.id, running.id].sort().map((id) => ({ id, reason: "expired" })),
      kept: 0,
    });
    expect(await entries()).toEqual(["notes.txt"]);
  });

  it("実行中の記録が壊れて読めない Run の場所は、Run のない ID とみなさずに残す", async () => {
    const { ctx, startAt, entries } = await located();
    const broken = await startAt("t1", "implement", "s1/subagents/agent-a.jsonl");
    await writeFile(path.join(ctx.repo.localDir, "runs", `${broken.id}.json`), "{ 壊れた記録\n");
    const r = await runCommand(runPruneTranscripts, ctx, {});
    expect(r.data).toEqual({ removed: [], kept: 1 });
    expect(await entries()).toEqual([`${broken.id}.json`]);
  });

  it("sync は期間を過ぎた Run の場所を消し、実行中の Run と期間の中の Run の場所は残す", async () => {
    const { ctx, startAt, finish, entries } = await located();
    const old = await finish(await startAt("t1", "implement", "s1/subagents/agent-a.jsonl"));
    ctx.now = () =>
      new Date(Date.parse(old.finished_at!) + TRANSCRIPT_RETENTION_DAYS * 86400_000 - 1000);
    const recent = await finish(await startAt("t1", "review", "s1/subagents/agent-b.jsonl"));
    const running = await startAt("t2", "implement", "s1/subagents/agent-c.jsonl");

    // 期間の直前の sync は何も消さない
    await runCommand(sync, ctx, {});
    expect(await entries()).toEqual(
      [old.id, recent.id, running.id].map((id) => `${id}.json`).sort(),
    );

    ctx.now = () => new Date(Date.parse(old.finished_at!) + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const r = await runCommand(sync, ctx, {});
    expect(await entries()).toEqual([recent.id, running.id].map((id) => `${id}.json`).sort());
    expect(r.warnings.filter((w) => w.includes("transcripts"))).toEqual([]);
  });

  it("消せなかった場所は removed に入れずに kept に数え、件数と理由を警告する。--dry-run は消すことになるものとして返し、警告しない", async () => {
    const { ctx, dir, startAt, finish, entries } = await located();
    const old = await finish(await startAt("t1", "implement", "s1/subagents/agent-a.jsonl"));
    // ディレクトリは unlink できない（権限で消せない形は root で動かすと消せてしまう）
    const stuck = ["r20200101-000000-abcd", "r20200102-000000-abcd"];
    for (const id of stuck) await mkdir(path.join(dir, `${id}.json`));
    ctx.now = () => new Date(Date.parse(old.finished_at!) + TRANSCRIPT_RETENTION_DAYS * 86400_000);

    const dry = await runCommand(runPruneTranscripts, ctx, { dry_run: true });
    expect(dry.data).toEqual({
      removed: [
        ...stuck.map((id) => ({ id, reason: "orphan" })),
        { id: old.id, reason: "expired" },
      ],
      kept: 0,
    });
    expect(dry.warnings).toEqual([]);

    const r = await runCommand(runPruneTranscripts, ctx, {});
    expect(r.data).toEqual({ removed: [{ id: old.id, reason: "expired" }], kept: 2 });
    expect(r.warnings).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Cannot delete 2 expired conversation record paths in deguboard-local/transcripts/ \\(${stuck[0]}: E[A-Z]+: .*\\)\\. The next dg sync tries again$`,
        ),
      ),
    ]);
    expect(await entries()).toEqual(stuck.map((id) => `${id}.json`));
  });

  it("sync は消せない場所があっても止まらず、ほかを消して警告する", async () => {
    const { ctx, dir, startAt, finish, entries } = await located();
    const stuck = await finish(await startAt("t1", "implement", "s1/subagents/agent-a.jsonl"));
    const old = await finish(await startAt("t1", "review", "s1/subagents/agent-b.jsonl"));
    // ディレクトリは unlink できない（権限で消せない形は root で動かすと消せてしまう）
    await rm(path.join(dir, `${stuck.id}.json`));
    await mkdir(path.join(dir, `${stuck.id}.json`));
    ctx.now = () => new Date(Date.parse(old.finished_at!) + TRANSCRIPT_RETENTION_DAYS * 86400_000);
    const r = await runCommand(sync, ctx, {});
    expect(await entries()).toEqual([`${stuck.id}.json`]);
    expect(r.warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(`^Cannot delete 1 expired conversation record paths .*\\(${stuck.id}: `),
      ),
    );
  });

  it("sync は片付けそのものが失敗しても、結果を返して警告する", async () => {
    const { ctx } = await located();
    ctx.now = () => {
      throw new Error("片付けの失敗");
    };
    const r = await runCommand(sync, ctx, {});
    expect(r.data.conflicts).toEqual([]);
    expect(r.warnings).toContainEqual(
      expect.stringContaining("deguboard-local/transcripts/: 片付けの失敗"),
    );
  });

  it("場所のディレクトリがなければ何もしない", async () => {
    const { ctx } = await located();
    const r = await runCommand(runPruneTranscripts, ctx, {});
    expect(r.data).toEqual({ removed: [], kept: 0 });
  });
});
