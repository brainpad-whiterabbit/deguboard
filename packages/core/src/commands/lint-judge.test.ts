// dg lint の判定の組み合わせ（本文の節・require_iteration × Status × Iteration × Epic の状態・Epic と Plan の状態 × チケットの状態・
// 待ちの循環・active の Iteration の数・作業中のチケットの Iteration の状態）を、git・ファイルなしで確かめる。
// 事実を集めて指摘を並べる経路は lint.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import { STATUSES, type Status } from "../model/common.js";
import type { WaitCycle } from "../storage/wait-cycle.js";
import {
  acceptanceFindings,
  epicFindings,
  iterationMissingFindings,
  iterationNotActiveFindings,
  multipleActiveFindings,
  planCycleFindings,
  planFinishedFindings,
  summaryFindings,
  type IterationMissingFacts,
} from "./lint-judge.js";

const CLOSED_AT = "2026-11-06T00:00:00Z";
const codes = (findings: readonly { code: string }[]) => findings.map((f) => f.code);
const members = (...statuses: Status[]) =>
  statuses.map((status, i) => ({ id: `t${i + 1}`, status }));

describe("本文の節（summaryFindings・acceptanceFindings）", () => {
  it("概要の節は英語と日本語のどちらの名前でも読み、なければ指摘する", () => {
    expect(summaryFindings("## Summary\n\ns\n")).toEqual([]);
    expect(summaryFindings("## 概要\n\ns\n")).toEqual([]);
    expect(summaryFindings("本文だけ\n")).toEqual([
      { code: "lint_summary_missing", message: "The body has no ## Summary (or ## 概要)" },
    ]);
  });

  it.each(["## Acceptance criteria", "## 受け入れ条件"])(
    "%s：項目があれば指摘しない。済みの項目・未チェックの項目・占位の … も項目として数える",
    (heading) => {
      for (const items of [
        "- [ ] a",
        "- [x] 済み",
        "- [x] 済み\n- [ ] …",
        "- [ ] a\n- [x] b\n- [ ] c",
      ])
        expect(acceptanceFindings(`## Summary\n\ns\n\n${heading}\n\n${items}\n`)).toEqual([]);
    },
  );

  it.each(["## Acceptance criteria", "## 受け入れ条件"])(
    "%s：節に項目がなければ空と指摘する。概要にあるチェックリストは数えない",
    (heading) => {
      const empty = [
        { code: "lint_acceptance_empty", message: "The acceptance criteria have no items" },
      ];
      expect(acceptanceFindings(`${heading}\n\n- [ ] \n`)).toEqual(empty);
      expect(acceptanceFindings(`## 概要\n\n- [ ] x\n\n${heading}\n\n- [ ] \n`)).toEqual(empty);
    },
  );

  it("受け入れ条件の節がなければ、空とは別の指摘にする", () => {
    expect(acceptanceFindings("## Summary\n\n- [ ] x\n")).toEqual([
      {
        code: "lint_acceptance_missing",
        message: "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
      },
    ]);
  });
});

describe("Iteration に入らずに進んだチケット（iterationMissingFindings）", () => {
  const facts = (over: Partial<IterationMissingFacts> = {}): IterationMissingFacts => ({
    requireIteration: true,
    status: "in_progress",
    iteration: undefined,
    epicStatus: undefined,
    ...over,
  });
  const flagged = (over: Partial<IterationMissingFacts>) =>
    STATUSES.filter((status) => iterationMissingFindings(facts({ ...over, status })).length > 0);

  it("todo・abandoned 以外を、今の Status を添えて指摘する", () => {
    expect(flagged({})).toEqual(STATUSES.filter((s) => s !== "todo" && s !== "abandoned"));
    expect(iterationMissingFindings(facts())).toEqual([
      {
        code: "lint_iteration_missing",
        message: "Moved to in_progress without being in an Iteration",
      },
    ]);
  });

  it("閉じた Epic の done は除く。開いた Epic の done と、閉じた Epic の終わっていないチケットは指摘する", () => {
    expect(flagged({ epicStatus: "closed" })).toEqual(["in_progress", "review"]);
    expect(flagged({ epicStatus: "open" })).toEqual(flagged({}));
  });

  it("require_iteration が false か、Iteration に入っているチケットは、どの Status でも指摘しない", () => {
    expect(flagged({ requireIteration: false })).toEqual([]);
    expect(flagged({ iteration: "s1" })).toEqual([]);
  });
});

describe("Epic の状態とチケットの状態の食い違い（epicFindings）", () => {
  it("閉じた Epic は、残る終わっていないチケットだけを渡した順に並べて指摘する", () => {
    expect(
      epicFindings("closed", members("done", "todo", "abandoned", "in_progress", "review")),
    ).toEqual([
      {
        code: "lint_epic_closed_unfinished",
        message: "Unfinished tickets t2, t4, t5 remain in a closed Epic",
      },
    ]);
  });

  it("開いた Epic は、すべて終わったときだけ指摘する。abandoned だけの Epic も終わりに入れる", () => {
    const finished = [
      {
        code: "lint_epic_finished_open",
        message: "All tickets are finished, but the Epic is open",
      },
    ];
    expect(epicFindings("open", members("done", "abandoned"))).toEqual(finished);
    expect(epicFindings("open", members("abandoned"))).toEqual(finished);
    for (const status of ["todo", "in_progress", "review"] as const)
      expect(epicFindings("open", members("done", status)), status).toEqual([]);
  });

  it("すべて終わった閉じた Epic と、チケットのない Epic は指摘しない", () => {
    expect(epicFindings("closed", members("done", "abandoned"))).toEqual([]);
    expect(epicFindings("closed", [])).toEqual([]);
    expect(epicFindings("open", [])).toEqual([]);
  });
});

describe("すべて終わったのに開いている Plan（planFinishedFindings）", () => {
  // undefined は消したチケット
  it.each<{ name: string; statuses: (Status | undefined)[]; flagged: boolean }>([
    { name: "すべて done", statuses: ["done", "done"], flagged: true },
    { name: "done と消したチケット", statuses: ["done", undefined], flagged: true },
    { name: "abandoned だけ", statuses: ["abandoned"], flagged: true },
    { name: "消したチケットだけ", statuses: [undefined], flagged: false },
    { name: "done と todo", statuses: ["done", "todo"], flagged: false },
    { name: "done と in_progress", statuses: ["done", "in_progress"], flagged: false },
    { name: "done と review", statuses: ["done", "review"], flagged: false },
    { name: "チケットなし", statuses: [], flagged: false },
  ])(
    "$name：開いた Plan の指摘は $flagged で、閉じた Plan は指摘しない",
    ({ statuses, flagged }) => {
      expect(planFinishedFindings({}, statuses)).toEqual(
        flagged
          ? [
              {
                code: "lint_plan_finished_open",
                message: "All tickets are finished, but the Plan is open",
              },
            ]
          : [],
      );
      expect(planFinishedFindings({ closed_at: CLOSED_AT }, statuses)).toEqual([]);
    },
  );
});

describe("after と depends_on をまたぐ循環（planCycleFindings）", () => {
  const crossing: WaitCycle = {
    start: "t1",
    edges: [
      { to: "t2", via: "after" },
      { to: "t1", via: "depends_on" },
    ],
  };

  it("開いた Plan の循環を、辺の出どころを添えた経路で指摘する", () => {
    expect(planCycleFindings({}, crossing)).toEqual([
      {
        code: "lint_plan_wait_cycle",
        message: "after and depends_on form a cycle: t1 →(after) t2 →(depends_on) t1",
      },
    ]);
  });

  it("循環がないか、閉じた Plan なら指摘しない", () => {
    expect(planCycleFindings({}, undefined)).toEqual([]);
    expect(planCycleFindings({ closed_at: CLOSED_AT }, crossing)).toEqual([]);
  });
});

describe("2 つ以上ある active の Iteration（multipleActiveFindings）", () => {
  it("active が 1 つまでなら、planned・closed がいくつあっても指摘しない", () => {
    const others = [
      { id: "s2", status: "planned" },
      { id: "s3", status: "planned" },
      { id: "s4", status: "closed" },
    ] as const;
    expect(multipleActiveFindings([])).toEqual([]);
    expect(multipleActiveFindings(others)).toEqual([]);
    expect(multipleActiveFindings([{ id: "s1", status: "active" }, ...others])).toEqual([]);
  });

  it("active の Iteration ごとに 1 件、番号順（s10 は s9 の後）に指摘し、どれにも同じ一覧を添える", () => {
    const finding = (iteration: string) => ({
      code: "lint_iteration_multiple_active",
      message: "There are 3 active Iterations (s2, s9, s10)",
      iteration,
    });
    expect(
      multipleActiveFindings([
        { id: "s10", status: "active" },
        { id: "s1", status: "closed" },
        { id: "s2", status: "active" },
        { id: "s3", status: "planned" },
        { id: "s9", status: "active" },
      ]),
    ).toEqual([finding("s2"), finding("s9"), finding("s10")]);
  });
});

describe("Iteration が active でない作業中のチケット（iterationNotActiveFindings）", () => {
  const RULE = "a ticket in progress or in review must be in the active Iteration";

  // 出口の文は戻し（return）の決定のもの。文の組み合わせの正本は work-iteration-judge.test.ts
  it.each([
    {
      name: "planned でほかに active がある",
      status: "in_progress",
      iteration: { id: "s2", status: "planned" },
      otherActive: "s1",
      message: `in_progress in s2 (planned, and s1 is active), but ${RULE}. Ask a person which to do: move t7 into s1 (dg iteration add s1 t7), or close s1 (dg iteration close s1) and start s2 (dg iteration start s2)`,
    },
    {
      name: "planned でほかに active がない（戻しと同じく、開始を人に頼む）",
      status: "review",
      iteration: { id: "s2", status: "planned" },
      otherActive: undefined,
      message: `review in s2 (planned), but ${RULE}. Ask a person which to do: start s2 (dg iteration start s2), or move t7 into the Iteration to work in (dg iteration add <iteration> t7)`,
    },
    {
      name: "closed でほかに active がある",
      status: "review",
      iteration: { id: "s3", status: "closed" },
      otherActive: "s1",
      message: `review in s3 (closed, and s1 is active), but ${RULE}. Ask a person which to do: move t7 into s1 (dg iteration add s1 t7), or close s1 (dg iteration close s1) and reopen s3 (dg iteration reopen s3)`,
    },
    {
      name: "closed でほかに active がない",
      status: "in_progress",
      iteration: { id: "s3", status: "closed" },
      otherActive: undefined,
      message: `in_progress in s3 (closed), but ${RULE}. Ask a person which to do: move t7 into the Iteration to work in (dg iteration add <iteration> t7), or reopen s3 (dg iteration reopen s3)`,
    },
  ] as const)(
    "$name：Status と Iteration の状態と、人が選ぶ出口を添えて指摘する",
    ({ message, ...facts }) => {
      const { status, iteration, otherActive } = facts;
      expect(iterationNotActiveFindings({ ticket: "t7", status, iteration, otherActive })).toEqual([
        { code: "lint_iteration_not_active", message },
      ]);
    },
  );

  it("作業中でないチケットは、active でない Iteration にあっても指摘しない", () => {
    for (const status of ["planned", "closed"] as const)
      expect(
        STATUSES.filter(
          (s) =>
            codes(
              iterationNotActiveFindings({
                ticket: "t7",
                status: s,
                iteration: { id: "s2", status },
                otherActive: "s1",
              }),
            ).length > 0,
        ),
        status,
      ).toEqual(["in_progress", "review"]);
  });

  it("active の Iteration のチケット（ほかにも active があるものを含む）と、Iteration のないチケットは指摘しない", () => {
    for (const status of ["in_progress", "review"] as const)
      for (const otherActive of [undefined, "s1"])
        for (const iteration of [undefined, { id: "s2", status: "active" } as const])
          expect(
            iterationNotActiveFindings({ ticket: "t7", status, iteration, otherActive }),
          ).toEqual([]);
  });
});
