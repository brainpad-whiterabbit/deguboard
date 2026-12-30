// カンバンのデータを、コードとは別のリポジトリ（git.data_remote）に置く（t904）。コード用（origin）とデータ用の 2 つの bare リモートで試す

import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDataRemote, git, type Fixture } from "../../test/helpers/git-fixture.js";
import { fixture, openForInit, runCleanups } from "../../test/helpers/commands-context.js";
import { fastHook } from "../fast-hook.js";
import { checkOutside } from "../git/outside.js";
import { dataRemoteRef } from "../git/repo.js";
import { DATA_REMOTE_NAME } from "../model/remote-url.js";
import { dropRebasedTip, fetchData } from "../git/sync.js";
import { Store } from "../storage/store.js";
import { openContext, openContextFor } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { hook, type HookView } from "./hook.js";
import { createLocalClient } from "./local.js";
import { configSet } from "./config.js";
import { commit, init } from "./setup.js";
import { sync } from "./sync.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketList, ticketMove, ticketUpdate } from "./ticket.js";

afterEach(runCleanups);

const actor = { kind: "human" as const, user: "eiki" };

/** bare リモートのブランチの先端。なければ undefined */
async function tipOf(bare: string, branch: string): Promise<string | undefined> {
  const r = await git(bare, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]);
  return r.stdout.trim() || undefined;
}

const headOf = async (ctx: CommandContext) =>
  (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();

/** clone で、データのリモート name を指して init する（init の後の文脈を返す） */
async function initWith(cwd: string, dataRemote: string): Promise<CommandContext> {
  const first = await openContext({ cwd, initialize: { dataRemote }, actor });
  await runCommand(init, first, { data_remote: dataRemote });
  return openContext({ cwd, actor });
}

/** clone A と B がデータのリモート data で init 済みの形 */
async function twoClones(): Promise<{
  f: Fixture;
  dataDir: string;
  a: CommandContext;
  b: CommandContext;
}> {
  const f = await fixture();
  const dataDir = await addDataRemote(f, [f.cloneA, f.cloneB]);
  const a = await initWith(f.cloneA, "data");
  const b = await initWith(f.cloneB, "data");
  return { f, dataDir, a, b };
}

describe("データを別のリポジトリに置く（git.data_remote）", () => {
  it("init・起票・claim・sync はデータをデータのリモートに送り、作業ブランチの起点と照合はコードのリモートを使う", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, [f.cloneA]);
    // 照合が境目の値に従うので、Core の既定ではなく土台の Workflow で始める
    const first = await openForInit({ cwd: f.cloneA, initialize: { dataRemote: "data" }, actor });
    const made = await runCommand(init, first, {
      data_remote: "data",
    });
    expect(made.data).toMatchObject({ worktree: "orphan", remote: "origin", data_remote: "data" });
    expect(made.write).toMatchObject({ committed: true, pushed: true });
    expect(first.store.teamConfig.git).toMatchObject({ remote: "origin", data_remote: "data" });

    const ctx = await openContext({ cwd: f.cloneA, actor });
    expect(ctx.repo).toMatchObject({ codeRemote: "origin", dataRemote: "data" });
    const created = await runCommand(ticketCreate, ctx, { title: "A" });
    expect(created.write).toMatchObject({ pushed: true });
    // 作業ブランチの起点はコードのリモートの main。claim の push はデータのリモートへ
    const mainTip = await tipOf(f.remoteDir, "main");
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-work" });
    expect(claimed.write).toMatchObject({ pushed: true });
    expect(claimed.data.branch_base).toBe(mainTip);
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(ctx));
    expect(await tipOf(f.remoteDir, "deguboard")).toBeUndefined();

    // 作業ブランチをコードのリモートに push して main にマージすると、照合が done にし、結果をデータのリモートに送る
    const work = claimed.data.worktree!;
    await git(work, ["commit", "-q", "--allow-empty", "-m", "実装"]);
    await git(work, ["push", "-q", "origin", "t1-work"]);
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "review" });
    await git(f.cloneA, ["merge", "-q", "--ff-only", "t1-work"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "main が進む"]);
    await git(f.cloneA, ["push", "-q", "origin", "main"]);
    const synced = await runCommand(sync, ctx, {});
    expect(synced.data.reconciled).toMatchObject([
      { id: "t1", from: "review", to: "done", when: ["branch_merged"] },
    ]);
    expect(synced.data).toMatchObject({ fetched: true, pushed: true });
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, remote: "data" });
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(ctx));
    // データはコードのリモートに、作業ブランチはデータのリモートに入らない
    expect(await tipOf(f.remoteDir, "deguboard")).toBeUndefined();
    expect(await tipOf(dataDir, "t1-work")).toBeUndefined();
    expect(await tipOf(dataDir, "main")).toBeUndefined();
  });

  it("init --data-remote に URL を渡すと、リモートを足して取り込み、既にあるボードの config と違う名前はそのクローンの個人の設定に書き、新しいボードは URL を config に書く", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, [f.cloneA]);
    const a = await initWith(f.cloneA, "data");
    await runCommand(ticketCreate, a, { title: "A" });

    // clone B はデータのリモートを持たない。URL を渡すと dg がリモートを足して、そこから取り込む
    const first = await openContext({ cwd: f.cloneB, initialize: { dataRemote: dataDir }, actor });
    expect(first.worktree).toBe("from_remote");
    expect((await git(f.cloneB, ["remote", "get-url", DATA_REMOTE_NAME])).stdout.trim()).toBe(
      dataDir,
    );
    const joined = await runCommand(init, first, { data_remote: dataDir });
    expect(joined.data).toMatchObject({ created: [], data_remote: DATA_REMOTE_NAME });
    // チームの値（data）は書き換えず、このクローンの個人の設定で上書きする
    const b = await openContext({ cwd: f.cloneB, actor });
    expect(b.store.teamConfig.git.data_remote).toBe("data");
    expect(b.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    expect([...b.store.tickets.keys()]).toEqual(["t1"]);
    expect((await runCommand(ticketCreate, b, { title: "B" })).write).toMatchObject({
      pushed: true,
    });
    await runCommand(sync, a, {});
    expect([...a.store.tickets.keys()].sort()).toEqual(["t1", "t2"]);

    // 同じ URL をもう一度渡しても、リモートを足し直さない。新しいボードは渡した URL を config に書く（t1262）
    const again = await openContext({ cwd: f.cloneB, initialize: { dataRemote: dataDir }, actor });
    expect(again.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    const g = await fixture();
    const fresh = path.join(g.root, "fresh.git");
    await git(g.root, ["init", "--quiet", "--bare", fresh]);
    const started = await openContext({ cwd: g.cloneA, initialize: { dataRemote: fresh }, actor });
    await runCommand(init, started, { data_remote: fresh });
    expect(started.store.teamConfig.git.data_remote).toBe(fresh);
    expect(started.repo.dataRemote).toBe(DATA_REMOTE_NAME);
    expect(await tipOf(fresh, "deguboard")).toBe(await headOf(started));
    // ない名前は、黙って同期なしにせずエラーにする
    await expect(
      openContext({ cwd: g.cloneB, initialize: { dataRemote: "nowhere" }, actor }),
    ).rejects.toMatchObject({
      code: "DATA_REMOTE_MISSING",
      message: expect.stringContaining("git remote add nowhere"),
    });
  });

  it("設定したデータのリモートがクローンにないとき、push の要る操作はエラーで git remote add を案内し、読むだけの操作は警告で続く", async () => {
    const f = await fixture();
    await addDataRemote(f, [f.cloneA]);
    const a = await initWith(f.cloneA, "data");
    await runCommand(ticketCreate, a, { title: "A" });
    await git(f.cloneA, ["remote", "remove", "data"]);

    const ctx = await openContext({ cwd: f.cloneA, actor });
    expect(ctx.repo).toMatchObject({ codeRemote: "origin", dataRemote: null });
    const listed = await runCommand(ticketList, ctx, {});
    expect(listed.data.map((t) => t.id)).toEqual(["t1"]);
    expect(listed.warnings).toEqual([expect.stringContaining("git remote add data <URL")]);
    const missing = {
      code: "DATA_REMOTE_MISSING",
      message: expect.stringContaining("git remote add data <URL"),
    };
    const head = await headOf(ctx);
    await expect(runCommand(sync, ctx, {})).rejects.toMatchObject(missing);
    await expect(runCommand(ticketCreate, ctx, { title: "B" })).rejects.toMatchObject(missing);
    await expect(
      runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true }),
    ).rejects.toMatchObject(missing);
    // 止めた操作は手元にも書かない
    expect(await headOf(ctx)).toBe(head);
    expect((await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    // push しない操作（まとめ待ちの更新）は手元に書き、同期していないことを警告する。push する dg commit は止まる
    const updated = await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    expect(updated.warnings).toEqual([expect.stringContaining("is not synced")]);
    await expect(runCommand(commit, ctx, {})).rejects.toMatchObject(missing);

    // リモートを足し直せば、そのまま送れる
    await git(f.cloneA, ["remote", "add", "data", path.join(f.root, "data.git")]);
    const back = await openContext({ cwd: f.cloneA, actor });
    const synced = await runCommand(sync, back, {});
    expect(synced.data).toMatchObject({ pushed: true });
    expect(synced.warnings.filter((w) => w.includes("data remote"))).toEqual([]);
  });

  /** A がデータを data から data2 へ移す：新しいリポジトリへ push → config の変更を元のリモートと新しいリモートの両方へ */
  async function moved() {
    const { f, dataDir, a, b } = await twoClones();
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, b, {});
    const newDir = path.join(f.root, "data2.git");
    await git(f.root, ["init", "--quiet", "--bare", newDir]);
    for (const clone of [f.cloneA, f.cloneB]) await git(clone, ["remote", "add", "data2", newDir]);
    await git(f.cloneA, ["push", "-q", "data2", "deguboard"]);
    // 設定の変更は commit.mode（既定は batch）によらずすぐコミットして、今の（元の）リモートへ push する
    const changed = await runCommand(configSet, a, { key: "git.data_remote", value: "data2" });
    expect(changed.write).toMatchObject({ committed: true, pushed: true });
    expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(a));
    // 次のコマンドは新しいリモートを使い、設定の変更を新しいリモートにも送る
    const a2 = await openContext({ cwd: f.cloneA, actor });
    expect(a2.repo.dataRemote).toBe("data2");
    expect((await runCommand(sync, a2, {})).data).toMatchObject({ pushed: true });
    expect(await tipOf(newDir, "deguboard")).toBe(await headOf(a2));
    return { f, dataDir, newDir, a: a2, b };
  }

  it("取り込んだ config でデータのリモートが変わったら、書き込みは push せずに止めて再実行を案内し、再実行は新しいリモートへ送る", async () => {
    const { f, dataDir, newDir, b } = await moved();
    const oldTip = await tipOf(dataDir, "deguboard");
    const newTip = await tipOf(newDir, "deguboard");
    // B は元のリモートを使う文脈のまま起票する：元のリモートから設定の変更を取り込み、書かず・push せずに止まる
    await expect(runCommand(ticketCreate, b, { title: "B" })).rejects.toMatchObject({
      code: "DATA_REMOTE_CHANGED",
      message: expect.stringMatching(/changed the data remote to data2.*Run the command again/),
    });
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);
    expect(await tipOf(newDir, "deguboard")).toBe(newTip);
    expect([...b.store.tickets.keys()]).toEqual(["t1"]);
    // もう一度の実行は新しいリモートを使う
    const b2 = await openContext({ cwd: f.cloneB, actor });
    expect(b2.repo.dataRemote).toBe("data2");
    const created = await runCommand(ticketCreate, b2, { title: "B" });
    expect(created.data.id).toBe("t2");
    expect(created.write).toMatchObject({ pushed: true });
    expect(await tipOf(newDir, "deguboard")).toBe(await headOf(b2));
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);
  });

  it("sync も、取り込んだ config でデータのリモートが変わったら手元のコミットを push せずに止め、再実行で新しいリモートへ送る", async () => {
    const { f, dataDir, newDir, b } = await moved();
    const oldTip = await tipOf(dataDir, "deguboard");
    // B に未 push のコミットを作る（まとめ待ちの更新。sync がコミットして送ろうとする）
    await runCommand(ticketUpdate, b, { ticket: "t1", priority: "high" });
    await expect(runCommand(sync, b, {})).rejects.toMatchObject({ code: "DATA_REMOTE_CHANGED" });
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);
    // 手元のコミットは残り、もう一度の実行が新しいリモートへ送る
    const b2 = await openContext({ cwd: f.cloneB, actor });
    const synced = await runCommand(sync, b2, {});
    expect(synced.data).toMatchObject({ pushed: true });
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, remote: "data2" });
    expect(await tipOf(newDir, "deguboard")).toBe(await headOf(b2));
    expect(b2.store.tickets.get("t1")?.data.priority).toBe("high");
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);
  });

  it("プロセス内の CommandClient（画面・MCP）は、データのリモートが変わって止まった後の呼び出しで文脈を開き直す", async () => {
    const { f, newDir } = await moved();
    const client = createLocalClient({ cwd: f.cloneB, user: "eiki" });
    await expect(client.run("ticket.create", { title: "B" })).rejects.toMatchObject({
      code: "DATA_REMOTE_CHANGED",
    });
    const created = await client.run<{ id: string }>("ticket.create", { title: "B" });
    expect(created.write).toMatchObject({ pushed: true });
    expect((await tipOf(newDir, "deguboard")) !== undefined).toBe(true);
    expect((await client.status()).remote).toBe("data2");
  });

  it("push が拒否された後の取り込み直しでデータのリモートが変わったら、自分のコミットを捨てて止め、再実行で変更が二重に入らない", async () => {
    const { f, dataDir, a, b } = await twoClones();
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, b, {});
    const newDir = path.join(f.root, "data2.git");
    await git(f.root, ["init", "--quiet", "--bare", newDir]);
    for (const clone of [f.cloneA, f.cloneB]) await git(clone, ["remote", "add", "data2", newDir]);
    await git(f.cloneA, ["push", "-q", "data2", "deguboard"]);
    // B は書き込みのたびにコミットして push する（cas でない書き込みが push まで進む）
    await runCommand(configSet, b, { key: "commit.mode", value: "each", local: true });
    // B が自分の変更をコミットして push する直前に、A がデータを data2 へ移す（設定の変更を元のリモートと新しいリモートへ）
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        await runCommand(configSet, a, { key: "git.data_remote", value: "data2" });
        await runCommand(sync, await openContext({ cwd: f.cloneA, actor }), {});
      },
    };
    const racer = await openContext({ cwd: f.cloneB, actor, hooks });
    const oldTip = async () => tipOf(dataDir, "deguboard");
    await expect(
      runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
    ).rejects.toMatchObject({ code: "DATA_REMOTE_CHANGED" });
    // 自分のコミットは捨て、取り込んだ設定の変更は残る（手元は元のリモートの先端と同じ）
    expect(await headOf(racer)).toBe(await oldTip());
    expect(racer.store.tickets.get("t1")?.data.priority).not.toBe("high");
    expect(racer.store.config.git.data_remote).toBe("data2");
    expect((await git(racer.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");

    // 案内どおりのもう一度の実行は新しいリモートへ送り、同じ変更のコミットは 1 つだけ
    const b2 = await openContext({ cwd: f.cloneB, actor });
    const updated = await runCommand(ticketUpdate, b2, { ticket: "t1", priority: "high" });
    expect(updated.write).toMatchObject({ committed: true, pushed: true });
    expect(await tipOf(newDir, "deguboard")).toBe(await headOf(b2));
    const subjects = (await git(b2.repo.dataDir, ["log", "--format=%s"])).stdout.split("\n");
    expect(subjects.filter((s) => s === subjects[0])).toHaveLength(1);
    expect(await oldTip()).not.toBe(await headOf(b2));
  });

  // 取り込み直しで止まるエラーの種類によらず、書き込みの経路が自分のコミットだけを捨てる（t913）。
  // DATA_REMOTE_CHANGED と DATA_HISTORY_UNRELATED のどちらでもないエラーを、rebase の後と前のそれぞれで仮に起こす
  describe("push が拒否された後の取り込み直しが、決まった種類でないエラーで止まる", () => {
    /**
     * B に前からの手元のコミット（まとめ待ちの変更。書き込みが先にコミットする）がある状態で、B の push の直前に A が先に push する。
     * B の push は拒否され、取り込み直しに入る。fail は A が push した直後に呼ばれ、取り込み直しを止める仕掛けを置く
     */
    async function rejectedThenStopped(
      fail: (racer: CommandContext, hooks: { beforePush: () => Promise<void> }) => Promise<void>,
    ) {
      const { f, dataDir, a, b } = await twoClones();
      await runCommand(ticketCreate, a, { title: "A" });
      await runCommand(sync, b, {});
      // まとめ待ち（batch）の文脈を先に開いてから、B を書き込みのたびにコミットして push する設定にする
      const batch = await openContext({ cwd: f.cloneB, actor });
      await runCommand(configSet, b, { key: "commit.mode", value: "each", local: true });
      await runCommand(ticketUpdate, batch, { ticket: "t1", title: "前からの変更" });
      expect((await git(b.repo.dataDir, ["status", "--porcelain"])).stdout).not.toBe("");
      const hooks = {
        beforePush: async () => {
          hooks.beforePush = async () => {};
          await runCommand(ticketCreate, a, { title: "リモートの変更" });
          await fail(racer, hooks);
        },
      };
      const racer: CommandContext = await openContext({ cwd: f.cloneB, actor, hooks });
      return { f, dataDir, racer };
    }

    /** 手元に残った、リモートにないコミットの 1 行目（新しい順） */
    const aheadOf = async (ctx: CommandContext) =>
      (
        await git(ctx.repo.dataDir, ["log", "--format=%s", `${dataRemoteRef(ctx.repo)}..HEAD`])
      ).stdout
        .split("\n")
        .filter(Boolean);

    /** 止まった後のもう一度の実行は push まで進み、同じ変更のコミットは 1 つだけ */
    async function rerunOnce(cwd: string, dataDir: string) {
      const again = await openContext({ cwd, actor });
      const updated = await runCommand(ticketUpdate, again, { ticket: "t1", priority: "high" });
      expect(updated.write).toMatchObject({ committed: true, pushed: true });
      expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(again));
      const subjects = (await git(again.repo.dataDir, ["log", "--format=%s"])).stdout.split("\n");
      expect(subjects.filter((s) => s === subjects[0])).toHaveLength(1);
      expect(again.store.tickets.get("t1")?.data).toMatchObject({
        priority: "high",
        title: "前からの変更",
      });
    }

    it("rebase の後に止まったら、積み直した自分のコミットだけを捨て、取り込んだコミットと前からの手元のコミットは残す", async () => {
      const { f, dataDir, racer } = await rejectedThenStopped(async (_racer, hooks) => {
        // 取り込み直し（rebase）の後、もう一度の push の直前で止める
        hooks.beforePush = async () => {
          throw new Error("取り込み直しの後の新しいエラー");
        };
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toThrow("取り込み直しの後の新しいエラー");
      // 自分のコミットだけが消え、前からの手元のコミットはリモートの先端（取り込んだコミット）の上に残る
      expect(await aheadOf(racer)).toEqual(["Commit batched changes"]);
      expect((await git(racer.repo.dataDir, ["rev-parse", "HEAD~1"])).stdout.trim()).toBe(
        await tipOf(dataDir, "deguboard"),
      );
      expect((await git(racer.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
      expect([...racer.store.tickets.keys()].sort()).toEqual(["t1", "t2"]);
      expect(racer.store.tickets.get("t1")?.data.title).toBe("前からの変更");
      expect(racer.store.tickets.get("t1")?.data.priority).not.toBe("high");
      await rerunOnce(f.cloneB, dataDir);
    });

    it("自分のコミットを捨てる戻しが失敗しても、戻しの失敗ではなく止まった理由（元のエラー）を投げる", async () => {
      // 作業ツリーの index.lock があると git reset --hard が失敗する。止める直前に置いて、戻しを失敗させる
      let lock = "";
      const { racer } = await rejectedThenStopped(async (ctx, hooks) => {
        lock = path.resolve(
          ctx.repo.dataDir,
          (await git(ctx.repo.dataDir, ["rev-parse", "--git-path", "index.lock"])).stdout.trim(),
        );
        hooks.beforePush = async () => {
          await writeFile(lock, "");
          throw new Error("取り込み直しの後の新しいエラー");
        };
      });
      const failed = await runCommand(ticketUpdate, racer, {
        ticket: "t1",
        priority: "high",
      }).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toBe("取り込み直しの後の新しいエラー");
      // 戻しは失敗したので、積み直した自分のコミットが前からの手元のコミットの上に残っている
      expect(await aheadOf(racer)).toHaveLength(2);
      expect(
        (await git(racer.repo.dataDir, ["show", "-s", "--format=%s", "HEAD~1"])).stdout.trim(),
      ).toBe("Commit batched changes");
      await rm(lock);
    });

    it("rebase の前に止まったら、変更の前へ戻して自分のコミットだけを捨て、前からの手元のコミットは残す", async () => {
      // 取り込みが rebase の前に書く、自動で解いたフィールドのログの場所。ディレクトリを置くと、rebase を始める前に例外になる
      const logOf = (ctx: CommandContext) => path.join(ctx.repo.localDir, "resolve-log.jsonl");
      const { f, dataDir, racer } = await rejectedThenStopped(async (ctx) => {
        await mkdir(logOf(ctx));
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toMatchObject({ code: "EISDIR" });
      // rebase は始まっていないので、手元は前からのコミットが先頭のまま（リモートの変更は fetch しただけで、積み直していない）
      const ahead = (await git(racer.repo.dataDir, ["log", "--format=%s", "-2"])).stdout.split(
        "\n",
      );
      expect(ahead[0]).toBe("Commit batched changes");
      expect(await aheadOf(racer)).toEqual(["Commit batched changes"]);
      expect((await git(racer.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
      expect([...racer.store.tickets.keys()]).toEqual(["t1"]);
      expect(racer.store.tickets.get("t1")?.data.title).toBe("前からの変更");
      expect(racer.store.tickets.get("t1")?.data.priority).not.toBe("high");
      await rmdir(logOf(racer));
      await rerunOnce(f.cloneB, dataDir);
    });

    /**
     * 止まった後の dg sync は、残った前からの手元のコミットを取り込んだコミットの上で送り、捨てた変更は入れない（t1046）。
     * 続けてもう一度の sync は何もせず、dg 自身の書き込みを外の変更と取り違えない（基準の記録を読み直さない経路を含む）
     */
    async function syncsAfterStop(cwd: string, dataDir: string) {
      const again = await openContext({ cwd, actor });
      const synced = await runCommand(sync, again, {});
      expect(synced.data).toMatchObject({ fetched: true, pushed: true, conflicts: [] });
      expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
      expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(again));
      const subjects = (await git(again.repo.dataDir, ["log", "--format=%s"])).stdout.split("\n");
      expect(subjects.filter((s) => s === "Commit batched changes")).toHaveLength(1);
      expect([...again.store.tickets.keys()].sort()).toEqual(["t1", "t2"]);
      expect(again.store.tickets.get("t1")?.data.title).toBe("前からの変更");
      expect(again.store.tickets.get("t1")?.data.priority).not.toBe("high");

      const idle = await openContext({ cwd, actor });
      const head = await headOf(idle);
      const nothing = await runCommand(sync, idle, {});
      expect(nothing.data).toMatchObject({ fetched: true, integrated: false, pushed: false });
      expect(nothing.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
      expect(await headOf(idle)).toBe(head);
      expect(await checkOutside(idle.repo)).toEqual({ kind: "clean", initial: false });
    }

    it("rebase の後に止まった後の dg sync は、前からの手元のコミットだけを送り、もう一度の sync は何もしない", async () => {
      const { f, dataDir, racer } = await rejectedThenStopped(async (_racer, hooks) => {
        hooks.beforePush = async () => {
          throw new Error("取り込み直しの後の新しいエラー");
        };
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toThrow("取り込み直しの後の新しいエラー");
      await syncsAfterStop(f.cloneB, dataDir);
    });

    it("rebase の前に止まった後の dg sync は、リモートの変更を取り込んでから前からの手元のコミットを送る", async () => {
      const logOf = (ctx: CommandContext) => path.join(ctx.repo.localDir, "resolve-log.jsonl");
      const { f, dataDir, racer } = await rejectedThenStopped(async (ctx) => {
        await mkdir(logOf(ctx));
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toMatchObject({ code: "EISDIR" });
      await rmdir(logOf(racer));
      await syncsAfterStop(f.cloneB, dataDir);
    });

    /**
     * 止まった操作と同じ文脈（dg serve・VS Code 拡張は文脈を持ち続ける）で次の操作を続ける（t1075）。
     * 書き込みは、ロックの入口で読んだ HEAD と作業ツリーの変更、主体と作者の git config を 1 回の操作の中で使い回す。
     * 止まった操作が読んだ値（取り込み直しと戻しの前の HEAD・作者）が次の操作に残らないことを確かめる：
     * 作者の設定を消すと次の操作は IDENTITY_MISSING で止まり（覚えた作者で進まない）、戻すと取り込んだコミットの上に 1 回だけ書いて送る
     */
    async function continuesOnSameContext(racer: CommandContext, dataDir: string) {
      racer.hooks = undefined;
      const email = (await git(racer.repo.topLevel, ["config", "user.email"])).stdout.trim();
      await git(racer.repo.topLevel, ["config", "--unset", "user.email"]);
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toMatchObject({ code: "IDENTITY_MISSING" });
      await git(racer.repo.topLevel, ["config", "user.email", email]);

      const updated = await runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" });
      expect(updated.write).toMatchObject({ committed: true, pushed: true, attempts: 1 });
      expect(updated.warnings).toEqual([]);
      // 取り込んだコミット（t2）と前からの手元のコミットの上に、同じ変更のコミットが 1 つだけ載って届いた
      expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(racer));
      const subjects = (await git(racer.repo.dataDir, ["log", "--format=%s"])).stdout.split("\n");
      expect(subjects.filter((s) => s === subjects[0])).toHaveLength(1);
      expect(subjects[1]).toBe("Commit batched changes");
      expect([...racer.store.tickets.keys()].sort()).toEqual(["t1", "t2"]);
      expect(racer.store.tickets.get("t1")?.data).toMatchObject({
        priority: "high",
        title: "前からの変更",
      });
      // ロックを放す前の基準には今の HEAD が入った：続く操作は dg 自身の書き込みを外の変更と取り違えない
      expect((await git(racer.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
      expect(await checkOutside(racer.repo)).toEqual({ kind: "clean", initial: false });
      const next = await runCommand(ticketUpdate, racer, { ticket: "t1", title: "続き" });
      expect(next.write).toMatchObject({ committed: true, pushed: true });
      expect(await tipOf(dataDir, "deguboard")).toBe(await headOf(racer));
    }

    it("rebase の後に止まった後、同じ文脈の次の操作は、止まった操作が読んだ HEAD と作者を使わずに読み直して続ける", async () => {
      const { dataDir, racer } = await rejectedThenStopped(async (_racer, hooks) => {
        hooks.beforePush = async () => {
          throw new Error("取り込み直しの後の新しいエラー");
        };
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toThrow("取り込み直しの後の新しいエラー");
      await continuesOnSameContext(racer, dataDir);
    });

    it("rebase の前に止まった後、同じ文脈の次の操作は、リモートの変更を取り込んでから続ける", async () => {
      const logOf = (ctx: CommandContext) => path.join(ctx.repo.localDir, "resolve-log.jsonl");
      const { dataDir, racer } = await rejectedThenStopped(async (ctx) => {
        await mkdir(logOf(ctx));
      });
      await expect(
        runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" }),
      ).rejects.toMatchObject({ code: "EISDIR" });
      await rmdir(logOf(racer));
      await continuesOnSameContext(racer, dataDir);
    });

    it("競合で止まったときは今までどおり、コミットを手元に残して警告で戻し方を案内する", async () => {
      const { f, a, b } = await twoClones();
      await runCommand(ticketCreate, a, { title: "A" });
      await runCommand(sync, b, {});
      await runCommand(configSet, b, { key: "commit.mode", value: "each", local: true });
      await runCommand(configSet, a, { key: "commit.mode", value: "each", local: true });
      // B の push の直前に、A が同じフィールドを別の値にして push する
      const hooks = {
        beforePush: async () => {
          hooks.beforePush = async () => {};
          const other = await openContext({ cwd: f.cloneA, actor });
          await runCommand(ticketUpdate, other, { ticket: "t1", priority: "low" });
        },
      };
      const racer = await openContext({ cwd: f.cloneB, actor, hooks });
      const updated = await runCommand(ticketUpdate, racer, { ticket: "t1", priority: "high" });
      expect(updated.write).toMatchObject({ committed: true, pushed: false });
      expect(updated.warnings.join("\n")).toMatch(
        /Conflicts with remote changes, so it cannot push/,
      );
      expect(updated.warnings.join("\n")).toContain("dg sync --resolve");
      expect(await aheadOf(racer)).toHaveLength(1);
      expect(racer.store.tickets.get("t1")?.data.priority).toBe("high");
    });
  });

  it("積み直しで自分のコミットが空になって落ちたとき、同じ秒・同じメッセージの前からの手元のコミットを捨てない", async () => {
    const { a, b } = await twoClones();
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, b, {});
    const dir = b.repo.dataDir;
    const base = await headOf(b);
    // 作者の時刻とメッセージが同じコミットを 2 つ作る（同じ操作を続けて実行した形）
    const twin = async (file: string, cwd = dir) => {
      await writeFile(path.join(cwd, file), `${file}\n`);
      await git(cwd, ["add", "--", file]);
      await git(cwd, ["commit", "-q", "--date=2026-01-01T00:00:00Z", "-m", "同じ操作"]);
    };
    // 2 つ目と同じ変更を、A がリモートへ送っておく（B の 2 つ目は積み直しで空になる）
    await twin("second.txt", a.repo.dataDir);
    await git(a.repo.dataDir, ["push", "-q", "data", "deguboard"]);
    await twin("first.txt");
    const first = await headOf(b);
    await twin("second.txt");
    const mine = await headOf(b);

    // 2 つとも残っていれば、先頭（自分のコミット）だけを捨てる
    expect(await headOf(b)).not.toBe(base);
    expect(await dropRebasedTip(b.repo, mine)).toBe(true);
    expect(await headOf(b)).toBe(first);
    // 自分のコミットが落ちたら、先頭に残った前からのコミットは捨てない
    await git(dir, ["reset", "-q", "--hard", mine]);
    expect((await fetchData(b.repo)).ok).toBe(true);
    await git(dir, ["rebase", "-q", "--no-keep-empty", dataRemoteRef(b.repo)]);
    const subjects = (await git(dir, ["log", "--format=%s", `${dataRemoteRef(b.repo)}..HEAD`]))
      .stdout;
    expect(subjects.trim()).toBe("同じ操作");
    const rebased = await headOf(b);
    expect(await dropRebasedTip(b.repo, mine)).toBe(false);
    expect(await headOf(b)).toBe(rebased);
    expect((await git(dir, ["show", "--format=", "--name-only", "HEAD"])).stdout.trim()).toBe(
      "first.txt",
    );
  });

  it("プロセス内の CommandClient は、データのリモートがなくて止まった後に git remote add すると、次の書き込みが push まで進む", async () => {
    const f = await fixture();
    const dataDir = await addDataRemote(f, [f.cloneA]);
    const a = await initWith(f.cloneA, "data");
    await runCommand(ticketCreate, a, { title: "A" });
    await git(f.cloneA, ["remote", "remove", "data"]);

    const client = createLocalClient({ cwd: f.cloneA, user: "eiki" });
    await expect(client.run("ticket.create", { title: "B" })).rejects.toMatchObject({
      code: "DATA_REMOTE_MISSING",
    });
    // git remote add は config を変えないので、リモートの名前の比較では開き直さない。エラーの後に開き直す
    await git(f.cloneA, ["remote", "add", "data", dataDir]);
    const created = await client.run<{ id: string }>("ticket.create", { title: "B" });
    expect(created.write).toMatchObject({ pushed: true });
    expect(created.warnings.filter((w) => w.includes("git remote add"))).toEqual([]);
    expect((await client.status()).remote).toBe("data");
    const tip = (await git(a.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    expect(await tipOf(dataDir, "deguboard")).toBe(tip);
  });

  it("プロセス内の CommandClient は、同じプロセスで git.data_remote を変えた後の書き込みと sync を新しいリモートへ送る（--local を含む）", async () => {
    const { f, dataDir } = await twoClones();
    const newDir = path.join(f.root, "data2.git");
    await git(f.root, ["init", "--quiet", "--bare", newDir]);
    await git(f.cloneA, ["remote", "add", "data2", newDir]);
    const client = createLocalClient({ cwd: f.cloneA, user: "eiki" });
    await client.run("ticket.create", { title: "A" });
    await git(f.cloneA, ["push", "-q", "data2", "deguboard"]);
    // チームの値の変更は、今の（元の）リモートへ push する
    const changed = await client.run("config.set", { key: "git.data_remote", value: "data2" });
    expect(changed.write).toMatchObject({ committed: true, pushed: true });
    const oldTip = await tipOf(dataDir, "deguboard");
    // 続く sync は設定の変更を新しいリモートへ送り、以後の書き込みも新しいリモートへ行く（元のリモートは進まない）
    expect((await client.run<{ pushed: boolean }>("sync", {})).data).toMatchObject({
      pushed: true,
    });
    expect((await client.status()).remote).toBe("data2");
    expect(await tipOf(newDir, "deguboard")).toBe(oldTip);
    expect((await client.run("ticket.create", { title: "B" })).write).toMatchObject({
      pushed: true,
    });
    expect(await tipOf(newDir, "deguboard")).not.toBe(oldTip);
    expect(await tipOf(dataDir, "deguboard")).toBe(oldTip);

    // 個人の設定（--local）で変えても、次の呼び出しから従う
    await client.run("config.set", { key: "git.data_remote", value: "data", local: true });
    expect((await client.status()).remote).toBe("data");
    await client.run("config.unset", { key: "git.data_remote", local: true });
    expect((await client.status()).remote).toBe("data2");
  });

  it("データのリモートから取り込んだコミットは、印がなくても dg の外の変更とみなさない（Stop のフックの今の経路と速い経路を含む）", async () => {
    const { f, a, b } = await twoClones();
    await runCommand(ticketCreate, a, { title: "A" });
    await runCommand(sync, b, {});
    // B のデータに印のないコミットを作って、データのリモートへ送る（書いたマシンの dg が確かめたもの）
    await git(b.repo.dataDir, ["commit", "-q", "--allow-empty", "-m", "印のないコミット"]);
    await git(b.repo.dataDir, ["push", "-q", "data", "deguboard"]);
    // A は基準を記録した後、dg を通さずにデータのリモートの先端へ進む（HEAD が基準から動く）
    expect(await checkOutside(a.repo)).toEqual({ kind: "clean", initial: false });
    await git(a.repo.dataDir, ["fetch", "-q", "data", "deguboard:refs/remotes/data/deguboard"]);
    await git(a.repo.dataDir, ["merge", "-q", "--ff-only", "refs/remotes/data/deguboard"]);
    expect(await checkOutside(a.repo)).toEqual({ kind: "clean", initial: false });
    // コードのリモートを見ていたら（データのリモートを分ける前の決め方）、同じコミットを外の変更と取り違える
    const byCode = await checkOutside({ ...a.repo, dataRemote: a.repo.codeRemote });
    expect(byCode.kind === "found" && byCode.changes.commits.map((c) => c.subject)).toEqual([
      "印のないコミット",
    ]);

    // Stop のフック：ストアを開かない今の経路と、速い経路。どちらも config のデータのリモートの名前を読む
    const stopInput = { event: "Stop", payload: { session_id: "s", stop_hook_active: false } };
    const openSpy = vi.spyOn(Store, "open");
    try {
      const light = await openContextFor(hook, stopInput, { cwd: f.cloneA, actor });
      expect(light.repo.dataRemote).toBe("data");
      expect(() => light.repo.codeRemote).toThrow("storeless");
      expect(((await runCommand(hook, light, stopInput)).data as HookView).output).toBeUndefined();
      const fast = await fastHook({
        eventName: "Stop",
        cwd: f.cloneA,
        payload: stopInput.payload,
        env: {},
      });
      expect(fast).toMatchObject({ warnings: [] });
      expect(fast?.output).toBeUndefined();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
    // 手元で作った印のないコミットは、今までどおり見つける
    await git(a.repo.dataDir, ["commit", "-q", "--allow-empty", "-m", "手元の外のコミット"]);
    const found = await fastHook({
      eventName: "Stop",
      cwd: f.cloneA,
      payload: stopInput.payload,
      env: {},
    });
    expect(found?.output).toContain("手元の外のコミット");
  });
});
