import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman, openForInit, writeWorkflowYaml } from "../../test/helpers/commands-context.js";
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
  chooseCheck,
  chooseCheckSince,
  fullCheckToRecord,
  matchesAnyGlob,
  planCheck,
  type ChangesSince,
  type FullCheck,
} from "./gate-check.js";
import { gate, mergeableTiming } from "./gate.js";
import type { GateView } from "./gate-judge.js";
import { next, nextOf, stageFactsOf, stageOf, withBaseFact } from "./next.js";
import { prMerge, prReady } from "./pr.js";
import { runFinish, runReviewResult, runStart } from "./run.js";
import { configSet } from "./config.js";
import { init } from "./setup.js";
import { sync } from "./sync.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCheck, ticketCreate, ticketUpdate } from "./ticket.js";
import { workflowValidate } from "./workflow.js";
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
  (await runCommand(gate, ctx, { ticket: "t1", for: stage })).data as GateView;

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
      for: "merge",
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
    // actions.test が空なら検査は判定せずに通し、そう detail に出す
    expect(view.conditions.find((c) => c.id === "verify")).toMatchObject({
      ok: true,
      detail: expect.stringContaining("actions.test is empty, so the check is not judged"),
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

  /** review.mode を local にして開き直した文脈（actions.test は true。回せば通る） */
  async function asLocal(cwd: string, from: CommandContext): Promise<CommandContext> {
    await runCommand(configSet, asHuman(from), { key: "actions.test", value: "true" });
    await runCommand(configSet, asHuman(from), { key: "review.mode", value: "local" });
    return openContext({ cwd, actor: from.actor });
  }

  it("既定（pr）の dg gate は gh を呼び、local にすると dg gate・照合（dg sync）・dg next は gh を呼ばず、gate は PR の代わりに作業ブランチの先端で base と check を判定する", async () => {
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
      `The check (actions.test: true) passed on the latest commit ${tip.slice(0, 8)}`,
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
    // dg pr ready・dg pr merge は、ゲートを判定する前に拒む
    await expect(runCommand(prReady, ctx, { ticket: "t1" })).rejects.toMatchObject({
      code: "REJECTED",
    });
    await expect(
      runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" }),
    ).rejects.toMatchObject({ code: "REJECTED" });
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
    // 見直しを判定しない low で、base と check だけを見る（見直しの新しさは次のテスト）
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
    // 検査はほかの条件を満たさないので回さない（not_run で満たさない）
    expect(failed(stale)).toEqual(["review", "verify"]);
    expect(stale.conditions.find((c) => c.id === "review")!.detail).toContain(
      "No review of the latest commit (local tip",
    );
    expect(stageOf(await stageFactsOf(ctx, ticket)).name).toBe("fixed");
  });
});

describe("dg gate の検査（actions.test。t601）", () => {
  /**
   * actions.test に、リポジトリの外の検査の台本を置いた文脈。台本は回るたびに回数のファイルに 1 行足し、
   * exit-code のファイルの値で終わる（出力の末尾が detail に出ることを見るため、最後に「最後の行」を出す）
   */
  async function withCheck() {
    const base = await prepared();
    const script = path.join(base.f.root, "check.sh");
    const count = path.join(base.f.root, "check-count");
    const code = path.join(base.f.root, "exit-code");
    await writeFile(code, "0");
    await writeFile(
      script,
      `#!/bin/sh\necho run >> '${count}'\necho 前の行\necho 最後の行\nexit $(cat '${code}')\n`,
      { mode: 0o755 },
    );
    await runCommand(configSet, asHuman(base.ctx), { key: "actions.test", value: `sh, ${script}` });
    const ctx = await openContext({ cwd: base.f.cloneA, actor: base.ctx.actor });
    const runs = async () =>
      (await readFile(count, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
    const setCode = (n: number) => writeFile(code, String(n));
    return { ...base, ctx, runs, setCode };
  }
  const check = (view: GateView) => view.conditions.find((c) => c.id === "verify")!;

  it("最新のコミットの worktree で actions.test を回して判定し、同じコミットでは回し直さない", async () => {
    const { ctx, runs } = await withCheck();
    await review(ctx, 1, 0);
    const view = await judge(ctx, "ready");
    expect(view.passed).toBe(true);
    // 軽い検査を設定していなければ、actions.test を回したとだけ出す
    expect(check(view).detail).toMatch(
      /^The check \(actions\.test: sh .*check\.sh\) passed on the latest commit [0-9a-f]{8}$/,
    );
    expect(await runs()).toBe(1);
    // 同じコミットの判定（ready の後の merge など）は覚えた結果を使う
    await judge(ctx, "ready");
    expect(await runs()).toBe(1);
  });

  it("merge は base の今の先端を含まない先端を base で落として検査を回さず、取り込んだ先端で ready が回した検査を、base が進むまで回し直さずに使う（t1152）", async () => {
    const { ctx, f, runs } = await withCheck();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // 別の clone が main を進める（この clone は fetch していない。base の今の先端は gate が取り込んで読む）
    const advanceMain = (file: string) => pushToMainFromB(f, file, "main\n");
    const base = (view: GateView) => view.conditions.find((c) => c.id === "base")!;
    await advanceMain("main-1.txt");
    const stale = await judge(ctx);
    expect(failed(stale)).toEqual(["base", "verify"]);
    expect(base(stale).detail).toContain("Merge base into the work branch, push, and judge again");
    expect(check(stale).not_run).toBe(true);
    expect(await runs()).toBe(0);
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
    expect(await runs()).toBe(1);
    // 同じ先端の merge は、ready が回した検査の結果を使う
    const merged = await judge(ctx);
    expect(merged.passed).toBe(true);
    expect(base(merged).detail).toContain("contains the current tip of base");
    expect(check(merged).detail).toContain("reused the remembered result for this commit");
    expect(await runs()).toBe(1);
    // main がまた進めば、取り込み直すまで通らない
    await advanceMain("main-2.txt");
    expect(failed(await judge(ctx))).toEqual(["base", "verify"]);
    expect(await runs()).toBe(1);
  });

  it("検査を回している間に base が進めば、検査が通っても base で落とす（検査の前に読んだ事実で通さない。t1152）", async () => {
    const { ctx, f, runs } = await withCheck();
    await review(ctx, 1, 0);
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
    // 検査のコマンドが、回っている間に別の clone から main を進める（並行のチケットのマージを写す）
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    const advance = path.join(f.root, "advance-main.sh");
    await writeFile(
      advance,
      [
        "#!/bin/sh",
        "set -e",
        // 検査は作業ブランチの worktree で回るので、git の環境変数を引き継がずに別の clone を操作する
        `cd '${f.cloneB}'`,
        "echo main > during-check.txt",
        "git add -- during-check.txt",
        "git commit -q -m 'main を進める'",
        "git push -q origin HEAD:main",
        `echo run >> '${path.join(f.root, "check-count")}'`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await runCommand(configSet, asHuman(ctx), { key: "actions.test", value: `sh, ${advance}` });
    const moving = await openContext({ cwd: f.cloneA, actor: ctx.actor });
    const view = await judge(moving);
    expect(await runs()).toBe(1);
    expect(check(view).ok).toBe(true);
    expect(failed(view)).toEqual(["base"]);
    expect(view.conditions.find((c) => c.id === "base")!.detail).toContain(
      "base moved while the check ran",
    );
    // 検査の結果はそのコミットの結果として覚えているので、判定し直しても回さず、base は検査の前に落ちる
    expect(failed(await judge(moving))).toEqual(["base", "verify"]);
    expect(await runs()).toBe(1);
  });

  it("通らなければ終了コードと出力の末尾を detail に出して結果を覚えず、ほかの条件を満たさなければ回さない", async () => {
    const { f, ctx, runs, setCode } = await withCheck();
    // 見直しがない（review を満たさない）うちは回さない
    expect(check(await judge(ctx, "ready"))).toMatchObject({
      ok: false,
      detail: expect.stringContaining("was not run"),
      not_run: true,
    });
    expect(await runs()).toBe(0);
    await setCode(3);
    // 新しいコミットを push して見直す（前のコミットの結果は使わない）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "直し"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    await review(ctx, 2, 0);
    const view = await judge(ctx, "ready");
    expect(failed(view)).toEqual(["verify"]);
    expect(check(view).not_run).toBeUndefined();
    expect(check(view).detail).toContain("(exit 3)");
    expect(check(view).detail).toContain("前の行\n最後の行");
    // 通らなかった結果は覚えないので、同じコミットでも回し直す（確率で落ちる検査をコミットを足さずにやり直せる）
    await setCode(0);
    expect(check(await judge(ctx, "ready")).ok).toBe(true);
    expect(await runs()).toBe(2);
  });

  it("通った後に actions.test を変えると、同じコミットでも検査を回し直す（覚えた結果はコマンドごと）", async () => {
    const { f, ctx: first, runs } = await withCheck();
    await review(first, 1, 0);
    expect(check(await judge(first, "ready")).ok).toBe(true);
    expect(await runs()).toBe(1);
    // 検査のコマンドを別のスクリプトに変える。同じコミットでも、覚えた結果は使わずに回す
    const other = path.join(f.root, "check-other.sh");
    await writeFile(
      other,
      `#!/bin/sh\necho run >> '${path.join(f.root, "check-count")}'\necho 別の検査\nexit 0\n`,
      { mode: 0o755 },
    );
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${other}` });
    const changed = await openContext({ cwd: f.cloneA, actor: first.actor });
    const view = await judge(changed, "ready");
    expect(check(view)).toMatchObject({
      ok: true,
      detail: expect.stringContaining("check-other.sh"),
    });
    expect(await runs()).toBe(2);
    // 変えたあとの同じコマンドの結果は覚えるので、もう一度は回さない
    await judge(changed, "ready");
    expect(await runs()).toBe(2);
  });

  it("存在しないコマンドを指すと検査を回せないで ok が false になり、結果を覚えず、見つかるようになれば回して通る", async () => {
    const { f, ctx: first } = await withCheck();
    const name = "dg-t615-no-such-check";
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: name });
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    await review(ctx, 1, 0);
    const view = await judge(ctx, "ready");
    expect(view.passed).toBe(false);
    expect(check(view)).toMatchObject({
      ok: false,
      detail: expect.stringContaining(`Cannot run the check (actions.test: ${name})`),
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
    expect(check(await judge(ctx, "ready")).ok).toBe(true);
  });

  it("worktree が最新のコミットでない・未コミットの変更があるなら回さずに満たさない", async () => {
    const { f, ctx, runs } = await withCheck();
    await review(ctx, 1, 0);
    // push していないコミットがある（worktree の HEAD がリモートの先端と違う）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "まだ push していない"]);
    expect(check(await judge(ctx, "ready")).detail).toContain("is not the latest commit");
    await git(f.cloneA, ["reset", "-q", "--hard", "HEAD~1"]);
    await writeFile(path.join(f.cloneA, "dirty.txt"), "x");
    expect(check(await judge(ctx, "ready")).detail).toContain("has uncommitted changes");
    expect(await runs()).toBe(0);
  });

  it("dg gate --only verify は push の前の worktree の HEAD を検査して覚え、push した後の ready は回し直さない（t741）", async () => {
    const { f, ctx, runs } = await withCheck();
    // push していないコミット（--only verify は push の前のコミットも検査する）
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "まだ push していない"]);
    const only = async () =>
      (await runCommand(gate, ctx, { ticket: "t1", only: "verify" })).data as GateView;
    const view = await only();
    expect(view.conditions.map((c) => c.id)).toEqual(["verify"]);
    expect(view.passed).toBe(true);
    expect(check(view).detail).toContain("passed on the latest commit");
    expect(await runs()).toBe(1);
    // 同じコミットで呼び直すと、覚えた結果を返して回さない
    expect((await only()).passed).toBe(true);
    expect(check(await only()).detail).toContain("reused the remembered result");
    expect(await runs()).toBe(1);
    // push した後の ready は、同じコミットの覚えた結果を使う
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    await review(ctx, 1, 0);
    expect(failed(await judge(ctx, "ready"))).toEqual([]);
    expect(await runs()).toBe(1);
    // 未コミットの変更があれば回さずに拒む
    await writeFile(path.join(f.cloneA, "dirty.txt"), "x");
    expect(check(await only()).detail).toContain("has uncommitted changes");
    expect(await runs()).toBe(1);
  });

  // 差分から軽い検査と全体のどちらを選ぶか（判定の組み合わせと理由の文）は chooseCheck・chooseCheckSince の単体テストが見る。
  // ここでは、git の事実を読んで選び、選んだ検査を回して覚える経路の代表（軽い検査・全体の後の軽い検査・rebase・main の merge）だけを確かめる（t1468）
  describe("軽い検査（actions.light_test・actions.light_paths。t632）", () => {
    /** 差分のない今のコミットで全体の検査を 1 回通し（actions.test を回す）、そのコミットの短い SHA を返す（t741） */
    const passFull = async (ctx: CommandContext, cloneA: string, at: number) => {
      await review(ctx, at, 0);
      expect(check(await judge(ctx, "ready")).detail).toContain("The check (actions.test: sh ");
      return (await git(cloneA, ["rev-parse", "HEAD"])).stdout.trim().slice(0, 8);
    };

    /**
     * withCheck に、軽い検査の台本と対象のパス（docs/** と最上位の *.md）を足した文脈。
     * 台本は回数のファイルに、actions.test は run、軽い検査は light を 1 行足す
     */
    async function withLight() {
      const base = await withCheck();
      const light = path.join(base.f.root, "light.sh");
      const count = path.join(base.f.root, "check-count");
      await writeFile(light, `#!/bin/sh\necho light >> '${count}'\necho 軽い検査\nexit 0\n`, {
        mode: 0o755,
      });
      await runCommand(configSet, asHuman(base.ctx), {
        key: "actions.light_test",
        value: `sh, ${light}`,
      });
      await runCommand(configSet, asHuman(base.ctx), {
        key: "actions.light_paths",
        value: "docs/**, *.md",
      });
      const ctx = await openContext({ cwd: base.f.cloneA, actor: base.ctx.actor });
      const lines = async () =>
        (await readFile(count, "utf8").catch(() => "")).split("\n").filter(Boolean);
      /** 作業ブランチにファイルを足してコミットし push する */
      const commit = async (...files: string[]) => {
        for (const file of files) {
          await mkdir(path.dirname(path.join(base.f.cloneA, file)), { recursive: true });
          await writeFile(path.join(base.f.cloneA, file), "x\n");
        }
        await git(base.f.cloneA, ["add", "--", ...files]);
        await git(base.f.cloneA, ["commit", "-q", "-m", "変更"]);
        await git(base.f.cloneA, ["push", "-q", "origin", "t1"]);
      };
      return { ...base, ctx, lines, commit };
    }

    it("差分がすべて対象のパスに入れば軽い検査を回して detail に出し、同じコミットの merge では回し直さない", async () => {
      const { ctx, lines, commit } = await withLight();
      await commit("docs/a/b.md", "NOTE.md");
      await review(ctx, 1, 0);
      const view = await judge(ctx, "ready");
      expect(view.passed).toBe(true);
      expect(check(view).detail).toMatch(
        /^The check \(light check actions\.light_test: sh .*light\.sh\) passed on the latest commit [0-9a-f]{8} \(Ran the light check because all 2 changed files are in actions\.light_paths\)$/,
      );
      expect(await lines()).toEqual(["light"]);
      // ready で通った同じコミットの merge は、覚えた結果を使う（軽い検査も actions.test も回さない）
      await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
      const merged = await judge(ctx, "merge");
      expect(merged.passed).toBe(true);
      expect(check(merged).detail).toContain("light check actions.light_test");
      expect(await lines()).toEqual(["light"]);
    });

    it("全体の検査が通ったコミットの後に light_paths だけを足すと、そのコミットからの差分で軽い検査を選び、全体の記録は残る（t741）", async () => {
      const { ctx, f, lines, commit } = await withLight();
      const base = await passFull(ctx, f.cloneA, 1);
      await commit("docs/a.md");
      await review(ctx, 2, 0);
      const view = await judge(ctx, "ready");
      expect(view.passed).toBe(true);
      expect(check(view).detail).toContain(
        `Ran the light check because all 1 changed files since commit ${base}, the last commit whose actions.test passed, are in actions.light_paths`,
      );
      expect(await lines()).toEqual(["run", "light"]);
      // 軽い検査が通っても、全体の記録（基準のコミット）は消えない。次の light_paths だけの差分も同じ基準から選ぶ
      await commit("NOTE.md");
      await review(ctx, 3, 0);
      expect(check(await judge(ctx, "ready")).detail).toContain(`since commit ${base}`);
      expect(await lines()).toEqual(["run", "light", "light"]);
    });

    it("全体の検査が通ったコミットが HEAD の祖先でなければ（rebase・force push）、差分が軽くても全体を回す（t741）", async () => {
      const { ctx, f, lines } = await withLight();
      await passFull(ctx, f.cloneA, 1);
      // 1 つ前のコミットから書き直し、force push する（前のコミットは祖先に残らない）
      await git(f.cloneA, ["reset", "-q", "--hard", "HEAD~1"]);
      await mkdir(path.join(f.cloneA, "docs"), { recursive: true });
      await writeFile(path.join(f.cloneA, "docs", "b.md"), "x\n");
      await git(f.cloneA, ["add", "--", "docs/b.md"]);
      await git(f.cloneA, ["commit", "-q", "-m", "書き直し"]);
      await git(f.cloneA, ["push", "-q", "-f", "origin", "t1"]);
      await review(ctx, 2, 0);
      const view = await judge(ctx, "ready");
      expect(check(view).detail).toContain(
        "is not an ancestor of the latest commit (rebased or force-pushed)",
      );
      expect(await lines()).toEqual(["run", "run"]);
    });

    it("全体の検査が通ったあとに main を merge で取り込んだら、差分が軽くても全体を回す（t741）", async () => {
      const { ctx, f, lines } = await withLight();
      await passFull(ctx, f.cloneA, 1);
      // main 側で docs だけを変えたコミットを作り、merge で取り込む
      await git(f.cloneA, ["checkout", "-q", "-b", "main-side", "HEAD~1"]);
      await mkdir(path.join(f.cloneA, "docs"), { recursive: true });
      await writeFile(path.join(f.cloneA, "docs", "m.md"), "x\n");
      await git(f.cloneA, ["add", "--", "docs/m.md"]);
      await git(f.cloneA, ["commit", "-q", "-m", "main の変更"]);
      await git(f.cloneA, ["checkout", "-q", "t1"]);
      await git(f.cloneA, ["merge", "-q", "--no-ff", "-m", "main を取り込む", "main-side"]);
      await git(f.cloneA, ["push", "-q", "origin", "t1"]);
      await review(ctx, 2, 0);
      const view = await judge(ctx, "ready");
      expect(check(view).detail).toContain("because a merge commit came after commit");
      expect(await lines()).toEqual(["run", "run"]);
    });

    it("覚える結果は直近 5 件と全体の検査の基準のコミットの結果だけを残し、古い結果は消す（t741）", async () => {
      const { ctx, f, commit, lines } = await withLight();
      await passFull(ctx, f.cloneA, 1);
      const fullSha = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
      const shas: string[] = [];
      // 軽い検査で 6 件の通った結果を積む（基準のコミットは動かない）
      for (let i = 0; i < 6; i++) {
        await commit(`docs/n${i}.md`);
        await review(ctx, 2 + i, 0);
        expect(check(await judge(ctx, "ready")).ok).toBe(true);
        shas.push((await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim());
      }
      const record = JSON.parse(
        await readFile(path.join(ctx.repo.localDir, "checks", "t1.json"), "utf8"),
      ) as { results: Array<{ sha: string }>; full: { sha: string } };
      const kept = record.results.map((r) => r.sha);
      // 基準のコミット（古い）と直近 5 件（n1〜n5）は残り、最初の n0 だけが消える
      expect(kept).toHaveLength(6);
      expect(kept).toContain(fullSha);
      expect(kept).not.toContain(shas[0]);
      expect(kept).toEqual(expect.arrayContaining(shas.slice(1)));
      expect(record.full.sha).toBe(fullSha);
      // 基準のコミットに戻して呼ぶと、回さずに覚えた結果を返す
      const before = (await lines()).length;
      await git(f.cloneA, ["reset", "-q", "--hard", fullSha]);
      const only = (await runCommand(gate, ctx, { ticket: "t1", only: "verify" })).data as GateView;
      expect(only.passed).toBe(true);
      expect(check(only).detail).toContain("reused the remembered result");
      expect((await lines()).length).toBe(before);
    });

    it("dg gate --only verify は見直しの前の検査（actions.pre_review_test）を回し、その結果を ready の全体の検査に数えない（t1154）", async () => {
      const { ctx: first, f, lines, commit } = await withLight();
      const pre = path.join(f.root, "pre.sh");
      await writeFile(
        pre,
        `#!/bin/sh\necho pre >> '${path.join(f.root, "check-count")}'\necho 見直しの前の検査\nexit 0\n`,
        { mode: 0o755 },
      );
      await runCommand(configSet, asHuman(first), {
        key: "actions.pre_review_test",
        value: `sh, ${pre}`,
      });
      const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
      const only = async () =>
        (await runCommand(gate, ctx, { ticket: "t1", only: "verify" })).data as GateView;
      // コードを変えた差分：--only verify は全体の代わりに見直しの前の検査を回し、同じコミットでは回し直さない
      await commit("src/a.ts");
      const view = await only();
      expect(view.passed).toBe(true);
      expect(check(view).detail).toMatch(
        /^The check \(pre-review check actions\.pre_review_test: sh .*pre\.sh\) passed on the latest commit [0-9a-f]{8} \(Ran actions\.pre_review_test instead of actions\.test because /,
      );
      expect(check(await only()).detail).toContain("reused the remembered result");
      expect(await lines()).toEqual(["pre"]);
      // 同じコミットの ready は、見直しの前の検査の結果を使わずに全体（actions.test）を回す
      await review(ctx, 1, 0);
      const ready = await judge(ctx, "ready");
      expect(ready.passed).toBe(true);
      expect(check(ready).detail).toContain("The check (actions.test: sh ");
      expect(await lines()).toEqual(["pre", "run"]);
      // 全体が通ったコミットでの --only verify は、全体の結果を使って回さない
      expect(check(await only()).detail).toContain("The check (actions.test: sh ");
      expect(await lines()).toEqual(["pre", "run"]);
      // 文書だけを足したあとは、--only verify も軽い検査を回す
      await commit("docs/a.md");
      expect(check(await only()).detail).toContain("light check actions.light_test");
      expect(await lines()).toEqual(["pre", "run", "light"]);
    });

    it("旧形式（1 チケット 1 件のオブジェクト）の記録は読めないものとして、検査を回して新しい形式で書き直す（t741）", async () => {
      const { ctx, f, lines } = await withLight();
      await review(ctx, 1, 0);
      const dir = path.join(ctx.repo.localDir, "checks");
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "t1.json"),
        JSON.stringify({
          sha: "0".repeat(40),
          command: ctx.config.actions.test,
          code: 0,
          tail: "",
          // 旧形式は読めないものとして捨てるので、at は比べない。時計を読まずに固定の値を置く
          at: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(check(await judge(ctx, "ready")).ok).toBe(true);
      expect(await lines()).toEqual(["run"]);
      const record = JSON.parse(await readFile(path.join(dir, "t1.json"), "utf8")) as {
        results: Array<{ sha: string }>;
      };
      expect(record.results.map((r) => r.sha)).toEqual([
        (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim(),
      ]);
    });
  });

  // 場面で回すものの決まり方（場面 × Workflow の verify × config の verify × actions.*）は model/verify.test.ts が網羅する。
  // ここでは、決めたものを回して覚える経路の代表だけを確かめる
  describe("場面ごとの検証（config の verify と Workflow の verify。t1623）", () => {
    /**
     * config の verify に related・fast・full の 3 つの名前（回るたびに回数のファイルに自分の名前を 1 行足す台本）を置き、
     * Workflow の verify に assignment の行を書いた文脈。actions.* は withCheck のまま（actions.test は run を 1 行足す）
     */
    async function withVerify(assignment: string[]) {
      const base = await withCheck();
      const count = path.join(base.f.root, "check-count");
      for (const name of ["related", "fast", "full"]) {
        const script = path.join(base.f.root, `${name}.sh`);
        await writeFile(script, `#!/bin/sh\necho ${name} >> '${count}'\nexit 0\n`, { mode: 0o755 });
        await runCommand(configSet, asHuman(base.ctx), {
          key: `verify.${name}`,
          value: `sh, ${script}`,
        });
      }
      const ctx = await openContext({ cwd: base.f.cloneA, actor: base.ctx.actor });
      if (assignment.length > 0)
        await writeWorkflowYaml(ctx, ["verify:", ...assignment.map((l) => `  ${l}`)]);
      const lines = async () =>
        (await readFile(count, "utf8").catch(() => "")).split("\n").filter(Boolean);
      const only = async (value: "verify" | "check" = "verify") =>
        (await runCommand(gate, ctx, { ticket: "t1", only: value })).data as GateView;
      return { ...base, ctx, lines, only };
    }

    it("見直しの前・ready・merge が、Workflow が指した名前のコマンドをそれぞれ回し、同じ名前を指す ready と merge は同じコミットの結果を使い回す", async () => {
      const { ctx, lines, only } = await withVerify([
        "pre_review: related",
        "ready: fast",
        "merge: fast",
      ]);
      // 見直しの前（dg gate --only verify）：related を回す。actions.test（run）は回らない
      const before = await only();
      expect(before.conditions.map((c) => c.id)).toEqual(["verify"]);
      expect(check(before).detail).toMatch(
        /^The check \(verify\.related: sh .*related\.sh\) passed on the latest commit [0-9a-f]{8}$/,
      );
      expect(await lines()).toEqual(["related"]);
      // ready：同じコミットでも、違うコマンド（fast）なので related の結果を使わずに回す
      await review(ctx, 1, 0);
      expect(check(await judge(ctx, "ready")).detail).toContain("The check (verify.fast: sh ");
      expect(await lines()).toEqual(["related", "fast"]);
      // merge：ready と同じ名前を指すので、同じコミットの結果を使って回さない
      await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
      const merge = await judge(ctx, "merge");
      expect(failed(merge)).toEqual([]);
      expect(check(merge).detail).toContain("reused the remembered result");
      expect(await lines()).toEqual(["related", "fast"]);
    });

    it("ready と merge が違う名前を指せば、merge は同じコミットでも自分のコマンドを回す", async () => {
      const { ctx, lines } = await withVerify(["ready: fast", "merge: full"]);
      await review(ctx, 1, 0);
      await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1, 2] });
      expect(check(await judge(ctx, "ready")).detail).toContain("verify.fast");
      expect(check(await judge(ctx, "merge")).detail).toContain("The check (verify.full: sh ");
      expect(await lines()).toEqual(["fast", "full"]);
    });

    it("--only check は --only verify の別名で、同じ場面の検証を回し、条件名は verify で返す", async () => {
      const { lines, only } = await withVerify(["pre_review: related"]);
      const view = await only("check");
      expect(view.conditions.map((c) => c.id)).toEqual(["verify"]);
      expect(check(view).detail).toContain("verify.related");
      // 別名で回した結果を、同じコミットの --only verify が使う
      expect(check(await only("verify")).detail).toContain("reused the remembered result");
      expect(await lines()).toEqual(["related"]);
    });

    it("Workflow が書いていない場面は actions.* のまま回り、名前だけが config にあるボードは今までどおり actions.test を回す", async () => {
      const partial = await withVerify(["merge: full"]);
      await review(partial.ctx, 1, 0);
      expect(check(await judge(partial.ctx, "ready")).detail).toContain("The check (actions.test:");
      expect(await partial.lines()).toEqual(["run"]);
      const unused = await withVerify([]);
      expect(check(await unused.only()).detail).toContain("The check (actions.test:");
      expect(await unused.lines()).toEqual(["run"]);
    });

    it("Workflow が config にない名前を指す場面は、何も回さずに満たさず、場所を出す。dg workflow validate も同じ場所を指摘する", async () => {
      const { ctx, lines, only } = await withVerify([]);
      // 名前を config から消した後の状態を、ファイルを直に置いて作る（dg workflow set と dg config unset は、この形を書かせない）
      await writeWorkflowYaml(ctx, ["verify:", "  pre_review: gone", "  ready: fast"]);
      const view = await only();
      expect(view.passed).toBe(false);
      expect(check(view).detail).toContain(
        "verify.pre_review: gone is not a name under verify in config.yaml",
      );
      expect(await lines()).toEqual([]);
      const validated = (await runCommand(workflowValidate, ctx, {})).data as {
        ok: boolean;
        issues: Array<{ code: string; path: string; message: string }>;
      };
      expect(validated.ok).toBe(false);
      expect(validated.issues).toEqual([
        expect.objectContaining({
          code: "workflow_verify_name_unknown",
          path: "workflow.yaml",
          message: expect.stringContaining("verify.pre_review: gone is not a name"),
        }),
      ]);
      // 名前のある場面と、Workflow のほかの判定（遷移）は止まらない
      await review(ctx, 1, 0);
      expect(check(await judge(ctx, "ready")).detail).toContain("verify.fast");
    });

    it("軽い検査の基準（最後に全体が通ったコミット）は、場面のコマンドが変わると使わない：verify で通った後に actions.* へ戻しても、文書だけの差分で軽い検査に替えない", async () => {
      const { ctx: first, f, lines } = await withVerify(["ready: fast"]);
      const light = path.join(f.root, "light.sh");
      await writeFile(
        light,
        `#!/bin/sh\necho light >> '${path.join(f.root, "check-count")}'\nexit 0\n`,
        { mode: 0o755 },
      );
      await runCommand(configSet, asHuman(first), {
        key: "actions.light_test",
        value: `sh, ${light}`,
      });
      await runCommand(configSet, asHuman(first), { key: "actions.light_paths", value: "docs/**" });
      const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
      // verify の形の ready で fast が通る（基準のコミットは fast のコマンドで覚える）
      await review(ctx, 1, 0);
      expect(check(await judge(ctx, "ready")).detail).toContain("verify.fast");
      // Workflow の verify を外して actions.* の形に戻し、文書だけを足す
      await writeWorkflowYaml(ctx, ["verify: {}"]);
      await mkdir(path.join(f.cloneA, "docs"), { recursive: true });
      await writeFile(path.join(f.cloneA, "docs/a.md"), "x\n");
      await git(f.cloneA, ["add", "--", "docs/a.md"]);
      await git(f.cloneA, ["commit", "-q", "-m", "文書"]);
      await git(f.cloneA, ["push", "-q", "origin", "t1"]);
      await review(ctx, 2, 0);
      // 基準は fast のコマンドの結果で、actions.test が通った記録ではないので、全体（actions.test）を回す
      const view = check(await judge(ctx, "ready"));
      expect(view.detail).toContain("The check (actions.test:");
      expect(view.detail).toContain("actions.test changed since commit");
      expect(await lines()).toEqual(["fast", "run"]);
    });
  });
});

describe("回す検査の選び方（chooseCheck。t632）", () => {
  const actions = {
    test: ["full"],
    light_test: ["light"],
    light_paths: ["docs/**", "*.md", "packages/vscode/media/**/*.png", "a?.txt"],
  };

  it("glob は * と ? が / をまたがず、** が階層をまたぐ", () => {
    expect(matchesAnyGlob("docs/x/y/z.md", ["docs/**"])).toBe(true);
    expect(matchesAnyGlob("docs", ["docs/**"])).toBe(false);
    expect(matchesAnyGlob("README.md", ["*.md"])).toBe(true);
    expect(matchesAnyGlob("docs/README.md", ["*.md"])).toBe(false);
    expect(matchesAnyGlob("packages/vscode/media/icon.png", actions.light_paths)).toBe(true);
    expect(matchesAnyGlob("packages/vscode/media/a/b.png", actions.light_paths)).toBe(true);
    expect(matchesAnyGlob("ab.txt", actions.light_paths)).toBe(true);
    expect(matchesAnyGlob("a/b.txt", actions.light_paths)).toBe(false);
    // . などの記号は文字のまま比べる
    expect(matchesAnyGlob("READMExmd", ["*.md"])).toBe(false);
  });

  it("軽い検査かその対象のパスが空なら、差分によらず actions.test", () => {
    expect(chooseCheck({ ...actions, light_test: [] }, ["docs/a.md"])).toMatchObject({
      command: ["full"],
      light: false,
      why: "",
    });
    expect(chooseCheck({ ...actions, light_paths: [] }, ["docs/a.md"]).light).toBe(false);
  });

  it("差分を読めない・空・外のファイルがあれば actions.test、すべて対象なら軽い検査で、どれも選んだ理由を出す", () => {
    expect(chooseCheck(actions, undefined)).toEqual({
      command: ["full"],
      light: false,
      why: "Ran actions.test because the files changed from base could not be read",
    });
    expect(chooseCheck(actions, [])).toEqual({
      command: ["full"],
      light: false,
      why: "Ran actions.test because there are no files changed from base",
    });
    // docs の外の md（* は / をまたがない）とコードは外のファイル
    expect(chooseCheck(actions, ["docs/a.md", "README.md", "src/a.ts", "src/b.md"])).toEqual({
      command: ["full"],
      light: false,
      why: "Ran actions.test because the diff has files outside actions.light_paths (src/a.ts, src/b.md; 2 files)",
    });
    expect(chooseCheck(actions, ["docs/a/b.md", "NOTE.md"])).toEqual({
      command: ["light"],
      light: true,
      why: "Ran the light check because all 2 changed files are in actions.light_paths",
    });
  });

  it("外のファイルは先頭の 3 つだけを出し、残りは and others にまとめて数は全部を出す", () => {
    const outside = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
    expect(chooseCheck(actions, ["docs/a.md", ...outside]).why).toBe(
      "Ran actions.test because the diff has files outside actions.light_paths (src/a.ts, src/b.ts, src/c.ts and others; 4 files)",
    );
    expect(chooseCheck(actions, outside.slice(0, 3)).why).toBe(
      "Ran actions.test because the diff has files outside actions.light_paths (src/a.ts, src/b.ts, src/c.ts; 3 files)",
    );
  });
});

describe("全体の検査が通った後の検査の選び方（chooseCheckSince。t741）", () => {
  const actions = { test: ["full"], light_test: ["light"], light_paths: ["docs/**", "*.md"] };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const full = { sha, command: ["full"] };
  const at = "01234567";
  /** 祖先のまま merge がなく、文書だけを変えた（軽い検査になる）変化 */
  const light = { ancestor: true, merged: false, files: ["docs/a.md"] };

  it("コマンドが変わらず、祖先のまま merge がなく、差分がすべて対象のパスなら軽い検査で、基準のコミットを出す", () => {
    expect(chooseCheckSince(actions, full, { ...light, files: ["docs/a.md", "NOTE.md"] })).toEqual({
      command: ["light"],
      light: true,
      why: `Ran the light check because all 2 changed files since commit ${at}, the last commit whose actions.test passed, are in actions.light_paths`,
    });
  });

  it("actions.test・祖先・merge・差分のどれかが軽い検査の条件に合わなければ、全体を回して理由を出す", () => {
    const cases: Array<[string, FullCheck, ChangesSince, string]> = [
      [
        "actions.test の変更",
        { sha, command: ["other"] },
        light,
        `Ran actions.test because actions.test changed since commit ${at}, the last commit whose actions.test passed`,
      ],
      [
        "rebase・force push",
        full,
        { ...light, ancestor: false },
        `Ran actions.test because commit ${at}, the last commit whose actions.test passed, is not an ancestor of the latest commit (rebased or force-pushed)`,
      ],
      [
        "main の取り込み",
        full,
        { ...light, merged: true },
        `Ran actions.test because a merge commit came after commit ${at}, the last commit whose actions.test passed (for example, main was merged in)`,
      ],
      [
        "差分を読めない",
        full,
        { ...light, files: undefined },
        `Ran actions.test because the files changed since commit ${at} could not be read`,
      ],
      [
        "差分のファイルがない",
        full,
        { ...light, files: [] },
        `Ran actions.test because there are no files changed since commit ${at}, the last commit whose actions.test passed`,
      ],
      [
        "コードの変更",
        full,
        { ...light, files: ["docs/a.md", "README.md", "src/a.ts"] },
        `Ran actions.test because the changes since commit ${at} include files outside actions.light_paths (src/a.ts; 1 files)`,
      ],
      [
        "外のファイルが 4 つ",
        full,
        { ...light, files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"] },
        `Ran actions.test because the changes since commit ${at} include files outside actions.light_paths (src/a.ts, src/b.ts, src/c.ts and others; 4 files)`,
      ],
    ];
    for (const [name, last, since, why] of cases)
      expect(chooseCheckSince(actions, last, since), name).toEqual({
        command: ["full"],
        light: false,
        why,
      });
  });

  it("合わない条件が重なれば、actions.test の変更・祖先でない・merge・差分の順に先のものを理由にする", () => {
    const changed = { sha, command: ["other"] };
    const all = { ancestor: false, merged: true, files: ["src/a.ts"] };
    expect(chooseCheckSince(actions, changed, all).why).toContain("actions.test changed since");
    expect(chooseCheckSince(actions, full, all).why).toContain("is not an ancestor");
    expect(chooseCheckSince(actions, full, { ...all, ancestor: true }).why).toContain(
      "a merge commit came after",
    );
  });
});

describe("場面ごとの検査の決め方（planCheck。t1154）", () => {
  const actions = { test: ["full"], pre_review_test: ["pre"] };
  const whole = { command: ["full"], light: false, why: "全体の理由" };
  const light = { command: ["light"], light: true, why: "軽い理由" };

  it("軽い検査は、場面と見直しの前の検査の設定によらず軽い検査のまま", () => {
    for (const purpose of ["pre_review", "gate"] as const)
      for (const pre of [["pre"], []])
        for (const passedFull of [true, false])
          expect(
            planCheck({ ...actions, pre_review_test: pre }, purpose, light, passedFull),
          ).toEqual({ command: ["light"], kind: "light", why: "軽い理由" });
  });

  it("見直しの前（dg gate --only verify）で全体になったら、設定した見直しの前の検査に替える", () => {
    const planned = planCheck(actions, "pre_review", whole, false);
    expect(planned).toMatchObject({ command: ["pre"], kind: "pre_review" });
    expect(planned.why).toContain("Ran actions.pre_review_test instead of actions.test");
  });

  it("見直しの前でも、未設定・actions.test と同じコマンド・このコミットで全体が通っているときは全体のまま", () => {
    const full = { command: ["full"], kind: "full", why: "全体の理由" };
    expect(planCheck({ ...actions, pre_review_test: [] }, "pre_review", whole, false)).toEqual(
      full,
    );
    expect(
      planCheck({ ...actions, pre_review_test: ["full"] }, "pre_review", whole, false),
    ).toEqual(full);
    expect(planCheck(actions, "pre_review", whole, true)).toEqual(full);
  });

  it("ready・merge の検査は、見直しの前の検査を設定していても全体のまま", () => {
    for (const passedFull of [true, false])
      expect(planCheck(actions, "gate", whole, passedFull)).toEqual({
        command: ["full"],
        kind: "full",
        why: "全体の理由",
      });
  });
});

describe("全体の検査が通った 1 回を記録するかの決め方（fullCheckToRecord。t1357）", () => {
  const sha = "a".repeat(40);
  // 始まりと終わりはテストが決めた時刻（別に読んだ時計と比べない）
  const startedMs = Date.UTC(2026, 0, 2, 3, 4, 5);
  const passedRun = { startedMs, finishedMs: startedMs + 83_000, code: 0 };
  const purposes = ["gate", "pre_review"] as const;
  const kinds = ["full", "light", "pre_review"] as const;
  const runs = [undefined, passedRun, { ...passedRun, code: 1 }] as const;

  it("記録するのは、ready・merge の品質ゲートが全体の検査を実際に回して通った回だけ（場面・検査の種類・回したか・結果のすべての組み合わせ）", () => {
    for (const purpose of purposes)
      for (const kind of kinds)
        for (const ran of runs) {
          const recorded = fullCheckToRecord({ purpose, kind, sha, ran });
          const expected =
            purpose === "gate" && kind === "full" && ran === passedRun
              ? { seconds: 83, commit: sha, at: "2026-01-02T03:05:28Z" }
              : undefined;
          expect(recorded, `${purpose} ${kind} ${JSON.stringify(ran)}`).toEqual(expected);
        }
  });

  it("秒数は 1 秒の単位に丸め、時計が戻っても負にしない", () => {
    const seconds = (ms: number) =>
      fullCheckToRecord({
        purpose: "gate",
        kind: "full",
        sha,
        ran: { startedMs, finishedMs: startedMs + ms, code: 0 },
      })?.seconds;
    expect(seconds(0)).toBe(0);
    expect(seconds(499)).toBe(0);
    expect(seconds(500)).toBe(1);
    expect(seconds(61_400)).toBe(61);
    expect(seconds(-5_000)).toBe(0);
  });
});
