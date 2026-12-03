// scripts/lib/retro-metrics.mjs（振り返りの定義済みの指標の計算と、スクリプト対象外の判定）を確かめる（t1275）

import { describe, expect, it } from "vitest";
import type { IterationFacts, RetroInput } from "../../scripts/lib/retro-metrics.d.mts";
import {
  computeRetroMetrics,
  EXPECTED_DEFINITIONS,
  ghUsability,
  outOfScopeReason,
  selectIterations,
} from "../../scripts/lib/retro-metrics.mjs";

/** スクリプトが想定する定義の文 */
function def(id: string): string {
  const text = EXPECTED_DEFINITIONS[id];
  if (text === undefined) throw new Error(`想定の定義がない：${id}`);
  return text;
}

/** 指標 1 つだけを持つ perspectives（定義の文はスクリプトの想定どおり） */
function only(id: string) {
  return { p: { metrics: { [id]: { definition: def(id) } } } };
}

function group(
  key: string,
  reviews: Record<string, unknown>,
  lines = { additions: 0, deletions: 0 },
) {
  return { key, reviews: { recorded: 0, passed: 0, heavy: 0, causes: null, ...reviews }, lines };
}

function facts(over: Partial<IterationFacts> = {}): IterationFacts {
  return {
    id: "s2",
    iteration: { id: "s2", status: "closed", completed: 3, carried_over: 1 },
    total: null,
    byTicket: null,
    sources: null,
    tickets: null,
    mergedAt: null,
    prevId: "s1",
    prevTry: null,
    ...over,
  };
}

function input(id: string, it: IterationFacts, over: Partial<RetroInput> = {}): RetroInput {
  return {
    target: it.id,
    perspectives: only(id),
    iterations: [it],
    allSources: null,
    order: ["s1", "s2", "s3"],
    gh: { usable: true, reason: "" },
    ...over,
  };
}

/** 指標 1 つ・回 1 つの値 */
function value(id: string, it: IterationFacts, over: Partial<RetroInput> = {}) {
  const result = computeRetroMetrics(input(id, it, over));
  return result.metrics[0]?.values?.[it.id] as Record<string, any>;
}

describe("回の選び方", () => {
  const list = [
    { id: "s1", status: "closed", closed_at: "2026-01-01T00:00:00Z" },
    { id: "s2", status: "closed", closed_at: "2026-02-01T00:00:00Z" },
    { id: "s3", status: "closed", closed_at: "2026-03-01T00:00:00Z" },
    { id: "s4", status: "closed", closed_at: "2026-04-01T00:00:00Z" },
    { id: "s5", status: "closed", closed_at: "2026-05-01T00:00:00Z" },
    { id: "s6", status: "active", closed_at: null },
  ];

  it("対象の回と、その前に閉じた回を最大 3 回、閉じた順に返し、前の回を添える", () => {
    expect(selectIterations(list, "s5")).toEqual({
      ids: ["s2", "s3", "s4", "s5"],
      prev: { s2: "s1", s3: "s2", s4: "s3", s5: "s4" },
    });
  });

  it("前に閉じた回が 3 回に満たなければあるだけ返し、最初に閉じた回の前の回は null", () => {
    expect(selectIterations(list, "s2")).toEqual({
      ids: ["s1", "s2"],
      prev: { s1: null, s2: "s1" },
    });
  });

  it("閉じていない回も対象にでき（閉じたすべてから選ぶ）、ない回は投げる", () => {
    expect(selectIterations(list, "s6").ids).toEqual(["s3", "s4", "s5", "s6"]);
    expect(() => selectIterations(list, "s9")).toThrow("s9");
  });

  it("作った順と閉じた順が違えば、閉じた順で選ぶ（後に作って先に閉じた回を入れ、先に作って後に閉じた回は入れない）", () => {
    const shuffled = [
      { id: "s1", status: "closed", closed_at: "2026-01-01T00:00:00Z" },
      // 再開して、s4 より後に閉じ直した
      { id: "s2", status: "closed", closed_at: "2026-06-01T00:00:00Z" },
      { id: "s3", status: "closed", closed_at: "2026-02-01T00:00:00Z" },
      { id: "s4", status: "closed", closed_at: "2026-04-01T00:00:00Z" },
      // s4 より後に作り、s4 より先に閉じた
      { id: "s5", status: "closed", closed_at: "2026-03-01T00:00:00Z" },
    ];
    expect(selectIterations(shuffled, "s4")).toEqual({
      ids: ["s1", "s3", "s5", "s4"],
      prev: { s1: null, s3: "s1", s5: "s3", s4: "s5" },
    });
    expect(selectIterations(shuffled, "s2")).toEqual({
      ids: ["s3", "s5", "s4", "s2"],
      prev: { s3: "s1", s5: "s3", s4: "s5", s2: "s4" },
    });
  });
});

describe("gh を使えるかの判定", () => {
  it("review.mode が local なら、gh auth status が通っても使わない", () => {
    expect(ghUsability("local", "ok")).toEqual({
      usable: false,
      reason: "review.mode が local で、PR の mergedAt を読めない",
    });
  });

  it("gh がなければ使わず、理由を出す", () => {
    expect(ghUsability("pr", "missing")).toEqual({ usable: false, reason: "gh がない" });
  });

  it("gh にログインしていなければ使わず、理由を出す", () => {
    expect(ghUsability("pr", "failed")).toEqual({
      usable: false,
      reason: "gh にログインしていない（gh auth status が失敗した）",
    });
  });

  it("review.mode が local でなく gh auth status が通れば使う", () => {
    expect(ghUsability(undefined, "ok")).toEqual({ usable: true, reason: "" });
  });
});

describe("スクリプト対象外の判定", () => {
  it("知らない指標 ID と、定義の文が想定と違う指標は対象外にし、想定どおりなら対象にする", () => {
    expect(outOfScopeReason("unknown-metric", "x")).toContain("スクリプト対象外");
    expect(outOfScopeReason("done-rate", `${EXPECTED_DEFINITIONS["done-rate"]}。`)).toContain(
      "スクリプト対象外",
    );
    expect(outOfScopeReason("done-rate", undefined)).toContain("スクリプト対象外");
    expect(outOfScopeReason("done-rate", EXPECTED_DEFINITIONS["done-rate"])).toBeNull();
  });

  it("対象外の指標には値を出さず、理由だけを出す", () => {
    const result = computeRetroMetrics(
      input("done-rate", facts(), {
        perspectives: {
          a: {
            metrics: {
              "new-metric": { definition: "x" },
              "done-rate": { definition: "変えた定義" },
            },
          },
        },
      }),
    );
    expect(result.metrics).toEqual([
      {
        perspective: "a",
        id: "new-metric",
        status: "out_of_scope",
        reason: expect.stringContaining("知らない指標"),
      },
      {
        perspective: "a",
        id: "done-rate",
        status: "out_of_scope",
        reason: expect.stringContaining("定義の文"),
      },
    ]);
  });
});

describe("各指標の計算", () => {
  it("done-rate：completed ÷ (completed + carried_over)。閉じていない回は未計測", () => {
    expect(value("done-rate", facts())).toMatchObject({
      value: 0.75,
      numerator: 3,
      denominator: 4,
    });
    const active = facts({ iteration: { id: "s2", status: "active" } });
    expect(value("done-rate", active)).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("閉じていない"),
    });
  });

  const byTicket = [
    group(
      "t1",
      { recorded: 1, passed: 1, heavy: 0, causes: { heavy: { ticket: 0 } } },
      { additions: 10, deletions: 0 },
    ),
    group(
      "t2",
      { recorded: 3, passed: 1, heavy: 4, causes: { heavy: { ticket: 1 } } },
      { additions: 30, deletions: 10 },
    ),
    group(
      "t3",
      { recorded: 2, passed: 1, heavy: 2, causes: { heavy: { ticket: 0 } } },
      { additions: 5, deletions: 15 },
    ),
    group("t4", { recorded: 0 }, { additions: 0, deletions: 0 }),
  ];

  it("heavy-per-reviewed：見直しの記録があるチケットの重い指摘の合計 ÷ その数", () => {
    expect(value("heavy-per-reviewed", facts({ byTicket }))).toMatchObject({
      value: 2,
      numerator: 6,
      denominator: 3,
    });
  });

  it("first-pass-rate：recorded が 1 で passed が 1 のものの割合", () => {
    expect(value("first-pass-rate", facts({ byTicket }))).toMatchObject({
      value: 0.333,
      numerator: 1,
      denominator: 3,
    });
  });

  it("rounds-per-reviewed：見直しの回数の平均に、最大の回数とそのチケットを添える", () => {
    expect(value("rounds-per-reviewed", facts({ byTicket }))).toMatchObject({
      value: 2,
      numerator: 6,
      denominator: 3,
      max: { rounds: 3, ticket: "t2" },
    });
  });

  it("ticket-caused-rework-rate：重い指摘の原因がチケットのものの割合に、原因の数のない Run の数を添える", () => {
    const total = { missing: { review_causes: 1 } };
    expect(value("ticket-caused-rework-rate", facts({ byTicket, total }))).toMatchObject({
      value: 0.333,
      numerator: 1,
      denominator: 3,
      missing_review_causes: 1,
    });
  });

  it("size-spread：変更行が 1 行以上あるチケットの最大 ÷ 中央値（偶数個は小さい側）", () => {
    // 10・20・40 の 3 件 → 中央値 20
    expect(value("size-spread", facts({ byTicket }))).toMatchObject({
      value: 2,
      numerator: 40,
      denominator: 20,
      max_ticket: "t2",
    });
    const even = [...byTicket, group("t5", {}, { additions: 100, deletions: 0 })];
    // 10・20・40・100 の 4 件 → 小さい側の中央 20
    expect(value("size-spread", facts({ byTicket: even }))).toMatchObject({
      value: 5,
      denominator: 20,
    });
  });

  it("failed-run-rate：(failure + interrupted) ÷ runs", () => {
    const total = { runs: 10, results: { success: 7, failure: 2, interrupted: 1, unfinished: 0 } };
    expect(value("failed-run-rate", facts({ total }))).toMatchObject({
      value: 0.3,
      numerator: 3,
      denominator: 10,
    });
  });

  it("tokens-per-line：output と input_cache を分けて出し、lines.missing を添える", () => {
    const total = {
      lines: {
        additions: 90,
        deletions: 10,
        missing: 2,
        per_line: { output: 12.5, input_cache: 900 },
      },
    };
    expect(value("tokens-per-line", facts({ total }))).toMatchObject({
      value: { output: 12.5, input_cache: 900 },
      lines: 100,
      lines_missing: 2,
    });
  });

  it("prev-try-done-rate：retro-<前の回> のチケットのうち done の割合（abandoned も分母）", () => {
    const prevTry = [
      { status: "done" },
      { status: "abandoned" },
      { status: "done" },
      { status: "todo" },
    ];
    expect(value("prev-try-done-rate", facts({ prevTry }))).toMatchObject({
      value: 0.5,
      numerator: 2,
      denominator: 4,
      label: "retro-s1",
    });
  });

  it("escaped-defect-rate：見直しのあったチケットのうち、別のチケットの origin にあるものの割合。組と origin_cause を添える", () => {
    const allSources = [
      { id: "t1", iteration: "s2", origin: [] },
      { id: "t9", iteration: "s3", origin: ["t2", "t3"], origin_cause: "plan" },
      { id: "t10", iteration: "s3", origin: ["t2"], origin_cause: "tests" },
      // 見直しの記録がない t4 と、自分自身は数えない
      { id: "t11", iteration: "s3", origin: ["t4", "t11"], origin_cause: "implementation" },
      { id: "t8", iteration: "s2", origin: ["t1"], origin_cause: "implementation" },
    ];
    const v = value("escaped-defect-rate", facts({ byTicket }), { allSources });
    expect(v).toMatchObject({ value: 1, numerator: 3, denominator: 3 });
    expect(v.pairs).toEqual([
      { ticket: "t2", fixed_by: "t9", origin_cause: "plan" },
      { ticket: "t3", fixed_by: "t9", origin_cause: "plan" },
      { ticket: "t2", fixed_by: "t10", origin_cause: "tests" },
      { ticket: "t1", fixed_by: "t8", origin_cause: "implementation" },
    ]);
    // 2 件を直した t9 は 1 回だけ数える
    expect(v.origin_causes).toEqual({ plan: 1, tests: 1, implementation: 1 });
  });

  it("escaped-defect-rate：origin を記録した最初のチケット（番号の最も小さいもの）の回より前の回は 0 でなく未計測", () => {
    const allSources = [
      { id: "t20", iteration: "s2", origin: ["t1"], origin_cause: "tests" },
      { id: "t15", iteration: "s3", origin: ["t1"], origin_cause: "tests" },
    ];
    const s1 = facts({ id: "s1", iteration: { id: "s1", status: "closed" }, byTicket });
    expect(value("escaped-defect-rate", s1, { allSources })).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("t15"),
    });
    expect(value("escaped-defect-rate", facts({ byTicket }), { allSources })).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("s3"),
    });
  });

  it("concurrent-overlap-rate：ファイルと作業の期間が重なる別のチケットを持つものの割合。files が null の数と組を添える", () => {
    const sources = [
      { id: "t1", files: ["a.ts", "b.ts"] },
      { id: "t2", files: ["b.ts", "a.ts", "c.ts"] },
      // t3 は t1 とファイルが重なるが期間が重ならない
      { id: "t3", files: ["a.ts"] },
      { id: "t4", files: null },
    ];
    const tickets = [
      { id: "t1", branch_at: "2026-01-01T00:00:00Z", pr: 1 },
      { id: "t2", branch_at: "2026-01-01T01:00:00Z", pr: 2 },
      { id: "t3", branch_at: "2026-01-02T00:00:00Z", pr: 3 },
      { id: "t4", branch_at: "2026-01-01T00:00:00Z", pr: 4 },
    ];
    const mergedAt = {
      1: "2026-01-01T02:00:00Z",
      2: "2026-01-01T03:00:00Z",
      3: "2026-01-02T01:00:00Z",
    };
    expect(value("concurrent-overlap-rate", facts({ sources, tickets, mergedAt }))).toEqual({
      value: 0.667,
      numerator: 2,
      denominator: 3,
      files_null: 1,
      no_period: 0,
      pairs: [{ tickets: ["t1", "t2"], files: 2 }],
    });
  });
});

describe("未計測の扱い", () => {
  it("gh が使えないときと review.mode が local のときは、gh を読む指標だけを未計測にして理由を出し、ほかは計算する", () => {
    for (const reason of ["gh がない", "review.mode が local で、PR の mergedAt を読めない"]) {
      const result = computeRetroMetrics(
        input("done-rate", facts(), {
          perspectives: {
            a: {
              metrics: {
                "done-rate": { definition: def("done-rate") },
                "concurrent-overlap-rate": {
                  definition: def("concurrent-overlap-rate"),
                },
              },
            },
          },
          gh: { usable: false, reason },
        }),
      );
      expect(result.metrics[0]?.values?.s2).toMatchObject({ value: 0.75 });
      expect(result.metrics[1]?.values?.s2).toEqual({ value: null, unmeasured: reason });
    }
  });

  it("dg の出力が読めない（null）ときは、その出力を使う指標を未計測にする", () => {
    for (const id of Object.keys(EXPECTED_DEFINITIONS).filter((id) => id !== "done-rate")) {
      expect(value(id, facts({ iteration: null }))).toMatchObject({
        value: null,
        unmeasured: expect.any(String),
      });
    }
    expect(value("done-rate", facts({ iteration: null }))).toMatchObject({ value: null });
  });

  it("per_line が null なら tokens-per-line を未計測にし、lines.missing は添える", () => {
    const total = { lines: { additions: 0, deletions: 0, missing: 4, per_line: null } };
    expect(value("tokens-per-line", facts({ total }))).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("per_line"),
      lines_missing: 4,
    });
  });

  it("見直しの記録があるどのチケットにも原因の数がない回は、ticket-caused-rework-rate を測れないとする", () => {
    const byTicket = [group("t1", { recorded: 2, causes: null })];
    const total = { missing: { review_causes: 2 } };
    expect(value("ticket-caused-rework-rate", facts({ byTicket, total }))).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("原因の数がない"),
      missing_review_causes: 2,
    });
  });

  it("分母が 0 のとき（Run・見直し・前の回のラベルのチケット・前の回がない）は 0 でなく未計測にする", () => {
    const empty = facts({
      total: { runs: 0, results: {} },
      byTicket: [group("t1", {})],
      prevTry: [],
    });
    for (const id of [
      "failed-run-rate",
      "heavy-per-reviewed",
      "first-pass-rate",
      "rounds-per-reviewed",
      "size-spread",
      "prev-try-done-rate",
    ]) {
      expect(value(id, empty)).toMatchObject({ value: null, unmeasured: expect.any(String) });
    }
    expect(value("prev-try-done-rate", facts({ prevId: null, prevTry: null }))).toMatchObject({
      unmeasured: "前の閉じた回がない",
    });
  });

  it("作業の期間（branch_at か mergedAt）がわからないチケットは concurrent-overlap-rate の分母から除き、その数を添える", () => {
    const sources = [
      { id: "t1", files: ["a.ts"] },
      { id: "t2", files: ["a.ts"] },
    ];
    const tickets = [
      { id: "t1", branch_at: "2026-01-01T00:00:00Z", pr: 1 },
      { id: "t2", branch_at: null, pr: 2 },
    ];
    expect(
      value(
        "concurrent-overlap-rate",
        facts({ sources, tickets, mergedAt: { 1: "2026-01-01T01:00:00Z", 2: null } }),
      ),
    ).toMatchObject({
      value: 0,
      denominator: 1,
      no_period: 1,
    });
  });
});
