// 検証の使い回し方（reuse）と、Iteration の場面（audit・publish）・release の場面の検証、その結果を見る流れの関所（EX-9）。
// チケットの 4 つの場面（push・review・ready・merge）と品質ゲートのほかの条件は gate.test.ts。
// base とブランチの取り込みを確かめるので、bare リモート付きの雛形で回す

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  asAgent,
  assignVerify,
  openForInit,
  rejected,
} from "../../test/helpers/commands-context.js";
import {
  createFixtureFrom,
  git,
  pushToMainFromB,
  revOf,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { writtenForm } from "../workflow/resolve.js";
import { checkpoint, checkpointSceneOf, releaseTicketsOf } from "./checkpoint.js";
import { configSet } from "./config.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { flowNext, type FlowNext } from "./flow.js";
import {
  notRemembered,
  planVerify,
  releaseTipOf,
  rememberedOf,
  sceneBaseOf,
  verifyDetail,
  withoutCommand,
  withResult,
  type ReleaseTipFacts,
  type Remembered,
  type StoredResult,
} from "./gate-check.js";
import { gate } from "./gate.js";
import type { GateView, IterationGateView } from "./gate-judge.js";
import { iterationAdd, iterationCreate } from "./iteration.js";
import { next, withReleaseGate, type NextStep } from "./next.js";
import { init } from "./setup.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketMove, ticketUpdate } from "./ticket.js";
import { workflowSet } from "./workflow.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("覚えた結果の使い回し方（reuse：commit・tree・never）", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const tree = "c".repeat(40);
  const FULL = ["mise", "run", "verify:full"];
  const result = (over: Partial<StoredResult> = {}): StoredResult => ({
    sha,
    tree,
    command: FULL,
    code: 0,
    tail: "",
    at: "2027-01-02T00:00:00.000Z",
    ...over,
  });
  const check = (reuse?: "commit" | "tree" | "never") => ({
    name: "full",
    command: FULL,
    ...(reuse ? { reuse } : {}),
  });
  const none: Remembered = { own: [], byTree: [] };

  it("commit（書いていないときも）は、同じ対象の同じコミットの結果だけを使う。tree が同じでもコミットが違えば使わず、tree で引く結果も使わない", () => {
    for (const c of [check(), check("commit")]) {
      expect(rememberedOf(c, { own: [result()], byTree: [] }, { sha, tree })).toBeDefined();
      expect(
        rememberedOf(c, { own: [result()], byTree: [] }, { sha: other, tree }),
      ).toBeUndefined();
      expect(rememberedOf(c, { own: [], byTree: [result()] }, { sha, tree })).toBeUndefined();
    }
  });

  it("tree は、tree が同じならコミットが違っても使う（対象をまたぐ結果から引く）。tree が違う・tree を読めない・コマンドが違う・通っていない結果は使わない", () => {
    const c = check("tree");
    const byTree = { own: [], byTree: [result({ scene: "release" })] };
    expect(rememberedOf(c, byTree, { sha: other, tree })?.scene).toBe("release");
    expect(rememberedOf(c, byTree, { sha: other, tree: "d".repeat(40) })).toBeUndefined();
    expect(rememberedOf(c, byTree, { sha: other })).toBeUndefined();
    // 前の版が書いた結果は tree を持たないので、tree では引けない
    expect(
      rememberedOf(
        c,
        { own: [], byTree: [{ ...result(), tree: undefined } as never] },
        { sha, tree },
      ),
    ).toBeUndefined();
    expect(
      rememberedOf(c, { own: [], byTree: [result({ command: ["x"] })] }, { sha, tree }),
    ).toBeUndefined();
    expect(
      rememberedOf(c, { own: [], byTree: [result({ code: 1 })] }, { sha, tree }),
    ).toBeUndefined();
    // 対象ごとの結果（commit で覚えたもの）は、tree の検証には使わない
    expect(rememberedOf(c, { own: [result()], byTree: [] }, { sha, tree })).toBeUndefined();
  });

  it("never は、dg gate が回すときは覚えた結果を使わず（いつも回す）、関所が見るときは同じコミットで最後に通った結果を見る", () => {
    const c = check("never");
    const own = { own: [result()], byTree: [] };
    expect(planVerify([c], own, { sha, tree })[0]!.found).toBeUndefined();
    expect(notRemembered([c], own, { sha, tree })).toEqual([]);
    expect(notRemembered([c], own, { sha: other, tree })).toEqual([c]);
    expect(notRemembered([c], none, { sha, tree })).toEqual([c]);
  });

  it("場面の検証ごとに、それぞれの使い回し方で分けて決める", () => {
    const scan = { name: "scan", command: ["mise", "run", "scan"], reuse: "never" as const };
    const fast = { name: "fast", command: ["mise", "run", "verify:fast"] };
    const remembered: Remembered = {
      own: [result({ command: scan.command }), result({ command: fast.command })],
      byTree: [result()],
    };
    const at = { sha: other, tree };
    // コミットが変わった（tree は同じ）：tree の full だけを使い、commit の fast と never の scan は回す
    expect(
      planVerify([check("tree"), fast, scan], remembered, at).map((p) => p.found !== undefined),
    ).toEqual([true, false, false]);
    expect(notRemembered([check("tree"), fast, scan], remembered, at)).toEqual([fast, scan]);
  });

  it("結果の文は、tree で使い回したことを言う", () => {
    expect(
      verifyDetail("publish", sha, [
        { check: check("tree"), status: "reused", from: { scene: "release" } },
      ]).detail,
    ).toBe(
      "The verification of the publish scene passed on commit aaaaaaaa: full (mise run verify:full) passed (reused the result remembered for this tree and command, run at the release scene)",
    );
  });
});

describe("Iteration の場面で見る base（sceneBaseOf）", () => {
  const of = (scene: "audit" | "publish", over: Partial<Parameters<typeof sceneBaseOf>[0]> = {}) =>
    sceneBaseOf({
      scene,
      recorded: undefined,
      created: undefined,
      fallback: "main",
      state: "ahead",
      ...over,
    });

  it("Iteration に base がなければ、どちらの場面も config の git.base_branch を見る", () => {
    expect(of("audit")).toBe("main");
    expect(of("publish")).toBe("main");
    expect(of("audit", { recorded: "main" })).toBe("main");
  });

  it("人が用意した base は、どちらの場面もそのブランチを見る。もうないブランチは見ない", () => {
    expect(of("audit", { recorded: "release/1" })).toBe("release/1");
    expect(of("publish", { recorded: "release/1" })).toBe("release/1");
    expect(of("publish", { recorded: "release/1", state: "merged" })).toBe("release/1");
    expect(of("audit", { recorded: "release/1", state: "missing" })).toBe("main");
  });

  it("dg が作った base は、audit が自分のコミットを持つ間だけ見て、publish は見ない（リリースの前に統合する）", () => {
    const created = { recorded: "s1-x", created: "s1-x" };
    expect(of("audit", created)).toBe("s1-x");
    expect(of("audit", { ...created, state: "merged" })).toBe("main");
    expect(of("audit", { ...created, state: "missing" })).toBe("main");
    expect(of("publish", created)).toBe("main");
  });
});

describe("関所が見る場面とチケット（checkpointSceneOf・releaseTicketsOf）", () => {
  it("audit は入る関所と終わりの関所、release は終わりの関所だけが検証を見る。ほかの段階は見ない", () => {
    expect(checkpointSceneOf("audit", true)).toBe("audit");
    expect(checkpointSceneOf("audit", false)).toBe("audit");
    expect(checkpointSceneOf("release", false)).toBe("release");
    expect(checkpointSceneOf("release", true)).toBeUndefined();
    for (const stage of ["assign", "check", "retro", "deploy"]) {
      expect(checkpointSceneOf(stage, false)).toBeUndefined();
      expect(checkpointSceneOf(stage, true)).toBeUndefined();
    }
  });

  const t = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    status: "in_progress" as const,
    labels: ["release-s1"],
    iteration: "s1" as const,
    branch: id,
    ...over,
  });
  const PROMOTE = { promote: { from: "s1-x", to: "main" } };
  const seenOf = (tickets: unknown[]) =>
    (releaseTicketsOf(tickets as never[], "s1") as unknown as { id: string }[]).map((x) => x.id);

  it("release の関所が見るのは、その Iteration のラベル release-<S> のチケットのうち、作業ブランチがあって終わっていないもの", () => {
    const tickets = [
      t("t1"),
      t("t2", { status: "review" }),
      t("t3", { status: "done" }),
      t("t4", { branch: undefined }),
      t("t5", { labels: ["release-s2"] }),
      t("t6", { labels: [] }),
      t("t7", { iteration: "s2" }),
      t("t8", PROMOTE),
    ];
    // 終わっていないリリースの PR のチケットがあれば、done のもの（t3）は見ない。統合チケット（t8）は見る
    expect(seenOf(tickets)).toEqual(["t1", "t2", "t8"]);
  });

  it("リリースの PR のチケット（統合チケットでないもの）が 1 つもなければ、統合チケットがあっても空を返す", () => {
    expect(seenOf([t("t1", PROMOTE)])).toEqual([]);
    // リリースの PR のチケットが未着手（作業ブランチなし）でも同じ
    expect(seenOf([t("t1", PROMOTE), t("t2", { status: "todo", branch: undefined })])).toEqual([]);
    // done の統合チケットは、リリースの PR のチケットに数えない
    expect(seenOf([t("t1", { ...PROMOTE, status: "done" })])).toEqual([]);
    expect(seenOf([])).toEqual([]);
  });

  it("終わっていないリリースの PR のチケットがなければ、done になったリリースの PR のチケット（作業ブランチか PR を持つ）を見る", () => {
    expect(seenOf([t("t1", { status: "done" })])).toEqual(["t1"]);
    expect(seenOf([t("t1", { status: "done", branch: undefined, pr: 7 })])).toEqual(["t1"]);
    // 終わっていない統合チケットも、あわせて見る
    expect(seenOf([t("t1", { status: "done" }), t("t2", PROMOTE)])).toEqual(["t2", "t1"]);
    // PR を持たない公開のチケット（作業ブランチも PR もない）と、abandoned のものは見ない
    expect(seenOf([t("t1", { status: "done", branch: undefined })])).toEqual([]);
    expect(seenOf([t("t1", { status: "abandoned" })])).toEqual([]);
  });
});

describe("release の場面で見る先端（releaseTipOf）", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const of = (over: Partial<ReleaseTipFacts> = {}) =>
    releaseTipOf({
      done: false,
      promote: false,
      branch: "t2",
      remote: true,
      fetch: "ok",
      tracked: A,
      local: B,
      ...over,
    });

  it("終わっていないチケットは、取り込んだ作業ブランチの先端を見る。リモートがなければ手元の先端", () => {
    expect(of()).toEqual({ sha: A, branch: "t2", on: "work" });
    expect(of({ remote: false, tracked: undefined })).toEqual({ sha: B, branch: "t2", on: "work" });
    expect(of({ branch: undefined })).toEqual({ reason: "The ticket has no work branch" });
    expect(of({ tracked: undefined })).toEqual({
      reason: "Cannot read the latest commit of branch t2",
    });
  });

  it("取り込めなかったときは、追跡 ref が残っていても今の先端とみなさず、理由を返す（統合チケットと done のチケットも同じ）", () => {
    const failed = { fetch: { failed: "git fetch origin t2 failed: timeout" } };
    for (const over of [{}, { promote: true }, { done: true }])
      expect(of({ ...failed, ...over })).toEqual({
        reason:
          "Cannot fetch t2, so its current tip is unknown (git fetch origin t2 failed: timeout)",
      });
  });

  it("リモートにないとわかったブランチは、統合チケットの from だけ手元の先端を見て、残った追跡 ref は見ない", () => {
    expect(of({ fetch: "missing", promote: true })).toEqual({ sha: B, branch: "t2", on: "work" });
    expect(of({ fetch: "missing", promote: true, local: undefined })).toEqual({
      reason: "Cannot read the latest commit of branch t2",
    });
    expect(of({ fetch: "missing" })).toEqual({
      reason: "Work branch t2 is not on the remote (push it first)",
    });
  });

  it("done のチケットは、base の今の先端を見る（統合チケットでも、手元の先端は見ない）", () => {
    expect(of({ done: true, branch: "main" })).toEqual({ sha: A, branch: "main", on: "base" });
    expect(of({ done: true, branch: "main", remote: false })).toEqual({
      sha: B,
      branch: "main",
      on: "base",
    });
    for (const promote of [false, true])
      expect(of({ done: true, promote, branch: "main", fetch: "missing" })).toEqual({
        reason: "Base branch main is not on the remote",
      });
  });
});

describe("覚えた結果の差分（withoutCommand・withResult）", () => {
  const r = (sha: string, command: string[], tree = "t"): StoredResult => ({
    sha,
    tree,
    command,
    code: 0,
    tail: "",
    at: "2027-01-02T00:00:00.000Z",
  });
  const scan = ["mise", "run", "scan"];

  it("withoutCommand は、そのコマンドの結果だけを除き、除くものがなければ同じ配列を返す（書かない印）", () => {
    const results = [r("a", scan), r("a", ["x"]), r("b", scan)];
    expect(withoutCommand(results, scan)).toEqual([r("a", ["x"])]);
    expect(withoutCommand(results, ["y"])).toBe(results);
  });

  it("withResult は、同じ先の同じコマンドの前の結果を置き換え、ほかの結果は残す", () => {
    const results = [r("a", scan), r("a", ["x"]), r("b", scan, "u")];
    const fresh = { ...r("a", scan), at: "2027-01-02T01:00:00.000Z" };
    expect(withResult(results, fresh, "sha")).toEqual([r("a", ["x"]), r("b", scan, "u"), fresh]);
    // tree で引く結果は、コミットが違っても同じ tree なら置き換える
    const onTree = r("c", scan, "u");
    expect(withResult(results, onTree, "tree")).toEqual([r("a", scan), r("a", ["x"]), onTree]);
  });
});

describe("リリースのチケットの手に足す dg gate release（withReleaseGate）", () => {
  const step = (over: Partial<NextStep>): NextStep =>
    ({
      ticket: "t2",
      kind: "ready",
      running_run: null,
      commands: ["dg --json --actor agent pr ready t2"],
      ...over,
    }) as NextStep;

  it("PR を出す手とマージを待つ手の最初に置き、ほかの手と、実行中の Run を待つ手は変えない", () => {
    for (const kind of ["ready", "wait_merge"] as const) {
      const got = withReleaseGate(step({ kind }), "s1");
      expect(got.commands[0]).toBe("dg --json --actor agent gate release t2");
      expect(got.commands[1]).toContain("dg checkpoint release s1");
      expect(got.commands.slice(2)).toEqual(["dg --json --actor agent pr ready t2"]);
    }
    for (const kind of ["implement", "review", "fix", "merge_base", "done"] as const)
      expect(withReleaseGate(step({ kind }), "s1")).toEqual(step({ kind }));
    const waiting = step({ running_run: "r1" });
    expect(withReleaseGate(waiting, "s1")).toEqual(waiting);
  });
});

/**
 * 雛形の準備：init・Iteration s1 に t1（done）と t2（リリースの PR のチケット。ラベル release-s1）。
 * t2 を作業ブランチ t2 で claim し、clone A を t2 に checkout して 1 コミット push する（clone A が t2 の worktree）
 */
async function prepareRepo(f: Layout): Promise<void> {
  const actor = { kind: "human" as const, user: "eiki" };
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx = await openContext({ cwd: f.cloneA, actor });
  await runCommand(iterationCreate, ctx, { name: "S1" });
  await runCommand(ticketCreate, ctx, { title: "A" });
  await runCommand(ticketCreate, ctx, { title: "リリース", labels: ["release-s1"] });
  await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
  await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
  await runCommand(ticketClaim, ctx, {
    no_worktree: true,
    ticket: "t2",
    branch: "t2",
    no_run: true,
  });
  await git(f.cloneA, ["checkout", "-qb", "t2"]);
  await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "版を上げる"]);
  await git(f.cloneA, ["push", "-q", "origin", "t2"]);
}

/**
 * 回るたびに回数のファイルに名前を 1 行足し、exit-<名前> のファイルの値（なければ 0）で終わる台本。
 * during-<名前> のファイルがあれば、終わる前にその中身を sh で実行する（回している間のファイルを見る・書き換えるテストが置く）
 */
async function scriptOf(root: string, name: string): Promise<string> {
  const script = path.join(root, `${name}.sh`);
  const during = path.join(root, `during-${name}`);
  await writeFile(
    script,
    `#!/bin/sh\necho ${name} >> '${path.join(root, "check-count")}'\n[ -f '${during}' ] && . '${during}'\nexit $(cat '${path.join(root, `exit-${name}`)}' 2>/dev/null || echo 0)\n`,
    { mode: 0o755 },
  );
  return script;
}

/**
 * config の verify に full（reuse は tree）・scan（never）・fast（commit）を置き、Workflow の verify を assign にした文脈。
 * flow は、割り当て・点検・計画・作業を飛ばして audit から始める形にもできる（flow）
 */
async function withScenes(
  assign: Record<string, string | string[]>,
  flow?: Record<string, unknown>,
) {
  const f = await createFixtureFrom("iteration-scenes", prepareRepo);
  cleanups.push(f.cleanup);
  const human = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
  for (const name of ["full", "scan", "fast"])
    await runCommand(configSet, human, {
      key: `verify.${name}`,
      value: `sh, ${await scriptOf(f.root, name)}`,
    });
  await runCommand(configSet, human, { key: "verify.full.reuse", value: "tree" });
  await runCommand(configSet, human, { key: "verify.scan.reuse", value: "never" });
  if (flow)
    await runCommand(workflowSet, human, {
      definition: { ...writtenForm(human.store.requireWorkflow().resolved), flow },
    });
  await assignVerify(human, assign);
  const ctx = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
  const lines = async () =>
    (await readFile(path.join(f.root, "check-count"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean);
  const setCode = (name: string, n: number) =>
    writeFile(path.join(f.root, `exit-${name}`), String(n));
  const audit = async (scene: "audit" | "publish" = "audit") =>
    (await runCommand(gate, ctx, { scene, target: "s1" })).data as IterationGateView;
  const release = async () =>
    (await runCommand(gate, ctx, { scene: "release", target: "t2" })).data as GateView;
  const pass = (c: CommandContext, stage: string, input: Record<string, unknown> = {}) =>
    runCommand(checkpoint, c, { stage, targets: ["s1"], ...input });
  const records = () =>
    (ctx.store.require("iteration", "s1").data.checkpoints ?? []).map((r) => r.name);
  /** 検証 name を回している間に sh で実行する文を置く（空なら外す） */
  const during = (name: string, sh: string) => writeFile(path.join(f.root, `during-${name}`), sh);
  /** 対象 key（チケットか Iteration の ID）の覚えた結果のファイルと、その中身（名前の並び） */
  const recordFile = (key: string) => path.join(ctx.repo.localDir, "checks", `${key}.json`);
  const remembered = async (file: string) =>
    (JSON.parse(await readFile(file, "utf8")) as { results: StoredResult[] }).results.map(
      (r) => r.name ?? r.command.join(" "),
    );
  return {
    f,
    ctx,
    lines,
    setCode,
    audit,
    release,
    pass,
    records,
    during,
    recordFile,
    remembered,
  };
}

describe("dg gate audit・release・publish（Iteration の場面と release の場面）", () => {
  it("audit は base の今の先端を一時の worktree で検証して覚え、base が進むまで回し直さない。一時の worktree は残さない", async () => {
    const { f, ctx, lines, audit } = await withScenes({ audit: "fast" });
    const worktrees = async () => (await git(f.cloneA, ["worktree", "list"])).stdout;
    const before = await worktrees();
    const tip = await revOf(f.cloneA, "origin/main");
    const first = await audit();
    expect(first).toMatchObject({
      iteration: "s1",
      scene: "audit",
      base: "main",
      sha: tip,
      passed: true,
    });
    expect(first.conditions).toHaveLength(1);
    expect(first.conditions[0]!.detail).toMatch(
      /^The verification of the audit scene passed on commit [0-9a-f]{8}: fast \(sh .*fast\.sh\) passed in \d+ s \(ran in a temporary worktree at the tip of main, which dg removed afterwards\)$/,
    );
    expect(await worktrees()).toBe(before);
    expect((await audit()).conditions[0]!.detail).toContain(
      "reused the result remembered for this commit and command, run at the audit scene",
    );
    expect(await lines()).toEqual(["fast"]);
    // ほかの clone が base を進めると、取り込んだ新しい先端で回し直す
    const moved = await pushToMainFromB(f, "a.txt", "1");
    expect(await audit()).toMatchObject({ sha: moved, passed: true });
    expect(await lines()).toEqual(["fast", "fast"]);
    // チケットを渡すと、Iteration が見つからない
    expect(await rejected(runCommand(gate, ctx, { scene: "audit", target: "t1" }))).toBeDefined();
  });

  it("割り当てのない場面は何も回さずに通り、config にない名前を指す場面は場所を示して通さない", async () => {
    const { ctx, f, lines, audit } = await withScenes({ release: "fast" });
    expect(await audit()).toMatchObject({ passed: true, sha: null, base: null });
    expect((await audit("publish")).conditions[0]).toMatchObject({ unassigned: true });
    // 指された名前を config から直に消す（dg config unset は拒む）
    const file = path.join(ctx.repo.dataDir, "workflow.yaml");
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(/release: fast/, "release: fast\n  publish: ghost"),
    );
    const reopened = await openContext({ cwd: f.cloneA, actor: ctx.actor });
    const view = (await runCommand(gate, reopened, { scene: "publish", target: "s1" }))
      .data as IterationGateView;
    expect(view.passed).toBe(false);
    expect(view.conditions[0]!.detail).toContain(
      "verify.publish: ghost is not a name under verify in config.yaml",
    );
    expect(await lines()).toEqual([]);
  });

  it("リリースの PR の先端で通った full（tree）は、squash マージの後の base で回し直さず、scan（never）は毎回回す。commit の検証はコミットが違えば回し直す", async () => {
    const { f, lines, audit, release } = await withScenes({
      release: ["full", "fast"],
      publish: ["full", "fast", "scan"],
    });
    const tip = await revOf(f.cloneA, "HEAD");
    expect(await release()).toMatchObject({
      ticket: "t2",
      scene: "release",
      sha: tip,
      passed: true,
    });
    expect(await lines()).toEqual(["full", "fast"]);
    // squash マージ：base に、PR の先端と同じ tree の別のコミットができる
    const squash = (
      await git(f.cloneA, ["commit-tree", `${tip}^{tree}`, "-p", "origin/main", "-m", "squash"])
    ).stdout.trim();
    await git(f.cloneA, ["push", "-q", "origin", `${squash}:refs/heads/main`]);
    const published = await audit("publish");
    expect(published).toMatchObject({ scene: "publish", base: "main", sha: squash, passed: true });
    expect(published.conditions[0]!.detail).toMatch(
      /full \(.*\) passed \(reused the result remembered for this tree and command, run at the release scene\); fast \(.*\) passed in \d+ s; scan \(.*\) passed in \d+ s/,
    );
    expect(await lines()).toEqual(["full", "fast", "fast", "scan"]);
    // もう一度：full と fast は覚えた結果を使い、scan だけを回し直す
    expect((await audit("publish")).passed).toBe(true);
    expect(await lines()).toEqual(["full", "fast", "fast", "scan", "scan"]);
    // tree が変われば full も回し直す
    await pushToMainFromB(f, "b.txt", "1");
    expect((await audit("publish")).passed).toBe(true);
    expect(await lines()).toEqual(["full", "fast", "fast", "scan", "scan", "full", "fast", "scan"]);
  });

  it("done のチケットの dg gate release は、base の今の先端を一時の worktree で検証する（リリースの PR が先にマージされた後）", async () => {
    const { f, ctx, lines, release } = await withScenes({ release: "fast" });
    expect((await release()).passed).toBe(true);
    const merged = await pushToMainFromB(f, "merged.txt", "1");
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "マージ済み" });
    const view = await release();
    expect(view).toMatchObject({ ticket: "t2", scene: "release", sha: merged, passed: true });
    expect(view.conditions[0]!.detail).toMatch(
      /fast \(.*\) passed in \d+ s \(ran in a temporary worktree at the tip of main, which dg removed afterwards: t2 is done, so the release scene looks at the tip of its base\)$/,
    );
    expect(await lines()).toEqual(["fast", "fast"]);
  });

  it("作業ブランチを取り込めないときは、手元に追跡 ref が残っていても dg gate release を通さない（覚えた結果も使わない）", async () => {
    const { f, lines, release } = await withScenes({ release: "fast" });
    expect((await release()).passed).toBe(true);
    const url = (await git(f.cloneA, ["remote", "get-url", "origin"])).stdout.trim();
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "no-such-remote")]);
    const view = await release();
    expect(view).toMatchObject({ passed: false, sha: null });
    expect(view.conditions[0]!.detail).toMatch(
      /^The verification of the release scene cannot be run: Cannot fetch t2, so its current tip is unknown \(git fetch origin t2 failed: /,
    );
    await git(f.cloneA, ["remote", "set-url", "origin", url]);
    expect((await release()).passed).toBe(true);
    expect(await lines()).toEqual(["fast"]);
  });
});

describe("覚えた結果のファイル（never の結果を起動の前に除き、書くときは読み直して差分だけを当てる）", () => {
  it("never の検証は、起動の前に前の「通った」をファイルから除く：回している途中で止められても、落ちても、古い結果が残らない", async () => {
    const s = await withScenes({ release: "scan" });
    const file = s.recordFile("t2");
    expect((await s.release()).passed).toBe(true);
    expect(await s.remembered(file)).toEqual(["scan"]);
    // 回している間のファイルを写す：ここで dg が止められたら、残るのはこの中身
    const seen = path.join(s.f.root, "seen.json");
    await s.during("scan", `cp '${file}' '${seen}'\n`);
    await s.setCode("scan", 1);
    expect((await s.release()).passed).toBe(false);
    expect(await s.remembered(seen)).toEqual([]);
    expect(await s.remembered(file)).toEqual([]);
  });

  it("回している間にほかの dg gate が足した結果を消さず、ほかの回が除いた結果を書き戻さない", async () => {
    const s = await withScenes({ release: ["scan", "fast"] });
    const file = s.recordFile("t2");
    const tip = await revOf(s.f.cloneA, "HEAD");
    const other: StoredResult = {
      sha: tip,
      command: ["other"],
      code: 0,
      tail: "",
      at: "2027-01-02T00:00:00.000Z",
      name: "other",
    };
    // 1 回目：scan が通り、fast が落ちる（覚えるのは scan だけ）
    await s.setCode("fast", 1);
    expect((await s.release()).passed).toBe(false);
    expect(await s.remembered(file)).toEqual(["scan"]);
    // 2 回目：fast を回している間に、並行の回が scan の結果を除き（落ちた never）、別の結果を足したことにする。
    // この回は始めに読んだ写し（古い scan を含む）を書き戻さず、自分の fast だけを足す
    await s.setCode("fast", 0);
    await s.during("fast", `printf '%s' '${JSON.stringify({ results: [other] })}' > '${file}'\n`);
    expect((await s.release()).passed).toBe(true);
    expect(await s.remembered(file)).toEqual(["other", "fast"]);
    // scan の結果は除かれたままなので、関所は通さない
    expect(await rejected(s.pass(s.ctx, "release"))).toMatchObject({
      code: "REJECTED",
      message: expect.stringMatching(/release scene \(scan\) has no passing result/),
    });
    // 3 回目：never の scan が落ちるときも、回している間に足された結果は残す
    await s.during("fast", "");
    await s.during("scan", `printf '%s' '${JSON.stringify({ results: [other] })}' > '${file}'\n`);
    await s.setCode("scan", 1);
    expect((await s.release()).passed).toBe(false);
    expect(await s.remembered(file)).toEqual(["other"]);
  });
});

describe("audit と release の関所は、場面の検証が今の先端で通っていなければ記録せずに拒む", () => {
  const refused = (what: RegExp) => ({
    code: "REJECTED",
    message: expect.stringMatching(what),
  });

  it("audit の入る関所：通っていなければ人の呼び出しも拒み、dg gate audit を示す。enter が anyone のボードでも同じ。通した後は記録する", async () => {
    const { ctx, pass, records, audit, lines } = await withScenes(
      { audit: "full" },
      { audit: { enter: "anyone", decide: "anyone" } },
    );
    const agent = await asAgent(ctx);
    for (const c of [agent, ctx]) {
      const rejection = await rejected(pass(c, "audit", { enter: true }));
      expect(rejection).toMatchObject(
        refused(
          /^The entry checkpoint of audit is not passed, and nothing was recorded: the verification of the audit scene \(full\) has no passing result remembered for the current tip of main \([0-9a-f]{8}\)$/,
        ),
      );
      expect(rejection!.detail).toContain("Run dg --json --actor agent gate audit s1");
    }
    expect(records()).toEqual([]);
    // 関所は検証を回さない
    expect(await lines()).toEqual([]);
    expect((await audit()).passed).toBe(true);
    await pass(agent, "audit", { enter: true });
    expect(records()).toEqual(["audit.enter"]);
    expect(await lines()).toEqual(["full"]);
  });

  it("やり直しの audit：入る関所を通した後に base が進むと、終わりの関所が拒む（入る関所は返らない）。新しい先端で通すと記録する", async () => {
    const { f, ctx, pass, records, audit } = await withScenes({ audit: "fast" });
    await audit();
    await pass(ctx, "audit", { enter: true });
    await pass(ctx, "audit");
    expect(records()).toEqual(["audit.enter", "audit"]);
    // audit の後にチケットがマージされて base が進んだ：もう一度の audit は、終わりの関所だけを通る
    await pushToMainFromB(f, "late.txt", "1");
    expect(await rejected(pass(ctx, "audit"))).toMatchObject(
      refused(/^The audit checkpoint is not passed, and nothing was recorded: .*\(fast\)/),
    );
    expect(records()).toEqual(["audit.enter", "audit"]);
    await audit();
    await pass(ctx, "audit");
    expect(records()).toEqual(["audit.enter", "audit", "audit"]);
  });

  it("入る関所の記録なしで進んだ Iteration（終わりの関所だけを通す）でも、終わりの関所が拒む", async () => {
    const { ctx, pass, records } = await withScenes({ audit: "fast" });
    expect(await rejected(pass(ctx, "audit"))).toMatchObject({ code: "REJECTED" });
    expect(records()).toEqual([]);
  });

  it("検証が落ちれば覚えないので、関所は拒み続ける", async () => {
    const { ctx, pass, audit, setCode, records } = await withScenes({ audit: "fast" });
    await setCode("fast", 1);
    expect((await audit()).passed).toBe(false);
    expect(await rejected(pass(ctx, "audit", { enter: true }))).toMatchObject({ code: "REJECTED" });
    expect(records()).toEqual([]);
  });

  it("割り当てのないボードは、検証を見ずに今と同じに通す", async () => {
    const { ctx, pass, records, lines } = await withScenes({ merge: "fast" });
    await pass(ctx, "audit", { enter: true });
    await pass(ctx, "audit");
    await pass(ctx, "release");
    expect(records()).toEqual(["audit.enter", "audit", "release"]);
    expect(await lines()).toEqual([]);
  });

  it("release の関所：リリースのチケットの今の先端で通っていなければ拒み、dg gate release を示す。先端が進めば拒み直す。入る関所は見ない", async () => {
    const { f, ctx, pass, records, release } = await withScenes({ release: "full" });
    await pass(ctx, "release", { enter: true });
    const rejection = await rejected(pass(ctx, "release"));
    expect(rejection).toMatchObject(
      refused(
        /^The release checkpoint is not passed, and nothing was recorded: the verification of the release scene \(full\) has no passing result remembered for the current tip of t2 \([0-9a-f]{8}, t2\)$/,
      ),
    );
    expect(rejection!.detail).toContain("Run dg --json --actor agent gate release t2");
    expect((await release()).passed).toBe(true);
    // 通した後に先端が進む（tree も変わる）と、その先端では通っていない
    await writeFile(path.join(f.cloneA, "CHANGELOG.md"), "x\n");
    await git(f.cloneA, ["add", "CHANGELOG.md"]);
    await git(f.cloneA, ["commit", "-q", "-m", "直し"]);
    await git(f.cloneA, ["push", "-q", "origin", "t2"]);
    expect(await rejected(pass(ctx, "release"))).toMatchObject({ code: "REJECTED" });
    expect((await release()).passed).toBe(true);
    await pass(ctx, "release");
    expect(records()).toEqual(["release.enter", "release"]);
  });

  it("release の場面に割り当てがあるのに、作業ブランチのあるリリースのチケットがなければ拒む", async () => {
    const { ctx, pass } = await withScenes({ release: "full" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned", override: "やめる" });
    expect(await rejected(pass(ctx, "release"))).toMatchObject(
      refused(/s1 has no release PR's ticket \(a ticket labeled release-s1 that is not a promote/),
    );
  });

  it("release の関所：作業ブランチを取り込めないときは、手元の古い追跡 ref で通さずに拒む。取り込めるようになれば通す", async () => {
    const { f, ctx, pass, records, release } = await withScenes({ release: "full" });
    expect((await release()).passed).toBe(true);
    const url = (await git(f.cloneA, ["remote", "get-url", "origin"])).stdout.trim();
    await git(f.cloneA, ["remote", "set-url", "origin", path.join(f.root, "no-such-remote")]);
    const rejection = await rejected(pass(ctx, "release"));
    expect(rejection).toMatchObject(
      refused(
        /^The release checkpoint is not passed, and nothing was recorded: the tip to look at for t2 cannot be read \(Cannot fetch t2, so its current tip is unknown /,
      ),
    );
    expect(rejection!.detail).toContain("dg --json --actor agent gate release t2");
    await git(f.cloneA, ["remote", "set-url", "origin", url]);
    await pass(ctx, "release");
    expect(records()).toEqual(["release"]);
  });

  it("リリースの PR が関所より先にマージされた（チケットが done）：マージ後の base の先端を見る。tree で使い回す検証は、PR の先端で通っていればそのまま通す", async () => {
    const { f, ctx, pass, records, release, lines } = await withScenes({ release: "full" });
    const tip = await revOf(f.cloneA, "HEAD");
    expect((await release()).passed).toBe(true);
    // squash マージ：base に、PR の先端と同じ tree の別のコミットができ、チケットは done になる
    const squash = (
      await git(f.cloneA, ["commit-tree", `${tip}^{tree}`, "-p", "origin/main", "-m", "squash"])
    ).stdout.trim();
    await git(f.cloneA, ["push", "-q", "origin", `${squash}:refs/heads/main`]);
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "マージ済み" });
    await pass(ctx, "release");
    expect(records()).toEqual(["release"]);
    expect(await lines()).toEqual(["full"]);
  });

  it("リリースの PR が先にマージされ、base の先端で通った結果がなければ拒み、dg gate release <done のチケット> を示す。回せば通せる", async () => {
    const { f, ctx, pass, records, release, lines } = await withScenes({ release: "fast" });
    const merged = await pushToMainFromB(f, "merged.txt", "1");
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "マージ済み" });
    const rejection = await rejected(pass(ctx, "release"));
    expect(rejection).toMatchObject(
      refused(
        new RegExp(
          `the verification of the release scene \\(fast\\) has no passing result remembered for the current tip of main, the base of t2, which is done \\(${merged.slice(0, 8)}\\)$`,
        ),
      ),
    );
    // 示すコマンドは、済んだリリースの PR を作り直させず、そのまま打てば抜けられる
    expect(rejection!.detail).toContain("Run dg --json --actor agent gate release t2");
    expect(rejection!.detail).not.toContain("File and claim");
    expect(records()).toEqual([]);
    expect(await release()).toMatchObject({ sha: merged, passed: true });
    await pass(ctx, "release");
    expect(records()).toEqual(["release"]);
    expect(await lines()).toEqual(["fast"]);
  });

  it("never の検証は、その先端で最後に回した回が通っていれば関所が通し、回し直して落ちれば拒む", async () => {
    const { ctx, pass, release, setCode, lines, records } = await withScenes({ release: "scan" });
    expect((await release()).passed).toBe(true);
    // 関所は回さずに、覚えた結果を見る
    await setCode("scan", 1);
    expect((await release()).passed).toBe(false);
    expect(await lines()).toEqual(["scan", "scan"]);
    expect(await rejected(pass(ctx, "release"))).toMatchObject({ code: "REJECTED" });
    await setCode("scan", 0);
    expect((await release()).passed).toBe(true);
    await pass(ctx, "release");
    expect(records()).toEqual(["release"]);
    expect(await lines()).toEqual(["scan", "scan", "scan"]);
  });
});

describe("次の手が返す dg gate のコマンド", () => {
  /** 割り当て・点検・計画・作業を飛ばして、audit から始まる流れ */
  const FROM_AUDIT = { skip: ["assign", "check", "plan", "work"] };
  const flowOf = async (ctx: CommandContext) =>
    (await runCommand(flowNext, ctx, { targets: ["s1"] })).data as FlowNext;
  const GATE = "dg --json --actor agent gate audit s1";

  it("dg flow next は、audit の入る関所の返しと、段階の中身の手の最初に dg gate audit を返す。やり直しの audit でも返す", async () => {
    const { f, ctx, pass, audit } = await withScenes({ audit: "fast" }, FROM_AUDIT);
    const entering = await flowOf(ctx);
    expect(entering).toMatchObject({ stage: { name: "audit" }, enter: true, commands: [GATE] });
    await audit();
    await pass(ctx, "audit", { enter: true });
    const steps = await flowOf(ctx);
    expect(steps).toMatchObject({ stage: { name: "audit" }, enter: false });
    expect(steps.commands[0]).toBe(GATE);
    expect(steps.commands[1]).toContain("ticket list --label audit-s1");
    // audit を終えた後に、別のチケットが done になる：audit が入る関所なしで戻り、その手の最初にも返す
    await pass(ctx, "audit");
    expect((await flowOf(ctx)).stage.name).toBe("release");
    await runCommand(ticketCreate, ctx, { title: "後から" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t3"] });
    await runCommand(ticketMove, ctx, { ticket: "t3", status: "done", override: "PR なし" });
    await pushToMainFromB(f, "late.txt", "1");
    const again = await flowOf(ctx);
    expect(again).toMatchObject({ stage: { name: "audit" }, enter: false });
    expect(again.commands[0]).toBe(GATE);
  });

  it("audit の場面に割り当てのないボードの dg flow next は、今と同じ手を返す", async () => {
    const { ctx, pass } = await withScenes({ release: "fast" }, FROM_AUDIT);
    expect(await flowOf(ctx)).toMatchObject({ enter: true, commands: [] });
    await pass(ctx, "audit", { enter: true });
    expect((await flowOf(ctx)).commands).toEqual([
      "dg --json --actor agent ticket list --label audit-s1",
    ]);
  });

  it("dg next は、リリースのチケットのマージを待つ手の最初に dg gate release を返し、release の場面に割り当てのないボードでは返さない", async () => {
    // PR を使わない形で、見直しを判定しない段のチケットを review に進めると、マージを待つ手になる
    const waiting = async (assign: Record<string, string>) => {
      const { ctx, f } = await withScenes(assign);
      await runCommand(configSet, ctx, { key: "review.mode", value: "local" });
      await runCommand(ticketUpdate, ctx, { ticket: "t2", gate: "low" });
      await runCommand(ticketMove, ctx, { ticket: "t2", status: "review", override: "ready" });
      const reopened = await openContext({ cwd: f.cloneA, actor: ctx.actor });
      return (await runCommand(next, reopened, { ticket: "t2" })).data as NextStep;
    };
    const step = await waiting({ release: "full" });
    expect(step.kind).toBe("wait_merge");
    expect(step.commands[0]).toBe("dg --json --actor agent gate release t2");
    expect(step.commands[2]).toBe("dg --json --actor agent gate merge t2");

    const plain = await waiting({ audit: "full" });
    expect(plain.kind).toBe("wait_merge");
    expect(plain.commands.join("\n")).not.toContain("gate release");
  });
});
