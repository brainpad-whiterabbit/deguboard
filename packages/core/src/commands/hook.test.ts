import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFixtureFrom,
  removeRemotes,
  revOf,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import type { Run } from "../model/run.js";
import { withWrite } from "../git/write.js";
import { toIsoDateTime } from "../model/common.js";
import { unfixedLightLines } from "../run/findings.js";
import {
  bindTranscript,
  peekRunningRuns,
  putPendingReview,
  putPendingRetryReasons,
  putReviewRound,
  readReviewRounds,
  readTranscriptPaths,
  startRun,
} from "../run/record.js";
import { putListedRound, readReviewFindings } from "../run/review-list.js";
import { runPath } from "../storage/paths.js";
import { hooksOf } from "../agents/index.js";
import { openContext, openContextFor } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { hook, hookTiming, parseMarker, type HookView } from "./hook.js";
import { NO_LOCAL_COMMIT_ERROR } from "./hook-run-judge.js";
import { readHookInput, recordHookWarnings } from "./hook-records.js";
import { advancesPrOutsideDg, GH_PR_DENIED, touchesDataDir } from "./pre-tool-use.js";
import {
  crashedSubagentRunAt,
  runFinish,
  runList,
  runRetryReason,
  runReviewResult,
  runStart,
  type RunView,
} from "./run.js";
import { STALE_SESSION_ERROR } from "./run-close-judge.js";
import { brief } from "./brief.js";
import { hookKindsOf, pruneHookSessions, takeHookWarnings } from "./hook-sessions.js";
import { next, type NextStep } from "./next.js";
import { configSet } from "./config.js";
import { commit, init } from "./setup.js";
import { sync } from "./sync.js";
import { asHuman, openForInit } from "../../test/helpers/commands-context.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketUpdate } from "./ticket.js";
import { runGit } from "../git/run.js";
import { OperationError } from "../errors.js";

/**
 * ロックを取りに行く直前にテストが差し込む処理。ロックの名前を渡して呼び、投げればそのロックを取れなかったことになる（t1593）。
 * 返した Promise は待つので、ロックの前に別のプロセスの操作が割り込んだ形も作れる（t1612）
 */
const lockSeam = vi.hoisted(() => ({
  onLock: undefined as ((name: string) => void | Promise<void>) | undefined,
}));

vi.mock("../git/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../git/lock.js")>();
  return {
    ...actual,
    withLock: (async (localDir, name, fn, options) => {
      await lockSeam.onLock?.(name);
      return actual.withLock(localDir, name, fn, options);
    }) as typeof actual.withLock,
  };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  hookTiming.settleMs = 3000;
  hookTiming.pollMs = 100;
  hookTiming.onWait = undefined;
  hookTiming.onGiveUp = undefined;
  lockSeam.onLock = undefined;
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const SESSION = "s-parent";

/** init・チケット 2 つ・設定・commit まで済ませた雛形の準備（テストファイルで 1 度だけ走る） */
async function prepareRepo(f: Layout): Promise<void> {
  const actor = { kind: "agent" as const, user: "eiki" };
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
  await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
  await runCommand(configSet, asHuman(ctx), { key: "commit.mode", value: "each" });
  await runCommand(configSet, asHuman(ctx), { key: "metrics.read_transcripts", value: "true" });
  await runCommand(commit, ctx, {});
}

/**
 * prepareRepo を済ませた雛形から写した、チケット t1・t2 があるリポジトリの文脈。HOME は一時ディレクトリ。
 * 既定はデータのリモートのない雛形で、フックと Run の開閉を書き込みのたびの取り込みと push なしで確かめる（SY-6）。
 * withRemote は作業ブランチの push（手直しの Run を閉じる最後の push）を確かめるテストだけが使う
 */
async function prepared(withRemote = false) {
  const f = withRemote
    ? await createFixtureFrom("prepared", prepareRepo)
    : await createFixtureFrom("prepared-local", async (l) => {
        await prepareRepo(l);
        await removeRemotes(l.cloneA);
      });
  cleanups.push(f.cleanup);
  const actor = { kind: "agent" as const, user: "eiki" };
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  ctx.config = ctx.store.config;
  const home = await mkdtemp(path.join(os.tmpdir(), "dg-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  ctx.env = { HOME: home };
  const projectDir = path.join(home, ".claude", "projects", "d");
  const parent = path.join(projectDir, `${SESSION}.jsonl`);
  const subagent = (id: string) => path.join(projectDir, SESSION, "subagents", `agent-${id}.jsonl`);
  return { ctx, home, parent, subagent };
}

const call = async (ctx: CommandContext, event: string, payload: Record<string, unknown>) => {
  const r = await runCommand(hook, ctx, { event, payload });
  return { view: r.data as HookView, warnings: r.warnings };
};

const launched = (parent: string, agentId: string, prompt: string) => ({
  session_id: SESSION,
  transcript_path: parent,
  tool_name: "Agent",
  tool_input: { prompt, description: "x" },
  tool_response: { status: "async_launched", agentId, resolvedModel: "claude-test-1" },
});

/**
 * サブエージェントが Bash で dg を呼んだ記録の 2 行（呼び出しと結果）。output は結果の文（--json の JSON か人向けの出力）。
 * 本物の記録と同じく、結果は tool_use_id で呼び出しに結び付く
 */
let callSeq = 0;
function bashCall(command: string, output: string): unknown[] {
  const id = `toolu_${++callSeq}`;
  return [
    {
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: {
        id: `c${callSeq}`,
        content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
      },
    },
    {
      type: "user",
      timestamp: new Date().toISOString(),
      message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] },
    },
  ];
}

/** サブエージェントの記録。最初の行が頼んだ文、続けて extra の行と応答 2 つ（開始の前の時刻も含む） */
async function subagentRecord(
  file: string,
  prompt: string,
  tokens: number,
  extra: unknown[] = [],
  tail: unknown[] = [],
) {
  const line = (id: string, ms: number) => ({
    type: "assistant",
    timestamp: new Date(Date.now() + ms).toISOString(),
    message: {
      id,
      model: "claude-test-1",
      content: "答え",
      usage: {
        input_tokens: tokens,
        output_tokens: tokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  const first = { type: "user", timestamp: new Date().toISOString(), message: { content: prompt } };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    [first, ...extra, line("m1", -60_000), line("m2", 0), ...tail]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
}

describe("フックの印", () => {
  it("最初の空でない行の deguboard: ticket=<id> step=<step> だけを印と読む", () => {
    expect(parseMarker("\ndeguboard: ticket=t12 step=review\n\n本文")).toEqual({
      ticket: "t12",
      step: "review",
    });
    expect(parseMarker("本文\ndeguboard: ticket=t12 step=review")).toBeUndefined();
    expect(parseMarker("deguboard: ticket=x step=review")).toBeUndefined();
    expect(parseMarker("deguboard: ticket=t1")).toBeUndefined();
  });
});

describe("dg hook（AG-9・RN-7）", () => {
  it("SessionStart は以後の Bash の環境に export 付きで主体・セッション ID・記録のパスを書く", async () => {
    const { ctx, home, parent } = await prepared();
    const envFile = path.join(home, "env.sh");
    ctx.env = { ...ctx.env, CLAUDE_ENV_FILE: envFile };
    const { view } = await call(ctx, "SessionStart", {
      session_id: SESSION,
      transcript_path: parent,
      source: "startup",
    });
    expect(view.done).toHaveLength(1);
    expect(await readFile(envFile, "utf8")).toBe(
      [
        "export DEGUBOARD_ACTOR=agent",
        `export DEGUBOARD_SESSION='${SESSION}'`,
        `export DEGUBOARD_TRANSCRIPT='${parent}'`,
        "",
      ].join("\n"),
    );
  });

  it("PostToolUse（Agent）は印のある呼び出しだけ Run を開き、記録の場所をサブエージェントの記録にする。印がなければ何もしない", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", "調べもの"));
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);
    const { view } = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=review\n\n見直す"),
    );
    expect(view.done).toEqual([expect.stringContaining("Opened the review Run")]);
    const [run] = await peekRunningRuns(ctx.repo);
    expect(run).toMatchObject({
      ticket: "t1",
      step: "review",
      agent: "claude-code",
      model: "claude-test-1",
      session: SESSION,
    });
    expect((await readTranscriptPaths(ctx.repo)).get(run!.id)).toBe(subagent("a1"));
    // 同じチケットと step の二重起動は開かずに警告する（フックは失敗にしない）
    const again = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t1 step=review"),
    );
    expect(again.warnings).toEqual([expect.stringContaining("Could not open the review Run")]);
    // 印のチケットがなければ警告する
    const missing = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a3", "deguboard: ticket=t99 step=review"),
    );
    expect(missing.warnings).toEqual([
      expect.stringContaining("The marked ticket t99 was not found"),
    ]);
  });

  it("別のセッションで開いたままの見直しの Run は、印 step=review の起動が interrupted で閉じてから新しい Run を開き、run review-result は新しい Run に書く（RN-6・RN-9）", async () => {
    const { ctx, parent, subagent } = await prepared();
    // 落ちたセッション s-old の見直しの Run が開いたまま残っている
    const stale = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "review",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    const { view, warnings } = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=review\n\n見直す"),
    );
    expect(warnings).not.toContainEqual(expect.stringContaining("Could not open the review Run"));
    expect(view.done).toEqual([
      `Closed the review Run ${stale.id} for t1 with interrupted`,
      expect.stringMatching(/^Opened the review Run r\S+ for t1$/),
    ]);
    const [fresh] = await peekRunningRuns(ctx.repo);
    expect(fresh).toMatchObject({ ticket: "t1", step: "review", session: SESSION });
    expect((await readTranscriptPaths(ctx.repo)).get(fresh!.id)).toBe(subagent("a1"));
    const closed = ((await runCommand(runList, ctx, {})).data as RunView[]).find(
      (r) => r.id === stale.id,
    );
    expect(closed).toMatchObject({
      result: "interrupted",
      error: STALE_SESSION_ERROR,
      running: false,
      review: null,
    });
    // 見直し役の結果は新しい Run に書く
    const written = (await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 1, light: 0 }))
      .data as Run;
    expect(written).toMatchObject({
      id: fresh!.id,
      review: { heavy: 1, light: 0, passed: false },
    });
    // セッションの分からない Run（フックのない環境で開いたもの）は、落ちた残りと決められないので閉じない
    await runCommand(runStart, ctx, { ticket: "t2", step: "review", agent: "claude-code" });
    const unknown = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t2 step=review"),
    );
    expect(unknown.warnings).toContainEqual(
      expect.stringContaining("Could not open the review Run"),
    );
  });

  it("前景の起動で、見直し役が別のセッションの古い見直しの Run に書いた結果は、古い Run から外して新しい Run に結び付ける。起動より前に書かれた結果は古い Run に残す（RN-9）", async () => {
    const { ctx, parent, subagent } = await prepared();
    const stale = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "review",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    // 前景の見直し役は終わってから PostToolUse が来るので、動いている間の review-result は古い Run に書かれる
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await subagentRecord(subagent("a1"), prompt, 2);
    const written = (
      await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 1, passed: true })
    ).data as Run;
    expect(written.id).toBe(stale.id);
    const completed = (agentId: string, p: string) => ({
      ...launched(parent, agentId, p),
      tool_response: {
        status: "completed",
        agentId,
        resolvedModel: "claude-test-1",
        totalDurationMs: 90_000,
        content: [{ type: "text", text: "指摘はない" }],
      },
    });
    const { view } = await call(ctx, "PostToolUse", completed("a1", prompt));
    expect(view.done).toContainEqual(expect.stringContaining("kept pending"));
    const runs = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(runs.find((r) => r.id === stale.id)).toMatchObject({
      result: "interrupted",
      review: null,
    });
    expect(runs.find((r) => r.id !== stale.id)).toMatchObject({
      result: "success",
      running: false,
      review: { heavy: 0, light: 1, passed: true },
    });

    // 落ちたセッションの見直し役が起動より前に書いた結果は、その Run のものとして残す
    const old = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "review",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    await runCommand(runReviewResult, ctx, { ticket: "t2", heavy: 2, light: 0 });
    const past = new Date(Date.now() - 3600_000);
    await utimes(path.join(ctx.repo.localDir, runPath(old.id)), past, past);
    const prompt2 = "deguboard: ticket=t2 step=review";
    await subagentRecord(subagent("a2"), prompt2, 1);
    await call(ctx, "PostToolUse", completed("a2", prompt2));
    const runs2 = (await runCommand(runList, ctx, { ticket: "t2" })).data as RunView[];
    expect(runs2.find((r) => r.id === old.id)).toMatchObject({
      result: "interrupted",
      review: { heavy: 2, light: 0, passed: false },
    });
    // 新しい Run には結果がないので、閉じずに待つ
    expect(runs2.find((r) => r.id !== old.id)).toMatchObject({ running: true, review: null });
  });

  it("前景の起動でかかった時間が入力にないときは、記録の最初の行の時刻を起動の時刻にし、その後に古い Run に書かれた結果を新しい Run に結び付ける（RN-9）", async () => {
    const { ctx, parent, subagent } = await prepared();
    const stale = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "review",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await subagentRecord(subagent("a1"), prompt, 2);
    // 見直し役は頼んだ文を受け取ってから数秒かけて結果を書く（ファイルの更新時刻は粗い時計なので、同じ瞬間では比べない）
    const firstAt = new Date(Date.now() - 5000).toISOString();
    const [head, ...rest] = (await readFile(subagent("a1"), "utf8")).split("\n");
    await writeFile(
      subagent("a1"),
      [JSON.stringify({ ...JSON.parse(head!), timestamp: firstAt }), ...rest].join("\n"),
    );
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 1, passed: true });
    const { view } = await call(ctx, "PostToolUse", {
      ...launched(parent, "a1", prompt),
      // totalDurationMs のない入力
      tool_response: {
        status: "completed",
        agentId: "a1",
        resolvedModel: "claude-test-1",
        content: [{ type: "text", text: "指摘はない" }],
      },
    });
    expect(view.done).toContainEqual(expect.stringContaining("kept pending"));
    const runs = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(runs.find((r) => r.id === stale.id)).toMatchObject({
      result: "interrupted",
      review: null,
    });
    const fresh = runs.find((r) => r.id !== stale.id)!;
    expect(fresh).toMatchObject({
      result: "success",
      review: { heavy: 0, light: 1, passed: true },
    });
    // 新しい Run の開始も記録の最初の行の時刻（秒まで）
    expect(Date.parse(fresh.started_at)).toBeLessThanOrEqual(Date.parse(firstAt));
    expect(Date.parse(fresh.started_at)).toBeGreaterThan(Date.parse(firstAt) - 1000);
  });

  it("dg sync は、書き終わり待ちで残った別のセッションの見直しの Run を閉じず、同じセッションのものは閉じる（RN-7）", async () => {
    const { ctx, parent } = await prepared();
    hookTiming.settleMs = 60;
    hookTiming.pollMs = 20;
    // 落ちたセッション s-old の見直し役が結果を書いて止まり、書き終わり待ちのまま残った
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    const oldParent = path.join(path.dirname(parent), "s-old.jsonl");
    const oldSub = path.join(path.dirname(parent), "s-old", "subagents", "agent-o1.jsonl");
    await call(ctx, "PostToolUse", { ...launched(oldParent, "o1", prompt), session_id: "s-old" });
    await subagentRecord(oldSub, prompt, 1, [], [{ type: "api-request", id: "q1" }]);
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 2, light: 0 });
    await call(ctx, "SubagentStop", {
      session_id: "s-old",
      agent_id: "o1",
      agent_transcript_path: oldSub,
    });
    const [stale] = await peekRunningRuns(ctx.repo);
    expect(stale!.settling_since).not.toBeNull();
    await appendResponses(oldSub, 1, ["m3"]);

    // 今のセッションの前景の見直し役が、古い Run に今回の結果を書いてから sync を呼ぶ
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
    ctx.env = { ...ctx.env, DEGUBOARD_SESSION: SESSION };
    await runCommand(sync, ctx, {});
    expect((await peekRunningRuns(ctx.repo)).map((r) => r.id)).toEqual([stale!.id]);

    // 同じセッションの sync なら閉じる
    ctx.env = { ...ctx.env, DEGUBOARD_SESSION: "s-old" };
    const synced = await runCommand(sync, ctx, {});
    expect(synced.warnings).toContainEqual(expect.stringContaining("with success"));
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);
  });

  it("同じセッションで同じチケットの見直しの Run を重ねて開くと、前の Run を閉じずに拒否して警告する（SY-5）", async () => {
    const { ctx, parent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=review"));
    const [first] = await peekRunningRuns(ctx.repo);
    const again = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t1 step=review"),
    );
    expect(again.view.done).toEqual([]);
    expect(again.warnings).toEqual([
      expect.stringContaining(
        `Could not open the review Run of t1: Run ${first!.id} of t1 review is running`,
      ),
    ]);
    expect((await peekRunningRuns(ctx.repo)).map((r) => r.id)).toEqual([first!.id]);
    // 前の Run は閉じていない
    const runs = (await runCommand(runList, ctx, {})).data as RunView[];
    expect(runs.filter((r) => !r.running)).toEqual([]);
  });

  it("前景の起動（終わってから返る。SubagentStop が先に来る）は、PostToolUse が Run を開いてその場で閉じ、開始をかかった時間だけ前にする", async () => {
    const { ctx, parent, subagent } = await prepared();
    // 結果を step の事実で決めない step（investigate）で、開閉と時間だけを見る
    const prompt = "deguboard: ticket=t1 step=investigate\n\n調べる";
    await subagentRecord(subagent("a1"), prompt, 3);
    // 先に来る SubagentStop は閉じる Run がないので何もしない
    const stop = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "指摘はない",
    });
    expect(stop.view.done).toEqual([]);
    const { view } = await call(ctx, "PostToolUse", {
      ...launched(parent, "a1", prompt),
      tool_response: {
        status: "completed",
        agentId: "a1",
        resolvedModel: "claude-test-1",
        totalDurationMs: 90_000,
        content: [
          { type: "text", text: "<tools-used-before-summary>Bash</tools-used-before-summary>" },
          { type: "text", text: "指摘はない" },
        ],
      },
    });
    expect(view.done).toEqual([
      expect.stringContaining("Opened the"),
      expect.stringContaining("with success"),
    ]);
    const [run] = (await runCommand(runList, ctx, {})).data as RunView[];
    expect(run).toMatchObject({ result: "success", running: false, usage: { input: 6 } });
    expect(run!.duration_seconds).toBeGreaterThanOrEqual(89);
  });

  it("SubagentStop は印のある Run を記録の全体から数えて閉じ、見直しは結果が記録されていれば success（RN-7・RN-9）", async () => {
    const { ctx, parent, subagent } = await prepared();
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 5);
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 2, passed: true });
    const { view } = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "指摘はない",
    });
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    // 開始の前の応答も、サブエージェントの記録の先頭から数える
    expect(run).toMatchObject({
      result: "success",
      running: false,
      usage: { input: 10 },
      review: { heavy: 0, light: 2, passed: true },
    });
  });

  it("SubagentStop は結果の記録のない見直しの Run を閉じず、止まって待っている印を付けて run list --running に出す（RN-7）", async () => {
    const { ctx, parent, subagent } = await prepared();
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1);
    await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "指摘はない",
    });
    const [run] = (await runCommand(runList, ctx, { running: true })).data as RunView[];
    expect(run).toMatchObject({ ticket: "t1", step: "review", running: true, review: null });
    expect(run!.waiting_since).toEqual(expect.any(String));
  });

  it("SubagentStop は記録の最初の文の印で Run のチケットと step を直す（並べて起動して取り違えたとき）", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=review"));
    await subagentRecord(subagent("a1"), "deguboard: ticket=t2 step=review", 1);
    const { warnings } = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "ok",
    });
    expect(warnings).toContainEqual(expect.stringContaining("to t2 review to match the marker"));
    const runs = (await runCommand(runList, ctx, {})).data as RunView[];
    // 結果を記録していない見直しなので、閉じずに待つ
    expect(runs.map((r) => [r.ticket, r.step, r.running])).toEqual([["t2", "review", true]]);
  });

  it("SubagentStop は手直しの Run を、開始より後の push がなければ閉じずに待ち、SessionEnd が interrupted で閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=fix"));
    await subagentRecord(subagent("a1"), "deguboard: ticket=t1 step=fix", 1);
    await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "直した",
    });
    expect((await peekRunningRuns(ctx.repo))[0]!.waiting_since).not.toBeNull();
    await call(ctx, "SessionEnd", { session_id: SESSION });
    const [run] = (await runCommand(runList, ctx, {})).data as RunView[];
    expect(run).toMatchObject({ step: "fix", result: "interrupted", running: false });
  });

  it("起動のフックが開いた Run がなければ、サブエージェントが自分で開いた Run（記録に ID が出る）を SubagentStop は拾わない（t1303）", async () => {
    const { ctx, parent, subagent } = await prepared();
    // フックが届かない経路（人の run start など）で開いた Run。記録の場所は結び付かず、止まって待っている印も付かない
    const run = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "review",
        agent: "claude-code",
        session: SESSION,
      })
    ).data as Run;
    await subagentRecord(
      subagent("a9"),
      "見直す",
      1,
      bashCall("dg --json run start t1 review --agent claude-code", JSON.stringify({ data: run })),
    );
    const { view } = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a9",
      agent_transcript_path: subagent("a9"),
      last_assistant_message: "ok",
    });
    expect(view.done).toEqual([]);
    expect((await readTranscriptPaths(ctx.repo)).has(run.id)).toBe(false);
    const [open] = await peekRunningRuns(ctx.repo);
    expect(open).toMatchObject({ id: run.id, waiting_since: null });
  });

  it("SessionEnd はこのセッションのサブエージェントの開いた Run をすべて閉じ（見直しは interrupted、PR のない実装は failure）、親が自分で開いた Run とほかのセッションの Run は残す（RN-7）", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=review"));
    await call(ctx, "PostToolUse", launched(parent, "a2", "deguboard: ticket=t2 step=implement"));
    await runCommand(runStart, ctx, {
      ticket: "t1",
      step: "fix",
      agent: "claude-code",
      session: SESSION,
    });
    await runCommand(runStart, ctx, {
      ticket: "t2",
      step: "review",
      agent: "claude-code",
      session: "s-other",
    });
    await subagentRecord(subagent("a1"), "deguboard: ticket=t1 step=review", 1);
    await subagentRecord(subagent("a2"), "deguboard: ticket=t2 step=implement", 1);
    const { view } = await call(ctx, "SessionEnd", { session_id: SESSION, reason: "other" });
    expect(view.done).toHaveLength(2);
    const closed = ((await runCommand(runList, ctx, {})).data as RunView[])
      .filter((r) => !r.running)
      .map((r) => [r.ticket, r.step, r.result, r.error])
      .sort();
    // 閉じた理由の error は dg の出力なので英語（CL-8、t943）
    expect(closed).toEqual([
      ["t1", "review", "interrupted", "Still open when the session ended"],
      ["t2", "implement", "failure", "No PR when the sub-agent ended"],
    ]);
    const running = (await peekRunningRuns(ctx.repo)).map((r) => [r.ticket, r.step]).sort();
    expect(running).toEqual([
      ["t1", "fix"],
      ["t2", "review"],
    ]);
  });

  it("扱わないイベントや形の違う入力は何もせず成功で返す", async () => {
    const { ctx } = await prepared();
    expect((await call(ctx, "UserPromptSubmit", { session_id: SESSION })).view.done).toEqual([]);
    expect(
      (await call(ctx, "PostToolUse", { session_id: SESSION, tool_name: "Bash" })).view.done,
    ).toEqual([]);
    expect((await call(ctx, "SubagentStop", {})).view.done).toEqual([]);
  });
});

describe("dg hook の見直しで直した場面（RN-7）", () => {
  it("記録のパスが会話記録の置き場所の外なら、PostToolUse も SubagentStop も使わずに警告する", async () => {
    const { ctx, home } = await prepared();
    const outside = path.join(home, "outside", `${SESSION}.jsonl`);
    const opened = await call(
      ctx,
      "PostToolUse",
      launched(outside, "a1", "deguboard: ticket=t1 step=review"),
    );
    expect(opened.warnings).toEqual([expect.stringContaining("is not under the place where")]);
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);
    const stopped = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: path.join(home, ".ssh", "id_rsa"),
    });
    expect(stopped.warnings).toEqual([expect.stringContaining("is not under the place where")]);
  });
});

/** 記録に応答の行を足す（再開の後の応答や、書き終わりの最後の応答） */
async function appendResponses(file: string, tokens: number, ids: string[]) {
  const lines = ids.map((id) => ({
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: {
      id,
      model: "claude-test-1",
      content: "答え",
      usage: {
        input_tokens: tokens,
        output_tokens: tokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  }));
  await appendFile(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("サブエージェントの止まりと再開（RN-7）", () => {
  const stop = (ctx: CommandContext, file: string, agentId = "a1") =>
    call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: agentId,
      agent_transcript_path: file,
    });

  it("質問で止まった Run は同じ agent_id の SubagentStart で続きになり、次の Stop が最初と再開後の応答を両方数えて閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1);
    await stop(ctx, subagent("a1"));
    const [waiting] = await peekRunningRuns(ctx.repo);
    expect(waiting!.waiting_since).not.toBeNull();

    const started = await call(ctx, "SubagentStart", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a1",
      agent_type: "general-purpose",
    });
    expect(started.view.done).toEqual([expect.stringContaining("as the continuation")]);
    const resumed = await peekRunningRuns(ctx.repo);
    // 新しい Run を開かず、印だけを消す
    expect(resumed.map((r) => [r.id, r.waiting_since])).toEqual([[waiting!.id, null]]);

    await appendResponses(subagent("a1"), 3, ["m3", "m4"]);
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    // 最初の Stop までの 2 つ（1 ずつ）と再開後の 2 つ（3 ずつ）
    expect(run).toMatchObject({ id: waiting!.id, result: "success", usage: { input: 8 } });
    expect(run).not.toHaveProperty("waiting_since", expect.any(String));
  });

  it("閉じた Run に、親の依頼を待った秒数を会話記録から数えて書く。t929 の手直しの記録の形では待ちが 4h04m25s で、範囲の外の待ちは入らず、数えられない Run は null（t958）", async () => {
    const { ctx, parent, subagent } = await prepared();
    /** t929 の手直しの Run（r20261114-222048-c4ad）の記録の、行の種類・時刻・origin だけを写したもの */
    const record = async (file: string, prompt: string) => {
      const user = (timestamp: string, content: unknown, over: object = {}) => ({
        type: "user",
        timestamp,
        message: { role: "user", content },
        ...over,
      });
      const use = (timestamp: string, id: string) => ({
        type: "assistant",
        timestamp,
        message: { id: `m-${id}`, content: [{ type: "tool_use", id, name: "Bash", input: {} }] },
      });
      const result = (timestamp: string, id: string) =>
        user(timestamp, [{ type: "tool_result", tool_use_id: id, content: "結果" }]);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        [
          user("2026-11-14T22:20:47.402Z", prompt),
          use("2026-11-14T22:22:37.763Z", "u1"),
          result("2026-11-14T22:23:05.278Z", "u1"),
          // 報告を返していないことの harness の催促（origin がない）
          user("2026-11-14T22:23:17.391Z", "催促", { isMeta: true }),
          // 報告を返す呼び出しとその結果。ここから親が人に質問している間、止まって待つ
          use("2026-11-14T22:23:23.751Z", "u2"),
          result("2026-11-14T22:23:23.863Z", "u2"),
          user("2026-11-15T02:27:49.060Z", "続きの依頼", {
            isMeta: true,
            origin: { kind: "coordinator" },
          }),
          use("2026-11-15T02:27:53.097Z", "u3"),
          result("2026-11-15T02:27:53.354Z", "u3"),
          // 自分のバックグラウンドのコマンドの通知で続いた空きは作業
          user("2026-11-15T02:30:31.757Z", "通知", {
            origin: { kind: "task-notification", producer: "session-task" },
          }),
          use("2026-11-15T02:30:42.315Z", "u4"),
          result("2026-11-15T02:30:43.045Z", "u4"),
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
      );
    };
    const closedAt = (iso: string, agentId: string) => {
      ctx.now = () => new Date(iso);
      return stop(ctx, subagent(agentId), agentId);
    };
    const listed = async (ticket: string) =>
      ((await runCommand(runList, ctx, { ticket })).data as RunView[]).map((r) => [
        r.started_at,
        r.finished_at,
        r.duration_seconds,
        r.waited_seconds,
        r.active_seconds,
      ]);

    // t929 の手直しと同じ開始と終了：経過時間 4h09m56s のうち、待ちが 4h04m25s で作業が 5m31s
    const first = "deguboard: ticket=t1 step=review\n\n見直す";
    ctx.now = () => new Date("2026-11-14T22:20:48Z");
    await call(ctx, "PostToolUse", launched(parent, "a1", first));
    await record(subagent("a1"), first);
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
    const whole = await closedAt("2026-11-15T02:30:44Z", "a1");
    expect(whole.view.done).toEqual([expect.stringContaining("with success")]);
    expect(whole.warnings.filter((w) => w.includes("waited_seconds"))).toEqual([]);
    expect(await listed("t1")).toEqual([
      [
        "2026-11-14T22:20:48Z",
        "2026-11-15T02:30:44Z",
        4 * 3600 + 9 * 60 + 56,
        4 * 3600 + 4 * 60 + 25,
        5 * 60 + 31,
      ],
    ]);

    // 待ちの途中で開いた Run（同じ記録を先に使った Run の後など）は、開始より前の待ちを入れない
    const second = "deguboard: ticket=t2 step=review\n\n見直す";
    ctx.now = () => new Date("2026-11-15T02:00:00Z");
    await call(ctx, "PostToolUse", launched(parent, "a2", second));
    await record(subagent("a2"), second);
    await runCommand(runReviewResult, ctx, { ticket: "t2", heavy: 0, light: 0, passed: true });
    await closedAt("2026-11-15T02:30:44Z", "a2");
    expect(await listed("t2")).toEqual([
      ["2026-11-15T02:00:00Z", "2026-11-15T02:30:44Z", 1844, 27 * 60 + 49, 175],
    ]);

    // 親が自分で開いた Run（記録の場所がない）は、待ちを数えられないので 0 でなく null
    ctx.now = () => new Date("2026-11-15T03:00:00Z");
    const own = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "claude-code" })
    ).data as Run;
    ctx.now = () => new Date("2026-11-15T03:10:00Z");
    const finished = await runCommand(runFinish, ctx, { run: own.id, result: "success" });
    expect(finished.data).toMatchObject({ id: own.id, waited_seconds: null });
    expect((await listed("t1"))[1]).toEqual([
      "2026-11-15T03:00:00Z",
      "2026-11-15T03:10:00Z",
      600,
      null,
      null,
    ]);
  });

  it("記録の最後が api-request のままなら待ち、上限までに書かれなければ閉じずに警告し、dg sync が数えて閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    hookTiming.settleMs = 150;
    hookTiming.pollMs = 20;
    const prompt = "deguboard: ticket=t1 step=investigate\n\n調べる";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1, [], [{ type: "api-request", id: "q1" }]);
    const first = await stop(ctx, subagent("a1"));
    expect(first.warnings).toContainEqual(expect.stringContaining("so it is not closed yet"));
    expect(await peekRunningRuns(ctx.repo)).toHaveLength(1);

    await appendResponses(subagent("a1"), 5, ["m3"]);
    const synced = await runCommand(sync, ctx, {});
    expect(synced.warnings).toContainEqual(expect.stringContaining("with success"));
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ result: "success", running: false, usage: { input: 7 } });
  });

  it("記録の最後の api-request の後に応答が出れば、待ってから閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    // 上限をなくし、遅い機械でも待ちきれずに終わらないようにする
    hookTiming.settleMs = Infinity;
    hookTiming.pollMs = 1;
    const prompt = "deguboard: ticket=t1 step=investigate";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1, [], [{ type: "api-request", id: "q1" }]);
    // 応答は待ちに入ってから書く。決まった時間の後に書くと、待つ前に書かれて待ちを通らずに通りうる
    let waits = 0;
    hookTiming.onWait = async () => {
      if (++waits === 1) await appendResponses(subagent("a1"), 5, ["m3"]);
    };
    const { view } = await stop(ctx, subagent("a1"));
    expect(waits).toBe(1);
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ usage: { input: 7 } });
  });

  it("前景の見直し役が Run のないうちに書いた結果は保留になり、PostToolUse が開いて閉じるときに結び付いて success になる", async () => {
    const { ctx, parent, subagent } = await prepared();
    const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
    await subagentRecord(subagent("a1"), prompt, 1);
    const held = await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      heavy: 0,
      light: 1,
      passed: true,
    });
    expect(held.data).toMatchObject({ pending: true });
    await stop(ctx, subagent("a1"));
    const { view } = await call(ctx, "PostToolUse", {
      ...launched(parent, "a1", prompt),
      tool_response: {
        status: "completed",
        agentId: "a1",
        resolvedModel: "claude-test-1",
        totalDurationMs: 90_000,
      },
    });
    expect(view.done).toContainEqual(expect.stringContaining("pending review result"));
    expect(view.done).toContainEqual(expect.stringContaining("with success"));
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ result: "success", review: { heavy: 0, light: 1, passed: true } });
  });

  it("SessionEnd は PR のある実装のサブエージェントの Run を success で閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=implement"));
    await subagentRecord(subagent("a1"), "deguboard: ticket=t1 step=implement", 1);
    await call(ctx, "SessionEnd", { session_id: SESSION });
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ step: "implement", result: "success", running: false });
  });

  /** review.mode を local にし、t1 を作業ブランチ t1 で claim して（Run は開かない）checkout した文脈。コードのリモートはない */
  async function preparedLocal() {
    const base = await prepared();
    await runCommand(configSet, asHuman(base.ctx), { key: "review.mode", value: "local" });
    const ctx = await openContext({ cwd: base.ctx.repo.topLevel, actor: base.ctx.actor });
    ctx.config = ctx.store.config;
    ctx.env = base.ctx.env;
    expect(ctx.repo.reviewMode).toBe("local");
    expect(ctx.repo.codeRemote).toBeNull();
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
      no_run: true,
    });
    await runGit(ctx.repo.topLevel, ["checkout", "-qb", "t1"]);
    return { ...base, ctx };
  }

  /** 作業ブランチにコミッタの時刻を at にしたコミットを足す（時刻は比べる相手の Run の開始から取る） */
  const commitAt = (ctx: CommandContext, at: string) =>
    runGit(ctx.repo.topLevel, ["commit", "-q", "--allow-empty", "-m", "実装"], {
      env: { GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at },
    });

  it("local の形では、印で頼んだ実装の Run を、開始より後の作業ブランチのコミットで success で閉じ、dg next が見直しの手を返す（t1305）", async () => {
    const { ctx, parent, subagent } = await preparedLocal();
    const prompt = "deguboard: ticket=t1 step=implement";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const opened = (await peekRunningRuns(ctx.repo))[0]!;
    // 開始と同じ秒のコミット（秒までしか残らないので、同じ秒も開始より後とみなす）
    await commitAt(ctx, opened.started_at);
    await subagentRecord(subagent("a1"), prompt, 1);
    const { view } = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "実装した",
    });
    expect(view.done).toContainEqual(expect.stringContaining("with success"));
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ step: "implement", result: "success", running: false });
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step).toMatchObject({ kind: "review", stage: { name: "implemented" } });
  });

  it("local の形でコードのリモートがなければ、印で頼んだ手直しの Run を、開始より後の作業ブランチのコミットで success で閉じる（t1306）", async () => {
    const { ctx, parent, subagent } = await preparedLocal();
    const prompt = "deguboard: ticket=t1 step=fix";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const opened = (await peekRunningRuns(ctx.repo))[0]!;
    expect(opened.step).toBe("fix");
    await commitAt(ctx, opened.started_at);
    await subagentRecord(subagent("a1"), prompt, 1);
    const { view } = await call(ctx, "SubagentStop", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "直した",
    });
    expect(view.done).toContainEqual(expect.stringContaining("with success"));
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({ step: "fix", result: "success", running: false });
  });

  it("local の形で開始より後のコミットがなければ、SubagentStop は閉じずに待ちの印を付け、SessionEnd が failure で閉じる（t1305）", async () => {
    const { ctx, parent, subagent } = await preparedLocal();
    const prompt = "deguboard: ticket=t1 step=implement";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const opened = (await peekRunningRuns(ctx.repo))[0]!;
    // 先端は開始より前のコミット（雛形の main のコミットが開始と同じ秒になりうるので、前の時刻のコミットを先端にする）
    await commitAt(ctx, new Date(Date.parse(opened.started_at) - 60_000).toISOString());
    await subagentRecord(subagent("a1"), prompt, 1);
    await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
      last_assistant_message: "質問がある",
    });
    expect((await peekRunningRuns(ctx.repo))[0]!.waiting_since).not.toBeNull();
    await call(ctx, "SessionEnd", { session_id: SESSION });
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({
      step: "implement",
      result: "failure",
      running: false,
      error: NO_LOCAL_COMMIT_ERROR,
    });
  });

  it("掃除は質問で止まって待っている Run を、事実がそろっても閉じない（再開を待つ）", async () => {
    const { ctx, parent, subagent } = await prepared();
    const prompt = "deguboard: ticket=t1 step=review";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1);
    await stop(ctx, subagent("a1"));
    // 待っている間に結果が書かれても、再開した後の作業を数えるため閉じない
    await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
    await runCommand(sync, ctx, {});
    const [run] = await peekRunningRuns(ctx.repo);
    expect(run).toMatchObject({ step: "review", review: { passed: true } });
    expect(run!.waiting_since).not.toBeNull();
  });

  it("書き終わりを待ちきれなかったフックは、同じフックの中ではその Run を閉じない", async () => {
    const { ctx, parent, subagent } = await prepared();
    hookTiming.settleMs = 60;
    hookTiming.pollMs = 20;
    const prompt = "deguboard: ticket=t1 step=investigate";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1, [], [{ type: "api-request", id: "q1" }]);
    // 待ちの上限を過ぎた直後、同じフックの掃除の前に書かれる
    hookTiming.onGiveUp = () => appendResponses(subagent("a1"), 5, ["m3"]);
    const { view, warnings } = await stop(ctx, subagent("a1"));
    expect(warnings).toContainEqual(expect.stringContaining("so it is not closed yet"));
    expect(view.done.some((d) => d.includes("Closed the"))).toBe(false);
    expect((await peekRunningRuns(ctx.repo))[0]!.settling_since).not.toBeNull();
  });
});

describe("バックグラウンドで起動した見直し役（t638）", () => {
  const prompt = "deguboard: ticket=t1 step=review\n\n見直す";
  const stop = (ctx: CommandContext, file: string) =>
    call(ctx, "SubagentStop", { session_id: SESSION, agent_id: "a1", agent_transcript_path: file });
  const finding = (reason: string) => ({
    severity: "light" as const,
    category: "言い回し",
    cause: "implementation" as const,
    file: "a.ts",
    line: 1,
    reason,
    fix: null,
  });
  const pendingFile = (ctx: CommandContext) => path.join(ctx.repo.localDir, "reviews", "t1.json");
  /**
   * 先に閉じられて書く先を失った見直し役の結果を、run review-result が保留にしたときの形で置く（t637）：保留の結果と
   * 保留の回（run が null。deguboard-local）と、一覧の回（データのブランチ）。時刻は今の seconds 秒後
   */
  const holdPending = async (ctx: CommandContext, reason: string, seconds = 0) => {
    const review = { heavy: 0, light: 1, passed: true };
    const at = toIsoDateTime(new Date(Date.now() + seconds * 1000));
    await putPendingReview(ctx.repo, "t1", { review, at });
    await putReviewRound(ctx.repo, "t1", { run: null, at, review });
    await withWrite(
      ctx,
      () => putListedRound(ctx.repo, "t1", [], { at, findings: [finding(reason)] }),
      { message: "Record the review findings: t1" },
    );
  };
  const prLines = async (ctx: CommandContext) =>
    unfixedLightLines((await readReviewFindings(ctx.repo, "t1"))!.rounds, undefined, []);

  it("見直し役が動いている間は、親の run finish が interrupted のほかを拒み、止まったらフックが記録の全体とツールの回数を数えて閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await subagentRecord(subagent("a1"), prompt, 2, [
      ...bashCall("git diff origin/main...HEAD", "diff"),
      ...bashCall("mise run check", "ok"),
    ]);
    await expect(
      runCommand(runFinish, ctx, { run: opened!.id, result: "success" }),
    ).rejects.toMatchObject({ code: "REJECTED" });
    // 動いている間に記録した結果は、保留にならずにフックの開いた Run に書く
    const recorded = await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: [finding("名前が長い")],
    });
    expect(recorded.data).toMatchObject({ id: opened!.id, review: { light: 1 } });
    expect(recorded.data).not.toHaveProperty("pending");

    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    const [run] = (await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[];
    expect(run).toMatchObject({
      id: opened!.id,
      result: "success",
      usage: { input: 4 },
      tools: { bash: 2 },
      review: { heavy: 0, light: 1, passed: true },
    });
    expect(await prLines(ctx)).toHaveLength(1);
    // dg next は閉じた見直しを 1 回と数え、待つ Run を返さない
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step.stage).toMatchObject({ reviews: 1 });
    expect(step.running_run).toBeNull();
  });

  it("起動と止まりのフックが重なって動いている印が残っても、止まって待っている印のある Run は run finish で閉じられる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    await subagentRecord(subagent("a1"), prompt, 1);
    await stop(ctx, subagent("a1"));
    const [waiting] = await peekRunningRuns(ctx.repo);
    expect(waiting!.waiting_since).not.toBeNull();
    // 起動のフックの live の書き込みが、止まりのフックの結び付け直しより後になった形
    await bindTranscript(ctx.repo, waiting!.id, subagent("a1"), true);
    const failed = await runCommand(runFinish, ctx, {
      run: waiting!.id,
      result: "failure",
      error: "直さない",
    });
    expect(failed.data).toMatchObject({ result: "failure" });
  });

  it("返らないまま止まった Run は interrupted で閉じられ、止まって待っている Run は failure でも閉じられる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [first] = await peekRunningRuns(ctx.repo);
    const closed = await runCommand(runFinish, ctx, { run: first!.id, result: "interrupted" });
    expect(closed.data).toMatchObject({ result: "interrupted" });

    await call(ctx, "PostToolUse", launched(parent, "a2", prompt));
    await subagentRecord(subagent("a2"), prompt, 1);
    // 結果の記録なしに止まった：止まって待っている印が付く
    await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a2",
      agent_transcript_path: subagent("a2"),
    });
    const [waiting] = await peekRunningRuns(ctx.repo);
    expect(waiting!.waiting_since).not.toBeNull();
    const failed = await runCommand(runFinish, ctx, {
      run: waiting!.id,
      result: "failure",
      error: "直さない",
    });
    expect(failed.data).toMatchObject({ result: "failure" });
  });

  it("保留の結果が残ったまま同じ見直しの Run に結果を記録すると、保留を消して回を 1 つにし、フックはもう結び付けない", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdPending(ctx, "名前が長い（保留）");
    await runCommand(runReviewResult, ctx, { ticket: "t1", findings: [finding("名前が長い")] });
    const rounds = (await readReviewRounds(ctx.repo, "t1"))!.rounds;
    expect(rounds.map((r) => r.run)).toEqual([opened!.id]);
    await expect(readFile(pendingFile(ctx), "utf8")).rejects.toThrow();

    await subagentRecord(subagent("a1"), prompt, 1);
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).not.toContainEqual(expect.stringContaining("pending review result"));
    expect(await prLines(ctx)).toEqual([expect.stringContaining("名前が長い")]);
    const reviews = ((await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[]).filter(
      (r) => r.step === "review",
    );
    expect(reviews).toHaveLength(1);
  });

  it("結果のある見直しの Run を閉じるとき、その Run の間に置いた保留の結果と回は Run の結果に重ねず消す（t637 の順）", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await runCommand(runReviewResult, ctx, { ticket: "t1", findings: [finding("名前が長い")] });
    // Run の結果とは別の秒に置く（同じ秒だと一覧の回を置き換える）
    await holdPending(ctx, "テスト名が長く、読み取りにくい", 5);

    await subagentRecord(subagent("a1"), prompt, 1);
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    const rounds = (await readReviewRounds(ctx.repo, "t1"))!.rounds;
    expect(rounds.map((r) => r.run)).toEqual([opened!.id]);
    expect(await prLines(ctx)).toEqual([expect.stringContaining("名前が長い")]);
    await expect(readFile(pendingFile(ctx), "utf8")).rejects.toThrow();
  });

  it("結果のない見直しの Run に保留の結果を結び付けるときは、保留の回をその Run の回にする", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdPending(ctx, "古い保留");
    await holdPending(ctx, "新しい保留");

    await subagentRecord(subagent("a1"), prompt, 1);
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toContainEqual(expect.stringContaining("pending review result"));
    const rounds = (await readReviewRounds(ctx.repo, "t1"))!.rounds;
    expect(rounds.map((r) => r.run)).toEqual([opened!.id]);
    expect(await prLines(ctx)).toEqual([expect.stringContaining("新しい保留")]);
  });

  it("見直し役が保留の結果を書き直していたら、Run に結び付かなかった前の回はデータのブランチの一覧からも外す（t1247）", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    // 2 回を別の秒に置く（同じ秒の呼び直しは一覧の回を置き換えるので、外す経路を通らない）
    await holdPending(ctx, "書き直す前の指摘", 1);
    await holdPending(ctx, "書き直した指摘", 2);
    expect(await prLines(ctx)).toHaveLength(2);

    await subagentRecord(subagent("a1"), prompt, 1);
    const { view, warnings } = await stop(ctx, subagent("a1"));
    expect(warnings).toEqual([]);
    expect(view.done).toContainEqual(expect.stringContaining("pending review result"));
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.map((r) => r.run)).toEqual([
      opened!.id,
    ]);
    expect(await prLines(ctx)).toEqual([expect.stringContaining("書き直した指摘")]);
  });
});

describe("保留の結果と理由は、Run に書き終えるまで消さない（t1593）", () => {
  const LOCK_FAILED = "Another dg is writing (test)";
  /** 待ち時間の上限までロックを取れなかったときと同じ例外 */
  const lockTimeout = () => new OperationError("GIT_ERROR", LOCK_FAILED);
  const HOOK_FAILED = expect.stringContaining(LOCK_FAILED);
  const exists = (file: string) =>
    stat(file).then(
      () => true,
      () => false,
    );
  const stop = (ctx: CommandContext, file: string) =>
    call(ctx, "SubagentStop", { session_id: SESSION, agent_id: "a1", agent_transcript_path: file });
  /** 前景の起動（終わってから届く PostToolUse） */
  const foreground = (ctx: CommandContext, parent: string, prompt: string, agentId = "a1") =>
    call(ctx, "PostToolUse", {
      ...launched(parent, agentId, prompt),
      tool_response: {
        status: "completed",
        agentId,
        resolvedModel: "claude-test-1",
        totalDurationMs: 90_000,
      },
    });
  const reviewPrompt = "deguboard: ticket=t1 step=review\n\n見直す";
  const review = { heavy: 0, light: 1, passed: true };
  const pendingReview = (ctx: CommandContext) => path.join(ctx.repo.localDir, "reviews", "t1.json");
  const pendingReasons = (ctx: CommandContext) =>
    path.join(ctx.repo.localDir, "retry-reasons", "t1.json");
  /** 書く先を失った見直し役の結果を、run review-result が保留にしたときの形で置く（保留の結果と保留の回） */
  const holdReview = async (ctx: CommandContext) => {
    const at = toIsoDateTime(new Date());
    await putPendingReview(ctx.repo, "t1", { review, at });
    await putReviewRound(ctx.repo, "t1", { run: null, at, review });
    return at;
  };
  const reviewRuns = async (ctx: CommandContext) =>
    ((await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[]).filter(
      (r) => r.step === "review",
    );

  it("見直しの回のロックを取れずにフックが終わっても保留の結果が残り、次のフックが Run に書いて閉じる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdReview(ctx);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);

    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    const failed = await stop(ctx, subagent("a1"));
    expect(failed.warnings).toContainEqual(HOOK_FAILED);
    expect(await exists(pendingReview(ctx))).toBe(true);
    expect((await peekRunningRuns(ctx.repo))[0]).toMatchObject({ id: opened!.id, review: null });

    lockSeam.onLock = undefined;
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([
      expect.stringContaining("pending review result"),
      expect.stringContaining("with success"),
    ]);
    expect(await exists(pendingReview(ctx))).toBe(false);
    expect(await reviewRuns(ctx)).toMatchObject([{ id: opened!.id, result: "success", review }]);
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.map((r) => r.run)).toEqual([
      opened!.id,
    ]);
  });

  it("回をまとめた後、Run のロックを取れずに結果を書けなくても保留の結果が残り、セッションの終わりが書いて、初めに失敗した時刻に success で閉じる。回は 1 つのまま", async () => {
    const { ctx, parent, subagent } = await prepared();
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    // 01:08:30 に起動した前景の見直し役が 01:09 に結果を保留にし、01:10 に返る
    let clock = new Date("2026-11-08T01:09:00Z");
    ctx.now = () => clock;
    const held = await runCommand(runReviewResult, ctx, { ticket: "t1", ...review });
    expect(held.data).toMatchObject({ pending: true });

    // 回のロックの次に取る Run のロック（結果を Run に書く amendRunning）だけを失敗させる
    let afterRounds = false;
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") afterRounds = true;
      else if (name === "runs" && afterRounds) throw lockTimeout();
    };
    clock = new Date("2026-11-08T01:10:00Z");
    const failed = await foreground(ctx, parent, reviewPrompt);
    expect(failed.warnings).toContainEqual(HOOK_FAILED);
    expect(await exists(pendingReview(ctx))).toBe(true);
    const [open] = await peekRunningRuns(ctx.repo);
    expect(open).toMatchObject({ step: "review", review: null });
    // 回は失敗の前に Run にまとめ終えている
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.map((r) => r.run)).toEqual([open!.id]);

    // セッションの終わりは後（01:30）に来ても、ほかのやり直しと同じく、初めに失敗した時刻で閉じる
    lockSeam.onLock = undefined;
    clock = new Date("2026-11-08T01:30:00Z");
    const { view } = await call(ctx, "SessionEnd", { session_id: SESSION });
    expect(view.done).toEqual([
      expect.stringContaining("pending review result"),
      expect.stringContaining("with success"),
    ]);
    expect(await exists(pendingReview(ctx))).toBe(false);
    expect(await reviewRuns(ctx)).toMatchObject([
      { id: open!.id, result: "success", review, finished_at: "2026-11-08T01:10:00Z" },
    ]);
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.map((r) => r.run)).toEqual([open!.id]);
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step.stage).toMatchObject({ reviews: 1 });
  });

  it("結果を Run に書いた後、保留を消す前に止まった形からやり直しても、結果も回ももう 1 回は記録しない", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    const at = await holdReview(ctx);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);

    // 結果を Run に書いた後の、閉じる書き込みのロックを失敗させる。Run は結果を持ったまま開いて残る
    lockSeam.onLock = (name) => {
      if (name === "write") throw lockTimeout();
    };
    const failed = await stop(ctx, subagent("a1"));
    expect(failed.view.done).toEqual([expect.stringContaining("pending review result")]);
    expect((await peekRunningRuns(ctx.repo))[0]).toMatchObject({ id: opened!.id, review });
    // 保留を消す前に止まった形にする（同じ保留が残っている）
    await putPendingReview(ctx.repo, "t1", { review, at });

    lockSeam.onLock = undefined;
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([expect.stringContaining("with success")]);
    expect(await exists(pendingReview(ctx))).toBe(false);
    expect(await reviewRuns(ctx)).toMatchObject([{ id: opened!.id, result: "success", review }]);
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds.map((r) => r.run)).toEqual([
      opened!.id,
    ]);
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step.stage).toMatchObject({ reviews: 1 });
  });

  it.each([
    ["見直しの回をまとめる前", "review-rounds"],
    ["回をまとめた後、Run に書く前", "runs"],
  ])(
    "保留の結果を読んでから Run に書くまでの間（%s）に run review-result が同じ Run へ結果を書いたら、その結果を残し、保留の結果で上書きしない（t1612）",
    async (_when, lock) => {
      const { ctx, parent, subagent } = await prepared();
      await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
      const [opened] = await peekRunningRuns(ctx.repo);
      await holdReview(ctx);
      await subagentRecord(subagent("a1"), reviewPrompt, 1);

      // 割り込む run review-result は別のプロセスなので、別に開いた文脈で呼ぶ
      const other = await openContext({ cwd: ctx.repo.topLevel, actor: ctx.actor });
      other.env = ctx.env;
      const direct = { heavy: 2, light: 0, passed: false };
      let written: unknown;
      let afterRounds = false;
      lockSeam.onLock = async (name) => {
        if (name === "review-rounds") afterRounds = true;
        if (name !== lock || !afterRounds) return;
        lockSeam.onLock = undefined;
        written = (await runCommand(runReviewResult, other, { ticket: "t1", ...direct })).data;
      };
      const { view } = await stop(ctx, subagent("a1"));

      // 保留にならず、開いている Run に直接書けている（割り込みが狙った所で起きた）
      expect(written).toMatchObject({ id: opened!.id, finished_at: null, review: direct });
      expect(await reviewRuns(ctx)).toMatchObject([{ id: opened!.id, review: direct }]);
      expect(view.done).toEqual([expect.stringContaining("with success")]);
      expect(await exists(pendingReview(ctx))).toBe(false);
      expect((await readReviewRounds(ctx.repo, "t1"))!.rounds).toMatchObject([
        { run: opened!.id, review: direct },
      ]);
    },
  );

  it("Run のロックを取れずに手直しの理由を書けなくても保留の理由が残り、セッションの終わりが Run に 1 回だけ書く", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    const prompt = "deguboard: ticket=t1 step=fix\n\n直す";
    await subagentRecord(subagent("a1"), prompt, 1);
    const held = await runCommand(runRetryReason, ctx, {
      ticket: "t1",
      reasons: ["型の誤り", "名前"],
    });
    expect(held.data).toMatchObject({ pending: true });

    // 保留のロック（保留があるかを読む）の次に取る Run のロック（理由を Run に書く）だけを失敗させる
    let afterPending = false;
    lockSeam.onLock = (name) => {
      if (name === "retry-reasons") afterPending = true;
      else if (name === "runs" && afterPending) throw lockTimeout();
    };
    const failed = await foreground(ctx, parent, prompt);
    expect(failed.warnings).toContainEqual(HOOK_FAILED);
    expect(await exists(pendingReasons(ctx))).toBe(true);
    const [open] = await peekRunningRuns(ctx.repo);
    expect(open).toMatchObject({ step: "fix", retry_reasons: [] });

    lockSeam.onLock = undefined;
    const { view } = await call(ctx, "SessionEnd", { session_id: SESSION });
    expect(view.done).toContainEqual(expect.stringContaining("pending retry reasons"));
    expect(await exists(pendingReasons(ctx))).toBe(false);
    const fixes = ((await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[]).filter(
      (r) => r.step === "fix",
    );
    expect(fixes).toMatchObject([
      { id: open!.id, running: false, retries: 2, retry_reasons: ["型の誤り", "名前"] },
    ]);
  });

  it("理由を書けずに開いたまま残った手直しの Run を、次の見直しの起動が先に閉じても、理由は Run に 1 回だけ入る。セッションの終わりはもう書かない", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    const prompt = "deguboard: ticket=t1 step=fix\n\n直す";
    await subagentRecord(subagent("a1"), prompt, 1);
    // 01:08:30 に起動した前景の手直しが 01:09 に理由を置き、01:10 に返る
    let clock = new Date("2026-11-08T01:09:00Z");
    ctx.now = () => clock;
    await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["型の誤り", "名前"] });
    clock = new Date("2026-11-08T01:10:00Z");
    let afterPending = false;
    lockSeam.onLock = (name) => {
      if (name === "retry-reasons") afterPending = true;
      else if (name === "runs" && afterPending) throw lockTimeout();
    };
    const failed = await foreground(ctx, parent, prompt);
    expect(failed.warnings).toContainEqual(HOOK_FAILED);
    const [open] = await peekRunningRuns(ctx.repo);
    expect(open).toMatchObject({
      step: "fix",
      started_at: "2026-11-08T01:08:30Z",
      retry_reasons: [],
    });

    // 同じセッションで次の見直しを起動する。その開始を区切りに、開いたままの手直しの Run を理由と一緒に閉じる
    lockSeam.onLock = undefined;
    clock = new Date("2026-11-08T01:20:00Z");
    await call(ctx, "PostToolUse", launched(parent, "a2", reviewPrompt));
    const fixes = async () =>
      ((await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[]).filter(
        (r) => r.step === "fix",
      );
    const closed = {
      id: open!.id,
      running: false,
      result: "success",
      finished_at: "2026-11-08T01:20:00Z",
      retries: 2,
      retry_reasons: ["型の誤り", "名前"],
    };
    expect(await fixes()).toMatchObject([closed]);
    expect(await exists(pendingReasons(ctx))).toBe(false);

    await call(ctx, "SessionEnd", { session_id: SESSION });
    expect(await fixes()).toMatchObject([closed]);
  });

  it("理由を Run に書いた後、保留を消す前に止まった形からやり直しても、同じ理由をもう 1 回は書かない", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    const prompt = "deguboard: ticket=t1 step=fix\n\n直す";
    await subagentRecord(subagent("a1"), prompt, 1);
    const at = toIsoDateTime(new Date());
    await putPendingRetryReasons(ctx.repo, "t1", ["型の誤り"], at);

    // push がないので、理由を結び付けた Run は閉じずに待つ
    const first = await foreground(ctx, parent, prompt);
    expect(first.view.done).toContainEqual(expect.stringContaining("pending retry reasons"));
    const [open] = await peekRunningRuns(ctx.repo);
    expect(open).toMatchObject({ step: "fix", retry_reasons: ["型の誤り"] });
    // 保留を消す前に止まった形にする（書いた先の Run と位置を付けた、同じ保留が残っている）
    await writeFile(
      pendingReasons(ctx),
      JSON.stringify([{ reason: "型の誤り", at, to: { run: open!.id, index: 0 } }]),
    );

    const { view } = await call(ctx, "SessionEnd", { session_id: SESSION });
    expect(view.done).not.toContainEqual(expect.stringContaining("pending retry reasons"));
    expect(await exists(pendingReasons(ctx))).toBe(false);
    const fixes = ((await runCommand(runList, ctx, { ticket: "t1" })).data as RunView[]).filter(
      (r) => r.step === "fix",
    );
    expect(fixes).toMatchObject([{ id: open!.id, retries: 1, retry_reasons: ["型の誤り"] }]);
  });

  it("見直しの結び付けに失敗して開いたまま残った Run を、次の手直しの起動のフックが結果と一緒に閉じ、次の見直しの結果は別の Run に入る。見直した先端と結果の組は崩れない", async () => {
    const base = await prepared();
    const { parent, subagent } = base;
    // 手直しの Run をコミットで閉じ、見直した先端（head）を Run に残すために、PR を使わない形で作業ブランチを持たせる
    await runCommand(configSet, asHuman(base.ctx), { key: "review.mode", value: "local" });
    const ctx = await openContext({ cwd: base.ctx.repo.topLevel, actor: base.ctx.actor });
    ctx.config = ctx.store.config;
    ctx.env = base.ctx.env;
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
      no_run: true,
    });
    await runGit(ctx.repo.topLevel, ["checkout", "-qb", "t1"]);
    const tip = () => revOf(ctx.repo.topLevel);
    const fixPrompt = "deguboard: ticket=t1 step=fix\n\n直す";
    const first = { heavy: 1, light: 0, passed: false };
    const second = { heavy: 0, light: 2, passed: true };

    // 01:08:30 に起動した前景の見直し役 1 が 01:09 に結果を保留にし、01:10 に返る。起動のフックは回のロックを取れずに終わる
    let clock = new Date("2026-11-08T01:09:00Z");
    ctx.now = () => clock;
    const reviewed = await tip();
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    await runCommand(runReviewResult, ctx, { ticket: "t1", ...first });
    clock = new Date("2026-11-08T01:10:00Z");
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    const failed = await foreground(ctx, parent, reviewPrompt);
    expect(failed.warnings).toContainEqual(HOOK_FAILED);
    lockSeam.onLock = undefined;
    const [left] = await peekRunningRuns(ctx.repo);
    expect(left).toMatchObject({ step: "review", review: null, waiting_since: null });
    expect(await exists(pendingReview(ctx))).toBe(true);

    // 01:14:30 に起動した前景の手直しが 01:15 にコミットし、01:16 に返る。起動のフックは、手直しの Run を開く前に残った見直しの Run を閉じる
    await runGit(ctx.repo.topLevel, ["commit", "-q", "--allow-empty", "-m", "手直し"], {
      env: { GIT_COMMITTER_DATE: "2026-11-08T01:15:00Z", GIT_AUTHOR_DATE: "2026-11-08T01:15:00Z" },
    });
    clock = new Date("2026-11-08T01:16:00Z");
    await subagentRecord(subagent("a2"), fixPrompt, 1);
    const fixed = await foreground(ctx, parent, fixPrompt, "a2");
    expect(fixed.view.done).toEqual([
      expect.stringContaining("pending review result"),
      expect.stringContaining(`Closed the review Run ${left!.id} for t1 with success`),
      expect.stringContaining("Opened the fix Run"),
      expect.stringContaining("Closed the fix Run"),
    ]);
    expect(await exists(pendingReview(ctx))).toBe(false);
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);

    // 01:18:30 に起動した前景の見直し役 2 が 01:19 に結果を書く。開いた見直しの Run はもうないので保留になり、自分の Run に入る
    clock = new Date("2026-11-08T01:19:00Z");
    await subagentRecord(subagent("a3"), reviewPrompt, 1);
    const held = await runCommand(runReviewResult, ctx, { ticket: "t1", ...second });
    expect(held.data).toMatchObject({ pending: true });
    clock = new Date("2026-11-08T01:20:00Z");
    await foreground(ctx, parent, reviewPrompt, "a3");

    await ctx.store.rescan();
    const reviews = [...ctx.store.runs.values()]
      .map((d) => d.data)
      .filter((r) => r.step === "review")
      .sort((a, b) => a.started_at.localeCompare(b.started_at));
    // 見直し 1 の Run は、初めに失敗した時刻（手直しより前）で閉じる
    expect(reviews).toMatchObject([
      {
        id: left!.id,
        result: "success",
        review: first,
        head: reviewed,
        started_at: "2026-11-08T01:08:30Z",
        finished_at: "2026-11-08T01:10:00Z",
      },
      { result: "success", review: second, head: await tip(), started_at: "2026-11-08T01:18:30Z" },
    ]);
    expect(reviewed).not.toBe(await tip());
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds).toMatchObject([
      { run: reviews[0]!.id, review: first },
      { run: reviews[1]!.id, review: second },
    ]);
    expect(await exists(pendingReview(ctx))).toBe(false);
  });

  it("失敗して残った見直しの Run は、次の見直しの起動のフックが Run を開く前に閉じるので、次の見直しは二重の起動にならず自分の Run を持つ", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdReview(ctx);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    await stop(ctx, subagent("a1"));
    lockSeam.onLock = undefined;

    // 失敗と同じ秒の起動は、今のフックが残したものと見分けられないので拾わない。次の秒より後の起動にする
    const later = new Date(Date.now() + 2000);
    ctx.now = () => later;
    const { view, warnings } = await call(ctx, "PostToolUse", launched(parent, "a2", reviewPrompt));
    expect(warnings).not.toContainEqual(expect.stringContaining("Could not open"));
    expect(view.done).toEqual([
      expect.stringContaining("pending review result"),
      expect.stringContaining(`Closed the review Run ${opened!.id} for t1 with success`),
      expect.stringContaining("Opened the review Run"),
    ]);
    expect(await reviewRuns(ctx)).toMatchObject([
      { id: opened!.id, result: "success", review, running: false },
      { running: true, review: null },
    ]);
  });

  it("失敗して残った見直しの Run がやり直しの前に次の run review-result を受けても、結果を書かせずに拒み、dg sync が閉じた後の呼び直しは別の結果として保留になる", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdReview(ctx);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    await stop(ctx, subagent("a1"));
    lockSeam.onLock = undefined;

    const second = { heavy: 2, light: 0, passed: false };
    await expect(runCommand(runReviewResult, ctx, { ticket: "t1", ...second })).rejects.toThrow(
      /still open because a hook failed/,
    );
    expect((await peekRunningRuns(ctx.repo))[0]).toMatchObject({ id: opened!.id, review: null });
    expect(await exists(pendingReview(ctx))).toBe(true);

    await runCommand(sync, ctx, {});
    expect(await reviewRuns(ctx)).toMatchObject([
      { id: opened!.id, result: "success", review, running: false },
    ]);
    const held = await runCommand(runReviewResult, ctx, { ticket: "t1", ...second });
    expect(held.data).toMatchObject({ pending: true, review: second });
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds).toMatchObject([
      { run: opened!.id, review },
      { run: null, review: second },
    ]);
  });

  it("別のセッションで失敗して残った見直しの Run も dg sync が閉じるので、run review-result の拒否は案内どおりに解け、呼び直しの結果が保留に残る", async () => {
    const { ctx, parent, subagent } = await prepared();
    // セッション A（SESSION）で見直しの Run の結び付けが失敗し、やり直しのないまま A が落ちる
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await holdReview(ctx);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    await stop(ctx, subagent("a1"));
    lockSeam.onLock = undefined;

    // セッション B の前景の見直し役。起動のフックは返った後にしか来ないので、拒否を解けるのは dg sync だけ
    ctx.env = { ...ctx.env, DEGUBOARD_SESSION: "s-other" };
    const second = { heavy: 2, light: 0, passed: false };
    await expect(runCommand(runReviewResult, ctx, { ticket: "t1", ...second })).rejects.toThrow(
      /Run dg sync to close it, then call again/,
    );
    await runCommand(sync, ctx, {});
    expect(await reviewRuns(ctx)).toMatchObject([
      { id: opened!.id, session: SESSION, result: "success", review, running: false },
    ]);
    const held = await runCommand(runReviewResult, ctx, { ticket: "t1", ...second });
    expect(held.data).toMatchObject({ pending: true, review: second });
    expect((await readReviewRounds(ctx.repo, "t1"))!.rounds).toMatchObject([
      { run: opened!.id, review },
      { run: null, review: second },
    ]);
  });

  it("起動のフックの掃除に時間がかかっても、開く Run の開始は起動の時刻のままで、起動の直後に置いた手直しの理由が結び付く", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    const fixPrompt = "deguboard: ticket=t1 step=fix\n\n直す";
    // 見直しの Run が、結果を持ったまま、閉じる書き込みのロックの失敗で開いて残る（01:10）
    let clock = new Date("2026-11-08T01:09:00Z");
    ctx.now = () => clock;
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [left] = await peekRunningRuns(ctx.repo);
    await runCommand(runReviewResult, ctx, { ticket: "t1", ...review });
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    clock = new Date("2026-11-08T01:10:00Z");
    lockSeam.onLock = (name) => {
      if (name === "write") throw lockTimeout();
    };
    await stop(ctx, subagent("a1"));
    expect(await peekRunningRuns(ctx.repo)).toMatchObject([{ id: left!.id, review }]);

    // 01:14:30 に起動した前景の手直しが、起動の 8 秒後に理由を置き、01:16 に返る。
    // 起動のフックの掃除は、残った見直しの Run を閉じる書き込みで 10 秒かかる
    lockSeam.onLock = undefined;
    clock = new Date("2026-11-08T01:14:38Z");
    await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["型の誤り"] });
    await subagentRecord(subagent("a2"), fixPrompt, 1);
    clock = new Date("2026-11-08T01:16:00Z");
    let slowed = false;
    lockSeam.onLock = (name) => {
      if (name !== "write" || slowed) return;
      slowed = true;
      clock = new Date("2026-11-08T01:16:10Z");
    };
    const { view } = await foreground(ctx, parent, fixPrompt, "a2");
    expect(slowed).toBe(true);
    expect(view.done).toEqual([
      expect.stringContaining(`Closed the review Run ${left!.id} for t1 with success`),
      expect.stringContaining("Opened the fix Run"),
      expect.stringContaining("pending retry reasons"),
      expect.stringContaining("waiting"),
    ]);
    expect(await peekRunningRuns(ctx.repo)).toMatchObject([
      { step: "fix", started_at: "2026-11-08T01:14:30Z", retry_reasons: ["型の誤り"] },
    ]);
    expect(await exists(pendingReasons(ctx))).toBe(false);
  });

  it("失敗の印のない開いた Run（止まった扱いの最中か、起動の直後）には、ほかのフックの掃除が触れない。失敗の印の Run は、同じサブエージェントの再開で続きになる", async () => {
    const { ctx, parent, subagent } = await prepared();
    // 止まった扱いの最中の形：サブエージェントの記録に結び付き、動いている印も待ちの印もない
    await call(ctx, "PostToolUse", launched(parent, "a1", reviewPrompt));
    const [opened] = await peekRunningRuns(ctx.repo);
    await subagentRecord(subagent("a1"), reviewPrompt, 1);
    await bindTranscript(ctx.repo, opened!.id, subagent("a1"));
    const later = new Date(Date.now() + 2000);
    ctx.now = () => later;
    const other = await call(ctx, "SubagentStart", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a9",
    });
    expect(other.view.done).toEqual([]);
    expect(await peekRunningRuns(ctx.repo)).toEqual([opened]);

    // 止まった扱いが失敗した後、同じサブエージェントが再開する。掃除は閉じず、次に止まったときに保留の結果を結び付けて閉じる
    ctx.now = () => new Date();
    await holdReview(ctx);
    lockSeam.onLock = (name) => {
      if (name === "review-rounds") throw lockTimeout();
    };
    await stop(ctx, subagent("a1"));
    lockSeam.onLock = undefined;
    ctx.now = () => new Date(Date.now() + 4000);
    const resumed = await call(ctx, "SubagentStart", {
      session_id: SESSION,
      transcript_path: parent,
      agent_id: "a1",
    });
    expect(resumed.view.done).toEqual([expect.stringContaining("as the continuation")]);
    expect(await peekRunningRuns(ctx.repo)).toMatchObject([{ id: opened!.id, review: null }]);
    expect(await exists(pendingReview(ctx))).toBe(true);
    const { view } = await stop(ctx, subagent("a1"));
    expect(view.done).toEqual([
      expect.stringContaining("pending review result"),
      expect.stringContaining("with success"),
    ]);
    expect(await reviewRuns(ctx)).toMatchObject([{ id: opened!.id, result: "success", review }]);
  });
});

describe("dg hook の入力の記録（t542）", () => {
  it("扱うイベントは受け取った入力の項目の有無と時刻を deguboard-local/hook-inputs/ に残し、値は残さない", async () => {
    const { ctx, parent } = await prepared();
    await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=implement\n秘密の文"),
    );
    const record = await readHookInput(ctx.repo.localDir, "PostToolUse");
    expect(record).toMatchObject({
      event: "PostToolUse",
      fields: { "tool_input.prompt": true, "tool_response.agentId": true },
    });
    expect(record!.received_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const text = await readFile(
      path.join(ctx.repo.localDir, "hook-inputs", "PostToolUse.json"),
      "utf8",
    );
    expect(text).not.toContain("秘密の文");
    expect(text).not.toContain("a1");
  });

  it("要る項目がない入力は有無に false として残し、直近の 1 件だけを上書きする", async () => {
    const { ctx, parent } = await prepared();
    const broken = {
      ...launched(parent, "a1", "頼んだ文"),
      tool_response: { status: "async_launched" },
    };
    await call(ctx, "PostToolUse", broken);
    const fields = (await readHookInput(ctx.repo.localDir, "PostToolUse"))!.fields;
    expect(fields["tool_input.prompt"]).toBe(true);
    expect(fields["tool_response.agentId"]).toBe(false);
    await call(ctx, "PostToolUse", launched(parent, "a2", "頼んだ文"));
    expect(
      (await readHookInput(ctx.repo.localDir, "PostToolUse"))!.fields["tool_response.agentId"],
    ).toBe(true);
  });

  it("PreToolUse はツールごとに読む項目を記録し、Bash で command がなければ欠けたと残す", async () => {
    const { ctx } = await prepared();
    await call(ctx, "PreToolUse", {
      session_id: SESSION,
      tool_name: "Bash",
      tool_input: {},
      cwd: "/w",
    });
    expect((await readHookInput(ctx.repo.localDir, "PreToolUse"))!.fields).toEqual({
      session_id: true,
      tool_name: true,
      cwd: true,
      "tool_input.command": false,
    });
  });

  it("扱わないイベントの入力は記録しない", async () => {
    const { ctx } = await prepared();
    await call(ctx, "UserPromptSubmit", { session_id: SESSION });
    expect(await readHookInput(ctx.repo.localDir, "UserPromptSubmit")).toBeUndefined();
  });
});

describe("入力の項目と parseHook の読み方（t542）", () => {
  const full: Record<string, Record<string, unknown>> = {
    SessionStart: { session_id: "s", transcript_path: "/t.jsonl" },
    PostToolUse: {
      session_id: "s",
      transcript_path: "/t.jsonl",
      tool_name: "Agent",
      tool_input: { prompt: "頼んだ文" },
      tool_response: { agentId: "a1", status: "completed", resolvedModel: "m", totalDurationMs: 5 },
    },
    SubagentStart: { session_id: "s", transcript_path: "/t.jsonl", agent_id: "a1" },
    SubagentStop: { session_id: "s", agent_id: "a1", agent_transcript_path: "/a.jsonl" },
    SessionEnd: { session_id: "s" },
  };
  const pre = (tool: string, toolInput: Record<string, unknown>) => ({
    session_id: "s",
    tool_name: tool,
    tool_input: toolInput,
    cwd: "/w",
  });
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    ["SessionStart", full["SessionStart"]!, ["session_id", "transcript_path"]],
    [
      "PostToolUse",
      full["PostToolUse"]!,
      ["session_id", "transcript_path", "tool_name", "tool_input.prompt", "tool_response.agentId"],
    ],
    ["SubagentStart", full["SubagentStart"]!, ["session_id", "transcript_path", "agent_id"]],
    ["SubagentStop", full["SubagentStop"]!, ["session_id", "agent_id", "agent_transcript_path"]],
    ["SessionEnd", full["SessionEnd"]!, ["session_id"]],
    [
      "PreToolUse",
      pre("Bash", { command: "ls" }),
      ["session_id", "tool_name", "cwd", "tool_input.command"],
    ],
    [
      "PreToolUse",
      pre("Edit", { file_path: "/a" }),
      ["session_id", "tool_name", "cwd", "tool_input.file_path"],
    ],
    [
      "PreToolUse",
      pre("NotebookEdit", { notebook_path: "/n" }),
      ["session_id", "tool_name", "cwd", "tool_input.notebook_path"],
    ],
  ];

  it("イベント（とツール）ごとの項目は、parseHook が読む項目と一致し、外すと parse の結果が変わる", () => {
    const hooks = hooksOf("claude-code")!;
    const env = { CLAUDE_ENV_FILE: "/env" };
    for (const [event, input, expected] of cases) {
      expect([...hooks.inputFields(event, input)]).toEqual(expected);
      const whole = hooks.parse(event, input, env);
      expect(whole, event).toBeDefined();
      for (const field of expected) {
        const without = structuredClone(input);
        const keys = field.split(".");
        let at: Record<string, unknown> = without;
        for (const k of keys.slice(0, -1)) at = at[k] as Record<string, unknown>;
        delete at[keys[keys.length - 1]!];
        expect(hooks.parse(event, without, env), `${event} の ${field}`).not.toEqual(whole);
      }
    }
  });
});

describe("PreToolUse（AG-10・t532）", () => {
  it("Bash は .git/deguboard の語があれば、書くものも読むだけのものも、引用符・コメントの中でも止め、語のないものは通す（t546）", () => {
    for (const c of [
      // 書くもの（t532 で見分けていた形）
      "echo x > .git/deguboard/tickets/t1.md",
      "cat a | tee -a /r/.git/deguboard/config.yaml",
      "git -C .git/deguboard commit -m x",
      "cd .git/deguboard && echo hi > tickets/t1.md",
      "find .git/deguboard -exec rm {} +",
      // 読むだけのもの（t532 では通していた）
      "cat .git/deguboard/tickets/t1.md",
      "ls .git/deguboard",
      "git -C .git/deguboard log --oneline -1",
      "cp .git/deguboard/tickets/t1.md /tmp/x",
      // 字句で読み切れなかった形
      `python3 -c "open('.git/deguboard/tickets/t1.md', 'w').write('x')"`,
      "D=.git/deguboard; rm $D/x",
      "ls .git\\deguboard",
      "cat /r/.git/deguboard-local/config.yaml",
      // 引用符・ヒアドキュメント・コメントの中も伏せない
      "git commit -F - <<'EOF'\nrm .git/deguboard/x と書く\nEOF",
      'echo ".git/deguboard"',
      "ls # .git/deguboard",
    ])
      expect(touchesDataDir(c), c).toBe(true);
    // 語として現れない書き込みは通る（dg の外の変更として事後に見つける）
    for (const c of [
      "mise run dg -- ticket update t1 --pr 3",
      "cd .git && rm deguboard/tickets/t1.md",
      "grep -rn deguboard docs",
    ])
      expect(touchesDataDir(c), c).toBe(false);
  });

  it("dg を経由しない gh pr merge・ready を、PR の指定・包むコマンド・置き換え・任意の言語のコードの中でも、字句を読まずに見つける（PR 482 で読み違えた例を含む）", () => {
    for (const c of [
      "gh pr merge 12 --squash",
      "gh pr ready",
      "gh -R o/r pr merge 5",
      "gh pr merge --squash --subject 'a b' 7",
      // PR 482 で読み違えた・読めなかった例
      "gh pr merge --squash --delete-branch 2>&1",
      "gh pr merge --squash --delete-branch 2>&1 | tail -1",
      "gh pr merge $PR --squash",
      'gh pr merge "$PR" --squash',
      "gh pr merge ${PR} --squash",
      `python3 -c "import subprocess; subprocess.run(['gh', 'pr', 'merge', '482'])"`,
      "python -c 'import os; os.system(\"gh pr merge 482\")'",
      "node -e \"require('child_process').execSync('gh pr ready 482')\"",
      'bash -c "gh pr merge 482"',
      "sh <<'EOF'\ngh pr merge 482\nEOF",
      "eval 'gh pr merge 482'",
      'echo "gh pr merge 482" | sh',
      "xargs gh pr merge < prs.txt",
      "echo merge 1 | xargs gh pr",
      "echo 'pr merge 1' | xargs gh",
      "echo 482 | xargs -I{} gh pr merge {}",
      // 前の代入・包むコマンド・括弧・予約語・関数・置き換え・絶対パス・行の継ぎ
      "DEGUBOARD_ACTOR=agent gh pr merge 482",
      "env gh pr merge 482",
      "sudo -u me gh pr merge 482",
      "(cd /x && gh pr merge 482)",
      "for p in 1 2; do gh pr merge $p; done",
      "if gh pr ready 482; then echo ok; fi",
      "{ gh pr merge 482; }",
      "function f { gh pr merge 482; }",
      "echo $(gh pr merge 482)",
      "echo `gh pr merge 482`",
      '$(echo "gh pr merge 482")',
      "$(which gh) pr merge 1",
      "`which gh` pr merge 1",
      "GH=gh; $GH pr merge 1",
      "SUB=pr; gh $SUB merge 1",
      "mise run deploy -- 'gh pr merge 1'",
      "/usr/bin/gh pr merge 482",
      "gh pr \\\n  merge 482",
      'gh pr "merge" 482',
      "gh pr merge --help",
      // 取り消しの後に続けた呼び出しと、-- の後の --undo
      "gh pr ready 482 --undo && gh pr merge 482",
      "gh pr ready 1 -- --undo",
      "gh pr ready 1 --undo=false",
      // dg merge の後に続けた gh と、gh の引数の中の dg（名前が dg で終わるリポジトリ。pr の語が dg の前でも後でも）
      "mise run dg -- merge t1; gh pr merge 1",
      "mise run dg -- merge t1 && gh pr merge 1",
      "gh -R o/dg pr merge 1",
      "gh --repo me/foo-dg pr ready 1",
      "gh pr -R o/dg merge 1",
      // gh と別の区切りにある、リポジトリ名の dg（URL の一部と -R・--repo の値は、dg のコマンドの形として除かない。t1670）
      "URL=repos/o/dg/pulls/12/merge; gh api -X PUT $URL",
      'subprocess.run([\n  "gh", "api",\n  "repos/o/dg/pulls/12/merge",\n])',
      "echo -R o/dg merge 1 | xargs gh pr",
      "echo --repo=o/dg merge 1 | xargs gh pr",
      "echo -Ro/dg merge 1 | xargs gh pr",
      // dg の語と merge の間にオプションでない語がある形と、merge が語の一部の形は除かない
      "echo dg x merge 1 | xargs gh pr",
      "gh pr view 1 && mise run dg -- gate merge t1",
      "gh pr view 1 && mise run dg -- --json --actor agent gate merge t1",
      "gh pr view 1 && xdg merge",
      "gh pr view 1 && dg-tool merge",
      // dg merge を除いても、gh api の同じ操作は元の文字列で止める
      "dg merge t1 && gh api -X PUT repos/o/r/pulls/1/merge",
      // dg の語の後でも、gh の語を越えては除かない
      "dg sync $(gh pr merge 1)",
      "dg --x gh merge pr",
      // gh api の同じ操作
      "gh api -X PUT repos/o/r/pulls/482/merge",
      "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
      // 任意の言語のコードでは pr と merge が隣り合わない
      "python3 - <<'EOF'\nimport subprocess\nsubprocess.run([\n  'gh',\n  'pr',\n  'merge',\n  '1',\n])\nEOF",
      "python3 -c \"import os; os.system('gh pr ' + 'merge 1')\"",
      "git fetch --upload-pack=\"sh -c 'gh pr merge 1'\" /tmp/x",
    ])
      expect(advancesPrOutsideDg(c), c).toBe(true);
  });

  it("本文の引用符・ヒアドキュメント・コメントの中の gh pr merge・ready の語も伏せずに止め、拒む文がファイル渡しの道を案内する", () => {
    for (const c of [
      'echo "gh pr merge 482 を打つ"',
      "echo ok # gh pr merge はまだ打たない",
      "git commit -m 'gh pr merge を止める'",
      "git commit -F - <<'EOF'\ngh pr merge 482 を止める\nEOF",
      "git commit -m \"$(cat <<'EOF'\ngh pr merge 482 を止める\nEOF\n)\"",
      'gh pr create --draft --title "t545" --body "gh pr ready は dg のコマンドで"',
      "gh pr comment 482 --body 'gh pr merge はまだ'",
      "cat > /tmp/note.md <<'EOF'\ngh pr merge 482\nEOF",
    ])
      expect(advancesPrOutsideDg(c), c).toBe(true);
    expect(GH_PR_DENIED).toContain("--body-file");
    expect(GH_PR_DENIED).toContain("git commit -F");
    // 段が変更に合わないときの付け替えを案内する（版上げの例は出さない。t661）
    expect(GH_PR_DENIED).toContain("dg ticket update <id> --gate <level>");
    expect(GH_PR_DENIED).not.toContain("version-bump");
    // ファイルで渡せば通る
    for (const c of [
      "gh pr create --draft --title t555 --body-file /tmp/body.md",
      "git commit -F /tmp/msg.txt",
    ])
      expect(advancesPrOutsideDg(c), c).toBe(false);
  });

  it("dg ready・dg merge（mise run dg -- merge … も）と gh pr ready --undo、PR を進めない gh は通す", () => {
    for (const c of [
      "gh pr view 482",
      "gh pr list --state merged",
      "gh pr ready 482 --undo",
      "gh pr view $PR --json state",
      "gh pr checks 482 && git merge-base main HEAD",
      "mise run dg -- --json --actor agent merge t545",
      "DEGUBOARD_ACTOR=agent mise run dg -- ready t545",
      "dg ready t1",
      'mise run dg -- merge t545 --delete-branch && echo "$HOME" && gh pr view 1',
      "node packages/cli/bin/dg.js ready t1",
      "cd $WT && mise run check && mise run dg -- merge t545",
      // PR を読む gh と続けて打った dg merge（pr の語は gh の側にしかない）
      "gh pr view 5 --json state && mise run dg -- --json --actor agent merge t545 --approved-by human",
      "python3 scripts/x.py && gh pr view 5 --json mergeable",
      // パスで呼ぶ dg と、引用符で囲んだパス
      "gh pr view 5 && node packages/cli/bin/dg.js --json --actor=agent ready t1",
      "gh pr view 5 && ./node_modules/.bin/dg merge t1",
      "gh pr view 5; /usr/local/bin/dg merge t1",
      'gh pr view 5 && node "$WT/packages/cli/bin/dg.js" -- merge t1',
      "(gh pr view 5; dg merge)",
      // パスとブランチ名の一部の ready・merge は語でない
      "gh pr view 1 && git -C /x/t1670-unify-ready-merge status",
      // gh の語がなければ、pr・merge の語があっても通す
      'git commit -m "dg merge で PR を進める"',
      "git merge origin/main && echo pr",
    ])
      expect(advancesPrOutsideDg(c), c).toBe(false);
  });

  const pre = (ctx: CommandContext, toolInput: Record<string, unknown>, tool = "Bash") =>
    runCommand(hook, ctx, {
      event: "PreToolUse",
      payload: {
        session_id: SESSION,
        tool_name: tool,
        tool_input: toolInput,
        cwd: ctx.repo.topLevel,
      },
    });

  it("書くツールの .git/deguboard/ の下のパスを拒み、拒む文を Adapter の形で返す。外のパスは通す", async () => {
    const { ctx } = await prepared();
    const denied = await pre(
      ctx,
      { file_path: path.join(ctx.repo.dataDir, "tickets", "t1.md") },
      "Write",
    );
    const out = JSON.parse((denied.data as HookView).output!) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("with dg commands");
    const allowed = await pre(ctx, { file_path: "src/a.ts" }, "Edit");
    expect((allowed.data as HookView).output).toBeUndefined();
  });

  it("dg を経由しない gh pr merge・ready は、チケットの有無やゲートによらず拒み、dg pr のコマンドと人に頼む例外を案内する", async () => {
    const { ctx } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 5 });
    for (const command of ["gh pr merge 5 --squash", "gh pr merge 99 --squash", "gh pr ready"]) {
      const denied = await pre(ctx, { command });
      const reason = (
        JSON.parse((denied.data as HookView).output!) as {
          hookSpecificOutput: { permissionDecisionReason: string };
        }
      ).hookSpecificOutput.permissionDecisionReason;
      expect(reason, command).toContain("dg merge <ticket>");
      // 満たさないままのマージは、人に聞いて承認者を渡した dg merge で行う（人に gh pr merge を打ってもらわない。t884）
      expect(reason, command).toContain("dg merge <ticket> --approved-by human");
      expect(reason, command).toContain("do not ask a person to run gh pr merge");
      expect(reason, command).toContain("For ready, ask a person to run gh pr ready");
    }
    // 取り消し（--undo）と、ほかの gh のコマンドと dg merge は通す
    for (const command of [
      "gh pr ready 5 --undo",
      "gh pr view 5",
      "mise run dg -- --json --actor agent merge t1",
    ]) {
      const view = (await pre(ctx, { command })).data as HookView;
      expect(view.output, command).toBeUndefined();
      expect(view.done, command).toEqual([]);
    }
  });

  it("PreToolUse はストアを開かずに判定する。ストアのファイルがなくても拒み、ほかのイベントはストアを開く（t554）", async () => {
    const { ctx } = await prepared();
    // ストア（チケット・Plan・Epic・Iteration・config）のファイルを消す。初期化の印のデータのリポジトリの .git だけを残す
    for (const entry of await readdir(ctx.repo.dataDir))
      if (entry !== ".git")
        await rm(path.join(ctx.repo.dataDir, entry), { recursive: true, force: true });
    const opts = { cwd: ctx.repo.topLevel, actor: { kind: "agent" as const, user: "eiki" } };
    const input = (tool: string, toolInput: Record<string, unknown>) => ({
      event: "PreToolUse",
      payload: {
        session_id: SESSION,
        tool_name: tool,
        tool_input: toolInput,
        cwd: ctx.repo.topLevel,
      },
    });
    const writeInput = input("Write", {
      file_path: path.join(ctx.repo.dataDir, "tickets", "t1.md"),
    });
    const light = await openContextFor(hook, writeInput, opts);
    expect(light.storeless).toBe(true);
    expect(() => light.store).toThrow("storeless");
    expect(() => light.config).toThrow("storeless");
    for (const [i, reason] of [
      [writeInput, "with dg commands"],
      [input("Bash", { command: "rm .git/deguboard/tickets/t1.md" }), "with dg commands"],
      [input("Bash", { command: "gh pr merge 5 --squash" }), "dg merge <ticket>"],
    ] as const) {
      const r = await runCommand(hook, await openContextFor(hook, i, opts), i);
      expect((r.data as HookView).output).toContain(reason);
      expect(r.warnings).toEqual([]);
    }
    const allowed = input("Bash", { command: "ls" });
    const r = await runCommand(hook, await openContextFor(hook, allowed, opts), allowed);
    expect((r.data as HookView).output).toBeUndefined();
    // PreToolUse 以外（ここでは SessionStart）はストアを開く
    const full = await openContextFor(
      hook,
      { event: "SessionStart", payload: { session_id: SESSION } },
      opts,
    );
    expect(full.storeless).toBeUndefined();
    expect(full.store).toBeDefined();
  });

  it("初期化していないリポジトリでは、PreToolUse も今までどおり NOT_INITIALIZED で何も拒まない（t554）", async () => {
    const { ctx } = await prepared();
    await rm(ctx.repo.dataDir, { recursive: true, force: true });
    const opts = { cwd: ctx.repo.topLevel, actor: { kind: "agent" as const, user: "eiki" } };
    const input = {
      event: "PreToolUse",
      payload: {
        session_id: SESSION,
        tool_name: "Bash",
        tool_input: { command: "gh pr merge 5 --squash" },
        cwd: ctx.repo.topLevel,
      },
    };
    // CLI はこの失敗を標準エラーに書いて 0 で返すので、フックはツールを止めない
    await expect(openContextFor(hook, input, opts)).rejects.toThrow("is not initialized");
  });
});

describe("手直しの Run の印と run retry-reason（RN-7・RN-8）", () => {
  const fixRuns = async (ctx: CommandContext, ticket: string) =>
    ((await runCommand(runList, ctx, { ticket })).data as RunView[]).filter(
      (r) => r.step === "fix",
    );

  it("印 step=fix の起動は、開いたままの前の手直しの Run を区切りとして閉じてから開く。別のセッションの前の手直しは interrupted で閉じる", async () => {
    const { ctx, parent } = await prepared();
    const previous = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "fix",
        agent: "claude-code",
        session: SESSION,
      })
    ).data as Run;
    const { warnings } = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=fix\n\n直す"),
    );
    expect(warnings).toContainEqual(
      `t1: closing the earlier fix Run ${previous.id} with the start of the next fix Run as the boundary, at the start time, since there was no push`,
    );
    const runs = await fixRuns(ctx, "t1");
    expect(runs.find((r) => r.id === previous.id)).toMatchObject({
      result: "success",
      running: false,
    });
    // 開いている手直しの Run はいつも 1 本
    expect(runs.filter((r) => r.running)).toHaveLength(1);

    const stale = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "fix",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    await call(ctx, "PostToolUse", launched(parent, "a2", "deguboard: ticket=t2 step=fix"));
    const runs2 = await fixRuns(ctx, "t2");
    expect(runs2.find((r) => r.id === stale.id)).toMatchObject({
      result: "interrupted",
      error: STALE_SESSION_ERROR,
    });
    expect(runs2.filter((r) => r.running)).toHaveLength(1);
  });

  it("印 step=review の起動も、開いたままの手直しの Run を区切りとして閉じてから開く。見直しを開くときは別のセッションの手直しも success で閉じる（RN-6）", async () => {
    const { ctx, parent } = await prepared();
    const same = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "fix",
        agent: "claude-code",
        session: SESSION,
      })
    ).data as Run;
    const other = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "fix",
        agent: "claude-code",
        session: "s-old",
      })
    ).data as Run;
    const { warnings } = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=review\n\n見直す"),
    );
    expect(warnings).toContainEqual(
      `t1: closing the earlier fix Run ${same.id} with the start of the next review Run as the boundary, at the start time, since there was no push`,
    );
    await call(ctx, "PostToolUse", launched(parent, "a2", "deguboard: ticket=t2 step=review"));
    expect((await fixRuns(ctx, "t1"))[0]).toMatchObject({
      id: same.id,
      result: "success",
      running: false,
    });
    expect((await fixRuns(ctx, "t2"))[0]).toMatchObject({
      id: other.id,
      result: "success",
      error: null,
      running: false,
    });
    expect((await peekRunningRuns(ctx.repo)).map((r) => [r.ticket, r.step]).sort()).toEqual([
      ["t1", "review"],
      ["t2", "review"],
    ]);
  });

  it("前景の起動でかかった時間だけ前にした開始が、手直しの Run の開始より前なら閉じず、同じ秒と後なら閉じる（RN-6）", async () => {
    const { ctx, parent, subagent } = await prepared();
    let clock = new Date("2026-11-08T01:10:00Z");
    ctx.now = () => clock;
    const fixOf = async (ticket: "t1" | "t2") =>
      (
        await runCommand(runStart, ctx, {
          ticket,
          step: "fix",
          agent: "claude-code",
          session: SESSION,
        })
      ).data as Run;
    const foreground = async (agentId: string, prompt: string, durationMs: number) => {
      await subagentRecord(subagent(agentId), prompt, 1);
      return call(ctx, "PostToolUse", {
        ...launched(parent, agentId, prompt),
        tool_response: {
          status: "completed",
          agentId,
          resolvedModel: "claude-test-1",
          totalDurationMs: durationMs,
        },
      });
    };
    // t1：01:10 に始まった手直しの後、01:20 に返った前景の見直しは 20 分かかった（開始は 01:00 で手直しより前）
    const before = await fixOf("t1");
    clock = new Date("2026-11-08T01:20:00Z");
    await foreground("a1", "deguboard: ticket=t1 step=review", 20 * 60_000);
    expect((await fixRuns(ctx, "t1"))[0]).toMatchObject({ id: before.id, running: true });
    // t2：01:20 に始まった手直しの後、01:30 に返った前景の見直しは 10 分かかった（開始は手直しと同じ 01:20）
    const sameSecond = await fixOf("t2");
    clock = new Date("2026-11-08T01:30:00Z");
    await foreground("a2", "deguboard: ticket=t2 step=review", 10 * 60_000);
    expect((await fixRuns(ctx, "t2"))[0]).toMatchObject({
      id: sameSecond.id,
      result: "success",
      finished_at: "2026-11-08T01:20:00Z",
      running: false,
    });
    // t1：01:40 に返った前景の手直しは 5 分かかった（開始は 01:35 で手直しより後）。前の手直しを閉じて開き直す
    clock = new Date("2026-11-08T01:40:00Z");
    await foreground("a3", "deguboard: ticket=t1 step=fix", 5 * 60_000);
    expect((await fixRuns(ctx, "t1")).find((r) => r.id === before.id)).toMatchObject({
      result: "success",
      finished_at: "2026-11-08T01:35:00Z",
      running: false,
    });
  });

  it("背景で起動した手直しは、run retry-reason がフックの開いた Run に理由を書き足し、回数を理由の数にする", async () => {
    const { ctx, parent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=fix"));
    const first = (await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["型の誤り"] }))
      .data as Run;
    expect(first).toMatchObject({ step: "fix", retries: 1, retry_reasons: ["型の誤り"] });
    const second = (
      await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["文書のずれ", "名前"] })
    ).data as Run;
    expect(second).toMatchObject({
      id: first.id,
      retries: 3,
      retry_reasons: ["型の誤り", "文書のずれ", "名前"],
    });
    expect(await fixRuns(ctx, "t1")).toHaveLength(1);
    // PR のないチケットでは使い方の誤り（要らない保留を残さない）
    await expect(
      runCommand(runRetryReason, ctx, { ticket: "t2", reasons: ["打ち間違い"] }),
    ).rejects.toThrow("has no PR");
  });

  it("前景で起動した手直しの理由は保留になり、フックが開いた Run に結び付く。手直し 1 回につき Run は 1 本", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    const prompt = "deguboard: ticket=t1 step=fix\n\n直す";
    await subagentRecord(subagent("a1"), prompt, 1);
    const held = await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["型の誤り"] });
    expect(held.data).toMatchObject({ pending: true, reasons: ["型の誤り"] });
    const { view } = await call(ctx, "PostToolUse", {
      ...launched(parent, "a1", prompt),
      tool_response: {
        status: "completed",
        agentId: "a1",
        resolvedModel: "claude-test-1",
        totalDurationMs: 90_000,
      },
    });
    expect(view.done).toContainEqual(expect.stringContaining("pending retry reasons"));
    const runs = await fixRuns(ctx, "t1");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ retries: 1, retry_reasons: ["型の誤り"] });
  });

  it("最後の見直しより前に始まった手直しの Run（前の回の残り）には書き足さず、保留にして次の手直しの Run に結び付ける", async () => {
    const { ctx, parent, subagent } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12 });
    let clock = new Date("2026-11-08T01:00:00Z");
    ctx.now = () => clock;
    const old = (
      await runCommand(runStart, ctx, {
        ticket: "t1",
        step: "fix",
        agent: "claude-code",
        session: SESSION,
      })
    ).data as Run;
    // 見直しの Run は普段は開いた openRun が前の手直しを閉じるので、閉じずに開いた形（別のマシン・前の版の dg）を startRun で作る
    clock = new Date("2026-11-08T01:10:00Z");
    await startRun(ctx.repo, {
      ticket: "t1",
      step: "review",
      agent: "claude-code",
      session: SESSION,
      now: clock,
    });
    clock = new Date("2026-11-08T01:20:00Z");
    const held = await runCommand(runRetryReason, ctx, { ticket: "t1", reasons: ["次の指摘"] });
    expect(held.data).toMatchObject({ pending: true });
    expect((await peekRunningRuns(ctx.repo)).find((r) => r.id === old.id)).toMatchObject({
      retry_reasons: [],
    });
    // 手直しの起動（背景）が前の回を閉じて開き、止まるときに保留の理由を結び付ける
    const prompt = "deguboard: ticket=t1 step=fix";
    await call(ctx, "PostToolUse", launched(parent, "a1", prompt));
    const fresh = (await peekRunningRuns(ctx.repo)).find((r) => r.step === "fix")!;
    expect(fresh.id).not.toBe(old.id);
    await subagentRecord(subagent("a1"), prompt, 1);
    await call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: "a1",
      agent_transcript_path: subagent("a1"),
    });
    const runs = await fixRuns(ctx, "t1");
    expect(runs.find((r) => r.id === old.id)).toMatchObject({ running: false, retry_reasons: [] });
    expect(runs.find((r) => r.id === fresh.id)).toMatchObject({ retry_reasons: ["次の指摘"] });
  });

  it("人や親が自分で直すときの ticket claim --retry-reason は今のとおり手直しの Run を開き、run retry-reason はその Run に書き足す", async () => {
    const { ctx } = await prepared();
    // PR のある自分の claim（もう一度の claim になる）を作る
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      branch: "t2",
      no_run: true,
    });
    await runCommand(ticketUpdate, ctx, { ticket: "t2", pr: 9 });
    const claimed = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      agent: "claude-code",
      retry_reasons: ["親が直す"],
    });
    const runId = (claimed.data as { run: string | null }).run;
    expect(runId).not.toBeNull();
    const added = (await runCommand(runRetryReason, ctx, { ticket: "t2", reasons: ["もう 1 件"] }))
      .data as Run;
    expect(added).toMatchObject({
      id: runId,
      retry_reasons: ["親が直す", "もう 1 件"],
      retries: 2,
    });
  });
});

describe("フックが届いていないセッションの警告（t697）", () => {
  const SILENT = "No dg hook has reached this claude-code session";

  it("Claude Code の中で、そのセッションにフックが届いていなければ、claim --no-run・next・brief が警告する。届けば警告しない", async () => {
    const { ctx, home, parent } = await prepared();
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    const silentIn = (warnings: string[]) => warnings.some((w) => w.includes(SILENT));

    const claimed = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
      no_run: true,
    });
    expect(silentIn(claimed.warnings)).toBe(true);
    // 警告は、使用量と時間は残らないが見直しの結果は残る、と知らせる（t702）
    const said = claimed.warnings.find((w) => w.includes(SILENT)) ?? "";
    expect(said).toContain("their usage and time are not kept, but a review result is still kept");
    const step = await runCommand(next, ctx, { ticket: "t2" });
    expect((step.data as NextStep & { brief?: string }).brief).toBeDefined();
    expect(silentIn(step.warnings)).toBe(true);
    const text = await runCommand(brief, ctx, { ticket: "t1", role: "implement" });
    expect(silentIn(text.warnings)).toBe(true);

    // このセッションのフックが 1 つ届けば（SessionStart に限らない）、どれも警告しない
    await call(ctx, "PreToolUse", {
      session_id: SESSION,
      transcript_path: parent,
      tool_name: "Bash",
      cwd: ctx.repo.topLevel,
      tool_input: { command: "ls" },
    });
    expect(silentIn((await runCommand(next, ctx, { ticket: "t2" })).warnings)).toBe(false);
    expect(
      silentIn((await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).warnings),
    ).toBe(false);
    const again = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      branch: "t2",
      no_run: true,
    });
    expect(silentIn(again.warnings)).toBe(false);
  });

  it("別のセッションに届いた記録では警告を消さない。エージェントの外（判定できない）では警告しない", async () => {
    const { ctx, home, parent } = await prepared();
    await call(ctx, "SessionStart", { session_id: "s-other", transcript_path: parent });
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    const step = await runCommand(next, ctx, { ticket: "t1" });
    expect(step.warnings.some((w) => w.includes(SILENT))).toBe(true);

    ctx.env = { HOME: home };
    const outside = await runCommand(next, ctx, { ticket: "t1" });
    expect(outside.warnings.some((w) => w.includes(SILENT))).toBe(false);
  });
});

describe("フックの中の警告と、届かない SubagentStop を後から知らせる（t756）", () => {
  const STOP_MISSING = "No SubagentStop hook has reached this session";
  const sessionsDir = (ctx: CommandContext) => path.join(ctx.repo.localDir, "hook-sessions");
  const stopped = (ctx: CommandContext, agentId: string, transcript: string) =>
    call(ctx, "SubagentStop", {
      session_id: SESSION,
      agent_id: agentId,
      agent_transcript_path: transcript,
      last_assistant_message: "終わり",
    });

  it("フックの中の警告をセッションごとに deguboard-local に残し、next・brief がまだ知らせていないものだけを一度ずつ知らせる", async () => {
    const { ctx, parent } = await prepared();
    // 印のチケットがないので Run を開けない（警告は標準エラーに出るだけで、誰にも届かない）
    const missing = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t99 step=review"),
    );
    expect(missing.warnings).toEqual([expect.stringContaining("The marked ticket t99")]);
    const lines = (await readFile(path.join(sessionsDir(ctx), `${SESSION}.warnings.jsonl`), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; text: string; at: string });
    expect(lines).toEqual([
      {
        event: "PostToolUse",
        at: expect.any(String),
        text: expect.stringContaining("The marked ticket t99"),
      },
    ]);

    const hookWarned = (warnings: string[], text: string) =>
      warnings.filter((w) => w.startsWith("dg hook PostToolUse") && w.includes(text));
    const first = await runCommand(next, ctx, { ticket: "t1" });
    expect(hookWarned(first.warnings, "t99")).toEqual([
      expect.stringContaining(`session ${SESSION}`),
    ]);
    // 知らせたものは、next でも brief でも二度は知らせない
    expect(hookWarned((await runCommand(next, ctx, { ticket: "t1" })).warnings, "t99")).toEqual([]);
    await call(ctx, "PostToolUse", launched(parent, "a2", "deguboard: ticket=t98 step=review"));
    const text = await runCommand(brief, ctx, { ticket: "t1", role: "implement" });
    expect(hookWarned(text.warnings, "t99")).toEqual([]);
    expect(hookWarned(text.warnings, "t98")).toHaveLength(1);
    expect(
      hookWarned(
        (await runCommand(brief, ctx, { ticket: "t1", role: "implement" })).warnings,
        "t98",
      ),
    ).toEqual([]);
  });

  it("警告のファイルが消えて同じセッション ID で作り直されたら、前の知らせた位置を使わずに新しい警告を知らせる", async () => {
    const { ctx } = await prepared();
    const local = ctx.repo.localDir;
    await recordHookWarnings(local, "s-resumed", "Stop", "2026-01-01T00:00:00Z", ["古い警告 1"]);
    expect(await takeHookWarnings(local)).toEqual([expect.stringContaining("古い警告 1")]);
    // 警告のファイルだけが消え（古くなって片付けた）、知らせた位置は残っている
    await rm(path.join(sessionsDir(ctx), "s-resumed.warnings.jsonl"));
    await recordHookWarnings(local, "s-resumed", "Stop", "2026-03-01T00:00:00Z", [
      "新しい警告 1",
      "新しい警告 2",
    ]);
    expect(await takeHookWarnings(local)).toEqual([
      expect.stringContaining("新しい警告 1"),
      expect.stringContaining("新しい警告 2"),
    ]);
    expect(await takeHookWarnings(local)).toEqual([]);
  });

  it("古い記録を片付けるとき、警告のファイルがなくなった知らせた位置も消す", async () => {
    const { ctx } = await prepared();
    const local = ctx.repo.localDir;
    await recordHookWarnings(local, "s-old", "Stop", "2026-01-01T00:00:00Z", ["古い警告"]);
    await takeHookWarnings(local);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await utimes(path.join(sessionsDir(ctx), "s-old.warnings.jsonl"), old, old);
    await pruneHookSessions(local, new Date());
    expect((await readdir(sessionsDir(ctx))).filter((n) => n.startsWith("s-old"))).toEqual([]);
  });

  it("届いた出来事の種類をセッションごとに残す", async () => {
    const { ctx, parent, subagent } = await prepared();
    await call(ctx, "PreToolUse", {
      session_id: SESSION,
      transcript_path: parent,
      tool_name: "Bash",
      cwd: ctx.repo.topLevel,
      tool_input: { command: "ls" },
    });
    await stopped(ctx, "a1", subagent("a1"));
    expect(await hookKindsOf(ctx.repo.localDir, SESSION)).toEqual([
      "subagent_stopped",
      "tool_requested",
    ]);
    expect(await hookKindsOf(ctx.repo.localDir, "s-other")).toEqual([]);
  });

  it("印で開いたバックグラウンドの起動を並べても、まだ動いているのと見分けられないので警告せず、SubagentStop が届かないままセッションが終われば一度だけ警告を残して next が知らせる", async () => {
    const { ctx, parent } = await prepared();
    const one = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=implement"),
    );
    expect(one.warnings.some((w) => w.includes(STOP_MISSING))).toBe(false);
    // 並べて頼んだ 2 つ目は 1 つ目が動いている間に来るので、SubagentStop が届いていなくても正常
    const two = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t2 step=implement"),
    );
    expect(two.warnings.some((w) => w.includes(STOP_MISSING))).toBe(false);
    expect(
      (await runCommand(next, ctx, { ticket: "t1" })).warnings.some((w) =>
        w.includes(STOP_MISSING),
      ),
    ).toBe(false);
    const end = await call(ctx, "SessionEnd", { session_id: SESSION, reason: "other" });
    expect(end.warnings.filter((w) => w.includes(STOP_MISSING))).toHaveLength(1);
    const step = await runCommand(next, ctx, { ticket: "t1" });
    expect(step.warnings.filter((w) => w.includes(STOP_MISSING))).toEqual([
      expect.stringMatching(/^dg hook SessionEnd .*2 sub-agent\(s\) were started with the marker/),
    ]);
    // セッションごとに一度だけ（もう一度の終わりでは書かない）
    const again = await call(ctx, "SessionEnd", { session_id: SESSION, reason: "other" });
    expect(again.warnings.some((w) => w.includes(STOP_MISSING))).toBe(false);
  });

  it("SubagentStop が一度でも届いたセッションは警告しない。前景の起動とセッションの終わりは、起動 1 つでも警告する", async () => {
    const { ctx, parent, subagent } = await prepared();
    await stopped(ctx, "x", subagent("x"));
    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=implement"));
    const two = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t2 step=implement"),
    );
    expect(two.warnings.some((w) => w.includes(STOP_MISSING))).toBe(false);

    // 前景の起動（SubagentStop は結果より先に来るはず）
    const fg = await prepared();
    const prompt = "deguboard: ticket=t1 step=investigate\n\n調べる";
    await subagentRecord(fg.subagent("a1"), prompt, 1);
    const done = await call(fg.ctx, "PostToolUse", {
      ...launched(fg.parent, "a1", prompt),
      tool_response: {
        status: "completed",
        agentId: "a1",
        resolvedModel: "claude-test-1",
        totalDurationMs: 1_000,
        content: [{ type: "text", text: "終わり" }],
      },
    });
    expect(done.warnings.filter((w) => w.includes(STOP_MISSING))).toHaveLength(1);

    // セッションの終わり（バックグラウンドの起動 1 つ）
    const bg = await prepared();
    await call(
      bg.ctx,
      "PostToolUse",
      launched(bg.parent, "a1", "deguboard: ticket=t1 step=implement"),
    );
    const end = await call(bg.ctx, "SessionEnd", { session_id: SESSION, reason: "other" });
    expect(end.warnings.filter((w) => w.includes(STOP_MISSING))).toHaveLength(1);
    // 終わったセッションの警告は、次のセッション（エージェントの外でも）の next が知らせる
    bg.ctx.env = { HOME: bg.home };
    const later = await runCommand(next, bg.ctx, { ticket: "t2" });
    expect(later.warnings.filter((w) => w.includes(STOP_MISSING))).toEqual([
      expect.stringMatching(/^dg hook SessionEnd /),
    ]);
  });
});

describe("フックが届くセッションの agent の claim は Run を開かない（t713・t1303）", () => {
  const SELF = "dg hooks reach this session, so this claim opened no";
  const selfIn = (warnings: string[]) => warnings.some((w) => w.includes(SELF));
  const reach = (ctx: CommandContext, parent: string) =>
    call(ctx, "PreToolUse", {
      session_id: SESSION,
      transcript_path: parent,
      tool_name: "Bash",
      cwd: ctx.repo.topLevel,
      tool_input: { command: "ls" },
    });

  it("フックが届いたセッションの agent の claim は、新しい claim・--without-branch・もう一度の claim のどれも Run を開かず、印で頼む方法を警告する。--no-run と人の claim は警告しない", async () => {
    const { ctx, home, parent } = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    await runCommand(ticketCreate, ctx, { title: "D", approved_by: "human" });
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    await reach(ctx, parent);

    const self = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
    });
    expect(self.warnings.filter((w) => w.includes(SELF))).toEqual([
      expect.stringContaining("put deguboard: ticket=t1 step=implement on the first line"),
    ]);
    // claim は今のまま取れ、Run だけ開かない
    expect((self.data as { run: string | null; status: string }).run).toBeNull();
    expect((self.data as { status: string }).status).toBe("in_progress");

    const delegated = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      branch: "t2",
      no_run: true,
    });
    expect(selfIn(delegated.warnings)).toBe(false);

    const noPr = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      ticket: "t3",
      without_branch: true,
    });
    // PR の要らない作業の Run も残さない
    expect(noPr.warnings.filter((w) => w.includes(SELF))).toEqual([
      expect.stringContaining("Work that needs no PR and that the parent does itself keeps no Run"),
    ]);
    expect((noPr.data as { run: string | null }).run).toBeNull();

    // 人の claim は今までどおり Run を開かず、知らせもしない
    const person = await runCommand(ticketClaim, asHuman(ctx), {
      no_worktree: true,
      ticket: "t4",
      branch: "t4",
    });
    expect(selfIn(person.warnings)).toBe(false);
    expect((person.data as { run: string | null }).run).toBeNull();

    // もう一度の claim（手直し）も手直しの Run を開かず、渡した理由が書かれなかったことも知らせる
    await runCommand(ticketUpdate, ctx, { ticket: "t2", pr: 9 });
    const reclaimed = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      retry_reasons: ["親が直す"],
    });
    expect(reclaimed.warnings.filter((w) => w.includes(SELF))).toEqual([
      expect.stringMatching(
        /put deguboard: ticket=t2 step=fix on the first line.*The retry reasons were not recorded/,
      ),
    ]);
    expect((reclaimed.data as { run: string | null }).run).toBeNull();
    const reclaimedNoRun = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      no_run: true,
    });
    expect(selfIn(reclaimedNoRun.warnings)).toBe(false);
    // どの claim も Run を開いていない
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);
  });

  it("フックが届いていないセッション・別のセッションに届いた記録・エージェントの外では、今までどおり Run を開いて警告しない", async () => {
    const { ctx, home, parent } = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    await call(ctx, "SessionStart", { session_id: "s-other", transcript_path: parent });
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    const silent = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
    });
    expect(selfIn(silent.warnings)).toBe(false);
    expect((silent.data as { run: string | null }).run).not.toBeNull();

    await reach(ctx, parent);
    ctx.env = { HOME: home };
    const outside = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      branch: "t2",
      agent: "claude-code",
    });
    expect(selfIn(outside.warnings)).toBe(false);
    expect((outside.data as { run: string | null }).run).not.toBeNull();

    // PR の要らない作業も、フックが届いていないセッションでは今までどおり実装の Run を開く
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s-unreached" };
    const noPr = await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      ticket: "t3",
      without_branch: true,
    });
    expect(selfIn(noPr.warnings)).toBe(false);
    expect((noPr.data as { run: string | null }).run).not.toBeNull();
  });

  it("フックが届いたセッションの dg next は、implement の手でいつもサブエージェントに頼むと案内し、届く前は案内しない", async () => {
    const { ctx, home, parent } = await prepared();
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    const always = (s: NextStep) => s.commands.some((c) => c.includes("Always ask a sub-agent"));
    expect(always((await runCommand(next, ctx, { ticket: "t1" })).data as NextStep)).toBe(false);
    await reach(ctx, parent);
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step.kind).toBe("implement");
    expect(always(step)).toBe(true);
  });
});

describe("フックが届くセッションの agent の run start の拒否と、CLAIM_LOST の案内（t717・t1303）", () => {
  const REFUSED = "dg hooks reach this session, so an agent cannot open a Run with run start";
  const reach = (ctx: CommandContext, parent: string) =>
    call(ctx, "PreToolUse", {
      session_id: SESSION,
      transcript_path: parent,
      tool_name: "Bash",
      cwd: ctx.repo.topLevel,
      tool_input: { command: "ls" },
    });

  it("フックが届いたセッションの agent の run start は、step とブランチの有無によらず、印で頼む方法を案内して拒む。人の run start は開く", async () => {
    const { ctx, home, parent } = await prepared();
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    // t1 は作業ブランチのあるチケット、t2 はブランチのないチケット（PR の要らない作業）
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      no_run: true,
      ticket: "t1",
      branch: "t1",
    });
    await reach(ctx, parent);

    for (const [ticket, step] of [
      ["t1", "implement"],
      ["t1", "fix"],
      ["t1", "review"],
      ["t2", "implement"],
      ["t2", "merge"],
    ] as const)
      await expect(
        runCommand(runStart, ctx, { ticket, step, agent: "claude-code" }),
        `${ticket} ${step}`,
      ).rejects.toMatchObject({
        code: "REJECTED",
        message: expect.stringMatching(
          new RegExp(`^${REFUSED}.*put deguboard: ticket=${ticket} step=${step} on the first line`),
        ),
      });
    expect(await peekRunningRuns(ctx.repo)).toEqual([]);

    const person = await runCommand(runStart, asHuman(ctx), {
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
    });
    expect((person.data as Run).step).toBe("implement");
  });

  it("フックが届いていないセッション・エージェントの外の agent の run start は、今までどおり Run を開く", async () => {
    const { ctx, home, parent } = await prepared();
    // 別のセッションに届いた記録では拒まない
    await call(ctx, "SessionStart", { session_id: "s-other", transcript_path: parent });
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    const unreached = await runCommand(runStart, ctx, {
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
    });
    expect((unreached.data as Run).step).toBe("implement");
    ctx.env = { HOME: home };
    const outside = await runCommand(runStart, ctx, {
      ticket: "t2",
      step: "fix",
      agent: "claude-code",
    });
    expect((outside.data as Run).step).toBe("fix");
  });

  it("PR のない自分の claim をもう一度 claim すると、フックが届けば brief をサブエージェントに渡す案内を、届かなければ run start の案内を CLAIM_LOST で返す", async () => {
    const { ctx, home, parent } = await prepared();
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    await reach(ctx, parent);
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1",
    });
    await expect(
      runCommand(ticketClaim, ctx, { approved_by: "human", no_worktree: true, ticket: "t1" }),
    ).rejects.toMatchObject({
      code: "CLAIM_LOST",
      message: expect.stringContaining("ask a sub-agent with the brief from dg next"),
    });

    ctx.env = { HOME: home };
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t2",
      branch: "t2",
    });
    await expect(
      runCommand(ticketClaim, ctx, { approved_by: "human", no_worktree: true, ticket: "t2" }),
    ).rejects.toMatchObject({
      code: "CLAIM_LOST",
      message: expect.stringContaining("To keep implementing, use run start"),
    });
  });

  it("PR の要らない作業（branch なし）の自分の claim をもう一度 claim すると、フックが届いていれば run start を勧めず、そのまま続ける案内を CLAIM_LOST で返す", async () => {
    const { ctx, home, parent } = await prepared();
    ctx.env = { HOME: home, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
    await reach(ctx, parent);
    await runCommand(ticketClaim, ctx, {
      approved_by: "human",
      ticket: "t1",
      without_branch: true,
    });
    await expect(
      runCommand(ticketClaim, ctx, { approved_by: "human", ticket: "t1" }),
    ).rejects.toMatchObject({
      code: "CLAIM_LOST",
      message: expect.stringContaining(
        "Keep working on it yourself: dg hooks reach this session, so the work keeps no Run and run start is refused",
      ),
    });
  });
});

describe("落ちたセッションに残ったサブエージェントの Run（RN-6・RN-7。t765）", () => {
  /** 落ちたセッション s-old の印の起動が開いたサブエージェントの Run。記録を書き、最後の更新を ageMs だけ前にする */
  async function oldSubagentRun(
    ctx: CommandContext,
    parent: string,
    ticket: string,
    step: string,
    ageMs: number,
    agentId = "o1",
  ) {
    const oldParent = path.join(path.dirname(parent), "s-old.jsonl");
    const oldSub = path.join(path.dirname(parent), "s-old", "subagents", `agent-${agentId}.jsonl`);
    const prompt = `deguboard: ticket=${ticket} step=${step}`;
    await call(ctx, "PostToolUse", {
      ...launched(oldParent, agentId, prompt),
      session_id: "s-old",
    });
    await subagentRecord(oldSub, prompt, 1);
    const at = new Date(Date.now() - ageMs);
    await utimes(oldSub, at, at);
    const run = (await peekRunningRuns(ctx.repo)).find(
      (r) => r.ticket === ticket && r.step === step,
    )!;
    expect(run).toMatchObject({ session: "s-old" });
    return run;
  }

  async function claimed() {
    const p = await prepared();
    for (const t of ["t1", "t2"])
      await runCommand(ticketClaim, p.ctx, {
        approved_by: "human",
        no_worktree: true,
        ticket: t,
        branch: `${t}`,
        no_run: true,
      });
    p.ctx.env = { ...p.ctx.env, DEGUBOARD_SESSION: SESSION };
    return p;
  }

  const closedRun = async (ctx: CommandContext, id: string) =>
    ((await runCommand(runList, ctx, {})).data as RunView[]).find((r) => r.id === id);

  it("dg next は記録が 30 分より古い別のセッションのサブエージェントの Run を待たずに印で頼み直す手順を返し、印の起動が step によらずその Run を interrupted で閉じてから開く", async () => {
    const { ctx, parent } = await claimed();
    const stale = await oldSubagentRun(ctx, parent, "t1", "implement", 31 * 60_000);
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step).toMatchObject({ kind: "implement", running_run: null });
    expect(step.commands[0]).toContain(`The implement Run ${stale.id} was opened by a sub-agent`);
    expect(step.commands[0]).toContain("closes it as interrupted");
    expect(step.commands).toContain(
      "Put deguboard: ticket=t1 step=implement on the first line of the text you give the sub-agent",
    );
    expect(step.brief).not.toBeNull();

    const { view } = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a1", "deguboard: ticket=t1 step=implement"),
    );
    expect(view.done).toEqual([
      `Closed the implement Run ${stale.id} for t1 with interrupted`,
      expect.stringMatching(/^Opened the implement Run r\S+ for t1$/),
    ]);
    expect(await closedRun(ctx, stale.id)).toMatchObject({
      result: "interrupted",
      error: STALE_SESSION_ERROR,
      running: false,
    });

    // 印の step と違う step の残り（見直し）も、実装の起動が閉じる
    const review = await oldSubagentRun(ctx, parent, "t2", "review", 31 * 60_000, "o2");
    const other = await call(
      ctx,
      "PostToolUse",
      launched(parent, "a2", "deguboard: ticket=t2 step=implement"),
    );
    expect(other.view.done).toContainEqual(
      `Closed the review Run ${review.id} for t2 with interrupted`,
    );
    expect(await closedRun(ctx, review.id)).toMatchObject({ result: "interrupted" });
  });

  it("落ちた残りとして閉じる Run は、記録の最後の更新の時刻で閉じ、落ちてから閉じるまでの時間を Run の時間に入れない", async () => {
    const { ctx, parent } = await claimed();
    // 2 時間前に開き、1 時間前に記録が止まった（落ちた）サブエージェントの Run
    const now = Date.now();
    const realNow = ctx.now;
    ctx.now = () => new Date(now - 2 * 3600_000);
    const stale = await oldSubagentRun(ctx, parent, "t1", "implement", 3600_000);
    ctx.now = realNow;
    // 期待する時刻は記録そのものの更新時刻から取る（秒の境目で Date.now() とずれて落ちないように）
    const oldSub = path.join(path.dirname(parent), "s-old", "subagents", "agent-o1.jsonl");
    const lastWritten = toIsoDateTime((await stat(oldSub)).mtime);

    await call(ctx, "PostToolUse", launched(parent, "a1", "deguboard: ticket=t1 step=implement"));
    const closed = await closedRun(ctx, stale.id);
    expect(closed).toMatchObject({
      result: "interrupted",
      error: STALE_SESSION_ERROR,
      started_at: stale.started_at,
      finished_at: lastWritten,
    });
    expect(closed!.duration_seconds).toBe(
      (Date.parse(lastWritten) - Date.parse(stale.started_at)) / 1000,
    );
    expect(closed!.duration_seconds).toBeLessThan(3600 + 2);
  });

  it("記録が新しいとき・どちらかのセッションが分からないとき・親が自分で開いた Run のときは、dg next は待たせ、印の起動は閉じない", async () => {
    const { ctx, parent } = await claimed();
    const waits = async (ticket: string, id: string) => {
      const step = (await runCommand(next, ctx, { ticket })).data as NextStep;
      expect(step).toMatchObject({ kind: "implement", running_run: id });
      expect(step.commands).toEqual([expect.stringContaining(`Wait for the running Run ${id}`)]);
    };
    const keeps = async (ticket: string, id: string, agentId: string) => {
      const { warnings } = await call(
        ctx,
        "PostToolUse",
        launched(parent, agentId, `deguboard: ticket=${ticket} step=implement`),
      );
      expect(warnings).toContainEqual(
        expect.stringContaining(`Could not open the implement Run of ${ticket}`),
      );
      expect((await peekRunningRuns(ctx.repo)).map((r) => r.id)).toContain(id);
    };

    // 記録が新しい（29 分前）：並行して動いている別のセッションのサブエージェントとみなす
    const fresh = await oldSubagentRun(ctx, parent, "t1", "implement", 29 * 60_000);
    await waits("t1", fresh.id);
    await keeps("t1", fresh.id, "a1");

    // 今のセッションが分からない：落ちた残りと決めない
    const known = ctx.env;
    ctx.env = { HOME: known!["HOME"] };
    const at = new Date(Date.now() - 3600_000);
    const oldSub = path.join(path.dirname(parent), "s-old", "subagents", "agent-o1.jsonl");
    await utimes(oldSub, at, at);
    await waits("t1", fresh.id);
    ctx.env = known;
    // Run のセッションが分からない（null）ときも、印の起動と dg next の判定は落ちた残りと決めない
    expect(await crashedSubagentRunAt(fresh, oldSub, SESSION, new Date())).toBe(toIsoDateTime(at));
    expect(
      await crashedSubagentRunAt({ ...fresh, session: null }, oldSub, SESSION, new Date()),
    ).toBeUndefined();

    // 親が自分で開いた Run（記録が親の記録）は、記録が古くてもセッションをまたいで残す
    const oldParent = path.join(path.dirname(parent), "s-old.jsonl");
    await writeFile(oldParent, "");
    await utimes(oldParent, at, at);
    const own = (
      await runCommand(runStart, ctx, {
        ticket: "t2",
        step: "implement",
        agent: "claude-code",
        session: "s-old",
        transcript: oldParent,
      })
    ).data as Run;
    await waits("t2", own.id);
    await keeps("t2", own.id, "a2");
  });
});
