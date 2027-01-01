// 結合：commit.mode が manual のボードで、コミットしていないデータの変更が、取り込んだ相手の変更とぶつかるときの同期と書き込み（SY-10）。
// 手元の変更を退けて取り込む git rebase --autostash は、戻すときにぶつかっても終了コード 0 で終わり、競合の印をファイルに残す。
// 直す前は、dg sync がそれを成功として返し、config.yaml のときは次の dg sync が印の入ったファイルをコミットして共有のリモートへ
// push した（読めない config.yaml の代わりに既定の commit.mode で動くため）。リモートの名前が origin でないボードでは、
// 既定のリモート（origin）と取り違えて、誤った理由（DATA_REMOTE_CHANGED）で止まるか、別のリポジトリを指す origin へ push した。
// 入口（CLI）に置くのは、設定の読み取りからリモートの決め方までを通して見るためと、止まったときの文が示すコマンドを
// 文から取り出して動かす（フレーム「案内の実行」の補助 test/helpers/guidance.ts）ため。
// 判定の組み合わせは、git を読まない関数のテスト（core の unresolved-judge.test.ts・sync-conflict-judge.test.ts）が確かめる

import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFixtureFrom,
  git,
  revOf,
  tipOf,
  type Fixture,
} from "../../core/test/helpers/git-fixture.js";
import { runShown, shownCommand } from "../test/helpers/guidance.js";
import { run } from "./program.js";

const exec = promisify(execFile);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** dg --json の出力 */
interface Envelope {
  ok: boolean;
  data?: any;
  warnings?: string[];
  error?: { code: string; message: string; detail?: string };
}

/** ビルドせずに src の runMergeDriver を呼ぶドライバ（guidance-run.test.ts と同じ理由） */
const DRIVER = [
  process.execPath,
  "--no-warnings",
  "--experimental-transform-types",
  fileURLToPath(new URL("../../core/test/helpers/merge-driver.mjs", import.meta.url)),
];

/** dg を in-process で、cwd の利用者（人）として動かし、--json の出力を読む */
async function dgIn(cwd: string, args: string[]): Promise<Envelope> {
  const out: string[] = [];
  await run(["--json", ...args], {
    cwd,
    env: { DEGUBOARD_USER: "eiki" },
    mergeDriver: DRIVER,
    streams: { out: (t) => out.push(t), err: () => {} },
  });
  return JSON.parse(out.join("\n")) as Envelope;
}

/**
 * リモートの置き方。origin：既定の名前。upstream：既定と違う名前だけ。upstream+fork：データは upstream に置き、
 * 別のリポジトリ（fork.git）を指す origin も持つ（設定を読めずに既定の origin へ落ちると、そこへ push してしまう形）
 */
const LAYOUTS = ["origin", "upstream", "upstream+fork"] as const;
type RemoteLayout = (typeof LAYOUTS)[number];

/** 競合の印の行（始まり・区切り・終わり） */
const MARKERS = /^(<{7}|={7}|>{7})/m;

/**
 * commit.mode が manual のボードを、2 つの clone で用意する（雛形から写す）。manual は自分の clone がチームの設定として
 * コミットして送り、相手の clone も取り込んである
 */
async function board(layout: RemoteLayout) {
  const remote = layout === "origin" ? "origin" : "upstream";
  const f: Fixture = await createFixtureFrom(`uncommitted-conflict-${layout}`, async (l) => {
    for (const clone of [l.cloneA, l.cloneB]) {
      if (remote !== "origin") await git(clone, ["remote", "rename", "origin", remote]);
    }
    if (layout === "upstream+fork") {
      const fork = path.join(l.root, "fork.git");
      await git(l.root, ["init", "-q", "--bare", "-b", "main", fork]);
      await git(l.cloneA, ["remote", "add", "origin", fork]);
    }
    for (const clone of [l.cloneA, l.cloneB])
      expect(await dgIn(clone, ["init", "--remote", remote])).toMatchObject({ ok: true });
    expect(await dgIn(l.cloneA, ["config", "set", "commit.mode", "manual"])).toMatchObject({
      ok: true,
    });
    expect(await dgIn(l.cloneA, ["commit"])).toMatchObject({ ok: true });
    expect(await dgIn(l.cloneA, ["sync"])).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(await dgIn(l.cloneB, ["sync"])).toMatchObject({ ok: true, data: { conflicts: [] } });
  });
  cleanups.push(f.cleanup);
  const dg = (...args: string[]) => dgIn(f.cloneA, args);
  const other = (...args: string[]) => dgIn(f.cloneB, args);
  /** 自分の clone のデータの worktree（deguboard worktree） */
  const data = path.join(f.cloneA, ".git", "deguboard");
  const fork = path.join(f.root, "fork.git");
  return {
    f,
    remote,
    dg,
    other,
    data,
    /** 自分の clone のデータのファイルの、作業ツリーの中身 */
    read: (file: string) => readFile(path.join(data, file), "utf8"),
    /** 共有のリモートのデータのブランチにある、ファイルの中身 */
    shared: async (file: string) => (await git(f.remoteDir, ["show", `deguboard:${file}`])).stdout,
    /** データの worktree の git status（未解決のファイルは UU） */
    status: async () => (await git(data, ["status", "--porcelain"])).stdout,
    /** stash の一覧（リポジトリの全部の worktree で 1 つ） */
    stashes: async () => (await git(data, ["stash", "list"])).stdout.split("\n").filter(Boolean),
    /** 別のリポジトリを指す origin（fork）に、ブランチが 1 つもできていないこと */
    expectForkUntouched: async () => {
      if (layout !== "upstream+fork") return;
      expect((await git(fork, ["for-each-ref"])).stdout).toBe("");
    },
    /** 文から取り出した語の列を動かす。git はデータの worktree で、dg は自分の clone で */
    follow: (words: string[]) =>
      runShown(words, { cwd: data, dg: (args) => dg(...args) }) as Promise<Envelope>,
  };
}
type Board = Awaited<ReturnType<typeof board>>;

/** 相手が merge.method を merge にして送り、自分は同じ項目を rebase にしてコミットせずに置く（config.yaml の同じ行がぶつかる） */
async function conflictOnConfig(b: Board) {
  expect(await b.other("config", "set", "merge.method", "merge")).toMatchObject({ ok: true });
  expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
  expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({
    ok: true,
    write: { committed: false },
  });
  return {
    mine: await b.read("config.yaml"),
    head: await revOf(b.data),
    sharedTip: await tipOf(b.f.remoteDir, "deguboard"),
  };
}

/** t1 を作って両方の clone に行き渡らせる（起票は即時の操作なので、manual でもコミットして送る） */
async function sharedTicket(b: Board) {
  expect(await b.dg("ticket", "create", "元の題")).toMatchObject({
    ok: true,
    write: { pushed: true },
  });
  expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
}

const errorText = (e: Envelope) => `${e.error!.message}\n${e.error!.detail ?? ""}`;

describe("コミットしていない変更が、取り込んだ相手の変更とぶつかるとき", () => {
  it.each(LAYOUTS)(
    "config.yaml（リモートの置き方 %s）：dg sync は競合として知らせて何も送らず、手元の変更を元のまま残す。示された手順のとおりに解くと、次の dg sync が通る",
    async (layout) => {
      const b = await board(layout);
      // 人がコードの作業で積んだ stash（stash は全部の worktree で 1 つ）。dg が戻すのも外すのも、自分の取り込みが残した分だけ
      await writeFile(path.join(b.f.cloneA, "wip.txt"), "作業の途中\n");
      await git(b.f.cloneA, ["add", "wip.txt"]);
      await git(b.f.cloneA, ["stash", "push", "-q", "-m", "人の作業"]);
      const before = await conflictOnConfig(b);

      // 2 回続けても同じ：直す前は、1 回目が成功を返し、2 回目が競合の印の入った config.yaml を共有のリモートへ push した
      for (const nth of [1, 2]) {
        const stopped = await b.dg("sync");
        expect(stopped, `${nth} 回目`).toMatchObject({
          ok: true,
          data: { conflicts: ["config.yaml"], conflict_fields: [], pushed: false },
        });
        expect(stopped.warnings!.join("\n")).toContain(
          "Uncommitted changes conflict with remote changes",
        );
        // 手元の変更は作業ツリーに元のまま残り（stash に取り残さない）、相手の変更は追跡 ref にある
        expect(await b.read("config.yaml")).toBe(before.mine);
        expect(await b.status()).toBe(" M config.yaml\n");
        expect(await revOf(b.data)).toBe(before.head);
        expect(await b.stashes()).toEqual([expect.stringContaining("人の作業")]);
        expect(await revOf(b.data, `${b.remote}/deguboard`)).toBe(before.sharedTip);
        // 共有のリモートには何も届いていない
        expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(before.sharedTip);
        await b.expectForkUntouched();
      }

      // 文が示す手順：dg commit → git rebase <リモート>/<ブランチ> → ファイルを解く → git rebase --continue → dg adopt → dg sync
      const text = (await b.dg("sync")).warnings!.join("\n");
      expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
        ok: true,
        data: { committed: true, pushed: false },
      });
      // rebase は config.yaml の競合で止まる（git は 0 以外で終わる）ので、失敗を受けて続ける
      const start = await shownCommand(text, `git rebase ${b.remote}/deguboard`, {
        until: " in the deguboard worktree",
      });
      await expect(exec("git", start.slice(1), { cwd: b.data })).rejects.toThrow();
      expect(await b.status()).toBe("UU config.yaml\n");
      expect(await b.read("config.yaml")).toMatch(MARKERS);
      // 人が解く：ここでは手元の値（rebase）を残す。解いたファイルは git add で解決済みにする
      await writeFile(path.join(b.data, "config.yaml"), before.mine);
      await git(b.data, ["add", "config.yaml"]);
      await b.follow(await shownCommand(text, "git rebase --continue"));
      expect(await b.follow(await shownCommand(text, "dg adopt"))).toMatchObject({
        ok: true,
        data: { adopted: true },
      });
      expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
        ok: true,
        data: {
          conflicts: [],
          pushed: true,
          status: { ahead: 0, behind: 0, dirty: false },
        },
      });

      // 共有のリモートに届いたのは解いた中身で、競合の印はない。相手のコミットは履歴に残っている
      expect(await b.shared("config.yaml")).toBe(before.mine);
      expect(
        (await git(b.data, ["merge-base", "--is-ancestor", before.sharedTip!, "HEAD"])).code,
      ).toBe(0);
      await b.expectForkUntouched();
      expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
      expect(await b.stashes()).toEqual([expect.stringContaining("人の作業")]);
    },
  );

  it("チケットの同じ項目：dg sync は競合した項目と両側の値を知らせ、示された dg sync --resolve を選んだ側で動かすと、競合が解けて push まで進む", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.dg("ticket", "update", "t1", "--title", "自分の題")).toMatchObject({
      ok: true,
      write: { committed: false },
    });
    const mine = await b.read("tickets/t1.md");

    // 直す前は、1 回目が成功を返して、競合の印の入ったチケットを作業ツリーに残した
    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: true,
      data: {
        pushed: false,
        conflicts: ["tickets/t1.md"],
        conflict_fields: [
          {
            file: "tickets/t1.md",
            field: "title",
            base: "元の題",
            local: "自分の題",
            remote: "相手の題",
          },
        ],
      },
    });
    expect(await b.read("tickets/t1.md")).toBe(mine);
    expect(await b.status()).toBe(" M tickets/t1.md\n");
    expect(await b.stashes()).toEqual([]);

    const resolve = await shownCommand(stopped.warnings!.join("\n"), "dg sync --resolve", {
      fill: { "<remote|local>": "local" },
      until: " once",
    });
    expect(await b.follow(resolve)).toMatchObject({
      ok: true,
      data: {
        pushed: true,
        conflicts: [],
        resolved: [{ field: "title", taken: "自分の題", discarded: "相手の題" }],
      },
    });
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
    });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect((await b.other("ticket", "show", "t1")).data.title).toBe("自分の題");
  });

  it("ぶつからない変更（同じチケットの違う項目と、別のファイル）は、今までどおり取り込みの後もコミットされずに残る", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.dg("ticket", "update", "t1", "--priority", "high")).toMatchObject({
      ok: true,
    });
    expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({ ok: true });

    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: {
        integrated: true,
        conflicts: [],
        pushed: false,
        status: { ahead: 0, behind: 0, dirty: true },
      },
    });
    expect(await b.status()).toBe(" M config.yaml\n M tickets/t1.md\n");
    expect(await b.stashes()).toEqual([]);
    expect((await b.dg("ticket", "show", "t1")).data).toMatchObject({
      title: "相手の題",
      priority: "high",
    });
    expect(await b.read("config.yaml")).toContain("method: rebase");
  });
});

describe("解いていない競合がデータの作業ツリーに残っている間", () => {
  /**
   * 直す前の dg が残した状態を作る：コミットしていない config.yaml の変更を退けて取り込み、戻すときにぶつかったまま（git が未解決とし、
   * 競合の印が入り、退けた変更は stash に残る）。前の版の dg はこの状態を外の変更の基準に記録したので、基準を消して
   * （初めて確かめるときと同じに、今の状態が基準になる）、外の変更としては見つからないようにする
   */
  async function leftUnresolved(b: Board) {
    const before = await conflictOnConfig(b);
    await git(b.data, ["fetch", "-q", b.remote, `deguboard:refs/remotes/${b.remote}/deguboard`]);
    await git(b.data, ["rebase", "--autostash", `${b.remote}/deguboard`]);
    expect(await b.status()).toBe("UU config.yaml\n");
    expect(await b.read("config.yaml")).toMatch(MARKERS);
    await rm(path.join(b.f.cloneA, ".git", "deguboard-local", "outside-baseline.json"));
    // 手元にコミットはなかったので、取り込んだ後の先頭は共有のリモートの先端
    return { ...before, head: await revOf(b.data) };
  }

  /** 何もコミットせず、どこにも送っていないこと */
  async function expectNothingWritten(
    b: Board,
    at: { head: string; sharedTip: string | undefined },
  ) {
    expect(await revOf(b.data)).toBe(at.head);
    expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(at.sharedTip);
    await b.expectForkUntouched();
  }

  it.each(LAYOUTS)(
    "どの書き込みの入口もコミットも push もせずに止まり（リモートの置き方 %s）、示された手順のとおりに解くと、次の dg sync が通る",
    async (layout) => {
      const b = await board(layout);
      const at = await leftUnresolved(b);

      // 同期・まとめ待ちのコミット・即時の操作（起票）・まとめ待ちに残す書き込み。config.yaml は読めないので、設定は既定の値
      // （commit.mode は batch、リモートは origin）で読まれている。それでも、設定の値に頼る前に止まる
      const writes = [
        ["sync"],
        ["commit"],
        ["ticket", "create", "止まるはずの起票"],
        ["config", "set", "merge.method", "squash"],
      ];
      let stopped: Envelope | undefined;
      for (const args of writes) {
        stopped = await b.dg(...args);
        expect(stopped, args.join(" ")).toMatchObject({
          ok: false,
          error: { code: "SYNC_CONFLICT", message: expect.stringContaining("config.yaml") },
        });
        await expectNothingWritten(b, at);
      }
      expect(await b.status()).toBe("UU config.yaml\n");
      const text = errorText(stopped!);

      // 印を残したまま解決済みにしても（git は未解決としなくなる）、競合の印で止まる。今の状態を基準にもしない
      const add = await shownCommand(text, "git add", { fill: { "<file>": "config.yaml" } });
      await b.follow(add);
      expect(await b.status()).toBe("M  config.yaml\n");
      for (const args of [["adopt"], ["sync"], ["commit"]]) {
        expect(await b.dg(...args), args.join(" ")).toMatchObject({
          ok: false,
          error: { code: "SYNC_CONFLICT", message: expect.stringContaining("config.yaml") },
        });
        await expectNothingWritten(b, at);
      }

      // 文が示す手順：ファイルを残す中身にする → git add <file> → dg adopt → dg sync。ここでは手元の値を残す
      await writeFile(path.join(b.data, "config.yaml"), at.mine);
      await b.follow(add);
      expect(await b.follow(await shownCommand(text, "dg adopt"))).toMatchObject({ ok: true });
      expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
        ok: true,
        data: { conflicts: [], status: { behind: 0, dirty: true } },
      });
      // 解いた変更は、manual なのでコミットされずに残る。人がコミットして送ると、印のない中身が届く
      expect(await b.dg("commit")).toMatchObject({ ok: true, data: { committed: true } });
      expect(await b.dg("sync")).toMatchObject({
        ok: true,
        data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
      });
      expect(await b.shared("config.yaml")).toBe(at.mine);
      await b.expectForkUntouched();
      // 退けた変更は stash に残してある（捨てるのは人）
      expect(await b.stashes()).toEqual([expect.stringContaining("autostash")]);
    },
  );

  it("人が deguboard worktree で残した未解決のファイルは、dg の外の変更として止まり、dg adopt も基準にしない", async () => {
    const b = await board("origin");
    const before = await conflictOnConfig(b);
    await git(b.data, ["fetch", "-q", b.remote, `deguboard:refs/remotes/${b.remote}/deguboard`]);
    await git(b.data, ["rebase", "--autostash", `${b.remote}/deguboard`]);
    const head = await revOf(b.data);

    expect(await b.dg("sync")).toMatchObject({ ok: false, error: { code: "OUTSIDE_CHANGES" } });
    expect(await b.dg("adopt")).toMatchObject({
      ok: false,
      error: { code: "SYNC_CONFLICT", message: expect.stringContaining("config.yaml") },
    });
    expect(await b.dg("sync")).toMatchObject({ ok: false, error: { code: "OUTSIDE_CHANGES" } });
    expect(await revOf(b.data)).toBe(head);
    expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(before.sharedTip);
  });

  it("競合の印と同じ行を本文に書いたチケットは、競合とみなさずにコミットして送る", async () => {
    const b = await board("origin");
    await sharedTicket(b);
    const body = [
      "## Summary",
      "",
      "競合の印の例：",
      "",
      "<<<<<<< ours",
      "title: 相手の題",
      "=======",
      "title: 自分の題",
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(await b.dg("ticket", "update", "t1", "--body", body)).toMatchObject({
      ok: true,
      write: { committed: false },
    });
    expect(await b.dg("commit")).toMatchObject({
      ok: true,
      data: { committed: true, pushed: true },
    });
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
    });
    expect(await b.shared("tickets/t1.md")).toContain("<<<<<<< ours\n");
  });
});
