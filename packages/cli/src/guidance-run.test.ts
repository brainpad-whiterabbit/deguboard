// 結合：フレーム「案内の実行」（test/viewpoints.yaml の guidance-run）。dg が止まったときのエラーや警告の文が示すコマンドを、
// 文から取り出してそのまま動かし、止まった操作が通るようになることを確かめる。コマンドをテストに書き写さないので、
// 文のコマンドが変わる（引用符が抜ける・リモートの名前を決め打ちする・ない引数を示す）と落ちる。
// 入口（CLI）に置くのは、示された dg のコマンドを、利用者が打つのと同じ引数の読み取りに通すため（core のテストは
// コマンド定義を直に呼ぶので、示した引数を CLI が読めるかは見えない。core から cli を import する逆向きの依存も作れない）。
// 代表だけを見る：着手・同期（項目の競合と、PR のマージを見た後の base）・マージ（PR を使わない形）。どの件も、
// 空白を含むパスの clone と、既定（origin）と違う名前のリモートで動かす。案内の文の組み合わせは、文を組む関数のテスト
// （base-create-judge.test.ts・base-update-judge.test.ts・merge-judge.test.ts など）が git なしで確かめる

import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { shellQuote } from "@deguboard/core";
import { fakeGh } from "../../core/test/helpers/commands-context.js";
import {
  createFixtureFrom,
  git,
  revOf,
  tipOf,
  type Fixture,
} from "../../core/test/helpers/git-fixture.js";
import { TEST_WORKFLOW_FILE } from "../../core/test/helpers/workflow.js";
import { runShown, shownCommand } from "../test/helpers/guidance.js";
import { run } from "./program.js";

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

/**
 * ビルドせずに src の runMergeDriver を呼ぶドライバ（core の test/helpers/merge-driver.mjs）。渡さないと、dg は自分
 *（packages/cli/bin/dg.js）をドライバに登録し、git がビルド済みの dist/ を動かす（dist がないと項目の競合を解けず、
 * dist が古いと src の変更を見ない）
 */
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

/** コードとデータのリモートの名前。既定の origin と違う名前にして、文が名前を決め打ちしていないことを見る */
const REMOTE = "upstream";

/**
 * 準備を済ませた雛形から写す。自分の clone は空白を含むパス（<root>/my work/repo）に、リモートを upstream の名前で持つ。
 * dg が作る作業ブランチの worktree（<root>/my work/repo.worktrees/…）も空白を含む。もう 1 人の clone（f.cloneB）も
 * 同じ名前のリモートで init する（ボードの git.remote が upstream なので、その名前のリモートがない clone は届かない扱いになる）
 */
async function board() {
  const cloneIn = (root: string) => path.join(root, "my work", "repo");
  const f: Fixture = await createFixtureFrom("guidance", async (l) => {
    const clone = cloneIn(l.root);
    await mkdir(path.dirname(clone));
    await git(l.root, ["clone", "-q", "-o", REMOTE, l.remoteDir, clone]);
    await git(clone, ["config", "user.name", "テスト"]);
    await git(clone, ["config", "user.email", "test@example.com"]);
    expect(await dgIn(clone, ["init", "--remote", REMOTE])).toMatchObject({ ok: true });
    // 承認の要否が Core の既定に頼らないように、土台の Workflow を置く
    const file = path.join(l.root, "test-workflow.json");
    await writeFile(file, JSON.stringify(TEST_WORKFLOW_FILE));
    expect(await dgIn(clone, ["workflow", "set", "--file", file])).toMatchObject({ ok: true });
    await git(l.cloneB, ["remote", "rename", "origin", REMOTE]);
    expect(await dgIn(l.cloneB, ["init", "--remote", REMOTE])).toMatchObject({ ok: true });
  });
  cleanups.push(f.cleanup);
  const clone = cloneIn(f.root);
  const dg = (...args: string[]) => dgIn(clone, args);
  const other = (...args: string[]) => dgIn(f.cloneB, args);
  /** 文から取り出した語の列を動かす。git は where で（省けば自分の clone）、dg は自分の clone で */
  const follow = (words: string[], where = clone) =>
    runShown(words, { cwd: where, dg: (args) => dg(...args) }) as Promise<Envelope>;
  return { f, clone, dg, other, follow };
}

/** チケットを着手し、作業ブランチの worktree に work.txt を足すコミットを積んで push する。ブランチと積んだ先端を返す */
async function claimAndPushWork(b: Awaited<ReturnType<typeof board>>, ticket: string) {
  const claimed = await b.dg("ticket", "claim", ticket);
  expect(claimed).toMatchObject({ ok: true });
  const worktree = claimed.data.worktree as string;
  const branch = claimed.data.branch as string;
  // 空白を含むパスで動かしていることを確かめる（雛形の置き方が変わって、空白のないパスで通るのを防ぐ）
  expect(worktree).toContain(" ");
  await writeFile(path.join(worktree, "work.txt"), "作業\n");
  await git(worktree, ["add", "work.txt"]);
  await git(worktree, ["commit", "-q", "-m", "作業"]);
  await git(worktree, ["push", "-q", REMOTE, branch]);
  return { branch, head: await revOf(worktree) };
}

const errorText = (e: Envelope) => `${e.error!.message}\n${e.error!.detail ?? ""}`;

describe("止まったときの文が示すコマンドを、文から取り出して動かすと、止まった操作が通る", () => {
  it("着手：既定の base がリモートにないので Epic の base を作れないとき、示された git push を動かすと、同じ claim が通って base と worktree ができる", async () => {
    const b = await board();
    // 既定の base を、手元にだけあるブランチにする（まだ push していない）
    await git(b.clone, ["branch", "develop"]);
    expect(await b.dg("config", "set", "git.base_branch", "develop")).toMatchObject({ ok: true });
    expect(await b.dg("epic", "create", "支払い")).toMatchObject({ ok: true });
    expect(await b.dg("epic", "update", "e1", "--base", "feature/pay")).toMatchObject({
      ok: true,
    });
    expect(await b.dg("ticket", "create", "A", "--epic", "e1")).toMatchObject({ ok: true });

    const stopped = await b.dg("ticket", "claim", "t1");
    expect(stopped).toMatchObject({ ok: false, error: { code: "REJECTED" } });
    expect(await tipOf(b.f.remoteDir, "develop")).toBeUndefined();

    // 文は 3 つの手を示す。埋める所のない 1 つめ（既定の base を push する）を動かす
    await b.follow(await shownCommand(errorText(stopped), "git push"));
    expect(await tipOf(b.f.remoteDir, "develop")).toBe(await revOf(b.clone, "develop"));

    const claimed = await b.dg("ticket", "claim", "t1");
    expect(claimed).toMatchObject({
      ok: true,
      data: { status: "in_progress", base: "feature/pay", base_created: "feature/pay" },
    });
    expect(await tipOf(b.f.remoteDir, "feature/pay")).toBe(await revOf(b.clone, "develop"));
    expect(await revOf(claimed.data.worktree as string)).toBe(await revOf(b.clone, "develop"));
  });

  it("同期：同じ項目を 2 人が違う値にして止まったとき、示された dg sync --resolve を、選んだ側を埋めて動かすと、競合が解けて push まで進む", async () => {
    const b = await board();
    expect(await b.dg("ticket", "create", "元の題")).toMatchObject({ ok: true });
    expect(await b.other("sync")).toMatchObject({ ok: true });
    expect(await b.other("ticket", "update", "t1", "--title", "相手の題")).toMatchObject({
      ok: true,
    });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(await b.dg("ticket", "update", "t1", "--title", "自分の題")).toMatchObject({
      ok: true,
    });

    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: true,
      data: { pushed: false, conflicts: ["tickets/t1.md"] },
    });

    // 埋める所 <remote|local> は、人が選んだ側。ここでは手元の値（自分の題）を選ぶ（選んだ値を push するところまで見える）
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
    // 止まっていた同期が、何も残さずに通り、選んだ値が相手にも届く
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } },
    });
    expect(await b.other("sync")).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect((await b.other("ticket", "show", "t1")).data.title).toBe("自分の題");
  });

  it("同期（PR を使う形）：PR のマージを見た後、push していないコミットがあってローカルの base を進められないとき、示された git -C を別の場所から動かすと、base がリモートの先端を含む", async () => {
    const b = await board();
    expect(await b.dg("ticket", "create", "A")).toMatchObject({ ok: true });
    const work = await claimAndPushWork(b, "t1");
    // GitHub が PR を squash でマージした（もう 1 人の clone から main を進めて写す）
    await git(b.f.cloneB, ["fetch", "-q", REMOTE]);
    await git(b.f.cloneB, ["merge", "-q", "--squash", `${REMOTE}/${work.branch}`]);
    await git(b.f.cloneB, ["commit", "-q", "-m", "PR のマージ"]);
    await git(b.f.cloneB, ["push", "-q", REMOTE, "main"]);
    const merged = await revOf(b.f.cloneB);
    // 自分の clone（main を checkout している）には、push していないコミットがある
    await git(b.clone, ["commit", "-q", "--allow-empty", "-m", "手元だけのコミット"]);
    cleanups.push(
      await fakeGh(b.f.root, {
        [work.branch]: JSON.stringify({
          number: 11,
          state: "MERGED",
          isDraft: false,
          headRefOid: work.head,
        }),
      }),
    );
    const notForwarded = (e: Envelope) =>
      e.warnings!.filter((w) => w.includes("was not fast-forwarded"));

    const stopped = await b.dg("sync");
    expect(stopped).toMatchObject({
      ok: true,
      data: { reconciled: [{ id: "t1", to: "done" }], base_updated: null },
    });
    expect(notForwarded(stopped)).toHaveLength(1);

    // -C の先（空白を含むパス）で動くコマンドなので、clone の外から動かす
    const byHand = await shownCommand(notForwarded(stopped)[0]!, "git -C");
    expect(byHand).toContain(b.clone);
    await b.follow(byHand, b.f.root);

    // dg は済んだ照合の後で base をもう一度進めようとはしないので、進めたかった状態になったことを見る：
    // ローカルの main がリモートの先端を含み、手元だけのコミットも残る
    expect(await revOf(b.clone, "main~1")).toBe(merged);
    expect((await git(b.clone, ["log", "-1", "--format=%s", "main"])).stdout.trim()).toBe(
      "手元だけのコミット",
    );
    expect(notForwarded(await b.dg("sync"))).toEqual([]);
  });

  it("マージ（PR を使わない形）：判定の後にリモートの base が進んで push を拒まれたとき、示された git pull と dg merge を順に動かすと、マージし直さずに push して done になる", async () => {
    const b = await board();
    expect(await b.dg("config", "set", "review.mode", "local")).toMatchObject({ ok: true });
    expect(await b.dg("ticket", "create", "A", "--gate", "free")).toMatchObject({ ok: true });
    await claimAndPushWork(b, "t1");
    // もう 1 人が main に積んだコミットを、自分の main の push の直前に 1 度だけ push させる（判定の後に base が進む競争を写す）
    await git(b.f.cloneB, ["commit", "-q", "--allow-empty", "-m", "もう 1 人のコミット"]);
    const rival = await revOf(b.f.cloneB);
    const hook = path.join(b.clone, ".git", "hooks", "pre-push");
    const raced = path.join(b.f.root, "raced");
    await writeFile(
      hook,
      [
        "#!/bin/sh",
        "while read local_ref local_sha remote_ref remote_sha; do",
        `  if [ "$remote_ref" = refs/heads/main ] && [ ! -f ${shellQuote(raced)} ]; then`,
        `    : > ${shellQuote(raced)}`,
        `    env -u GIT_DIR -u GIT_WORK_TREE git -C ${shellQuote(b.f.cloneB)} push -q ${REMOTE} HEAD:main`,
        "  fi",
        "done",
        "exit 0",
        "",
      ].join("\n"),
    );
    await chmod(hook, 0o755);

    const stopped = await b.dg("merge", "t1");
    expect(stopped).toMatchObject({ ok: false, error: { code: "GIT_ERROR" } });
    expect(await tipOf(b.f.remoteDir, "main")).toBe(rival);
    const recorded = (await b.dg("ticket", "show", "t1")).data.merged.commit as string;

    // 文は「main の worktree で」と言う。main を checkout しているのは自分の clone
    const text = errorText(stopped);
    await b.follow(await shownCommand(text, "git pull", { until: " in the worktree of" }), b.clone);
    const again = await b.follow(await shownCommand(text, "dg merge", { until: " again" }));
    expect(again).toMatchObject({
      ok: true,
      data: { commit: recorded, pushed: true, resumed: true },
    });

    // リモートの main は、記録したコミットともう 1 人のコミットの両方を含む
    const remoteMain = (await tipOf(b.f.remoteDir, "main"))!;
    for (const commit of [recorded, rival])
      await git(b.f.remoteDir, ["merge-base", "--is-ancestor", commit, remoteMain]);
    expect(await b.dg("sync")).toMatchObject({
      ok: true,
      data: { reconciled: [{ id: "t1", to: "done" }] },
    });
  });
});

describe("文からコマンドを取り出す補助（shownCommand）", () => {
  it("引用符で囲んだ語（空白・引用符・記号を含む）を、シェルが読むとおりの 1 語にし、区切りの記号と until で終わりを決める", async () => {
    const dir = "/tmp/my work/it's $HOME";
    const text = `Local main was left. By hand: git -C ${shellQuote(dir)} rebase ${shellQuote("team;data/main")} (or merge there). Then run dg merge t1 again, which pushes`;
    expect(await shownCommand(text, "git -C")).toEqual([
      "git",
      "-C",
      dir,
      "rebase",
      "team;data/main",
    ]);
    expect(await shownCommand(text, "dg merge", { until: " again" })).toEqual([
      "dg",
      "merge",
      "t1",
    ]);
    // 文の終わりの「.」と、後ろに空白の続く「:」で終わる。語の中の「.」と「:」は終わりにしない
    expect(await shownCommand("Run git fetch origin main:main. Then retry", "git fetch")).toEqual([
      "git",
      "fetch",
      "origin",
      "main:main",
    ]);
  });

  it("人が埋める所は、渡した値を 1 語として入れる（二重引用符の中の所も）", async () => {
    const text =
      'set it (dg config set git.base_branch <branch>; this checkout is on main), or run git merge --no-ff origin/main -m "<message by the convention>" (dg next has fetched it)';
    expect(await shownCommand(text, "dg config set", { fill: { "<branch>": "rel/1 2" } })).toEqual([
      "dg",
      "config",
      "set",
      "git.base_branch",
      "rel/1 2",
    ]);
    expect(
      await shownCommand(text, "git merge", {
        fill: { "<message by the convention>": "main を取り込む" },
      }),
    ).toEqual(["git", "merge", "--no-ff", "origin/main", "-m", "main を取り込む"]);
  });

  it("取り出せないとき・そのまま打つとシェルが別の意味に読むときは落ちる", async () => {
    const fails = (text: string, start: string, opts = {}) =>
      expect(shownCommand(text, start, opts)).rejects.toThrow();
    // 文にない。語の途中の一致は数えない
    await fails("Run dg sync again", "git push");
    await fails("The branch was forgit pushed", "git push");
    // 同じ始まりの違うコマンドが 2 つある（同じコマンドが 2 度出るのはよい）
    await fails("git push origin main, or git push upstream main", "git push");
    expect(await shownCommand("git push a b, then git push a b", "git push")).toHaveLength(4);
    // 引用符が閉じていない・引用符の外の展開・埋める所と値が合わない・until が続かない
    await fails("git -C '/tmp/my work rebase origin/main", "git -C");
    await fails("git push origin rel/$x, then", "git push");
    await fails("git -C /tmp/my work/repo rebase origin/main", "git -C", { until: " (or" });
    await fails("dg sync --resolve <remote|local> once", "dg sync");
    await fails("dg sync again", "dg sync", { fill: { "<side>": "remote" }, until: " again" });
  });

  it("動かせるのは git と dg だけで、git の失敗は落ちる", async () => {
    const runners = { cwd: process.cwd(), dg: async (args: string[]) => args };
    expect(await runShown(["dg", "sync", "--resolve", "remote"], runners)).toEqual([
      "sync",
      "--resolve",
      "remote",
    ]);
    await expect(runShown(["rm", "-rf", "x"], runners)).rejects.toThrow();
    await expect(runShown(["git", "no-such-command"], runners)).rejects.toThrow();
  });
});
