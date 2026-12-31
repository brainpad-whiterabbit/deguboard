import { execFile } from "node:child_process";
import { readdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializedFixture, runCleanups } from "../../test/helpers/commands-context.js";
import { createLocalOnlyRepo, git, type Fixture } from "../../test/helpers/git-fixture.js";
import { OperationError } from "../errors.js";
import { withLock } from "../git/lock.js";
import { DG_COMMIT_TRAILER, dirtyFiles } from "../git/outside.js";
import { fetchData, headSha } from "../git/sync.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { createLocalClient, toCommandFailure } from "./local.js";
import { commands } from "./registry.js";
import { Store } from "../storage/store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((c) => c()));
  await runCleanups();
});

describe("プロセス内の CommandClient", () => {
  it("名前でコマンドを引いて実行し、主体は人。init は出さず、知らない名前は UNKNOWN_COMMAND", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA, user: "ui" });
    expect(client.commands.some((c) => c.name === "init")).toBe(false);
    const created = await client.run<{ id: string }>("ticket.create", { title: "画面から" });
    expect(created.data.id).toBe("t1");
    expect(created.write).toMatchObject({ pushed: true });
    const claimed = await client
      .run<{ assignee: string }>("sprint.list")
      .then(() => client.run<{ assignee: string }>("ticket.claim", { ticket: "t1" }));
    expect(claimed.data.assignee).toBe("ui");
    await expect(client.run("ticket.nope")).rejects.toMatchObject({ code: "UNKNOWN_COMMAND" });
    await expect(client.run("init")).rejects.toMatchObject({ code: "UNKNOWN_COMMAND" });
  });

  it("user と userSource env を渡すと、whoami の user_source が env になる", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA, user: "eiki", userSource: "env" });
    const me = await client.run<{ id: string; user: string; user_source: string }>("whoami");
    expect(me.data).toMatchObject({ id: "eiki", user: "eiki", user_source: "env" });
  });

  it("他のプロセスの変更を呼び出しごとに取り込み、status が同期の状態を返す", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    expect((await client.run<unknown[]>("ticket.list")).data).toEqual([]);
    const cli = await openContext({ cwd: f.cloneA });
    await runCommand(
      commands.find((c) => c.name === "ticket.create")!,
      cli,
      { title: "CLI から" },
    );
    expect((await client.run<{ id: string }[]>("ticket.list")).data.map((t) => t.id)).toEqual([
      "t1",
    ]);
    expect(await client.status()).toMatchObject({
      ahead: 0,
      behind: 0,
      dirty: false,
      issues: 0,
      // fixture のリモートはローカルのパスなので Web の URL に直せない
      web_url: null,
    });
  });

  /** 別の clone（cloneB）からチケットを作って push する */
  async function pushFromB(f: Fixture, title: string): Promise<void> {
    const b = await openContext({ cwd: f.cloneB, initialize: {} });
    const r = await runCommand(
      commands.find((c) => c.name === "ticket.create")!,
      b,
      { title },
    );
    expect(r.write).toMatchObject({ pushed: true });
  }

  const listIds = async (client: ReturnType<typeof createLocalClient>) =>
    (await client.run<{ id: string }[]>("ticket.list")).data.map((t) => t.id);

  it("status は後ろでリモートを fetch し、fast-forward で済めば取り込んで、次の読みが新しいデータを返す。間隔の中では fetch しない", async () => {
    const f = await initializedFixture();
    await pushFromB(f, "B から 1");
    const client = createLocalClient({ cwd: f.cloneA });
    expect(await listIds(client)).toEqual([]);
    // 最初の status は fetch を待たない（fetch と取り込みはこの status の後ろで走り、次の status に出る）
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 0 });
    expect(await client.status()).toMatchObject({
      ahead: 0,
      behind: 0,
      dirty: false,
      auto_pulls: 1,
    });
    expect(await listIds(client)).toEqual(["t1"]);
    // 取り込んだ後の状態は外の変更にならず、書き込みも通る
    const updated = await client.run("ticket.update", { ticket: "t1", title: "A で直した" });
    expect(updated.warnings).toEqual([]);
    // 既定の間隔（1 分）の中なので、続けて読んでも fetch しない
    await pushFromB(f, "B から 2");
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 1 });
    expect(await listIds(client)).toEqual(["t1"]);
  });

  it("間隔が過ぎた後の status はまた fetch して取り込む", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    await client.status();
    await pushFromB(f, "B から 1");
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 1 });
    await pushFromB(f, "B から 2");
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 2 });
    expect(await listIds(client)).toEqual(["t1", "t2"]);
  });

  // 人の同期に任せる状態（fastForwardIfClean の条件）。どれも取り込まずに、未取り込みの印を出し続け、止まったことを status に出す
  const blocked: Array<[string, (client: ReturnType<typeof createLocalClient>) => Promise<void>]> =
    [
      [
        "未 push のコミットがある",
        async (client) => {
          const dataDir = (await client.status()).data_dir;
          await git(dataDir, ["commit", "--allow-empty", "-qm", "手元", "-m", DG_COMMIT_TRAILER]);
        },
      ],
      [
        "commit.mode が batch のまとめ待ちの変更がある",
        async (client) => {
          await client.run("ticket.create", { title: "A から" });
          await client.run("config.set", { key: "commit.mode", value: "batch" });
          const r = await client.run("ticket.update", { ticket: "t1", title: "まとめ待ち" });
          expect(r.write).toMatchObject({ committed: false });
        },
      ],
      [
        "dg の外の変更がある",
        async (client) => {
          await writeFile(path.join((await client.status()).data_dir, "outside.txt"), "x\n");
        },
      ],
      [
        // 作業ツリーは汚れず、未 push のコミットもないので、止めるのは外の変更の検査だけ
        "dg の外で HEAD を基準より前に戻した（作業ツリーを汚さない外の変更がある）",
        async (client) => {
          await client.run("ticket.create", { title: "A から" });
          await git((await client.status()).data_dir, ["reset", "-q", "--keep", "HEAD~1"]);
        },
      ],
    ];
  it.each(blocked)(
    "%s ときは、fetch の後に自動で取り込まず、止まったことを auto_pull_blocked で出す",
    async (_name, prepare) => {
      const f = await initializedFixture();
      const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
      await prepare(client);
      // 準備の status の後ろの fetch を終わらせてから、手元の状態を読む
      await client.status();
      const repo = (await openContext({ cwd: f.cloneA })).repo;
      const head = await headSha(repo);
      const dirty = await dirtyFiles(repo);
      await pushFromB(f, "B から");
      await client.status();
      const status = await client.status();
      expect(status.behind).toBeGreaterThan(0);
      expect(status.auto_pulls).toBe(0);
      expect(status.auto_pull_blocked).toBe(true);
      expect(await headSha(repo)).toBe(head);
      expect(await dirtyFiles(repo)).toEqual(dirty);
    },
  );

  it("自動の取り込みが止まった後に人の同期で取り込んだら、auto_pull_blocked を消す", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    await client.run("ticket.create", { title: "A から" });
    await client.run("config.set", { key: "commit.mode", value: "batch" });
    await client.run("ticket.update", { ticket: "t1", title: "まとめ待ち" });
    await client.status();
    await pushFromB(f, "B から");
    await client.status();
    expect(await client.status()).toMatchObject({ ahead: 0, behind: 1, auto_pull_blocked: true });
    await client.run("sync");
    expect(await client.status()).toMatchObject({ behind: 0, auto_pull_blocked: false });
  });

  it("リモートに届かなくても、status は失敗せずに同期の状態を返し続ける", async () => {
    const f = await initializedFixture();
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "nowhere.git")]);
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    for (let i = 0; i < 3; i++) {
      expect(await client.status()).toMatchObject({ ahead: 0, behind: 0, remote: "origin" });
    }
    // 失敗した fetch の後も、書き込みは普段どおり通る（ロックを残さない）
    const created = await client.run<{ id: string }>("ticket.create", { title: "届かない間" });
    expect(created.data.id).toBe("t1");
  });

  it("未取り込みがあるままリモートに届かなくなったら、取り込まずに未取り込みの印を出し続ける", async () => {
    const f = await initializedFixture();
    await pushFromB(f, "B から 1");
    expect((await fetchData((await openContext({ cwd: f.cloneA })).repo)).ok).toBe(true);
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "nowhere.git")]);
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    for (let i = 0; i < 3; i++) {
      expect(await client.status()).toMatchObject({ behind: 1, auto_pulls: 0 });
    }
  });

  it("取り込みが失敗しても status は失敗せずに未取り込みの印を出し続け、失敗の元がなくなれば取り込む", async () => {
    const f = await initializedFixture();
    await pushFromB(f, "B から 1");
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    const dataDir = (await openContext({ cwd: f.cloneA })).repo.dataDir;
    // 残った index.lock があると、git は作業ツリーを変えずに fast-forward を断る
    const lock = path.resolve(
      dataDir,
      (await git(dataDir, ["rev-parse", "--git-path", "index.lock"])).stdout.trim(),
    );
    await writeFile(lock, "");
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 1, auto_pulls: 0 });
    await rm(lock);
    // 上の status の後ろの fetch は lock を消す前に走ったかもしれないので、消した後の fetch を 1 回待つ
    await client.status();
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 1 });
    expect(await listIds(client)).toEqual(["t1"]);
  });

  it("ほかの dg が書き込みのロックを持つ間は fetch と取り込みを飛ばし、放した後の status で fetch して取り込む", async () => {
    const f = await initializedFixture();
    await pushFromB(f, "B から 1");
    const client = createLocalClient({ cwd: f.cloneA, statusFetchIntervalMs: 0 });
    const localDir = (await openContext({ cwd: f.cloneA })).repo.localDir;
    await withLock(localDir, "write", async () => {
      await client.status();
      expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 0 });
      expect(await listIds(client)).toEqual([]);
    });
    await client.status();
    expect(await client.status()).toMatchObject({ behind: 0, auto_pulls: 1 });
    expect(await listIds(client)).toEqual(["t1"]);
  });

  it("初期化前は NOT_INITIALIZED で失敗し、toCommandFailure が code と message に写す", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const client = createLocalClient({ cwd: local.dir });
    const error = await client.run("ticket.list").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect(toCommandFailure(error)).toMatchObject({ code: "NOT_INITIALIZED" });
    expect(toCommandFailure(new Error("x"))).toEqual({ code: "INTERNAL", message: "x" });
  });
  it("データが変わっていなければ、続けて呼んだコマンドはファイルを読み直さない", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    await client.run("ticket.create", { title: "二" });
    // 時計を進め、どのファイルも更新が十分に古いものとして覚えさせる
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const rescan = vi.spyOn(Store.prototype, "rescan");
    const lastScan = () => (rescan.mock.contexts.at(-1) as Store).lastScan;
    // 一度読み直して覚えたあとは、どのコマンドも読み直さない
    await client.run("ticket.list");
    for (const name of ["iteration.list", "config.show", "ticket.list", "epic.list", "plan.list"]) {
      await client.run(name);
      expect(lastScan()).toMatchObject({ read: 0 });
    }
    await client.status();
    expect(lastScan()).toMatchObject({ read: 0 });
    expect(lastScan().reused).toBeGreaterThan(0);
  });

  it("CLI と同じ経路（openContext）で開き直すと、前の呼び出しが残した結果を使い、変わっていないファイルを読み直さない", async () => {
    const f = await initializedFixture();
    const cli = () => openContext({ cwd: f.cloneA });
    const create = commands.find((c) => c.name === "ticket.create")!;
    await runCommand(create, await cli(), { title: "一" });
    await runCommand(create, await cli(), { title: "二" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    // 1 回目の呼び出しが読んで残し、2 回目からは読み直さない
    const files = (await cli()).store.lastScan.read;
    expect(files).toBeGreaterThan(0);
    for (const [name, input] of [
      ["ticket.list", {}],
      ["ticket.show", { ticket: "t1" }],
    ] as const) {
      const ctx = await cli();
      expect(ctx.store.lastScan).toEqual({ read: 0, reused: files });
      await runCommand(
        commands.find((c) => c.name === name)!,
        ctx,
        input,
      );
    }
    const ctx = await cli();
    expect(await readdir(path.join(ctx.repo.localDir, "store-cache"))).toHaveLength(1);
    expect([...ctx.store.tickets.keys()]).toEqual(["t1", "t2"]);
  });

  /** データのチケットのファイルの更新時刻を古い値に揃える（後の書き込みで時刻が必ず変わるように） */
  async function ageTickets(client: ReturnType<typeof createLocalClient>): Promise<string> {
    const dir = path.join((await client.status()).data_dir, "tickets");
    const old = new Date("2020-01-01T00:00:00Z");
    for (const file of await readdir(dir)) {
      if (file.endsWith(".md")) await utimes(path.join(dir, file), old, old);
    }
    return dir;
  }

  it("別に開いた文脈（CLI と同じ経路）が書き込んだチケットの変更は、次のコマンドの結果に出る", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "画面から" });
    await ageTickets(client);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await client.run("ticket.list");
    const rescan = vi.spyOn(Store.prototype, "rescan");
    const cli = await openContext({ cwd: f.cloneA });
    const run = (name: string, input: unknown) =>
      runCommand(
        commands.find((c) => c.name === name)!,
        cli,
        input,
      );
    await run("ticket.update", { ticket: "t1", title: "CLI で直した" });
    await run("ticket.create", { title: "CLI から" });
    rescan.mockClear();
    const list = await client.run<{ id: string; title: string }[]>("ticket.list");
    expect(list.data.map((t) => [t.id, t.title])).toEqual([
      ["t1", "CLI で直した"],
      ["t2", "CLI から"],
    ]);
    // 読み直したのは書き換わった t1 と増えた t2 だけ
    expect((rescan.mock.contexts.at(-1) as Store).lastScan).toMatchObject({ read: 2 });
  });

  it("別のプロセスが同じ大きさに書き換えたチケットのファイルは、次のコマンドの結果に出る", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "画面から" });
    const dir = await ageTickets(client);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await client.run("ticket.list");
    // 子プロセスで、一時ファイルに書いて rename する（タイトルは同じバイト数）
    const script = `
      const fs = require("node:fs");
      const [file] = process.argv.slice(1);
      const text = fs.readFileSync(file, "utf8").replace("画面から", "外から来");
      fs.writeFileSync(file + ".tmp", text);
      fs.renameSync(file + ".tmp", file);
    `;
    await promisify(execFile)(process.execPath, ["-e", script, path.join(dir, "t1.md")]);
    const list = await client.run<{ id: string; title: string }[]>("ticket.list");
    expect(list.data.map((t) => [t.id, t.title])).toEqual([["t1", "外から来"]]);
  });

  it("同じ瞬間に届いた N 本の読みは、再走査を 1 回だけ行って結果を共有する", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    const rescan = vi.spyOn(Store.prototype, "rescan");
    const results = await Promise.all([
      client.run<{ id: string }[]>("ticket.list"),
      client.run("epic.list"),
      client.run("iteration.list"),
      client.run("config.show", { fields: true }),
      client.status(),
    ]);
    expect(rescan).toHaveBeenCalledTimes(1);
    expect(results[0].data).toEqual([expect.objectContaining({ id: "t1" })]);
  });

  it("届く前に始まった再走査は使わず、届いた後の再走査で、要求の前に外で書いた変更が見える", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "画面から" });
    // 最初の再走査を読み終えたところで止め、そのあいだに要求を届けて外から書き換える
    const real = Store.prototype.rescan;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const rescan = vi.spyOn(Store.prototype, "rescan").mockImplementationOnce(async function (
      this: Store,
    ) {
      await real.call(this);
      entered();
      await gate;
    });
    const first = client.run("ticket.list");
    await reached;
    const cli = await openContext({ cwd: f.cloneA });
    await runCommand(
      commands.find((c) => c.name === "ticket.create")!,
      cli,
      { title: "外から" },
    );
    // 外からの書き込みで増えた走査の数は数えず、2 本目の読みが自分で走査した 1 回だけを見る
    const before = rescan.mock.calls.length;
    const second = client.run<{ id: string }[]>("ticket.list");
    release();
    await first;
    expect((await second).data.map((t) => t.id)).toEqual(["t1", "t2"]);
    // 2 本目の読みは、1 本目の走査が終わったあとに届いたので、自分で再走査している
    expect(rescan.mock.calls.length - before).toBe(1);
  });

  it("書き込みが列で待っているあいだに届いた読みは、書き込みのあとに新しく再走査し、書き込みの結果が見える", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    await client.run("ticket.list");
    const rescan = vi.spyOn(Store.prototype, "rescan");
    // 書き込みと読みを同じ瞬間に投げる。読みは書き込みの走査の前に届くので、書き込みの走査の番号を使い回してはいけない
    const [, list] = await Promise.all([
      client.run("ticket.create", { title: "二" }),
      client.run<{ id: string }[]>("ticket.list"),
    ]);
    // 書き込みの走査と、読みの走査の 2 回
    expect(rescan).toHaveBeenCalledTimes(2);
    expect(list.data.map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("書き込みは再走査を共有せず、同時に届いても 1 本ずつ自分で再走査する", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    const rescan = vi.spyOn(Store.prototype, "rescan");
    const [a, b] = await Promise.all([
      client.run<{ id: string }>("ticket.create", { title: "二" }),
      client.run<{ id: string }>("ticket.create", { title: "三" }),
    ]);
    expect(rescan).toHaveBeenCalledTimes(2);
    expect([a.data.id, b.data.id]).toEqual(["t2", "t3"]);
  });

  it("同時に届いた読みの 1 本が失敗しても、他の結果は返り、失敗はその呼び出しの失敗になる", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    const [missing, list] = await Promise.allSettled([
      client.run("ticket.show", { ticket: "t99" }),
      client.run<{ id: string }[]>("ticket.list"),
    ]);
    expect(missing.status).toBe("rejected");
    expect(toCommandFailure((missing as PromiseRejectedResult).reason)).toMatchObject({
      code: "NOT_FOUND",
    });
    expect(list).toMatchObject({ status: "fulfilled", value: { data: [{ id: "t1" }] } });
  });

  it("動いている間にリポジトリのフォルダが消えたら、git がないと言わずに、フォルダがないことを伝える（t1599）", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    await rm(f.cloneA, { recursive: true, force: true });
    for (const call of [
      () => client.status(),
      () => client.run("ticket.list"),
      () => client.run("ticket.create", { title: "二" }),
    ]) {
      const failure = toCommandFailure(await call().catch((e: unknown) => e));
      expect(failure.message).toContain(`The directory ${f.cloneA}`);
      expect(failure.message).toContain("does not exist. ");
      expect(failure.message).not.toContain("git not found");
    }
  });

  it("再走査が失敗すると、その要求だけが失敗し、次の要求は自分で再走査する", async () => {
    const f = await initializedFixture();
    const client = createLocalClient({ cwd: f.cloneA });
    await client.run("ticket.create", { title: "一" });
    vi.spyOn(Store.prototype, "rescan").mockRejectedValueOnce(new Error("走査に失敗"));
    await expect(client.run("ticket.list")).rejects.toThrow("走査に失敗");
    const cli = await openContext({ cwd: f.cloneA });
    await runCommand(
      commands.find((c) => c.name === "ticket.create")!,
      cli,
      { title: "外から" },
    );
    const list = await client.run<{ id: string }[]>("ticket.list");
    expect(list.data.map((t) => t.id)).toEqual(["t1", "t2"]);
  });
});
