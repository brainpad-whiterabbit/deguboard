// 集計（runs/<id>.json）のある実行中の記録を、ほかの dg がいつ消すか（t1583）。
// 閉じる処理は「集計を書く → コミット（→ push）→ 実行中の記録を消す」の順で、集計を書いた後は Run のロックを放す。
// 間に別の dg が読むか始めるかして記録を消すと、続く処理が例外で終わって集計が消えたときに閉じ直す元がなくなる。
// 競合は回数を重ねても示せないので、2 つの段の間の状態をディスクに置く（集計を書くだけの closeRun・push の直前の割り込み・
// テストが持つ書き込みのロック）。時刻には頼らない。消すかどうかの組み合わせは running-judge.test.ts
import { access, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman, openForInit } from "../../test/helpers/commands-context.js";
import { createFixtureFrom, removeRemotes, type Layout } from "../../test/helpers/git-fixture.js";
import { configSet } from "../commands/config.js";
import { openContext } from "../commands/context.js";
import { runCommand, type CommandContext } from "../commands/define.js";
import { runFinish, runList, runStart, type RunView } from "../commands/run.js";
import { commit, init } from "../commands/setup.js";
import { ticketCreate } from "../commands/ticket.js";
import { withLock } from "../git/lock.js";
import { withWriteLock } from "../git/write.js";
import type { Run } from "../model/run.js";
import { runPath } from "../storage/paths.js";
import { closeRun, finishRun, peekRunningRuns, readRunningRuns, startRun } from "./record.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const actor = { kind: "agent" as const, user: "eiki" };

/** init してチケット t1・t2 を起票した雛形の準備（テストファイルで 1 度だけ走る） */
async function prepareRepo(f: Layout): Promise<void> {
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
  await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
}

/** 雛形から写した文脈と、同じリポジトリを開き直す関数（別のプロセスの dg に相当）。既定は commit.mode が batch でリモートなし */
async function prepared(withRemote = false) {
  const f = withRemote
    ? await createFixtureFrom("running-remote", prepareRepo)
    : await createFixtureFrom("running-local", async (l) => {
        await prepareRepo(l);
        await removeRemotes(l.cloneA);
      });
  cleanups.push(f.cleanup);
  const open = () => openContext({ cwd: f.cloneA, actor });
  return { ctx: await open(), open };
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

const start = async (ctx: CommandContext, ticket: string, step = "implement") =>
  (await runCommand(runStart, ctx, { ticket, step, agent: "claude-code" })).data as Run;

const localFileOf = (ctx: CommandContext, id: string) => path.join(ctx.repo.localDir, runPath(id));
const summaryFileOf = (ctx: CommandContext, id: string) => path.join(ctx.repo.dataDir, runPath(id));

const runningIds = async (ctx: CommandContext) =>
  ((await runCommand(runList, ctx, { running: true })).data as RunView[]).map((r) => r.id);

/** 別の dg がする読みと start（どれも、集計のある実行中の記録を片付ける経路）。start は別のチケットの Run を開く */
const otherOps: Array<{ name: string; run: (other: CommandContext) => Promise<unknown> }> = [
  { name: "読む（run list）", run: (other) => runningIds(other) },
  { name: "読む（readRunningRuns）", run: (other) => readRunningRuns(other.repo) },
  {
    name: "始める（start）",
    run: (other) =>
      startRun(other.repo, {
        ticket: "t2",
        step: "implement",
        agent: "claude-code",
        now: new Date(),
      }),
  },
];

describe("集計をコミットし終えるまでの実行中の記録", () => {
  it.each(otherOps)(
    "集計を書いた後、コミットの前に別の dg が $name：記録は消えず、実行中には数えない。集計が消えれば記録から閉じ直せる",
    async ({ run: op }) => {
      const { ctx, open } = await prepared();
      const run = await start(ctx, "t1");
      const localFile = localFileOf(ctx, run.id);
      // 閉じる処理の 1 段目だけ：書き込みのロックの中で集計を書いて Run のロックを放す。コミットも、実行中の記録の片付けもまだ
      // （ロックを放すときに基準を記録するので、集計は dg の外の変更にならない）
      await withWriteLock(ctx.repo, () =>
        closeRun(ctx.store, ctx.repo, run.id, { result: "success", now: new Date() }),
      );
      expect(await exists(summaryFileOf(ctx, run.id))).toBe(true);

      const other = await open();
      await op(other);
      expect(await exists(localFile)).toBe(true);
      // 集計があるので、閉じた Run として扱う（実行中の一覧に出さず、もう一度は閉じない）
      expect(await runningIds(other)).not.toContain(run.id);
      expect((await peekRunningRuns(other.repo)).map((r) => r.id)).not.toContain(run.id);
      await expect(
        finishRun(other, run.id, { result: "failure", now: new Date() }),
      ).rejects.toMatchObject({ code: "REJECTED" });
      expect(await exists(localFile)).toBe(true);

      // 続く処理が例外で終わり、集計が消えた（push の拒否でコミットを捨てる reset と同じ結果）。残った記録から閉じ直せる
      await withWriteLock(ctx.repo, () => rm(summaryFileOf(ctx, run.id)));
      const again = await open();
      expect(await runningIds(again)).toContain(run.id);
      const closed = await runCommand(runFinish, again, { run: run.id, result: "success" });
      expect(closed.data).toMatchObject({ id: run.id, result: "success" });
      expect(await exists(localFile)).toBe(false);
    },
  );

  it("commit.mode が batch・manual でまとめ待ちに残った集計の記録も、コミットまでは消さず、コミットの後の読みが消す", async () => {
    const { ctx, open } = await prepared();
    const run = await start(ctx, "t1");
    const localFile = localFileOf(ctx, run.id);
    const kept = await readFile(localFile, "utf8");
    // 閉じた処理は、自分の書き込みが終わったら記録を消す（集計はまとめ待ち）
    const finished = await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    expect(finished.write).toMatchObject({ committed: false });
    expect(await exists(localFile)).toBe(false);
    // 記録を消す前に止まった形にする
    await writeFile(localFile, kept);
    const other = await open();
    expect(await runningIds(other)).not.toContain(run.id);
    expect(await exists(localFile)).toBe(true);

    await runCommand(commit, other, {});
    expect(await exists(localFile)).toBe(true);
    expect(await runningIds(await open())).not.toContain(run.id);
    expect(await exists(localFile)).toBe(false);
  });

  /** 集計をコミットし終えた後に、実行中の記録が残った形（記録を消す前に止まった finish）にする */
  async function leftover() {
    const { ctx, open } = await prepared();
    const run = await start(ctx, "t1");
    const localFile = localFileOf(ctx, run.id);
    const kept = await readFile(localFile, "utf8");
    await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    await runCommand(commit, ctx, {});
    await writeFile(localFile, kept);
    return { run, localFile, open };
  }

  it.each([
    ...otherOps,
    {
      name: "閉じる（finish。もう閉じているので拒否する）",
      run: async (other: CommandContext) => {
        const run = (await peekLeftover(other))!;
        await expect(
          finishRun(other, run, { result: "failure", now: new Date() }),
        ).rejects.toMatchObject({ code: "REJECTED" });
      },
    },
  ])("コミットの後に残った実行中の記録は、次の操作が消す：$name", async ({ run: op }) => {
    const { localFile, open } = await leftover();
    await op(await open());
    expect(await exists(localFile)).toBe(false);
  });

  it("ほかの dg が書き込みの途中（書き込みのロックを持つ）なら、HEAD に入った集計の記録も消さず、書き込みが終わった後の読みが消す", async () => {
    const { run, localFile, open } = await leftover();
    const other = await open();
    // 途中の書き込みは、push が拒否されると自分のコミットを捨ててやり直す。HEAD の集計はまだ消えうる
    await withLock(other.repo.localDir, "write", async () => {
      for (const op of otherOps) await op.run(other);
      expect(await exists(localFile)).toBe(true);
      expect(await runningIds(other)).not.toContain(run.id);
    });
    expect(await runningIds(other)).not.toContain(run.id);
    expect(await exists(localFile)).toBe(false);
  });

  it("finish がコミットして push する直前に別の dg が読んでも始めても記録は残り、finish が終われば消える", async () => {
    const { ctx, open } = await prepared(true);
    await runCommand(configSet, asHuman(ctx), { key: "commit.mode", value: "each" });
    await runCommand(commit, ctx, {});
    ctx.config = ctx.store.config;
    const run = await start(ctx, "t1");
    const localFile = localFileOf(ctx, run.id);
    const seen: boolean[] = [];
    ctx.hooks = {
      beforePush: async () => {
        // ここは集計のコミットの後、push の前。書き込みのロックは finish が持っている
        const other = await open();
        for (const op of otherOps) {
          await op.run(other);
          seen.push(await exists(localFile));
        }
        expect((await readRunningRuns(other.repo)).runs.map((r) => r.id)).not.toContain(run.id);
      },
    };
    const finished = await finishRun(ctx, run.id, { result: "success", now: new Date() });
    expect(finished.write).toMatchObject({ committed: true, pushed: true });
    expect(seen).toEqual(otherOps.map(() => true));
    expect(await exists(localFile)).toBe(false);
  });
});

/** 集計のある実行中の記録の ID（残りの形にしたもの）。ファイルの名前から読む */
async function peekLeftover(ctx: CommandContext): Promise<Run["id"] | undefined> {
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(path.join(ctx.repo.localDir, "runs"));
  for (const file of files) {
    const id = file.slice(0, -5) as Run["id"];
    if (await exists(summaryFileOf(ctx, id))) return id;
  }
  return undefined;
}
