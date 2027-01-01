// 結合：commit.mode が manual のボードで、コミットしていないデータの変更が残ったまま同期するとき（SY-10）。
// 前の版は、手元の変更を git rebase --autostash で退けて取り込んだ。git は、戻すときにぶつかっても終了コード 0 で終わり、競合の印を
// ファイルに残す。dg sync はそれを成功として返し、config.yaml のときは次の dg sync が印の入ったファイルをコミットして共有のリモートへ
// push した（読めない config.yaml の代わりに既定の commit.mode で動くため）。リモートの名前が origin でないボードでは、
// 既定のリモート（origin）と取り違えて、誤った理由（DATA_REMOTE_CHANGED）で止まるか、別のリポジトリを指す origin へ push した。
// 今の版は、取り込むものがあるのにコミットしていない変更が残るときは、何も変えずに止まり、先にコミットするよう示す。
// 入口（CLI）に置くのは、設定の読み取りからリモートの決め方までを通して見るためと、止まったときの文が示すコマンドを
// 文から取り出して動かす（フレーム「案内の実行」の補助 test/helpers/guidance.ts）ため。
// 判定の組み合わせは、git を読まない関数のテスト（core の unresolved-judge.test.ts）が確かめる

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
import { DG_COMMIT_TRAILER } from "../../core/src/git/outside.js";
import { resolveRepoPaths, type GitRepo } from "../../core/src/git/repo.js";
import { integrate } from "../../core/src/git/sync.js";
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
    /** データの worktree の git status（インデックスと作業ツリー。未解決のファイルは UU） */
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

/** 今の状態：HEAD・インデックスと作業ツリー・共有のリモートの先端。止まった前後で比べる */
async function snapshot(b: Board) {
  return {
    head: await revOf(b.data),
    status: await b.status(),
    sharedTip: await tipOf(b.f.remoteDir, "deguboard"),
  };
}

/** 相手が merge.method を merge にして送り、自分は同じ項目を rebase にしてコミットせずに置く（config.yaml の同じ行がぶつかる） */
async function conflictOnConfig(b: Board) {
  expect(await b.other("config", "set", "merge.method", "merge")).toMatchObject({ ok: true });
  expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
  expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({
    ok: true,
    write: { committed: false },
  });
  return { mine: await b.read("config.yaml"), ...(await snapshot(b)) };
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

/** dg sync が、コミットしていない変更のために、何も変えずに止まったこと。止まったときの文を返す */
async function expectStopped(b: Board, before: Awaited<ReturnType<typeof snapshot>>) {
  const stopped = await b.dg("sync");
  expect(stopped).toMatchObject({ ok: false, error: { code: "UNCOMMITTED_CHANGES" } });
  const { head, status, sharedTip } = before;
  expect(await snapshot(b)).toEqual({ head, status, sharedTip });
  // 相手の変更は追跡 ref まで来ている（取り込んではいない）
  expect(await revOf(b.data, `${b.remote}/deguboard`)).toBe(before.sharedTip);
  expect(await b.stashes()).toEqual([]);
  await b.expectForkUntouched();
  return errorText(stopped);
}

describe("コミットしていない変更が残り、リモートに取り込んでいない変更があるとき", () => {
  it.each(LAYOUTS)(
    "config.yaml がぶつかる（リモートの置き方 %s）：dg sync は成功とせず、ファイルも HEAD もリモートも変えずに止まる。2 回続けても同じ。示された手順のとおりに進めると、いつもの競合になり、解くと次の dg sync が通る",
    async (layout) => {
      const b = await board(layout);
      const before = await conflictOnConfig(b);

      // 直す前は、1 回目が成功を返し、2 回目が競合の印の入った config.yaml を共有のリモートへ push した
      let text = "";
      for (let nth = 0; nth < 2; nth++) {
        text = await expectStopped(b, before);
        expect(await b.read("config.yaml")).toBe(before.mine);
        // コミットしていないファイルと、そのうち相手も変えたファイルを示す
        expect(text).toContain("before taking them in: config.yaml. ");
        expect(text).toContain("The remote also changed these files");
      }

      // 文が示す手順：dg commit → dg sync。コミットの競合になり、config.yaml はマージドライバの対象でないので、人が解く手順が出る
      expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
        ok: true,
        data: { committed: true, pushed: false },
      });
      const conflicted = await b.follow(await shownCommand(text, "dg sync"));
      expect(conflicted).toMatchObject({
        ok: true,
        data: { conflicts: ["config.yaml"], conflict_fields: [], pushed: false },
      });
      expect(await b.status()).toBe("");
      expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(before.sharedTip);
      const remedy = conflicted.warnings!.join("\n");
      // rebase は config.yaml の競合で止まる（git は 0 以外で終わる）ので、失敗を受けて続ける
      const start = await shownCommand(remedy, `git rebase ${b.remote}/deguboard`, {
        until: " in the deguboard worktree",
      });
      await expect(exec("git", start.slice(1), { cwd: b.data })).rejects.toThrow();
      expect(await b.status()).toBe("UU config.yaml\n");
      // 人が解く：ここでは手元の値（rebase）を残す
      await writeFile(path.join(b.data, "config.yaml"), before.mine);
      await git(b.data, ["add", "config.yaml"]);
      await b.follow(await shownCommand(remedy, "git rebase --continue"));
      expect(await b.follow(await shownCommand(remedy, "dg adopt"))).toMatchObject({ ok: true });
      expect(await b.follow(await shownCommand(remedy, "dg sync"))).toMatchObject({
        ok: true,
        data: { conflicts: [], pushed: true, status: { ahead: 0, behind: 0, dirty: false } },
      });

      // 共有のリモートに届いたのは解いた中身で、競合の印はない。相手のコミットは履歴に残っている
      expect(await b.shared("config.yaml")).toBe(before.mine);
      expect(
        (await git(b.data, ["merge-base", "--is-ancestor", before.sharedTip!, "HEAD"])).code,
      ).toBe(0);
      await b.expectForkUntouched();
      expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    },
  );

  it("チケットの同じ項目がぶつかる：止まり、示された手順（dg commit → dg sync）のとおりに進めると、いつもの競合になり、示された dg sync --resolve で解けて、両側の変更が残る", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    // 相手は題と優先度を変え、自分は題だけを変える（題がぶつかり、優先度はぶつからない）
    expect(
      await b.other("ticket", "update", "t1", "--title", "相手の題", "--priority", "high"),
    ).toMatchObject({ ok: true });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.dg("ticket", "update", "t1", "--title", "自分の題")).toMatchObject({
      ok: true,
      write: { committed: false },
    });
    const mine = await b.read("tickets/t1.md");

    // 直す前は、成功を返して、競合の印の入ったチケットを作業ツリーに残した
    const text = await expectStopped(b, await snapshot(b));
    expect(await b.read("tickets/t1.md")).toBe(mine);
    expect(text).toContain("so they may conflict once committed: tickets/t1.md. ");

    expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
      ok: true,
      data: { committed: true },
    });
    const conflicted = await b.follow(await shownCommand(text, "dg sync"));
    expect(conflicted).toMatchObject({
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
    const resolve = await shownCommand(conflicted.warnings!.join("\n"), "dg sync --resolve", {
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
    for (const dg of [b.dg, b.other])
      expect((await dg("ticket", "show", "t1")).data).toMatchObject({
        title: "自分の題",
        priority: "high",
      });
  });

  it("ぶつからない変更（別のファイルと、追跡していない新しいファイル）でも止まり、示された手順のとおりに進めると、両側の変更がそろう", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    // ラベルの軸は両方の clone に行き渡らせておく（語彙のファイル labels.yaml は、まだどちらにもない）
    expect(
      await b.dg("label", "axis", "set", "area", "--description", "どこを触るか"),
    ).toMatchObject({ ok: true });
    expect(await b.dg("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });

    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({ ok: true });
    expect(
      await b.dg("label", "add", "api", "--axis", "area", "--description", "API"),
    ).toMatchObject({ ok: true, write: { committed: false } });
    expect(await b.status()).toBe(" M config.yaml\n?? labels.yaml\n");

    const text = await expectStopped(b, await snapshot(b));
    expect(text).toContain("before taking them in: config.yaml, labels.yaml. ");
    expect(text).toContain("The remote changed none of these files");

    expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
      ok: true,
      data: { committed: true },
    });
    expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
      ok: true,
      data: {
        integrated: true,
        conflicts: [],
        pushed: true,
        status: { ahead: 0, behind: 0, dirty: false },
      },
    });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    for (const dg of [b.dg, b.other]) {
      expect((await dg("ticket", "show", "t1")).data.title).toBe("相手の題");
      expect(JSON.stringify((await dg("label", "list")).data)).toContain('"api"');
    }
    expect(await b.shared("config.yaml")).toContain("method: rebase");
  });
});

describe("コミットしていない変更が残り、リモートに新しい変更がないとき", () => {
  it("dg sync は今までどおり成功し、コミットしていない変更はコミットされずに残る。まだ送っていないコミットがあれば送る", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({ ok: true });
    const before = await snapshot(b);
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: {
        integrated: false,
        conflicts: [],
        pushed: false,
        status: { ahead: 0, behind: 0, dirty: true },
      },
    });
    expect(await snapshot(b)).toEqual(before);
    expect(before.status).toBe(" M config.yaml\n");

    // 送れずに残った dg のコミット（config.yaml）が手元にあり、その上にコミットしていない変更がある
    await git(b.data, ["commit", "-qam", "Batch", "-m", DG_COMMIT_TRAILER]);
    expect(await b.dg("ticket", "update", "t1", "--priority", "high")).toMatchObject({
      ok: true,
      write: { committed: false },
    });
    const mine = await b.read("tickets/t1.md");
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], pushed: true, status: { ahead: 0, behind: 0, dirty: true } },
    });
    expect(await b.shared("config.yaml")).toContain("method: rebase");
    expect(await b.read("tickets/t1.md")).toBe(mine);
    expect(await b.status()).toBe(" M tickets/t1.md\n");
  });
});

describe("止まるかを決めた後、取り込み（rebase）が始まるまでに、人が作業ツリーを変えたとき", () => {
  /** dg sync の取り込みだけを、判定を通らずに動かす（判定の後に変更が入ったのと同じ。git の設定が変更を退けさせても退けない） */
  async function integrateWithoutJudging(b: Board) {
    await git(b.data, ["fetch", "-q", b.remote, `deguboard:refs/remotes/${b.remote}/deguboard`]);
    await git(b.data, ["config", "rebase.autoStash", "true"]);
    const repo = {
      ...(await resolveRepoPaths(b.f.cloneA)),
      codeRemote: b.remote,
      dataRemote: b.remote,
      dataBranch: "deguboard",
    } as GitRepo;
    return integrate(repo);
  }

  it("追跡しているファイルの変更：rebase は始まらずに失敗し、成功にも競合にもしない。手元の変更も相手の変更も失わず、次の dg sync は止まって手順を示す", async () => {
    const b = await board("upstream");
    const before = await conflictOnConfig(b);
    await expect(integrateWithoutJudging(b)).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: expect.stringContaining("it is not a conflict"),
    });
    expect(await b.read("config.yaml")).toBe(before.mine);
    const text = await expectStopped(b, before);
    expect(text).toContain("dg commit");
  });

  it("追跡していないファイルと同じパスを相手が足していた：同じく失敗し、どちらも失わない", async () => {
    const b = await board("upstream");
    expect(
      await b.dg("label", "axis", "set", "area", "--description", "どこを触るか"),
    ).toMatchObject({ ok: true });
    expect(await b.dg("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(
      await b.other("label", "add", "ui", "--axis", "area", "--description", "画面"),
    ).toMatchObject({ ok: true });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(
      await b.dg("label", "add", "api", "--axis", "area", "--description", "API"),
    ).toMatchObject({ ok: true, write: { committed: false } });
    const mine = await b.read("labels.yaml");
    const before = await snapshot(b);
    expect(before.status).toBe("?? labels.yaml\n");

    await expect(integrateWithoutJudging(b)).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await b.read("labels.yaml")).toBe(mine);
    const text = await expectStopped(b, before);
    expect(text).toContain("so they may conflict once committed: labels.yaml. ");
  });
});

describe("解いていない競合がデータの作業ツリーに残っている間", () => {
  /**
   * 前の版の dg が残した状態を作る：コミットしていない config.yaml の変更を退けて取り込み、戻すときにぶつかったまま（git が未解決とし、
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
      // （別の commit.mode、リモートは origin）で読まれている。それでも、設定の値に頼る前に止まる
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
      // 前の版が退けた変更は stash に残してある（捨てるのは人）
      expect(await b.stashes()).toEqual([expect.stringContaining("autostash")]);
    },
  );

  /** 基準を消す（前の版の dg が、今の状態を外の変更の基準に記録していたのと同じにする） */
  const forgetBaseline = (b: Board) =>
    rm(path.join(b.f.cloneA, ".git", "deguboard-local", "outside-baseline.json"), { force: true });

  /** 前の版の dg と同じに、今の作業ツリーを dg のコミット（印つき）にする。どこにも送らない */
  async function commitAsOlderDg(b: Board) {
    await git(b.data, ["add", "-A"]);
    await git(b.data, ["commit", "-q", "-m", "Commit batched changes", "-m", DG_COMMIT_TRAILER]);
    await forgetBaseline(b);
  }

  it.each(LAYOUTS)(
    "前の版が競合の印ごとコミットした config.yaml（まだ送っていない。リモートの置き方 %s）：どの書き込みも止まって何も送らず、示された手順のとおりに直すと、次の dg sync が通る",
    async (layout) => {
      const b = await board(layout);
      // 前の版の 2 回目の同期：読めない config.yaml の代わりに既定の commit.mode で動き、印の入ったファイルを手元にコミットした
      const left = await leftUnresolved(b);
      await commitAsOlderDg(b);
      const at = { ...left, head: await revOf(b.data) };
      expect(await b.status()).toBe("");
      expect((await git(b.data, ["show", "HEAD:config.yaml"])).stdout).toMatch(MARKERS);

      let stopped: Envelope | undefined;
      for (const args of [
        ["sync"],
        ["commit"],
        ["ticket", "create", "止まるはずの起票"],
        ["config", "set", "merge.method", "squash"],
        ["adopt"],
      ]) {
        stopped = await b.dg(...args);
        expect(stopped, args.join(" ")).toMatchObject({
          ok: false,
          error: {
            code: "SYNC_CONFLICT",
            message: expect.stringContaining("hold conflict markers"),
          },
        });
        expect(stopped.error!.message).toContain("config.yaml");
        await expectNothingWritten(b, at);
      }
      const text = errorText(stopped!);

      // 文が示す手順：ファイルを残す中身にする → dg adopt → dg commit → dg sync。ここでは手元の値を残す
      await writeFile(path.join(b.data, "config.yaml"), at.mine);
      expect(await b.follow(await shownCommand(text, "dg adopt"))).toMatchObject({
        ok: true,
        data: { adopted: true },
      });
      expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
        ok: true,
        data: { committed: true },
      });
      expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
        ok: true,
        data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
      });
      // 共有のリモートの先端は直した中身で、競合の印はない
      expect(await b.shared("config.yaml")).toBe(at.mine);
      await b.expectForkUntouched();
      expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    },
  );

  it("まだ送っていないコミットの、設定でないファイル（チケットの frontmatter）に競合の印が残るとき：dg sync も送る書き込みも push せずに止まり、示された手順のとおりに直すと通る", async () => {
    const b = await board("upstream");
    await sharedTicket(b);
    const original = await b.read("tickets/t1.md");
    const sharedTip = await tipOf(b.f.remoteDir, "deguboard");
    await writeFile(
      path.join(b.data, "tickets/t1.md"),
      original.replace(
        /^title: .*$/m,
        "<<<<<<< Updated upstream\ntitle: 相手の題\n=======\ntitle: 自分の題\n>>>>>>> Stashed changes",
      ),
    );
    await commitAsOlderDg(b);
    const at = { head: await revOf(b.data), sharedTip };

    let stopped: Envelope | undefined;
    for (const args of [["sync"], ["ticket", "create", "止まるはずの起票"]]) {
      stopped = await b.dg(...args);
      expect(stopped, args.join(" ")).toMatchObject({
        ok: false,
        error: { code: "SYNC_CONFLICT", message: expect.stringContaining("tickets/t1.md") },
      });
      await expectNothingWritten(b, at);
    }
    const text = errorText(stopped!);
    // 止めるのは push だけ（直した中身をコミットできるよう、書くこととコミットは止めない）なので、書かない・コミットしないとは言わない
    expect(text).toContain("so dg does not push: tickets/t1.md");
    expect(text).not.toContain("does not write");

    await writeFile(
      path.join(b.data, "tickets/t1.md"),
      original.replace(/^title: .*$/m, "title: 自分の題"),
    );
    expect(await b.follow(await shownCommand(text, "dg adopt"))).toMatchObject({ ok: true });
    expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
      ok: true,
      data: { committed: true },
    });
    expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
    });
    expect(await b.shared("tickets/t1.md")).not.toMatch(MARKERS);
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect((await b.other("ticket", "show", "t1")).data.title).toBe("自分の題");
  });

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
