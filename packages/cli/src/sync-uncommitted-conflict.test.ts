// 結合：commit.mode が manual のボードで、コミットしていないデータの変更が、取り込んだ相手の変更とぶつかるときの同期と書き込み（SY-10）。
// 前の版は、手元の変更を git rebase --autostash で退けて取り込んだ。git は、戻すときにぶつかっても終了コード 0 で終わり、競合の印を
// ファイルに残す（今の版は dg が自分で退ける。core の git/set-aside.ts）。直す前は、dg sync がそれを成功として返し、config.yaml のときは次の dg sync が印の入ったファイルをコミットして共有のリモートへ
// push した（読めない config.yaml の代わりに既定の commit.mode で動くため）。リモートの名前が origin でないボードでは、
// 既定のリモート（origin）と取り違えて、誤った理由（DATA_REMOTE_CHANGED）で止まるか、別のリポジトリを指す origin へ push した。
// 入口（CLI）に置くのは、設定の読み取りからリモートの決め方までを通して見るためと、止まったときの文が示すコマンドを
// 文から取り出して動かす（フレーム「案内の実行」の補助 test/helpers/guidance.ts）ため。
// 判定の組み合わせは、git を読まない関数のテスト（core の unresolved-judge.test.ts・sync-conflict-judge.test.ts）が確かめる。
// 取り込みの途中の割り込み（人の stash）と、退けた変更を戻せなかったときは、core の git/set-aside.test.ts が確かめる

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
import { setAside } from "../../core/src/git/set-aside.js";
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

      // 文が示す手順：dg commit → git rebase <リモート>/<ブランチ> → ファイルを解く → git add <file> → git rebase --continue → dg adopt → dg sync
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
      // 人が解く：ここでは手元の値（rebase）を残す。解いたファイルは、文が示す git add で解決済みにする
      await writeFile(path.join(b.data, "config.yaml"), before.mine);
      await b.follow(await shownCommand(text, "git add", { fill: { "<file>": "config.yaml" } }));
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

describe("追跡していない（まだコミットしていない）ファイルと同じパスを、相手が足しているとき", () => {
  it("両側が初めて labels.yaml を作った：dg sync は成功とせず、重なったファイルと直し方を知らせる。示された手順のとおりにコミットして同期すると、両側のラベルが残る", async () => {
    const b = await board("upstream");
    // ラベルの軸は両方の clone に行き渡らせておく（語彙のファイル labels.yaml は、まだどちらにもない）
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
    expect(await b.status()).toBe("?? labels.yaml\n");
    const mine = await b.read("labels.yaml");
    const head = await revOf(b.data);
    const sharedTip = await tipOf(b.f.remoteDir, "deguboard");

    // 直す前は、rebase が始まらずに終わったのを、競合なしの成功として返した（何度同期しても取り込まれない）
    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: true,
      data: { conflicts: ["labels.yaml"], pushed: false, integrated: false },
    });
    const text = stopped.warnings!.join("\n");
    expect(text).toContain("labels.yaml");
    expect(text).toContain("Nothing was taken in");
    // 手元のファイルは元のままで、相手の変更は追跡 ref にある
    expect(await b.read("labels.yaml")).toBe(mine);
    expect(await b.status()).toBe("?? labels.yaml\n");
    expect(await revOf(b.data)).toBe(head);
    expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(sharedTip);

    // 文が示す手順：dg commit → dg sync
    expect(await b.follow(await shownCommand(text, "dg commit"))).toMatchObject({
      ok: true,
      data: { committed: true },
    });
    expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
    });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    for (const dg of [b.dg, b.other]) {
      const names = JSON.stringify((await dg("label", "list")).data);
      expect(names).toContain('"ui"');
      expect(names).toContain('"api"');
    }
  });
});

describe("取り込みの前に退けた変更が、作業ツリーに戻らないまま残っているとき", () => {
  it("別の変更があって戻せなければ、どの書き込みも止まる。示された手順のとおりにじゃまを除くと、次の dg sync が自分で戻して続きから動く", async () => {
    const b = await board("origin");
    await sharedTicket(b);
    const before = await conflictOnConfig(b);
    // 人がコードの作業で積んだ stash。dg は、退けた変更をここに置かず、ここから戻しもしない
    await writeFile(path.join(b.f.cloneA, "wip.txt"), "作業の途中\n");
    await git(b.f.cloneA, ["add", "wip.txt"]);
    await git(b.f.cloneA, ["stash", "push", "-q", "-m", "人の作業"]);
    // 変更を退けた直後に dg が落ちたのと同じ所まで進める（dg と同じ関数で退ける）
    const paths = await resolveRepoPaths(b.f.cloneA);
    expect(await setAside(paths as GitRepo)).toBeDefined();
    expect(await b.status()).toBe("");
    // その後に、人が別のファイルを書き換えた（ここに戻すと、退けた変更と混ざる）
    const ticket = await b.read("tickets/t1.md");
    await writeFile(path.join(b.data, "tickets/t1.md"), `${ticket}\n人が足した行\n`);

    let stopped: Envelope | undefined;
    for (const args of [
      ["sync"],
      ["commit"],
      ["ticket", "create", "止まるはずの起票"],
      ["adopt"],
    ]) {
      stopped = await b.dg(...args);
      expect(stopped, args.join(" ")).toMatchObject({
        ok: false,
        error: { code: "SYNC_CONFLICT", message: expect.stringContaining("set aside") },
      });
      expect(await revOf(b.data)).toBe(before.head);
      expect(await tipOf(b.f.remoteDir, "deguboard")).toBe(before.sharedTip);
    }
    const text = errorText(stopped!);
    expect(text).not.toMatch(/stash drop|drops/);

    // 文が示す手順：じゃまを除く（ここでは人の書き換えを git restore で戻す）→ dg sync。人には戻させない
    expect(text).not.toContain("git stash apply");
    await b.follow(
      await shownCommand(text, "git restore", { fill: { "<file>": "tickets/t1.md" } }),
    );
    expect(await b.status()).toBe("");
    // dg が自分で戻して続きから動く：相手の変更とぶつかるので、いつもの競合として知らせる
    expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
      ok: true,
      data: { conflicts: ["config.yaml"], pushed: false },
    });
    expect(await b.read("config.yaml")).toBe(before.mine);
    expect(await b.status()).toBe(" M config.yaml\n");
    expect(await b.stashes()).toEqual([expect.stringContaining("人の作業")]);
    expect((await git(b.data, ["for-each-ref", "refs/deguboard"])).stdout).toBe("");
  });

  it("別の変更がなければ、次の dg sync が自分で作業ツリーに戻してから同期する（ぶつからない変更は、取り込みの後に残る）", async () => {
    const b = await board("origin");
    await sharedTicket(b);
    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({ ok: true });
    const mine = await b.read("config.yaml");
    const paths = await resolveRepoPaths(b.f.cloneA);
    expect(await setAside(paths as GitRepo)).toBeDefined();

    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { integrated: true, conflicts: [], status: { behind: 0, dirty: true } },
    });
    expect(await b.read("config.yaml")).toBe(mine);
    expect(await b.status()).toBe(" M config.yaml\n");
    expect((await b.dg("ticket", "show", "t1")).data.title).toBe("相手の題");
  });
});

describe("取り込み（rebase）を終えた後、退けた変更を戻し終える前に dg が落ちたとき", () => {
  /**
   * t1 を行き渡らせ、相手が題を変えて送り、自分は同じチケットの優先度をコミットせずに変える（同じファイルの違う項目。戻すと統合される）。
   * opts.unpushed なら、その前に、送れずに残った dg のコミット（config.yaml）を手元に積む
   */
  async function pendingOnTicket(b: Board, opts: { unpushed?: boolean } = {}) {
    await sharedTicket(b);
    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    if (opts.unpushed) {
      expect(await b.dg("config", "set", "merge.method", "rebase")).toMatchObject({ ok: true });
      await git(b.data, ["commit", "-qam", "Batch", "-m", DG_COMMIT_TRAILER]);
    }
    expect(await b.dg("ticket", "update", "t1", "--priority", "high")).toMatchObject({
      ok: true,
      write: { committed: false },
    });
  }

  /** dg が変更を退けて取り込み（rebase）を終え、戻す前に落ちたのと同じ所まで進める（dg と同じ関数で退ける） */
  async function stopAfterRebase(b: Board) {
    await git(b.data, ["fetch", "-q", b.remote, `deguboard:refs/remotes/${b.remote}/deguboard`]);
    const paths = await resolveRepoPaths(b.f.cloneA);
    expect(await setAside(paths as GitRepo)).toBeDefined();
    await git(b.data, ["rebase", "-q", `${b.remote}/deguboard`]);
    expect(await b.status()).toBe("");
  }

  /** 両側の変更が残り、退けた変更の ref も印も残っていない */
  async function expectBothSidesKept(b: Board) {
    expect((await b.dg("ticket", "show", "t1")).data).toMatchObject({
      title: "相手の題",
      priority: "high",
    });
    expect(await b.status()).toBe(" M tickets/t1.md\n");
    expect((await git(b.data, ["for-each-ref", "refs/deguboard"])).stdout).toBe("");
    // 続けて同期しても、dg の外の変更とも報告しない
    expect(await b.dg("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
  }

  it("ぶつからない変更：次の dg sync が自分で戻して同期し、dg の外の変更とも報告しない（同じファイルの違う項目は統合されて残る）", async () => {
    const b = await board("origin");
    await pendingOnTicket(b);
    await stopAfterRebase(b);
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: true } },
    });
    await expectBothSidesKept(b);
  });

  it("手元にまだ送っていないコミットがある（取り込みが積み直した）：次の dg sync が自分で戻し、積み直したコミットを送る", async () => {
    const b = await board("origin");
    await pendingOnTicket(b, { unpushed: true });
    await stopAfterRebase(b);
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], pushed: true, status: { ahead: 0, behind: 0, dirty: true } },
    });
    expect(await b.shared("config.yaml")).toContain("method: rebase");
    await expectBothSidesKept(b);
  });

  it("作業ツリーに別の変更がある：書かずに止まり、示された手順のとおりにじゃまを除いて dg sync を動かすと、dg が自分で戻して通る", async () => {
    const b = await board("origin");
    await pendingOnTicket(b);
    await stopAfterRebase(b);
    // 落ちた後に、人が別のファイルを書き換えた
    const config = await b.read("config.yaml");
    await writeFile(path.join(b.data, "config.yaml"), `${config}# 人が足した行\n`);

    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: false,
      error: { code: "SYNC_CONFLICT", message: expect.stringContaining("set aside") },
    });
    const text = errorText(stopped);
    await b.follow(await shownCommand(text, "git restore", { fill: { "<file>": "config.yaml" } }));
    expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: true } },
    });
    expect(await b.read("config.yaml")).toBe(config);
    await expectBothSidesKept(b);
  });

  describe("戻した直後、印を消す前に落ちた（作業ツリーにあるのは、退けた変更そのもの）", () => {
    /** 止まったときの文と、戻した後の作業ツリーのチケット */
    async function stopAfterApply(b: Board) {
      await pendingOnTicket(b);
      await stopAfterRebase(b);
      await git(b.data, ["stash", "apply", "-q", "--index", "refs/deguboard/set-aside"]);
      const merged = await b.read("tickets/t1.md");
      const stopped = await b.dg("sync");
      expect(stopped).toMatchObject({
        ok: false,
        error: { code: "SYNC_CONFLICT", message: expect.stringContaining("set aside") },
      });
      expect(await b.read("tickets/t1.md")).toBe(merged);
      return { text: errorText(stopped), merged };
    }

    it("示された手順のとおりに作業ツリーの変更を捨てても失わない：次の dg sync が dg の ref から 1 回だけ戻して通る", async () => {
      const b = await board("origin");
      const { text, merged } = await stopAfterApply(b);
      await b.follow(
        await shownCommand(text, "git restore", { fill: { "<file>": "tickets/t1.md" } }),
      );
      expect(await b.status()).toBe("");
      expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
        ok: true,
        data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: true } },
      });
      // 二重に当たっていない：落ちる前に戻した中身と同じ
      expect(await b.read("tickets/t1.md")).toBe(merged);
      await expectBothSidesKept(b);
    });

    it("もう戻っていると人が決めたとき：示された手順のとおりに ref を消して今の状態を基準にすると、次の dg sync が通る", async () => {
      const b = await board("origin");
      const { text, merged } = await stopAfterApply(b);
      await b.follow(await shownCommand(text, "git update-ref -d"));
      expect(await b.follow(await shownCommand(text, "dg adopt"))).toMatchObject({ ok: true });
      expect(await b.follow(await shownCommand(text, "dg sync"))).toMatchObject({
        ok: true,
        data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: true } },
      });
      expect(await b.read("tickets/t1.md")).toBe(merged);
      await expectBothSidesKept(b);
    });
  });
});

describe("退けた変更を戻すときに、マージドライバが自動で解いた項目（SY-4）", () => {
  /**
   * 両側が同じ Plan を閉じ、閉じた時刻だけが違う。相手（先に閉じた。時刻が早い）はコミットして送り、自分はコミットせずに置く。
   * 退けた変更を戻すときに、マージドライバが早い方を採る
   */
  async function closedOnBothSides(b: Board) {
    await sharedTicket(b);
    const id = (await b.dg("plan", "create", "t1")).data.id as string;
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(await b.other("plan", "close", id)).toMatchObject({ ok: true });
    expect(await b.other("commit")).toMatchObject({ ok: true, data: { pushed: true } });
    const taken = (await b.other("plan", "show", id)).data.closed_at as string;
    // 時刻は秒までしか書かないので、違う秒になるまで待つ
    await new Promise((done) => setTimeout(done, 1100));
    expect(await b.dg("plan", "close", id)).toMatchObject({
      ok: true,
      write: { committed: false },
    });
    const discarded = (await b.dg("plan", "show", id)).data.closed_at as string;
    expect(Date.parse(taken)).toBeLessThan(Date.parse(discarded));
    const file = `plans/${id}.yaml`;
    expect(await b.status()).toBe(` M ${file}\n`);
    return { id, file, taken, discarded };
  }

  it.each([
    ["ステージしていない", false],
    // ステージした分は、先に git stash apply --index で当て、当てられなければ付けずに当て直す
    ["ステージした", true],
  ] as const)(
    "%s変更：dg sync は早い方の時刻を採り、捨てた時刻を警告と data.resolved（auto: true）に 1 回だけ出す",
    async (_, staged) => {
      const b = await board("origin");
      const { id, file, taken, discarded } = await closedOnBothSides(b);
      if (staged) await git(b.data, ["add", file]);
      const synced = await b.dg("sync");
      expect(synced).toMatchObject({ ok: true, data: { conflicts: [] } });
      expect(synced.data.resolved).toEqual([
        { file, field: "closed_at", taken, discarded, auto: true },
      ]);
      const shown = `${file} closed_at (taken "${taken}", discarded "${discarded}")`;
      expect(synced.warnings!.join("\n").split(shown)).toHaveLength(2);
      expect((await b.dg("plan", "show", id)).data.closed_at).toBe(taken);
    },
  );

  it("ほかのファイルがぶつかって取り込む前に戻したときは、時刻も解いたことにせず、data.resolved は空で手元の時刻も元のまま", async () => {
    const b = await board("origin");
    const { id, discarded } = await closedOnBothSides(b);
    await conflictOnConfig(b);
    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: true,
      data: { conflicts: ["config.yaml"], resolved: [], pushed: false },
    });
    expect(stopped.warnings!.join("\n")).not.toContain("Resolved automatically");
    expect((await b.dg("plan", "show", id)).data.closed_at).toBe(discarded);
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
      // 直す前の版の 2 回目の同期：読めない config.yaml の代わりに既定の commit.mode で動き、印の入ったファイルを手元にコミットした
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
