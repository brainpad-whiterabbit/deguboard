import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman, assignVerify, openForInit } from "../../test/helpers/commands-context.js";
import {
  createFixtureFrom,
  git,
  pushToMainFromB,
  removeRemotes,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { resetGhCache } from "../git/facts.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import {
  mergedVerifyRuns,
  planVerify,
  secondsOf,
  verifyDetail,
  type StoredResult,
  type VerifyRun,
} from "./gate-check.js";
import { gate, mergeableTiming } from "./gate.js";
import type { GateView } from "./gate-judge.js";
import { next, nextOf, stageFactsOf, stageOf, withBaseFact } from "./next.js";
import { merge as mergeCommand } from "./merge.js";
import { ready as readyCommand } from "./ready.js";
import { runFinish, runReviewResult, runStart } from "./run.js";
import { configSet } from "./config.js";
import { init } from "./setup.js";
import { sync } from "./sync.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCheck, ticketCreate, ticketUpdate } from "./ticket.js";
import type { Run } from "../model/run.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 偽の gh。pr view の selector（$3）ごとに返す JSON を変えられる */
async function fakeGh(root: string, cases: () => Record<string, string>) {
  const bin = path.join(root, "fake-bin");
  await mkdir(bin, { recursive: true });
  const write = () =>
    writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'case "$3" in',
        // __TIP__ は今のリモートの追跡 ref の先端に置き換える（PR の先端が push で進むのを写す。t750）
        ...Object.entries(cases()).map(
          ([key, json]) =>
            `  ${key}) echo '${json}' | sed "s|__TIP__|$(git rev-parse -q --verify refs/remotes/origin/t1)|";;`,
        ),
        '  *) echo "no pull requests found for branch $3" >&2; exit 1;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  await write();
  const saved = process.env["PATH"];
  process.env["PATH"] = bin + path.delimiter + (saved ?? "");
  resetGhCache();
  cleanups.push(() => {
    process.env["PATH"] = saved;
    resetGhCache();
  });
  return write;
}

const pr = (
  over: Partial<{ state: string; isDraft: boolean; mergeable: string; headRefOid: string }> = {},
) =>
  JSON.stringify({
    number: 7,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefOid: "__TIP__",
    ...over,
  });

/** 雛形の準備（テストファイルで 1 度だけ走る）：init（software-development）・t1 を t1 で claim して 1 コミット push */
async function prepareRepo(f: Layout): Promise<void> {
  const actor = { kind: "agent" as const, user: "eiki" };
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, {
    title: "A",
    body: "## 受け入れ条件\n\n- [ ] 1 つめ\n- [ ] 2 つめ\n",
    approved_by: "human",
  });
  await runCommand(ticketClaim, ctx, {
    no_worktree: true,
    ticket: "t1",
    branch: "t1",
    no_run: true,
    approved_by: "human",
  });
  await git(f.cloneA, ["checkout", "-qb", "t1"]);
  await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "作業"]);
  await git(f.cloneA, ["push", "-q", "origin", "t1"]);
}

/** prepareRepo を済ませた雛形から写し、PR #7（偽の gh）がある文脈 */
async function prepared() {
  const f = await createFixtureFrom("prepared", prepareRepo);
  cleanups.push(f.cleanup);
  const actor = { kind: "agent" as const, user: "eiki" };
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  let state = { pr: pr() };
  const rewrite = await fakeGh(f.root, () => ({ t1: state.pr, "7": state.pr }));
  const setPr = async (json: string) => {
    state = { pr: json };
    await rewrite();
  };
  return { f, ctx, setPr };
}

/** コミットのコミッタの時刻（git が記録した時刻。秒の単位） */
async function commitTime(cwd: string, rev = "HEAD"): Promise<Date> {
  const out = await git(cwd, ["log", "-1", "--format=%ct", rev]);
  return new Date(Number(out.stdout.trim()) * 1000);
}

/**
 * 見直しの Run を開いて結果を書いて閉じる。at は開始の時刻で、数なら ctx の作業ブランチの先端のコミットの時刻からその分だけ後、
 * Date ならその時刻。Date.now() と git の時計を別々に読むと秒の境目でずれうるので、比べる相手のコミットの時刻から取る（t1122）。
 * Run は開いたときのローカルの先端の SHA（head）を記録するので、review の条件は SHA で比べ、時刻では比べない（reviewedTip）。
 * 時刻は見直しどうしの順（後の見直しほど大きな分を渡す）と、heavy の回数を数える branch_at との前後にだけ使う
 */
async function review(ctx: CommandContext, at: number | Date, heavy: number) {
  const start =
    typeof at === "number"
      ? new Date((await commitTime(ctx.repo.topLevel)).getTime() + at * 60_000)
      : at;
  ctx.now = () => start;
  const run = (
    await runCommand(runStart, ctx, { ticket: "t1", step: "review", agent: "claude-code" })
  ).data as Run;
  await runCommand(runReviewResult, ctx, {
    ticket: "t1",
    heavy,
    light: 0,
    ...(heavy === 0 ? { passed: true } : {}),
  });
  await runCommand(runFinish, ctx, { run: run.id, result: "success" });
}

const judge = async (ctx: CommandContext, stage: "ready" | "merge" = "merge") =>
  (await runCommand(gate, ctx, { scene: stage, target: "t1" })).data as GateView;

const failed = (view: GateView) => view.conditions.filter((c) => !c.ok).map((c) => c.id);

describe("dg gate（品質ゲート。t532）", () => {
  it("最後の push より後の見直しが通り、受け入れ条件がすべて付き、PR が開いて衝突しなければ通る", async () => {
    const { ctx, f } = await prepared();
    await review(ctx, 1, 0);
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    // マージの前は受け入れ条件もすべて要る
    expect(failed(await judge(ctx))).toEqual(["acceptance"]);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    const view = await judge(ctx);
    // gate のないチケットは high として判定し、判定した段を gate に出す。sha は gh が返した PR の先端（t750）
    const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    expect(view).toMatchObject({
      ticket: "t1",
      scene: "merge",
      gate: "high",
      pr: 7,
      sha: tip,
      passed: true,
    });
    expect(view.conditions.map((c) => c.id)).toEqual([
      "pr",
      "acceptance",
      "review",
      "fix_rounds",
      "mergeable",
      "head",
      "base",
      "verify",
    ]);
    // Workflow の verify がその場面に何も割り当てていなければ、何も回さなかったと示して通す
    expect(view.conditions.find((c) => c.id === "verify")).toMatchObject({
      ok: true,
      unassigned: true,
      detail: expect.stringContaining("so nothing was run"),
    });
  });

  it("見直しは開いたときのローカルの先端の SHA を記録し、見直しの前に別の clone で作ったコミットを後で push すると review を満たさない（t763）", async () => {
    const { ctx, f } = await prepared();
    // 別の clone で、見直しより前の時刻のコミットを作っておく（push は見直しの後）
    await git(f.cloneB, ["fetch", "-q", "origin", "t1"]);
    await git(f.cloneB, ["checkout", "-qb", "t1", "FETCH_HEAD"]);
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", "見直しの前に作った"]);
    const reviewed = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    // 見直しの開始は、別の clone のコミットの時刻から 1 分後に固定する（時刻で比べれば通ってしまう並びをテストが作る）
    await review(ctx, new Date((await commitTime(f.cloneB)).getTime() + 60_000), 0);
    const run = [...ctx.store.runs.values()].find((d) => d.data.step === "review")!.data;
    expect(run.head).toBe(reviewed);
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    await git(f.cloneB, ["push", "-q", "origin", "t1"]);
    // コミットの時刻は見直しの開始より前なので、時刻で比べると通ってしまう。SHA で比べるので落ちる
    const view = await judge(ctx, "ready");
    expect(failed(view)).toEqual(["review"]);
    expect(view.conditions.find((c) => c.id === "review")!.detail).toContain(
      "No review of the last push",
    );
  });

  it("見直しの後に base を取り込んだだけのマージコミットを push しても（2 回取り込んでも）、review と dg next の段階は前の見直しを数え、一時の worktree を残さない。その後にコミットを積むと数えない（RN-10）", async () => {
    const { ctx, f } = await prepared();
    await review(ctx, 1, 0);
    // 別の clone が main を進め、作業ブランチに取り込んで push する
    await pushToMainFromB(f, "main.txt", "main\n");
    await git(f.cloneA, ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    await git(f.cloneA, ["merge", "-q", "--no-edit", "origin/main"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    const worktrees = async () => (await git(f.cloneA, ["worktree", "list", "--porcelain"])).stdout;
    const before = await worktrees();
    const view = await judge(ctx, "ready");
    expect(failed(view)).toEqual([]);
    expect(view.conditions.find((c) => c.id === "review")!.detail).toContain(
      "only merged base into it",
    );
    // dg next の段階も同じ事実で前の見直しを数える（PR の番号は記録していないので、段階の事実に足して渡す）
    const ticket = { ...ctx.store.require("ticket", "t1").data, pr: 7 };
    expect(stageOf(await stageFactsOf(ctx, ticket, { fetch: true }))).toMatchObject({
      name: "reviewed",
      review_passed: true,
    });
    expect(await worktrees()).toBe(before);
    // main がまた進んで取り込み直しても（マージコミットの親がまたマージコミット）、連なりを辿って前の見直しを数える（t1162）
    await pushToMainFromB(f, "main2.txt", "main 2\n");
    await git(f.cloneA, ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    await git(f.cloneA, ["merge", "-q", "--no-edit", "origin/main"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    const beforeAgain = await worktrees();
    const again = await judge(ctx, "ready");
    expect(failed(again)).toEqual([]);
    expect(again.conditions.find((c) => c.id === "review")!.detail).toContain(
      "only merged base into it",
    );
    expect(stageOf(await stageFactsOf(ctx, ticket, { fetch: true }))).toMatchObject({
      name: "reviewed",
      review_passed: true,
    });
    expect(await worktrees()).toBe(beforeAgain);
    // 取り込みの後にコミットを積むと、先端はマージコミットでないので見直し直す
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "取り込みの後"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    expect(failed(await judge(ctx, "ready"))).toEqual(["review"]);
    expect(stageOf(await stageFactsOf(ctx, ticket, { fetch: true })).name).toBe("fixed");
  });

  it("gh が返した PR の事実（draft・衝突）を判定に渡し、gh の出力を読めなければ PR を読めないとして pr と mergeable を満たさない", async () => {
    const { ctx, setPr } = await prepared();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    await setPr(pr({ isDraft: true, mergeable: "CONFLICTING" }));
    expect(failed(await judge(ctx))).toEqual(["pr", "mergeable"]);
    await setPr("");
    // 空の JSON は読めない PR として扱い、通さない。番号はチケットに記録がないので null、先端も null
    const unreadable = await judge(ctx);
    expect(failed(unreadable)).toEqual(["pr", "mergeable"]);
    expect(unreadable).toMatchObject({ pr: null, sha: null });
    expect(unreadable.conditions[0]!.detail).toContain("Cannot check the PR");
  });

  it("gh が mergeable を UNKNOWN のまま返すと、待って読み直し、上限まで待ったら待った時間を添えて満たさない", async () => {
    const { ctx, setPr } = await prepared();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    const saved = mergeableTiming.delaysMs;
    mergeableTiming.delaysMs = [5, 5];
    cleanups.push(() => {
      mergeableTiming.delaysMs = saved;
    });
    await setPr(pr({ mergeable: "UNKNOWN" }));
    const view = await judge(ctx);
    expect(failed(view)).toEqual(["mergeable"]);
    expect(view.conditions.find((c) => c.id === "mergeable")!.detail).toContain(
      "still UNKNOWN after waiting 0.01 s",
    );
  });

  it("low と free は、リモートの追跡 ref がなく fetch もできなくても通る。high は push の時刻を読めず review で落ちる（t663）", async () => {
    const { f, ctx } = await prepared();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // 追跡 ref を消し、fetch が失敗するリモートに向け直す（判定は PR の事実と記録だけで足りることを見る）
    await git(f.cloneA, ["update-ref", "-d", "refs/remotes/origin/t1"]);
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "no-such-remote.git")]);
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "low" });
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    expect(failed(await judge(ctx))).toEqual([]);
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "free" });
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    expect(failed(await judge(ctx))).toEqual([]);
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "high" });
    expect(failed(await judge(ctx, "ready"))).toEqual(["review"]);
  });
});

describe("PR を使わない形（review.mode: local。t1238）", () => {
  /**
   * 呼ばれるたびに引数を 1 行記録して失敗する偽の gh（--version も記録する）を PATH の先頭に置き、呼ばれた回数を読む関数を返す。
   * gh がないマシンでも「呼んでいない」を確かめられるように、ないことではなく記録が増えないことで見る
   */
  async function countingGh(root: string): Promise<() => Promise<number>> {
    const bin = path.join(root, "counting-bin");
    const log = path.join(root, "gh-calls");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`, {
      mode: 0o755,
    });
    const saved = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    resetGhCache();
    cleanups.push(() => {
      process.env["PATH"] = saved;
      resetGhCache();
    });
    return async () =>
      (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  }

  /** review.mode を local にして開き直した文脈（ready と merge の検証は true。回せば通る） */
  async function asLocal(cwd: string, from: CommandContext): Promise<CommandContext> {
    await runCommand(configSet, asHuman(from), { key: "verify.fast", value: "true" });
    await assignVerify(from, { ready: "fast", merge: "fast" });
    await runCommand(configSet, asHuman(from), { key: "review.mode", value: "local" });
    return openContext({ cwd, actor: from.actor });
  }

  it("既定（pr）の dg gate は gh を呼び、local にすると dg gate・照合（dg sync）・dg next は gh を呼ばず、gate は PR の代わりに作業ブランチの先端で base と verify を判定する", async () => {
    const { f, ctx: prCtx } = await prepared();
    const calls = await countingGh(f.root);
    // 既定は pr：gh を呼ぶ（この偽の gh は失敗するので、PR を読めないとして pr で落ちる）
    expect(prCtx.repo.reviewMode).toBe("pr");
    expect(failed(await judge(prCtx, "ready"))).toContain("pr");
    expect(await calls()).toBeGreaterThan(0);

    const ctx = await asLocal(f.cloneA, prCtx);
    expect(ctx.repo.reviewMode).toBe("local");
    const before = await calls();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    const view = await judge(ctx);
    // pr と head は出ず、mergeable は手元のマージで判定する（t1242）。sha は作業ブランチの最新のコミット
    expect(view).toMatchObject({ pr: null, sha: tip, passed: true });
    expect(view.conditions.map((c) => c.id)).toEqual([
      "acceptance",
      "review",
      "fix_rounds",
      "mergeable",
      "base",
      "verify",
    ]);
    expect(view.conditions.find((c) => c.id === "mergeable")!.detail).toContain(
      `The latest commit of the work branch (${tip.slice(0, 8)}) merges into the current tip of base`,
    );
    expect(view.conditions.find((c) => c.id === "base")!.detail).toContain(
      `The latest commit of the work branch (${tip.slice(0, 8)}) contains the current tip of base`,
    );
    expect(view.conditions.find((c) => c.id === "verify")!.detail).toContain(
      `The verification of the merge scene passed on commit ${tip.slice(0, 8)}: fast (true) passed in `,
    );
    // base が進めば、PR がなくても base で落ちる
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", "main を進める"]);
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:main"]);
    expect(failed(await judge(ctx))).toEqual(["base", "verify"]);
    // 照合と dg next も gh を呼ばない（照合は Git の事実だけで動き、PR の番号を記録しない）
    await runCommand(sync, ctx, {});
    await runCommand(next, ctx, { ticket: "t1" });
    expect(ctx.store.require("ticket", "t1").data.pr).toBeUndefined();
    // dg ready・dg merge も gh を呼ばずに、この形の動きをする（t1670）：ready はチケットを review に進め（ready の場面は base を
    // 判定しない）、merge は同じゲート（base を満たさない）で止まる（base は承認でも越えない）
    expect(
      (await runCommand(readyCommand, ctx, { ticket: "t1" })).data as { status: string },
    ).toMatchObject({ status: "review" });
    await expect(
      runCommand(mergeCommand, ctx, { ticket: "t1", approved_by: "human" }),
    ).rejects.toMatchObject({ code: "GATE_FAILED" });
    expect(await calls()).toBe(before);
  });

  it("コードのリモートがないリポジトリでは、作業ブランチのローカルの先端を最新のコミットとして読み、ローカルの base と比べる", async () => {
    const f = await createFixtureFrom("local-mode-no-remote", async (layout) => {
      await prepareRepo(layout);
      await removeRemotes(layout.cloneA);
    });
    cleanups.push(f.cleanup);
    const actor = { kind: "agent" as const, user: "eiki" };
    const calls = await countingGh(f.root);
    const first = await openContext({ cwd: f.cloneA, actor });
    // 見直しを判定しない low で、base と verify だけを見る（見直しの新しさは次のテスト）
    await runCommand(ticketUpdate, asHuman(first), { ticket: "t1", gate: "low" });
    const ctx = await asLocal(f.cloneA, first);
    expect(ctx.repo.codeRemote).toBeNull();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    const tip = (await git(f.cloneA, ["rev-parse", "refs/heads/t1"])).stdout.trim();
    const view = await judge(ctx);
    expect(view).toMatchObject({ pr: null, sha: tip, passed: true });
    expect(view.conditions.map((c) => c.id)).toEqual(["acceptance", "mergeable", "base", "verify"]);
    // ローカルの base が進めば base で落ちる
    await git(f.cloneA, ["checkout", "-q", "main"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "main を進める"]);
    await git(f.cloneA, ["checkout", "-q", "t1"]);
    expect(failed(await judge(ctx))).toEqual(["base", "verify"]);
    expect(await calls()).toBe(0);
  });

  it("コードのリモートがないリポジトリでは、dg gate の review と dg next の段階が、見直した SHA を作業ブランチのローカルの先端と比べる（t1239）", async () => {
    const f = await createFixtureFrom("local-mode-no-remote", async (layout) => {
      await prepareRepo(layout);
      await removeRemotes(layout.cloneA);
    });
    cleanups.push(f.cleanup);
    const actor = { kind: "agent" as const, user: "eiki" };
    const ctx = await asLocal(f.cloneA, await openContext({ cwd: f.cloneA, actor }));
    expect(ctx.repo.codeRemote).toBeNull();
    // local の形の next は、実装の Run が success で閉じたら見直しに渡したとして claimed の先へ進む（t1240）
    const implement = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "claude-code" })
    ).data as Run;
    await runCommand(runFinish, ctx, { run: implement.id, result: "success" });
    await review(ctx, 1, 0);
    const reviewed = (await git(f.cloneA, ["rev-parse", "refs/heads/t1"])).stdout.trim();
    const run = [...ctx.store.runs.values()].find((d) => d.data.step === "review")!.data;
    expect(run.head).toBe(reviewed);
    const view = await judge(ctx, "ready");
    expect(view.passed).toBe(true);
    expect(view.conditions.find((c) => c.id === "review")!.detail).toBe(
      `Review ${run.id} of the latest commit passed`,
    );
    // dg next の段階も同じ先端と比べる
    const ticket = ctx.store.require("ticket", "t1").data;
    const facts = await stageFactsOf(ctx, ticket);
    expect(facts.local).toBe(true);
    expect(facts.pushedSha).toBe(reviewed);
    expect(stageOf(facts)).toMatchObject({ name: "reviewed", review_passed: true });
    // 見直しの後のコミットはローカルの先端を進めるので、push がなくても review を満たさない
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "見直しの後"]);
    const stale = await judge(ctx, "ready");
    // 検証はほかの条件を満たさないので回さない（not_run で満たさない）
    expect(failed(stale)).toEqual(["review", "verify"]);
    expect(stale.conditions.find((c) => c.id === "review")!.detail).toContain(
      "No review of the latest commit (local tip",
    );
    expect(stageOf(await stageFactsOf(ctx, ticket)).name).toBe("fixed");
  });
});

describe("場面の検証（config と Workflow の verify。t1668）", () => {
  /**
   * リポジトリの外に検証の台本を置く。台本は回るたびに回数のファイルに自分の名前を 1 行足し、exit-code のファイルの値で終わる
   * （出力の末尾が detail に出ることを見るため、最後に「最後の行」を出す）
   */
  async function scriptOf(root: string, name: string): Promise<string> {
    const script = path.join(root, `${name}.sh`);
    await writeFile(
      script,
      `#!/bin/sh\necho ${name} >> '${path.join(root, "check-count")}'\necho 前の行\necho 最後の行\nexit $(cat '${path.join(root, "exit-code")}')\n`,
      { mode: 0o755 },
    );
    return script;
  }

  /**
   * config の verify に related と fast（どちらも上の台本）を置き、Workflow の verify を assign にした文脈。
   * 既定の assign は ready と merge に fast（ほかの条件と合わせて判定する場面）
   */
  async function withVerify(assign: Record<string, string | string[]> = DEFAULT_ASSIGN) {
    const base = await prepared();
    await writeFile(path.join(base.f.root, "exit-code"), "0");
    for (const name of ["related", "fast"])
      await runCommand(configSet, asHuman(base.ctx), {
        key: `verify.${name}`,
        value: `sh, ${await scriptOf(base.f.root, name)}`,
      });
    await assignVerify(base.ctx, assign);
    const ctx = await openContext({ cwd: base.f.cloneA, actor: base.ctx.actor });
    const lines = async () =>
      (await readFile(path.join(base.f.root, "check-count"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean);
    const setCode = (n: number) => writeFile(path.join(base.f.root, "exit-code"), String(n));
    return { ...base, ctx, lines, setCode };
  }
  const DEFAULT_ASSIGN = { ready: "fast", merge: "fast" };
  const verify = (view: GateView) => view.conditions.find((c) => c.id === "verify")!;
  const at = async (ctx: CommandContext, scene: "push" | "review") =>
    (await runCommand(gate, ctx, { scene, target: "t1" })).data as GateView;

  it("4 つの場面は、Workflow がその場面に割り当てた名前のコマンドだけを回し、同じコミットの同じコマンドは場面が違っても回し直さない", async () => {
    const { ctx, f, lines } = await withVerify({
      push: "related",
      review: "related",
      ready: ["related", "fast"],
      merge: "fast",
    });
    const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    // push：related だけを回す。条件は verify だけで、検証したコミットを sha に出す
    const pushed = await at(ctx, "push");
    expect(pushed).toMatchObject({ scene: "push", sha: tip, passed: true });
    expect(pushed.conditions.map((c) => c.id)).toEqual(["verify"]);
    expect(verify(pushed).detail).toMatch(
      /^The verification of the push scene passed on commit [0-9a-f]{8}: related \(sh .*related\.sh\) passed in \d+ s$/,
    );
    expect(await lines()).toEqual(["related"]);
    // review：同じコミットと同じコマンドなので、push の場面の結果を使う。見直しがまだなくても通る（検証だけを判定する）
    const reviewed = await at(ctx, "review");
    expect(reviewed).toMatchObject({ scene: "review", sha: tip, passed: true });
    expect(reviewed.conditions.map((c) => c.id)).toEqual(["verify"]);
    expect(verify(reviewed).detail).toContain(
      "related (sh " +
        path.join(f.root, "related.sh") +
        ") passed (reused the result remembered for this commit and command, run at the push scene)",
    );
    expect(await lines()).toEqual(["related"]);
    // ready：2 つを書いた順に見る。related は覚えた結果を使い、fast だけを回す
    await review(ctx, 1, 0);
    const ready = await judge(ctx, "ready");
    expect(ready.passed).toBe(true);
    expect(verify(ready).detail).toMatch(
      /^The verification of the ready scene passed on commit [0-9a-f]{8}: related \(.*\) passed \(reused .*run at the push scene\); fast \(sh .*fast\.sh\) passed in \d+ s$/,
    );
    expect(await lines()).toEqual(["related", "fast"]);
    // merge：fast は ready の場面の結果を使う
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    const merged = await judge(ctx);
    expect(merged.passed).toBe(true);
    expect(verify(merged).detail).toContain("run at the ready scene");
    expect(await lines()).toEqual(["related", "fast"]);
    // コミットが変われば、tree が同じでも回し直す
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "直し"]);
    expect((await at(ctx, "push")).passed).toBe(true);
    expect(await lines()).toEqual(["related", "fast", "related"]);
  });

  it("割り当てのない場面は、何も回さなかったと示して通る（config の verify に名前があっても、Workflow が指さなければ回らない）", async () => {
    const { ctx, lines } = await withVerify({ ready: "fast" });
    for (const scene of ["push", "review"] as const) {
      const view = await at(ctx, scene);
      expect(view.passed).toBe(true);
      expect(verify(view)).toEqual({
        id: "verify",
        ok: true,
        detail: `No verification is assigned to the ${scene} scene (the Workflow's verify.${scene} is not written), so nothing was run`,
        unassigned: true,
      });
    }
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // ready は fast を回し、merge は割り当てがないので ready の結果も引かずに「何も回さなかった」と示す
    expect(verify(await judge(ctx, "ready")).unassigned).toBeUndefined();
    const merged = await judge(ctx);
    expect(merged.passed).toBe(true);
    expect(verify(merged)).toMatchObject({ ok: true, unassigned: true });
    expect(verify(merged).detail).toContain("so nothing was run");
    expect(await lines()).toEqual(["fast"]);
  });

  it("Workflow が config にない名前を指す場面は、場所を示して通さず、ある名前のコマンドも回さない。ほかの場面は回る", async () => {
    const { ctx: first, f, lines } = await withVerify({ push: "related" });
    // dg workflow set と dg config unset はこの形を拒むので、ファイルを直接書いた状態（手で書いた・別の clone から来た）を作る
    await writeFile(
      path.join(first.repo.dataDir, "workflow.yaml"),
      "verify:\n  push: related\n  review: [related, no-such]\n",
    );
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    // 指摘は場所（workflow.yaml の鍵）と直し方を言う
    expect(ctx.store.issues.filter((i) => i.code === "workflow_verify_name_unknown")).toMatchObject(
      [
        {
          severity: "error",
          path: "workflow.yaml",
          message: expect.stringContaining(
            "verify.review: no-such is not a name under verify in config.yaml (the names there are related, fast)",
          ),
        },
      ],
    );
    const view = await at(ctx, "review");
    expect(view.passed).toBe(false);
    expect(verify(view)).toMatchObject({ ok: false });
    expect(verify(view).unassigned).toBeUndefined();
    expect(verify(view).detail).toContain("verify.review: no-such is not a name under verify");
    expect(verify(view).detail).toContain("so nothing was run");
    expect(await lines()).toEqual([]);
    // 名前がそろっている場面は回る
    expect((await at(ctx, "push")).passed).toBe(true);
    expect(await lines()).toEqual(["related"]);
  });

  it.each([
    ["config.yaml", "verify: [\n", "config.yaml cannot be read"],
    ["config.yaml", "verify:\n  fast: not-a-list\n", "config.yaml cannot be read"],
    ["workflow.yaml", "verify: [\n", "workflow.yaml cannot be read"],
    ["workflow.yaml", "verify:\n  deploy: fast\n", "workflow.yaml cannot be read"],
  ])(
    "%s を読めない（%j）ときは、割り当てのない場面も含めて、どの場面も検証なしで通さない",
    async (file, text, message) => {
      const { ctx: first, f, lines } = await withVerify({ ready: "fast", merge: "fast" });
      await review(first, 1, 0);
      await runCommand(ticketCheck, first, { ticket: "t1", items: [1, 2] });
      await writeFile(path.join(first.repo.dataDir, file), text);
      const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
      // push は割り当てのない場面。読めないファイルを「割り当てなし」と取り違えて通さない
      for (const scene of ["push", "review"] as const) {
        const view = await at(ctx, scene);
        expect(view.passed).toBe(false);
        expect(verify(view).detail).toContain(message);
        expect(verify(view).unassigned).toBeUndefined();
      }
      for (const stage of ["ready", "merge"] as const) {
        const view = await judge(ctx, stage);
        expect(failed(view)).toEqual(["verify"]);
        expect(verify(view).detail).toContain(message);
      }
      // dg ready も同じ判定で止まる
      await expect(runCommand(readyCommand, ctx, { ticket: "t1" })).rejects.toMatchObject({
        code: "GATE_FAILED",
      });
      expect(await lines()).toEqual([]);
    },
  );

  it("merge は base の今の先端を含まない先端を base で落として検証を回さず、取り込んだ先端で ready が回した検証を、base が進むまで回し直さずに使う（t1152）", async () => {
    const { ctx, f, lines } = await withVerify();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // 別の clone が main を進める（この clone は fetch していない。base の今の先端は gate が取り込んで読む）
    const advanceMain = (file: string) => pushToMainFromB(f, file, "main\n");
    const base = (view: GateView) => view.conditions.find((c) => c.id === "base")!;
    await advanceMain("main-1.txt");
    const stale = await judge(ctx);
    expect(failed(stale)).toEqual(["base", "verify"]);
    expect(base(stale).detail).toContain("Merge base into the work branch, push, and judge again");
    expect(verify(stale)).toMatchObject({
      not_run: true,
      detail:
        "The other conditions are not met, so the verification of the merge scene was not run",
    });
    expect(await lines()).toEqual([]);
    // dg next は同じ事実（baseContainment）を ready の番で読み、ready の前に取り込む手を返す（t1155。
    // PR の番号は記録していないので、段階の事実に足して渡す）
    const ticket = { ...ctx.store.require("ticket", "t1").data, pr: 7 };
    const step = async () =>
      nextOf(ctx, await withBaseFact(ctx, await stageFactsOf(ctx, ticket, { fetch: true })));
    const behind = await step();
    expect(behind.kind).toBe("merge_base");
    expect(behind.commands[0]).toContain("git merge --no-ff origin/main");
    // main を取り込んで push し直す。取り込んだだけのマージコミットなので、前の見直しは数えたまま。
    // ready は base を判定しない（取り込みは ready の前に済ませるが、判定はマージの前だけ）
    await git(f.cloneA, ["merge", "-q", "--no-edit", "origin/main"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    expect((await step()).kind).toBe("ready");
    const ready = await judge(ctx, "ready");
    expect(ready.passed).toBe(true);
    expect(ready.conditions.map((c) => c.id)).not.toContain("base");
    expect(await lines()).toEqual(["fast"]);
    // 同じ先端の merge は、ready が回した検証の結果を使う
    const merged = await judge(ctx);
    expect(merged.passed).toBe(true);
    expect(base(merged).detail).toContain("contains the current tip of base");
    expect(verify(merged).detail).toContain("reused the result remembered for this commit");
    expect(await lines()).toEqual(["fast"]);
    // main がまた進めば、取り込み直すまで通らない
    await advanceMain("main-2.txt");
    expect(failed(await judge(ctx))).toEqual(["base", "verify"]);
    expect(await lines()).toEqual(["fast"]);
  });

  it("検証を回している間に base が進めば、検証が通っても base で落とす（検証の前に読んだ事実で通さない。t1152）", async () => {
    const { ctx, f, lines } = await withVerify();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // 検証のコマンドが、回っている間に別の clone から main を進める（並行のチケットのマージを写す）
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    const advance = path.join(f.root, "advance-main.sh");
    await writeFile(
      advance,
      [
        "#!/bin/sh",
        "set -e",
        // 検証は作業ブランチの worktree で回るので、git の環境変数を引き継がずに別の clone を操作する
        `cd '${f.cloneB}'`,
        "echo main > during-check.txt",
        "git add -- during-check.txt",
        "git commit -q -m 'main を進める'",
        "git push -q origin HEAD:main",
        `echo fast >> '${path.join(f.root, "check-count")}'`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await runCommand(configSet, asHuman(ctx), { key: "verify.fast", value: `sh, ${advance}` });
    const moving = await openContext({ cwd: f.cloneA, actor: ctx.actor });
    const view = await judge(moving);
    expect(await lines()).toEqual(["fast"]);
    expect(verify(view).ok).toBe(true);
    expect(failed(view)).toEqual(["base"]);
    expect(view.conditions.find((c) => c.id === "base")!.detail).toContain(
      "base moved while the verification ran",
    );
    // 検証の結果はそのコミットの結果として覚えているので、判定し直しても回さず、base は検証の前に落ちる
    expect(failed(await judge(moving))).toEqual(["base", "verify"]);
    expect(await lines()).toEqual(["fast"]);
  });

  it("通らなければ終了コードと出力の末尾を detail に出して結果を覚えず、後の検証は回さない。ほかの条件を満たさなければ回さない", async () => {
    const { f, ctx, lines, setCode } = await withVerify({ ready: ["related", "fast"] });
    // 見直しがない（review を満たさない）うちは回さない
    expect(verify(await judge(ctx, "ready"))).toMatchObject({
      ok: false,
      detail: expect.stringContaining("was not run"),
      not_run: true,
    });
    expect(await lines()).toEqual([]);
    await setCode(3);
    // 新しいコミットを push して見直す（前のコミットの結果は使わない）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "直し"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    await review(ctx, 2, 0);
    const view = await judge(ctx, "ready");
    expect(failed(view)).toEqual(["verify"]);
    expect(verify(view).not_run).toBeUndefined();
    // 書いた順の最初（related）が落ちたところで止め、fast は回さない
    expect(verify(view).detail).toMatch(
      /^The verification of the ready scene did not pass on commit [0-9a-f]{8}: related \(.*\) failed \(exit 3\); fast \(.*\) was not run\. End of output:\n/,
    );
    expect(verify(view).detail).toContain("前の行\n最後の行");
    expect(await lines()).toEqual(["related"]);
    // 通らなかった結果は覚えないので、同じコミットでも回し直す（確率で落ちる検証をコミットを足さずにやり直せる）
    await setCode(0);
    expect(verify(await judge(ctx, "ready")).ok).toBe(true);
    expect(await lines()).toEqual(["related", "related", "fast"]);
  });

  it("通った後に config の verify のコマンドを変えると、名前が同じでも同じコミットで回し直す（覚えた結果はコマンドごと）", async () => {
    const { f, ctx: first, lines } = await withVerify();
    await review(first, 1, 0);
    expect(verify(await judge(first, "ready")).ok).toBe(true);
    expect(await lines()).toEqual(["fast"]);
    // fast のコマンドを別の台本に変える。同じコミットでも、覚えた結果は使わずに回す
    const other = await scriptOf(f.root, "other");
    await runCommand(configSet, asHuman(first), { key: "verify.fast", value: `sh, ${other}` });
    const changed = await openContext({ cwd: f.cloneA, actor: first.actor });
    const view = await judge(changed, "ready");
    expect(verify(view)).toMatchObject({ ok: true, detail: expect.stringContaining("other.sh") });
    expect(await lines()).toEqual(["fast", "other"]);
    // 変えたあとの同じコマンドの結果は覚えるので、もう一度は回さない
    await judge(changed, "ready");
    expect(await lines()).toEqual(["fast", "other"]);
  });

  it("存在しないコマンドを指すと回せないで ok が false になり、結果を覚えず、見つかるようになれば回して通る", async () => {
    const { f, ctx: first } = await withVerify();
    const name = "dg-t615-no-such-check";
    await runCommand(configSet, asHuman(first), { key: "verify.fast", value: name });
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    await review(ctx, 1, 0);
    const view = await judge(ctx, "ready");
    expect(view.passed).toBe(false);
    expect(verify(view)).toMatchObject({
      ok: false,
      detail: expect.stringContaining(`fast (${name}) could not be run (`),
    });
    // 回せなかった結果は覚えない（記録のファイルがない）
    const stored = await readFile(path.join(ctx.repo.localDir, "checks", "t1.json"), "utf8").catch(
      () => undefined,
    );
    expect(stored).toBeUndefined();
    // コマンドが見つかるようになれば、同じコミットでも回して通る
    const bin = path.join(f.root, "check-bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, name), "#!/bin/sh\necho 通った\nexit 0\n", { mode: 0o755 });
    const saved = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    cleanups.push(() => {
      process.env["PATH"] = saved;
    });
    expect(verify(await judge(ctx, "ready")).ok).toBe(true);
  });

  it("review・ready は、worktree が最新のコミットでない・未コミットの変更があるなら回さずに満たさない", async () => {
    const { f, ctx, lines } = await withVerify({ review: "related", ready: "fast" });
    await review(ctx, 1, 0);
    // push していないコミットがある（worktree の HEAD がリモートの先端と違う）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "まだ push していない"]);
    expect(verify(await judge(ctx, "ready")).detail).toContain("is not the latest commit");
    expect(verify(await at(ctx, "review")).detail).toContain("is not the latest commit");
    await git(f.cloneA, ["reset", "-q", "--hard", "HEAD~1"]);
    await writeFile(path.join(f.cloneA, "dirty.txt"), "x");
    expect(verify(await judge(ctx, "ready")).detail).toContain("has uncommitted changes");
    expect(verify(await at(ctx, "review")).detail).toContain("has uncommitted changes");
    expect(await lines()).toEqual([]);
  });

  it("push は push の前の worktree の HEAD を検証して覚え、未コミットの変更があれば回さずに拒む。push した後の同じコマンドの場面は回し直さない（t741）", async () => {
    const { f, ctx, lines } = await withVerify({ push: "fast", ready: "fast" });
    // push していないコミット（push の場面は push の前のコミットも検証する）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "まだ push していない"]);
    const head = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    const view = await at(ctx, "push");
    expect(view).toMatchObject({ passed: true, sha: head });
    expect(await lines()).toEqual(["fast"]);
    // 同じコミットで呼び直すと、覚えた結果を返して回さない
    expect(verify(await at(ctx, "push")).detail).toContain("reused the result remembered");
    expect(await lines()).toEqual(["fast"]);
    // push した後の ready は、同じコミットと同じコマンドの覚えた結果を使う
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    await review(ctx, 1, 0);
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    expect(await lines()).toEqual(["fast"]);
    // 未コミットの変更があれば、覚えた結果があっても回さずに拒む
    await writeFile(path.join(f.cloneA, "dirty.txt"), "x");
    const dirty = await at(ctx, "push");
    expect(dirty.passed).toBe(false);
    expect(verify(dirty).detail).toContain("has uncommitted changes");
    expect(await lines()).toEqual(["fast"]);
  });

  it("覚えた結果は、回した場面・名前・コマンド・コミットを持ち、直近の件数だけを残す。読めない記録は結果なしとして回し直す", async () => {
    const { f, ctx, lines } = await withVerify({ push: "related" });
    const file = path.join(ctx.repo.localDir, "checks", "t1.json");
    // 前の版の形（1 チケット 1 件のオブジェクト）は結果なしとして扱い、回して新しい形で書き直す
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ sha: "0".repeat(40), command: ["true"], code: 0 }));
    const shas: string[] = [];
    for (let i = 0; i < 14; i++) {
      await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", `作業 ${i}`]);
      expect((await at(ctx, "push")).passed).toBe(true);
      shas.push((await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim());
    }
    const record = JSON.parse(await readFile(file, "utf8")) as { results: StoredResult[] };
    expect(record.results.map((r) => r.sha)).toEqual(shas.slice(-12));
    expect(record.results.at(-1)).toMatchObject({
      sha: shas.at(-1),
      scene: "push",
      name: "related",
      command: ["sh", path.join(f.root, "related.sh")],
      code: 0,
    });
    expect(await lines()).toHaveLength(14);
  });

  it("dg ready は回して通った検証を、場面・名前・コマンド・コミットと合わせてチケットの verify_runs に記録し、dg gate は記録しない", async () => {
    const { f, ctx, lines } = await withVerify({ push: "related", ready: ["related", "fast"] });
    const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    // dg gate push が回した related は、チケットには書かない（dg gate は読むだけ）
    expect((await at(ctx, "push")).passed).toBe(true);
    expect(ctx.store.require("ticket", "t1").data.verify_runs).toBeUndefined();
    await review(ctx, 1, 0);
    // 偽の gh は pr ready を知らないので gh で止まるが、ゲートは通り、回した fast だけを記録する（related は覚えた結果を使った）
    await runCommand(readyCommand, ctx, { ticket: "t1" }).catch(() => undefined);
    expect(await lines()).toEqual(["related", "fast"]);
    const after = await openContext({ cwd: f.cloneA, actor: ctx.actor });
    expect(after.store.require("ticket", "t1").data.verify_runs).toEqual([
      {
        scene: "ready",
        name: "fast",
        command: ["sh", path.join(f.root, "fast.sh")],
        commit: tip,
        seconds: expect.any(Number),
        at: expect.any(String),
      },
    ]);
  });
});

describe("覚えた結果の使い方（planVerify。t1668）", () => {
  const sha = "a".repeat(40);
  const result = (over: Partial<StoredResult> = {}): StoredResult => ({
    sha,
    command: ["mise", "run", "verify:fast"],
    code: 0,
    tail: "",
    at: "2027-01-02T00:00:00.000Z",
    ...over,
  });
  const fast = { name: "fast", command: ["mise", "run", "verify:fast"] };
  const found = (results: StoredResult[], checks = [fast]) =>
    planVerify(checks, { own: results, byTree: [] }, { sha }).map((p) => p.found !== undefined);

  it("同じコミットで同じコマンドが通った結果だけを使う（場面と名前は問わない。前の版が書いた場面のない結果も使う）", () => {
    expect(found([])).toEqual([false]);
    expect(found([result({ scene: "push", name: "other-name" })])).toEqual([true]);
    expect(found([result()])).toEqual([true]);
  });

  it("コミットが違う・コマンドが違う（引数の数と順を含む）・通っていない結果は使わない", () => {
    expect(found([result({ sha: "b".repeat(40) })])).toEqual([false]);
    expect(found([result({ command: ["mise", "run", "verify:related"], name: "fast" })])).toEqual([
      false,
    ]);
    expect(found([result({ command: ["mise", "run"] })])).toEqual([false]);
    expect(found([result({ command: ["run", "mise", "verify:fast"] })])).toEqual([false]);
    expect(found([result({ code: 1 })])).toEqual([false]);
  });

  it("場面の検証ごとに分けて決める（1 つは覚えた結果を使い、もう 1 つは回す）", () => {
    const related = { name: "related", command: ["mise", "run", "verify:related"] };
    expect(found([result()], [related, fast])).toEqual([false, true]);
  });
});

describe("検証の結果の文と記録（verifyDetail・mergedVerifyRuns・secondsOf。t1668）", () => {
  const sha = "0123456789abcdef".repeat(2) + "01234567";
  const related = { name: "related", command: ["mise", "run", "verify:related"] };
  const fast = { name: "fast", command: ["mise", "run", "verify:fast"] };

  it("どの場面で、どのコミットを、どの名前とコマンドで検証し、回したか覚えた結果を使ったかを言う", () => {
    expect(
      verifyDetail("ready", sha, [
        { check: related, status: "reused", from: { scene: "push" } },
        { check: fast, status: "passed", seconds: 42 },
      ]),
    ).toEqual({
      ok: true,
      detail:
        "The verification of the ready scene passed on commit 01234567: related (mise run verify:related) passed (reused the result remembered for this commit and command, run at the push scene); fast (mise run verify:fast) passed in 42 s",
    });
    // 前の版が書いた結果は場面を持たないので、場面を言わない
    expect(verifyDetail("merge", sha, [{ check: fast, status: "reused", from: {} }]).detail).toBe(
      "The verification of the merge scene passed on commit 01234567: fast (mise run verify:fast) passed (reused the result remembered for this commit and command)",
    );
  });

  it("1 つでも通らない・回せない・回していないものがあれば通さず、落ちた検証の出力の末尾を添える", () => {
    const failedOne = verifyDetail("review", sha, [
      { check: related, status: "failed", code: 2, tail: "最後の行" },
      { check: fast, status: "not_run" },
    ]);
    expect(failedOne).toEqual({
      ok: false,
      detail:
        "The verification of the review scene did not pass on commit 01234567: related (mise run verify:related) failed (exit 2); fast (mise run verify:fast) was not run. End of output:\n最後の行",
    });
    const errored = verifyDetail("push", sha, [
      { check: related, status: "error", reason: "spawn ENOENT" },
    ]);
    expect(errored.ok).toBe(false);
    expect(errored.detail).toContain("could not be run (spawn ENOENT)");
  });

  it("verify_runs は名前ごとに最後の 1 回を持ち、ほかの名前の記録は残す。回していなければ前の記録を変えない", () => {
    const run = (name: string, scene: string, commit: string): VerifyRun => ({
      scene,
      name,
      command: ["mise", "run", `verify:${name}`],
      commit,
      seconds: 1,
      at: "2027-01-02T00:00:00.000Z",
    });
    const readyFast = run("fast", "ready", "a".repeat(40));
    const readyRelated = run("related", "ready", "a".repeat(40));
    expect(mergedVerifyRuns(undefined, [readyFast])).toEqual([readyFast]);
    const mergeFast = run("fast", "merge", "b".repeat(40));
    expect(mergedVerifyRuns([readyRelated, readyFast], [mergeFast])).toEqual([
      readyRelated,
      mergeFast,
    ]);
    expect(mergedVerifyRuns([readyFast], [])).toEqual([readyFast]);
  });

  it("秒数は 1 秒の単位に丸め、時計が戻っても負にしない", () => {
    expect(secondsOf(0, 1499)).toBe(1);
    expect(secondsOf(0, 1500)).toBe(2);
    expect(secondsOf(1000, 0)).toBe(0);
  });
});
