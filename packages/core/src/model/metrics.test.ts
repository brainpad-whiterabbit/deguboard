import { describe, expect, it } from "vitest";
import {
  measureRuns,
  placeRun,
  runActiveSeconds,
  runDurationSeconds,
  summarizeRuns,
  type LineFacts,
} from "./metrics.js";
import { emptyCauseCounts, emptyUsage, type CauseCounts, type Run } from "./run.js";
import type { Ticket } from "./ticket.js";

function run(id: string, over: Partial<Run> = {}): Run {
  return {
    id: `r20261031-0400${id}-0001` as Run["id"],
    ticket: "t1",
    step: "implement",
    agent: "claude-code",
    model: "opus",
    started_at: "2026-10-31T04:00:00Z",
    finished_at: "2026-10-31T04:01:00Z",
    result: "success",
    error: null,
    retries: 0,
    retry_reasons: [],
    usage: { input: 100, output: 10, cache_read: 0, cache_write: 5 },
    tools: null,
    session: null,
    review: null,
    waited_seconds: null,
    check_seconds: null,
    waiting_since: null,
    settling_since: null,
    ...over,
  };
}

const ticket = (id: string, over: Partial<Ticket> = {}) => ({ id, ...over }) as unknown as Ticket;

describe("Run の集計", () => {
  it("null の値は 0 として足さず、欠けた Run の数を missing に数える。すべて欠ければ合計も null", () => {
    const m = summarizeRuns([
      run("00"),
      run("01", { usage: { ...emptyUsage(), input: 50 }, finished_at: null, result: null }),
      run("02", { usage: emptyUsage(), result: "failure", retries: 2 }),
    ]);
    expect(m).toMatchObject({
      runs: 3,
      results: { success: 1, failure: 1, interrupted: 0, unfinished: 1 },
      retries: 2,
      duration_seconds: 120,
      input: 150,
      output: 10,
      missing: { duration_seconds: 1, input: 1, output: 2, cache_read: 2, cache_write: 2 },
      estimated_runs: 0,
    });
    const none = summarizeRuns([run("03", { usage: emptyUsage() })]);
    expect(none.input).toBeNull();
    expect(none.missing.input).toBe(1);
    expect(summarizeRuns([])).toMatchObject({ runs: 0, input: null, duration_seconds: null });
  });

  it("待った時間と作業時間（実行時間 − 待ち）を足し、待ちの欠けた Run は 0 として足さずに missing に数える（t958）", () => {
    const m = summarizeRuns([
      // 60 秒のうち 45 秒待った
      run("00", { waited_seconds: 45 }),
      // 待たなかった（0 は欠けでない）
      run("01", { waited_seconds: 0 }),
      // 待ちを数えられなかった Run（親が自分で開いた Run・この項目より前の Run）
      run("02"),
      // 実行中の Run は実行時間も待ちもない
      run("03", { finished_at: null, result: null }),
      // 会話記録を取らずに作った見直しの記録は、取れなかった値ではないので欠けに数えない
      run("04", { step: "review", capture: "none" }),
    ]);
    expect(m).toMatchObject({ duration_seconds: 180, waited_seconds: 45, active_seconds: 75 });
    expect(m.missing).toMatchObject({ duration_seconds: 1, waited_seconds: 2, active_seconds: 2 });
    // 待ちのある Run が 1 つもなければ、0 でなく null
    const none = summarizeRuns([run("05")]);
    expect(none).toMatchObject({
      duration_seconds: 60,
      waited_seconds: null,
      active_seconds: null,
    });
    expect(runActiveSeconds(run("06", { waited_seconds: 45 }))).toBe(15);
    expect(runActiveSeconds(run("07"))).toBeNull();
    expect(runActiveSeconds(run("08", { waited_seconds: 5, finished_at: null }))).toBeNull();
  });

  it("検査とテストを回していた秒数を足し、欠けた Run は 0 として足さずに missing に数える。作業時間に対する割合は、両方がある Run だけで出す（t1128）", () => {
    const m = summarizeRuns([
      // 作業時間 40 秒のうち 10 秒
      run("00", { waited_seconds: 20, check_seconds: 10 }),
      // 回さなかった（0 は欠けでない）。作業時間 60 秒
      run("01", { waited_seconds: 0, check_seconds: 0 }),
      // 待ちを数えられなかった Run（親が自分で開いた Run）は、秒数は足すが割合には入れない
      run("02", { check_seconds: 30 }),
      // 数えない Adapter の Run は欠けに数える（RN-2）。その作業時間も割合に入れない
      run("03", { agent: "codex", waited_seconds: 0 }),
      // 会話記録を取らずに作った見直しの記録は、欠けに数えない
      run("04", { step: "review", capture: "none" }),
    ]);
    expect(m).toMatchObject({ check_seconds: 40, active_seconds: 160, check_ratio: 0.1 });
    expect(m.missing.check_seconds).toBe(1);
    // 値のある Run がなければ、どちらも 0 でなく null
    expect(summarizeRuns([run("05", { waited_seconds: 0 })])).toMatchObject({
      check_seconds: null,
      check_ratio: null,
    });
    // 両方のある Run がないか、その作業時間が 0 なら、割合は null
    expect(summarizeRuns([run("06", { check_seconds: 5 })]).check_ratio).toBeNull();
    const zero = run("07", { waited_seconds: 60, check_seconds: 0 });
    expect(summarizeRuns([zero]).check_ratio).toBeNull();
    // 小数第 3 位に丸める（60 秒のうち 20 秒）
    expect(summarizeRuns([run("08", { waited_seconds: 0, check_seconds: 20 })]).check_ratio).toBe(
      0.333,
    );
  });

  it("ツールの回数は種類ごとに足し、null の Run は足さずに missing.tools に数える。すべて欠ければ null", () => {
    const tools = (n: number) => ({
      read: n,
      search: n,
      write: n,
      bash: n,
      other: n,
      read_before_write: n,
      search_before_write: n,
    });
    const m = summarizeRuns([
      run("00", { tools: tools(1) }),
      run("01"),
      run("02", { tools: { ...tools(2), write: 0 } }),
    ]);
    expect(m.tools).toEqual({ ...tools(3), write: 1, errors: null });
    expect(m.missing.tools).toBe(1);
    const none = summarizeRuns([run("03")]);
    expect(none.tools).toBeNull();
    expect(none.missing.tools).toBe(1);
  });

  it("失敗した呼び出しの数（tools.errors）は足し、その数のない Run（この項目より前の Run・印を読めない Run・tools が null の Run）は 0 として足さずに missing.tool_errors に数える", () => {
    const tools = { read: 1, search: 0, write: 1, bash: 2, other: 0 };
    const counts = { ...tools, read_before_write: 1, search_before_write: 0 };
    const m = summarizeRuns([
      run("00", { tools: { ...counts, errors: 2 } }),
      run("01", { tools: counts }), // 回数だけがある（この項目より前の Run、印を読めない会話記録）
      run("02"), // tools のない Run（失敗の印を読めない Adapter）
      run("03", { tools: { ...counts, errors: 0 } }),
      run("04", { tools: { ...counts, errors: 3 } }),
      // 会話記録を取らずに作った見直しの記録は、取れなかった値ではないので欠けに数えない
      run("05", { step: "review", capture: "none" }),
    ]);
    expect(m.tools).toMatchObject({ bash: 8, errors: 5 });
    expect(m.missing).toMatchObject({ tools: 1, tool_errors: 2 });
    // 失敗の数のある Run が 1 つもなければ、0 でなく null
    const none = summarizeRuns([run("06", { tools: counts }), run("07")]);
    expect(none.tools).toMatchObject({ bash: 2, errors: null });
    expect(none.missing.tool_errors).toBe(2);
  });

  it("推定の値を含む Run の数を estimated_runs で示す", () => {
    const m = summarizeRuns([
      run("00", { usage: { ...emptyUsage(), input: 1, estimated: true } }),
      run("01"),
    ]);
    expect(m.estimated_runs).toBe(1);
    expect(m.input).toBe(101);
  });

  it("見直しの原因ごとの数は重い・軽いに分けて足し、原因の数のない見直しは足さずに missing.review_causes に数える。すべて欠ければ null（t915）", () => {
    const counts = (over: Partial<CauseCounts>) => ({ ...emptyCauseCounts(), ...over });
    const m = summarizeRuns([
      run("00", {
        step: "review",
        review: {
          heavy: 2,
          light: 1,
          passed: false,
          causes: {
            heavy: counts({ ticket: 1, implementation: 1 }),
            light: counts({ documents: 1 }),
          },
        },
      }),
      // 原因の数ができる前の Run（キーがない）
      run("01", { step: "review", review: { heavy: 3, light: 0, passed: false } }),
      run("02", {
        step: "review",
        review: {
          heavy: 1,
          light: 2,
          passed: false,
          causes: { heavy: counts({ ticket: 1 }), light: counts({ unknown: 2 }) },
        },
      }),
      // 見直しの結果のない Run は、原因の欠けにも数えない
      run("03"),
    ]);
    expect(m.reviews).toEqual({
      recorded: 3,
      passed: 0,
      heavy: 6,
      light: 3,
      causes: {
        heavy: counts({ ticket: 2, implementation: 1 }),
        light: counts({ documents: 1, unknown: 2 }),
      },
    });
    expect(m.missing.review_causes).toBe(1);
    const none = summarizeRuns([
      run("04", { step: "review", review: { heavy: 0, light: 0, passed: true } }),
    ]);
    expect(none.reviews.causes).toBeNull();
    expect(none.missing.review_causes).toBe(1);
    expect(summarizeRuns([run("05")]).missing.review_causes).toBe(0);
  });

  it("実行時間は終わっていないか日時が前後していれば欠けたものとする", () => {
    expect(runDurationSeconds(run("00", { finished_at: "2026-10-31T04:00:01.500Z" }))).toBe(1.5);
    expect(runDurationSeconds(run("00", { finished_at: null }))).toBeNull();
    expect(runDurationSeconds(run("00", { finished_at: "2026-10-31T03:00:00Z" }))).toBeNull();
  });

  it("すべての単位（Run・Ticket・Epic・Iteration・Agent/Model・Step）で絞り込み、単位ごとに集計する", () => {
    const tickets: Record<string, Ticket> = {
      t1: ticket("t1", { epic: "e1", iteration: "s1" }),
      t2: ticket("t2", { epic: "e1" }),
      t10: ticket("t10", { iteration: "s1" }),
    };
    const runs = [
      run("00"),
      run("01", { ticket: "t2", agent: "codex", model: null }),
      run("02", { ticket: "t10", model: "sonnet" }),
      run("03", { ticket: "t9", step: "review" }), // 消えたチケット
    ];
    const placed = runs.map((r) => ({ r, at: placeRun(r, tickets[r.ticket]) }));
    const all = placed.map(({ r, at }) => ({ run: r, at }));
    const count = (filter: Parameters<typeof measureRuns>[1]) =>
      measureRuns(all, filter).total.runs;

    expect(count({})).toBe(4);
    expect(count({ run: runs[1]!.id })).toBe(1);
    expect(count({ ticket: "t1" })).toBe(1);
    expect(count({ epic: "e1" })).toBe(2);
    expect(count({ iteration: "s1" })).toBe(2);
    expect(count({ agent: "claude-code" })).toBe(3);
    expect(count({ model: "opus" })).toBe(2);
    expect(count({ agent: "claude-code", model: "sonnet" })).toBe(1);
    expect(count({ epic: "e1", agent: "codex" })).toBe(1);
    expect(count({ step: "review" })).toBe(1);
    expect(count({ step: "implement", agent: "codex" })).toBe(1);

    const keys = (by: Parameters<typeof measureRuns>[2]) =>
      measureRuns(all, {}, by).groups.map((g) => [g.key, g.runs]);
    expect(keys("ticket")).toEqual([
      ["t1", 1],
      ["t2", 1],
      ["t9", 1],
      ["t10", 1],
    ]);
    expect(keys("epic")).toEqual([
      ["e1", 2],
      [null, 2],
    ]);
    expect(keys("iteration")).toEqual([
      ["s1", 2],
      [null, 2],
    ]);
    expect(keys("agent")).toEqual([
      ["claude-code", 3],
      ["codex", 1],
    ]);
    expect(keys("model")).toEqual([
      ["opus", 2],
      ["sonnet", 1],
      [null, 1],
    ]);
    expect(keys("step")).toEqual([
      ["implement", 3],
      ["review", 1],
    ]);
    expect(keys("run").map(([k]) => k)).toEqual(runs.map((r) => r.id));
    // 絞り込んでから単位ごとに集計する
    expect(measureRuns(all, { epic: "e1" }, "agent").groups.map((g) => g.key)).toEqual([
      "claude-code",
      "codex",
    ]);
    expect(measureRuns(all, {}).groups).toEqual([]);
  });

  it("変更行数はチケットごとに 1 回だけ足し、1 行あたりのトークンを output と input+cache に分けて出す。行数のないチケットは計算から外して数える（MT-6）", () => {
    const usage = (input: number, output: number) => ({
      input,
      output,
      cache_read: input * 2,
      cache_write: null,
    });
    const runs = [
      // t1（+80 -20）：実装と手直し
      run("00", { usage: usage(1000, 300) }),
      run("01", { step: "fix", usage: usage(500, 200) }),
      // t2：行数なし（PR の要らない作業・マージ前）
      run("02", { ticket: "t2", usage: usage(9000, 9000) }),
      // t3（+50 -0）：使用量のない Run だけ
      run("03", { ticket: "t3", usage: emptyUsage() }),
    ];
    const lines: Record<string, { additions: number; deletions: number }> = {
      t1: { additions: 80, deletions: 20 },
      t3: { additions: 50, deletions: 0 },
    };
    const m = summarizeRuns(runs, (id) => ({ lines: lines[id] }));
    // 行数は t1 と t3 の合計。t1 は Run が 2 件でも 1 回だけ足す
    expect(m.lines).toEqual({
      tickets: 2,
      additions: 130,
      deletions: 20,
      missing: 1,
      excluded_promote: 0,
      // t2 のトークンは足さない。値のある Run のない t3 の行数は分母に入れない：output 500 / 100、input+cache 4500 / 100
      per_line: { output: 5, input_cache: 45 },
    });

    // 工程ごとの集計でも、その工程の Run のトークンをチケットの行数で割る
    const placed = runs.map((r) => ({ run: r, at: placeRun(r, undefined) }));
    const byStep = measureRuns(placed, {}, "step", (id) => ({ lines: lines[id] })).groups;
    expect(byStep.map((g) => [g.key, g.lines.per_line.output, g.lines.missing])).toEqual([
      ["fix", 2, 0],
      ["implement", 3, 1],
    ]);

    // 行数のあるチケットがなければ行数も 1 行あたりも null。factsOf を省いても同じ
    expect(summarizeRuns([runs[2]!]).lines).toEqual({
      tickets: 0,
      additions: null,
      deletions: null,
      missing: 1,
      excluded_promote: 0,
      per_line: { output: null, input_cache: null },
    });
    // 行数が 0 の PR（追加も削除もない）では割らない
    expect(
      summarizeRuns([runs[0]!], () => ({ lines: { additions: 0, deletions: 0 } })).lines.per_line,
    ).toEqual({ output: null, input_cache: null });
    // capture: none の記録のトークンは足さず、小数第 1 位に丸める
    const rounded = summarizeRuns(
      [
        run("04", { usage: usage(10, 10) }),
        run("05", { step: "review", capture: "none", usage: usage(999, 999) }),
      ],
      () => ({ lines: { additions: 3, deletions: 0 } }),
    );
    expect(rounded.lines.per_line).toEqual({ output: 3.3, input_cache: 10 });
  });

  it("promote チケットの行数は、行数があっても変更行数と 1 行あたりのトークンに入れず、excluded_promote に数える。missing には入れず、Run はほかの集計に残す（MT-6）", () => {
    const usage = (output: number) => ({ input: 10, output, cache_read: null, cache_write: null });
    const runs = [
      // t1（+80 -20）：普通のチケット
      run("00", { usage: usage(300) }),
      // t2（+8000 -977）：t1 などを入れたブランチを統合する promote チケット。t1 の変更をもう一度運ぶ
      run("01", { ticket: "t2", usage: usage(900) }),
      // t3：行数のまだない promote チケット（マージ前）も missing でなく excluded_promote に数える
      run("02", { ticket: "t3", usage: usage(50) }),
    ];
    const facts: Record<string, LineFacts> = {
      t1: { lines: { additions: 80, deletions: 20 } },
      t2: {
        lines: { additions: 8000, deletions: 977 },
        promote: { from: "feature/x", to: "main" },
      },
      t3: { promote: { from: "develop", to: "main" } },
    };
    const m = summarizeRuns(runs, (id) => facts[id]);
    expect(m.lines).toEqual({
      tickets: 1,
      additions: 80,
      deletions: 20,
      missing: 0,
      excluded_promote: 2,
      // t2・t3 のトークンも行数も割り算に入れない：output 300 / 100、input+cache 10 / 100
      per_line: { output: 3, input_cache: 0.1 },
    });
    // Run は使用量の集計に残す
    expect([m.runs, m.output]).toEqual([3, 1250]);

    // チケットごとの集計では、promote チケットの組は行数を持たない（大きすぎるチケットの割合の分子と分母に入らない）
    const placed = runs.map((r) => ({ run: r, at: placeRun(r, undefined) }));
    const byTicket = measureRuns(placed, {}, "ticket", (id) => facts[id]).groups;
    expect(byTicket.map((g) => [g.key, g.lines.additions, g.lines.excluded_promote])).toEqual([
      ["t1", 80, 0],
      ["t2", null, 1],
      ["t3", null, 1],
    ]);
  });
});
