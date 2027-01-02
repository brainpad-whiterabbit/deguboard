// 品質ゲートの判定の組み合わせ（段 × for × 事実）を、git・gh なしで確かめる。
// 事実を集める経路（gh の呼び方、fetch、記録、検証を回す）は gate.test.ts と pr.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import type { TipMerge } from "../git/facts-judge.js";
import type { BranchTip, PrGateFacts } from "../git/facts.js";
import type { PromoteBaseRead } from "../git/promotion.js";
import type { GateLevel } from "../model/ticket.js";
import type { VerifyOutcome } from "./gate-check.js";
import {
  MERGEABLE_REREAD_DELAYS_MS,
  baseMet,
  concludeGate,
  gateFailure,
  gatePassage,
  gateReads,
  heavyReviewRounds,
  judgeBeforeCheck,
  mergeableRereadDelay,
  promoteBaseMet,
  rereadsBase,
  reviewedTip,
  waivedBy,
  type GateConditionId,
  type GateFacts,
  type GateStage,
  type StageGateView,
  type PrFact,
  type ReviewRun,
} from "./gate-judge.js";

/** リモートの先端。時刻はすべてこのファイルの定数で、時計を読まない */
const TIP = { sha: "a".repeat(40), at: "2026-01-02T00:00:00Z" };
const OTHER = "b".repeat(40);
/** base の今の先端 */
const BASE = "c".repeat(40);
const BRANCH_AT = "2026-01-01T00:00:00Z";
/** 先端のコミットの時刻より前・後 */
const BEFORE_TIP = "2026-01-01T12:00:00Z";
const AFTER_TIP = "2026-01-02T00:10:00Z";

const openPr = (over: Partial<PrGateFacts> = {}): PrFact => ({
  kind: "read",
  pr: {
    number: 7,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    head: TIP.sha,
    base: "main",
    ...over,
  },
});

/** 見直しの Run。既定は先端を見直して通った、閉じた見直し */
const run = (over: Partial<ReviewRun> = {}): ReviewRun => ({
  id: "r1",
  step: "review",
  head: TIP.sha,
  started_at: AFTER_TIP,
  finished_at: AFTER_TIP,
  result: "success",
  review: { heavy: 0, light: 0, passed: true },
  ...over,
});
/** 見直した SHA を持たない Run（前の版の Run） */
const withoutHead = (r: ReviewRun): ReviewRun => {
  const { head: _head, ...rest } = r;
  return rest;
};
const heavy = (id: `r${string}`, started_at: string): ReviewRun =>
  run({ id, started_at, finished_at: started_at, review: { heavy: 1, light: 0, passed: false } });

/** ゲートの事実。既定は high の merge で、すべての条件を満たす（PR #7 が開いて衝突せず、先端を見直して通り、受け入れ条件 2 件に印、先端が base の今の先端を含む） */
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({
  ticket: "t1",
  level: "high",
  scene: "merge",
  recordedPr: 7,
  branchAt: BRANCH_AT,
  pr: openPr(),
  acceptance: [
    { index: 1, checked: true },
    { index: 2, checked: true },
  ],
  review: { tip: TIP, runs: [run()] },
  latest: TIP.sha,
  base: { kind: "read", sha: BASE, contained: true },
  verifyRuns: true,
  ...over,
});

const PASSED: VerifyOutcome = {
  ok: true,
  detail: "The verification of the merge scene passed on commit aaaaaaaa: fast (x) passed in 1 s",
  passedRuns: [],
};
const FAILED: VerifyOutcome = {
  ok: false,
  detail:
    "The verification of the merge scene did not pass on commit aaaaaaaa: fast (x) failed (exit 1). End of output:\n落ちたテスト",
  passedRuns: [],
};

/** 2 段を通した結論。検証は、1 段目が判定すると決めたときだけ check（既定は通る）を入れる */
const judge = (
  over: Partial<GateFacts> = {},
  opts: { waived?: ReadonlySet<GateConditionId>; check?: VerifyOutcome } = {},
): StageGateView => {
  const draft = judgeBeforeCheck(facts(over), opts.waived);
  return concludeGate(draft, draft.verify === "judge" ? (opts.check ?? PASSED) : undefined);
};
const ids = (view: StageGateView) => view.conditions.map((c) => c.id);
const failed = (view: StageGateView) => view.conditions.filter((c) => !c.ok).map((c) => c.id);
const detail = (view: StageGateView, id: GateConditionId) =>
  view.conditions.find((c) => c.id === id)?.detail;

const LEVELS: GateLevel[] = ["high", "low", "free"];
const STAGES: GateStage[] = ["ready", "merge"];
type PerScope = Record<GateLevel, Record<GateStage, GateConditionId[]>>;

describe("段と for が判定する条件（TK-9）", () => {
  const judged: PerScope = {
    high: {
      ready: ["pr", "review", "fix_rounds", "verify"],
      merge: ["pr", "acceptance", "review", "fix_rounds", "mergeable", "head", "base", "verify"],
    },
    low: {
      ready: ["pr", "verify"],
      merge: ["pr", "acceptance", "mergeable", "head", "base", "verify"],
    },
    free: { ready: ["pr"], merge: ["pr", "mergeable"] },
  };

  for (const level of LEVELS)
    for (const stage of STAGES)
      it(`${level} の ${stage} は ${judged[level][stage].join("・")} をこの順に判定し、すべて満たせば通る`, () => {
        const view = judge({ level, scene: stage });
        expect(ids(view)).toEqual(judged[level][stage]);
        expect(view).toMatchObject({
          ticket: "t1",
          scene: stage,
          gate: level,
          pr: 7,
          sha: TIP.sha,
          passed: true,
        });
      });

  it("読む事実は、受け入れ条件が merge の high・low、見直しが high、最新のコミットと base の今の先端が merge の high・low", () => {
    const reads = (acceptance: boolean, review: boolean, latest: boolean, base: boolean) => ({
      acceptance,
      review,
      latest,
      base,
      // 手元のマージの結果は、PR を使わない形のマージの前だけ読む（その形の件が見る）
      localMerge: false,
    });
    expect(gateReads("high", "merge")).toEqual(reads(true, true, true, true));
    expect(gateReads("high", "ready")).toEqual(reads(false, true, false, false));
    expect(gateReads("low", "merge")).toEqual(reads(true, false, true, true));
    expect(gateReads("low", "ready")).toEqual(reads(false, false, false, false));
    expect(gateReads("free", "merge")).toEqual(reads(false, false, false, false));
    expect(gateReads("free", "ready")).toEqual(reads(false, false, false, false));
  });
});

describe("事実を 1 つずつ崩したときに満たさない条件（段 × for）", () => {
  /** 満たさない条件を、どの段と for でも同じにする（free は pr と mergeable だけを判定する） */
  const prOnly: PerScope = {
    high: { ready: ["pr"], merge: ["pr", "mergeable"] },
    low: { ready: ["pr"], merge: ["pr", "mergeable"] },
    free: { ready: ["pr"], merge: ["pr", "mergeable"] },
  };
  const nowhere: GateConditionId[] = [];
  const highOnly = (...unmet: GateConditionId[]): PerScope => ({
    high: { ready: unmet, merge: unmet },
    low: { ready: nowhere, merge: nowhere },
    free: { ready: nowhere, merge: nowhere },
  });
  const mergeOnly = (unmet: GateConditionId, free: boolean): PerScope => ({
    high: { ready: nowhere, merge: [unmet] },
    low: { ready: nowhere, merge: [unmet] },
    free: { ready: nowhere, merge: free ? [unmet] : nowhere },
  });

  const cases: Array<{ name: string; broken: Partial<GateFacts>; unmet: PerScope }> = [
    {
      name: "チケットに PR も作業ブランチもない",
      broken: { pr: { kind: "no_selector" }, recordedPr: null },
      unmet: prOnly,
    },
    { name: "PR がない", broken: { pr: { kind: "missing", selector: "t1" } }, unmet: prOnly },
    {
      name: "gh がない・読めない",
      broken: { pr: { kind: "unreadable", reason: "gh is not installed" } },
      unmet: prOnly,
    },
    {
      name: "PR が閉じている",
      broken: { pr: openPr({ state: "CLOSED" }) },
      unmet: {
        high: { ready: ["pr"], merge: ["pr"] },
        low: { ready: ["pr"], merge: ["pr"] },
        free: { ready: ["pr"], merge: ["pr"] },
      },
    },
    {
      name: "PR が draft",
      broken: { pr: openPr({ isDraft: true }) },
      unmet: mergeOnly("pr", true),
    },
    {
      name: "PR が衝突している",
      broken: { pr: openPr({ mergeable: "CONFLICTING" }) },
      unmet: mergeOnly("mergeable", true),
    },
    {
      name: "受け入れ条件に印のない項目がある",
      broken: {
        acceptance: [
          { index: 1, checked: true },
          { index: 2, checked: false },
        ],
      },
      unmet: mergeOnly("acceptance", false),
    },
    {
      name: "リモートの先端を読めない",
      broken: { review: { tip: null, runs: [run()] } },
      unmet: highOnly("review"),
    },
    {
      name: "見直しがない",
      broken: { review: { tip: TIP, runs: [] } },
      unmet: highOnly("review"),
    },
    {
      name: "重い指摘の出た見直しが上限を超えた後に通った",
      broken: {
        review: {
          tip: TIP,
          runs: [
            heavy("r1", "2026-01-02T00:01:00Z"),
            heavy("r2", "2026-01-02T00:02:00Z"),
            heavy("r3", "2026-01-02T00:03:00Z"),
            run({ id: "r4" }),
          ],
        },
      },
      unmet: highOnly("fix_rounds"),
    },
    {
      name: "PR の先端が作業ブランチの最新のコミットと違う",
      broken: { latest: OTHER },
      unmet: mergeOnly("head", false),
    },
    {
      name: "作業ブランチの先端が base の今の先端を含まない",
      broken: { base: { kind: "read", sha: BASE, contained: false } },
      unmet: mergeOnly("base", false),
    },
    {
      name: "base の今の先端を取り込めない・読めない",
      broken: { base: { kind: "unreadable", reason: "git fetch origin main failed" } },
      unmet: mergeOnly("base", false),
    },
    {
      // 最新のコミットを読めたのに base の事実がないのは、集める側の漏れ。通さない
      name: "base の事実がない",
      broken: { base: null },
      unmet: mergeOnly("base", false),
    },
    {
      // head と base は比べない。読めないことは、同じ ref を読む見直し（review）と検証（verify。judgeVerify）が落とす
      name: "作業ブランチの最新のコミットだけを読めない",
      broken: { latest: null, base: null },
      unmet: highOnly(),
    },
  ];

  for (const c of cases)
    for (const level of LEVELS)
      for (const stage of STAGES) {
        const unmet = c.unmet[level][stage];
        it(`${c.name}：${level} の ${stage} は ${unmet.length > 0 ? `${unmet.join("・")} を満たさない` : "通る"}`, () => {
          const view = judge({ level, scene: stage, ...c.broken });
          // 検証は、ほかの条件を満たさないと回さないので満たさない条件に入る（free は検証を判定しない）
          const check: GateConditionId[] = unmet.length > 0 && level !== "free" ? ["verify"] : [];
          expect(failed(view)).toEqual([...unmet, ...check]);
          expect(view.passed).toBe(unmet.length === 0);
        });
      }
});

describe("PR の条件（pr・mergeable）と結果の pr・sha", () => {
  it("PR を読めなかった理由を detail に出し、結果の pr はチケットに記録した番号、sha は null にする", () => {
    const none = judge({ pr: { kind: "no_selector" }, recordedPr: null });
    expect(detail(none, "pr")).toBe("The ticket has neither a PR nor a work branch");
    expect(none).toMatchObject({ pr: null, sha: null, passed: false });
    const missing = judge({ pr: { kind: "missing", selector: "t1" }, recordedPr: null });
    expect(detail(missing, "pr")).toBe("No PR (t1)");
    const unreadable = judge({ pr: { kind: "unreadable", reason: "gh is not installed" } });
    expect(detail(unreadable, "pr")).toBe("Cannot check the PR: gh is not installed");
    expect(unreadable).toMatchObject({ pr: 7, sha: null });
    expect(detail(unreadable, "mergeable")).toBe(
      "Cannot read the PR, so conflicts cannot be checked",
    );
  });

  it("読めた PR は gh の番号と先端を結果に出す（チケットに記録がなくても）", () => {
    expect(judge({ recordedPr: null })).toMatchObject({ pr: 7, sha: TIP.sha });
    // PR の先端が別のコミットなら、head だけが落ち、結果の SHA は PR の先端を指す（t750）
    const moved = judge({ pr: openPr({ head: OTHER }) });
    expect(moved).toMatchObject({ passed: false, sha: OTHER });
  });

  it("開いていない PR は状態を、draft は ready では draft と添えて通し、merge では満たさない", () => {
    expect(detail(judge({ pr: openPr({ state: "MERGED" }) }), "pr")).toBe(
      "PR #7 is not open (MERGED)",
    );
    const draft = { pr: openPr({ isDraft: true }) };
    expect(detail(judge({ ...draft, scene: "ready" }), "pr")).toBe("PR #7 is open (draft)");
    expect(detail(judge(draft), "pr")).toBe("PR #7 is still a draft");
    expect(detail(judge(), "pr")).toBe("PR #7 is open");
  });

  it("mergeable は MERGEABLE だけを満たすとし、ほかの値（衝突・計算中）は値を detail に出す", () => {
    expect(detail(judge(), "mergeable")).toBe("No conflict with base");
    for (const value of ["CONFLICTING", "UNKNOWN"]) {
      const view = judge({ pr: openPr({ mergeable: value }) });
      expect(failed(view)).toEqual(["mergeable", "verify"]);
      expect(detail(view, "mergeable")).toContain(`mergeable is ${value}`);
    }
  });

  it("UNKNOWN のまま待ちきったときは、待った時間を detail に添えて満たさない", () => {
    const view = judge({ pr: openPr({ mergeable: "UNKNOWN" }), mergeableWaitedMs: 10_000 });
    expect(failed(view)).toEqual(["mergeable", "verify"]);
    expect(detail(view, "mergeable")).toContain("still UNKNOWN after waiting 10 s");
  });

  it("待つ間に CONFLICTING に決まったときは、待った時間を添えない（「まだ」とは書かない）", () => {
    const view = judge({ pr: openPr({ mergeable: "CONFLICTING" }), mergeableWaitedMs: 10_000 });
    expect(failed(view)).toEqual(["mergeable", "verify"]);
    expect(detail(view, "mergeable")).toContain("mergeable is CONFLICTING");
    expect(detail(view, "mergeable")).not.toContain("after waiting");
  });
});

describe("mergeable が UNKNOWN の間の読み直し（mergeableRereadDelay）", () => {
  const DELAYS = [10, 20, 30];

  /** 読むたびに values を順に返す PR を、判定が止めるまで読み直す。読んだ回数・待った時間の合計・最後の値を返す */
  const settle = (values: readonly string[], stage: GateStage = "merge") => {
    let reads = 1;
    let waited = 0;
    let pr = openPr({ mergeable: values[0]! });
    for (let rereads = 0; ; rereads++) {
      const delay = mergeableRereadDelay(stage, pr, rereads, DELAYS);
      if (delay === null) break;
      waited += delay;
      pr = openPr({ mergeable: values[Math.min(reads, values.length - 1)]! });
      reads++;
    }
    return { reads, waited, mergeable: pr.kind === "read" ? pr.pr.mergeable : null };
  };

  it("UNKNOWN の間だけ待って読み直し、決まった値（MERGEABLE・CONFLICTING）で止める", () => {
    expect(settle(["MERGEABLE"])).toEqual({ reads: 1, waited: 0, mergeable: "MERGEABLE" });
    expect(settle(["UNKNOWN", "MERGEABLE"])).toEqual({
      reads: 2,
      waited: 10,
      mergeable: "MERGEABLE",
    });
    expect(settle(["UNKNOWN", "UNKNOWN", "CONFLICTING"])).toEqual({
      reads: 3,
      waited: 30,
      mergeable: "CONFLICTING",
    });
  });

  it("上限（delays の長さ）まで UNKNOWN のままなら、待ちの合計で止めて UNKNOWN を返す", () => {
    expect(settle(["UNKNOWN"])).toEqual({ reads: 4, waited: 60, mergeable: "UNKNOWN" });
    // 上限の最後の読み直しで決まれば、その値で止める
    expect(settle(["UNKNOWN", "UNKNOWN", "UNKNOWN", "MERGEABLE"])).toEqual({
      reads: 4,
      waited: 60,
      mergeable: "MERGEABLE",
    });
  });

  it("mergeable を判定しない ready と、待っても pr で落ちる PR（読めない・閉じた・draft）は待たない", () => {
    expect(settle(["UNKNOWN", "MERGEABLE"], "ready")).toMatchObject({ reads: 1, waited: 0 });
    const unknown = { mergeable: "UNKNOWN" };
    for (const pr of [
      openPr({ ...unknown, state: "CLOSED" }),
      openPr({ ...unknown, isDraft: true }),
      { kind: "unreadable", reason: "x" } as const,
      { kind: "missing", selector: "t1" } as const,
      { kind: "no_selector" } as const,
    ])
      expect(mergeableRereadDelay("merge", pr, 0, DELAYS)).toBeNull();
  });

  it("既定の待ちは有限で、読み直しの回数ごとに待つ時間を返す", () => {
    const pr = openPr({ mergeable: "UNKNOWN" });
    const delays = MERGEABLE_REREAD_DELAYS_MS.map((_, i) => mergeableRereadDelay("merge", pr, i));
    expect(delays).toEqual([...MERGEABLE_REREAD_DELAYS_MS]);
    expect(mergeableRereadDelay("merge", pr, MERGEABLE_REREAD_DELAYS_MS.length)).toBeNull();
  });
});

describe("受け入れ条件（acceptance）", () => {
  it("印のない項目の番号を detail に出し、すべて付けば件数を出す。項目がなければ満たす", () => {
    const view = judge({
      acceptance: [
        { index: 1, checked: false },
        { index: 2, checked: true },
        { index: 3, checked: false },
      ],
    });
    expect(detail(view, "acceptance")).toBe("Acceptance criteria 1, 3 are not marked");
    expect(detail(judge(), "acceptance")).toBe("All 2 acceptance criteria are marked");
    expect(detail(judge({ acceptance: [] }), "acceptance")).toBe(
      "All 0 acceptance criteria are marked",
    );
  });
});

describe("見直し（review）", () => {
  const review = (runs: ReviewRun[], tip: BranchTip | null = TIP) =>
    judge({ scene: "ready", review: { tip, runs } });

  it("リモートの先端を読めなければ満たさない", () => {
    expect(detail(review([run()], null), "review")).toBe(
      "Cannot read the remote tip of the work branch (the last push)",
    );
  });

  it("見直した SHA が先端と同じ見直しだけを数える。見直しの後に push された先端は見直していない（t763）", () => {
    // 見直しの開始が先端のコミットの時刻より後でも、SHA が違えば見直していない（見直しの前に作って後で push したコミット）
    const stale = review([run({ head: OTHER })]);
    expect(failed(stale)).toEqual(["review", "verify"]);
    expect(detail(stale, "review")).toBe(
      `No review of the last push (remote tip aaaaaaaa, committed at ${TIP.at})`,
    );
    // push の前に見直したコミットが後で先端になれば満たす（開始が先端のコミットの時刻より前でも）
    expect(failed(review([run({ started_at: BEFORE_TIP })]))).toEqual([]);
  });

  it("SHA を持たない見直し（前の版の Run）は、開始が先端のコミットの時刻より前なら数えず、同じか後なら数える（t763）", () => {
    const at = (started_at: string) => withoutHead(run({ started_at }));
    expect(failed(review([at(BEFORE_TIP)]))).toEqual(["review", "verify"]);
    expect(failed(review([at(TIP.at)]))).toEqual([]);
    expect(failed(review([at(AFTER_TIP)]))).toEqual([]);
    expect(reviewedTip({ started_at: BEFORE_TIP }, TIP)).toBe(false);
    expect(reviewedTip({ head: TIP.sha, started_at: BEFORE_TIP }, TIP)).toBe(true);
  });

  it("先端を見直した最後の見直しが、閉じていない・success でない・結果がない・重い指摘があるなら満たさない", () => {
    expect(detail(review([run({ finished_at: null, result: null })]), "review")).toBe(
      "Review r1 of the last push has not finished",
    );
    expect(detail(review([run({ result: "interrupted" })]), "review")).toBe(
      "Review r1 of the last push closed as interrupted",
    );
    expect(detail(review([run({ review: null })]), "review")).toBe(
      "The result of review r1 is not recorded (dg run review-result)",
    );
    expect(detail(review([run({ review: { heavy: 2, light: 1, passed: false } })]), "review")).toBe(
      "Review r1 did not pass (2 heavy findings)",
    );
    expect(detail(review([run()]), "review")).toBe("Review r1 of the last push passed");
  });

  it("コードのリモートがない（local）ときは、同じ比べ方でローカルの先端と比べ、文は push の代わりに最新のコミットと言う（t1239）", () => {
    const local = (runs: ReviewRun[], tip: BranchTip | null = TIP) =>
      judge({ scene: "ready", review: { tip, runs, local: true } });
    expect(detail(local([run()], null), "review")).toBe(
      "Cannot read the local tip of the work branch (the latest commit)",
    );
    expect(detail(local([run({ head: OTHER })]), "review")).toBe(
      `No review of the latest commit (local tip aaaaaaaa, committed at ${TIP.at})`,
    );
    expect(detail(local([run({ finished_at: null, result: null })]), "review")).toBe(
      "Review r1 of the latest commit has not finished",
    );
    expect(failed(local([run()]))).toEqual([]);
    expect(detail(local([run()]), "review")).toBe("Review r1 of the latest commit passed");
  });

  describe("base を取り込んだだけの先端（RN-10）", () => {
    const MAIN = "c".repeat(40);
    const TREE = "e".repeat(40);
    /** 先端は、見直した SHA（OTHER）に base のコミット（MAIN）を取り込み、tree が自動マージの結果と同じマージコミット */
    const merged = (over: Partial<TipMerge> = {}): BranchTip => ({
      ...TIP,
      merge: {
        parents: [OTHER, MAIN],
        onBase: [MAIN],
        earlier: [],
        tree: TREE,
        autoTree: TREE,
        ...over,
      },
    });
    const before = run({ head: OTHER, started_at: BEFORE_TIP, finished_at: BEFORE_TIP });

    it("取り込む前の先端を見直して通った見直しを数え、どのコミットの見直しかを detail に出す", () => {
      const view = review([before], merged());
      expect(failed(view)).toEqual([]);
      expect(detail(view, "review")).toBe(
        "Review r1 of bbbbbbbb passed, and the last push (remote tip aaaaaaaa) only merged base into it",
      );
      expect(reviewedTip(before, merged())).toBe(true);
      // 取り込む前の見直しに重い指摘があれば、その見直しが今の見直しなので満たさない
      const heavyBefore = { ...before, review: { heavy: 1, light: 0, passed: false } };
      expect(detail(review([heavyBefore], merged()), "review")).toBe(
        "Review r1 did not pass (1 heavy findings)",
      );
    });

    it("競合を手で解いた（tree が違う）・自動マージの結果がない・親が base のコミットでない・別のコミットの見直しは数えない", () => {
      const unmet = [
        review([before], merged({ tree: "f".repeat(40) })),
        review([before], merged({ autoTree: null })),
        review([before], merged({ onBase: [] })),
        review([before], merged({ onBase: [OTHER, MAIN] })),
        // 見直したのは base の側の親（作業の先端ではない）
        review([{ ...before, head: MAIN }], merged()),
        // 取り込みの後に別のコミットを積んだ・rebase した先端は、マージコミットの事実を持たない
        review([before], TIP),
      ];
      for (const view of unmet) {
        expect(failed(view)).toEqual(["review", "verify"]);
        expect(detail(view, "review")).toContain("No review of the last push");
      }
    });

    it("base を 2 回取り込んだ先端でも、連なりの先の見直しを数える。連なりが切れている・tree が違うなら数えない", () => {
      const MID = "d".repeat(40);
      const OLD_MAIN = "9".repeat(40);
      // 先端は MID に MAIN を取り込み、MID は見直した SHA（OTHER）に OLD_MAIN を取り込んだマージコミット
      const twice = (over: Partial<TipMerge> = {}) =>
        merged({
          parents: [MID, MAIN],
          earlier: [{ sha: MID, parents: [OTHER, OLD_MAIN], onBase: [OLD_MAIN] }],
          ...over,
        });
      const view = review([before], twice());
      expect(failed(view)).toEqual([]);
      expect(detail(view, "review")).toBe(
        "Review r1 of bbbbbbbb passed, and the last push (remote tip aaaaaaaa) only merged base into it",
      );
      const unmet = [
        // 途中のマージコミットを読んでいない（その先が見直した SHA に着いていない）
        review([before], twice({ earlier: [] })),
        // 途中が base を取り込んだ形でない
        review(
          [before],
          twice({ earlier: [{ sha: MID, parents: [OTHER, OLD_MAIN], onBase: [] }] }),
        ),
        // 途中か先端で競合を手で解いた（tree が 1 回の自動マージの結果と違う）
        review([before], twice({ tree: "f".repeat(40) })),
        // 見直したのは途中の base の側の親
        review([{ ...before, head: OLD_MAIN }], twice()),
      ];
      for (const v of unmet) expect(detail(v, "review")).toContain("No review of the last push");
    });

    it("SHA を持たない見直しは、取り込みの先端でも時刻で比べる。先端そのものの見直しがあれば後のものを使う", () => {
      expect(failed(review([withoutHead(before)], merged()))).toEqual(["review", "verify"]);
      const after = heavy("r2", AFTER_TIP);
      expect(detail(review([before, after], merged()), "review")).toBe(
        "Review r2 did not pass (1 heavy findings)",
      );
    });
  });

  it("先端を見直した見直しが複数あれば最後のものを使い、先端を見ていない後の見直しは使わない", () => {
    const first = heavy("r1", "2026-01-02T00:01:00Z");
    const second = run({ id: "r2", started_at: "2026-01-02T00:02:00Z" });
    expect(failed(review([first, second]))).toEqual([]);
    // 通った見直しの後に、重い指摘の出た見直しがあれば満たさない
    expect(failed(review([second, heavy("r3", "2026-01-02T00:03:00Z")]))).toEqual([
      "review",
      "verify",
    ]);
    // 別のコミットを見た後の見直しは、先端の見直しではない
    const elsewhere = run({ id: "r3", head: OTHER, started_at: "2026-01-02T00:03:00Z" });
    expect(detail(review([first, elsewhere]), "review")).toBe(
      "Review r1 did not pass (1 heavy findings)",
    );
  });
});

describe("修正ループの回数（fix_rounds）", () => {
  const rounds = (runs: ReviewRun[]) => judge({ scene: "ready", review: { tip: TIP, runs } });

  it("重い指摘の出た見直しが上限（2 回）までは満たし、3 回で満たさない", () => {
    const two = rounds([heavy("r1", "2026-01-02T00:01:00Z"), heavy("r2", "2026-01-02T00:02:00Z")]);
    expect(failed(two)).toEqual(["review", "verify"]);
    expect(detail(two, "fix_rounds")).toBe("2 review rounds found heavy findings (limit 2)");
    const three = rounds([
      heavy("r1", "2026-01-02T00:01:00Z"),
      heavy("r2", "2026-01-02T00:02:00Z"),
      heavy("r3", "2026-01-02T00:03:00Z"),
    ]);
    expect(failed(three)).toEqual(["review", "fix_rounds", "verify"]);
    expect(detail(three, "fix_rounds")).toContain("exceeds the limit of 2");
  });

  it("作業ブランチを切る前の見直しと、見直しでない Run は数えず、実行中でも結果を記録した見直しは数える", () => {
    const runs: ReviewRun[] = [
      heavy("r0", "2025-12-31T00:00:00Z"),
      heavy("r1", "2026-01-02T00:01:00Z"),
      { ...heavy("r2", "2026-01-02T00:02:00Z"), step: "implement" },
      { ...heavy("r3", "2026-01-02T00:03:00Z"), finished_at: null, result: null },
      run({ id: "r4", review: null }),
    ];
    expect(heavyReviewRounds(runs, BRANCH_AT)).toBe(2);
    // 作業ブランチを切った時刻がなければ、すべての見直しを数える
    expect(heavyReviewRounds(runs, undefined)).toBe(3);
  });
});

describe("PR の先端（head。t750）", () => {
  it("PR の先端が最新のコミットと同じなら満たし、違えば両方の SHA を、gh が先端を返さなければその旨を detail に出す", () => {
    expect(detail(judge(), "head")).toBe(
      "PR #7's head aaaaaaaa is the latest commit of the work branch",
    );
    expect(detail(judge({ latest: OTHER }), "head")).toBe(
      "PR #7's head aaaaaaaa is not the latest commit of the work branch (bbbbbbbb). Push or fetch so they match, then judge again",
    );
    const unread = judge({ pr: openPr({ head: undefined }) });
    expect(detail(unread, "head")).toBe(
      "Cannot read the head commit of PR #7 from gh, so it cannot be compared with the work branch",
    );
    expect(unread.sha).toBeNull();
  });

  it("PR を読めない・最新のコミットを読めないときは head を判定しない（pr・review・check が別に落ちる）", () => {
    expect(ids(judge({ pr: { kind: "missing", selector: "t1" } }))).not.toContain("head");
    expect(ids(judge({ latest: null }))).not.toContain("head");
  });
});

describe("PR を使わない形（review.mode: local。PrFact の not_used）", () => {
  /** 既定は、最新のコミットを base の今の先端に手元で衝突なしにマージできる */
  const local: Partial<GateFacts> = {
    pr: { kind: "not_used" },
    recordedPr: null,
    localMerge: { kind: "read", base: BASE, clean: true },
  };
  /** PR のある形の条件から、pr と head を除いたもの。mergeable は、マージの前に段によらず手元のマージで判定する（t1242） */
  const judged: PerScope = {
    high: {
      ready: ["review", "fix_rounds", "verify"],
      merge: ["acceptance", "review", "fix_rounds", "mergeable", "base", "verify"],
    },
    low: { ready: ["verify"], merge: ["acceptance", "mergeable", "base", "verify"] },
    free: { ready: [], merge: ["mergeable"] },
  };

  for (const level of LEVELS)
    for (const stage of STAGES)
      it(`${level} の ${stage} は pr・head を判定せず、${judged[level][stage].join("・") || "条件なし"} で通り、sha は作業ブランチの最新のコミットにする`, () => {
        const view = judge({ ...local, level, scene: stage });
        expect(ids(view)).toEqual(judged[level][stage]);
        expect(view).toMatchObject({ pr: null, sha: TIP.sha, passed: true });
      });

  it("マージの前は、段によらず最新のコミットと手元のマージの結果を読む（free も dg merge が固定する先端と衝突の判定が要る）。ready と PR を使う形は読まない", () => {
    for (const level of LEVELS) {
      expect(gateReads(level, "merge", true)).toMatchObject({ latest: true, localMerge: true });
      expect(gateReads(level, "ready", true)).toMatchObject({ latest: false, localMerge: false });
      expect(gateReads(level, "merge").localMerge).toBe(false);
    }
    expect(gateReads("free", "merge").latest).toBe(false);
  });

  it("mergeable は手元のマージで判定する：衝突すれば両方の SHA と次の手を出し、base か最新のコミットを読めなければ満たさない。承認があっても越えない", () => {
    expect(detail(judge({ ...local, level: "free" }), "mergeable")).toBe(
      "The latest commit of the work branch (aaaaaaaa) merges into the current tip of base (cccccccc) with no conflict",
    );
    const conflict = judge({
      ...local,
      level: "free",
      localMerge: { kind: "read", base: BASE, clean: false },
    });
    expect(failed(conflict)).toEqual(["mergeable"]);
    expect(detail(conflict, "mergeable")).toBe(
      "The latest commit of the work branch (aaaaaaaa) conflicts with the current tip of base (cccccccc). Merge base into the work branch, resolve the conflict, commit, and judge again",
    );
    const unread = judge({
      ...local,
      level: "free",
      localMerge: { kind: "unreadable", reason: "git fetch origin main failed" },
    });
    expect(detail(unread, "mergeable")).toBe(
      "Cannot read the current tip of base, so conflicts cannot be checked (git fetch origin main failed)",
    );
    // 最新のコミットを読めなければ、free でも mergeable で落ち、理由は gh のことを言わない
    const noTip = judge({ ...local, level: "free", latest: null, localMerge: null });
    expect(noTip.sha).toBeNull();
    expect(detail(noTip, "mergeable")).toBe(
      "Cannot read the latest commit of the work branch, so conflicts cannot be checked",
    );
    const approved = waivedBy("merge", true);
    for (const view of [conflict, unread, noTip]) {
      const stop = gatePassage(view, approved, { local: true });
      if (stop.proceed) throw new Error("止まるはずの結果が進んだ");
      expect(stop.blocking).toEqual(["mergeable"]);
      expect(stop.failed).toHaveLength(1);
      const text = gateFailure(view, stop, { local: true }).detail;
      expect(text).toContain(
        "A person's approval does not override mergeable (pr (the ticket has a work branch), mergeable, and base are never overridden)",
      );
      expect(text).toContain("Do not ask a person to merge it with git outside dg");
      expect(text).toContain("then run dg merge again");
    }
  });

  it("dg merge（gatePassage の local）は、通った merge を判定した先端に固定して進み、承認があれば越えられる条件を越える。止める文は dg merge を案内する", () => {
    const passed = judge(local);
    expect(gatePassage(passed, waivedBy("merge", false), { local: true })).toEqual({
      proceed: true,
      pr: null,
      sha: TIP.sha,
      overridden: [],
    });
    const unreviewed = judge({ ...local, review: { tip: TIP, runs: [] } });
    const asked = gatePassage(unreviewed, waivedBy("merge", false), { local: true });
    if (asked.proceed) throw new Error("止まるはずの結果が進んだ");
    expect(asked.blocking).toEqual([]);
    const { message, detail: text } = gateFailure(unreviewed, asked, { local: true });
    expect(message).toBe(
      "t1 does not meet the quality gate (dg gate merge t1), so the work branch is not merged",
    );
    expect(text).toContain("run dg merge t1 --approved-by human");
    expect(text).not.toContain("gh pr");
    expect(
      gatePassage(
        judge({ ...local, review: { tip: TIP, runs: [] } }, { waived: waivedBy("merge", true) }),
        waivedBy("merge", true),
        { local: true },
      ),
    ).toMatchObject({ proceed: true, sha: TIP.sha, overridden: ["review"] });
  });

  it("最新のコミットを読まなかった・読めなかったときの sha は null で、PR の番号の記録があれば pr に出す", () => {
    expect(judge({ ...local, level: "free", scene: "ready", latest: null })).toMatchObject({
      sha: null,
      pr: null,
    });
    expect(judge({ ...local, recordedPr: 7 })).toMatchObject({ pr: 7, sha: TIP.sha });
  });

  it("base と verify は PR のある形と同じ事実で落ちる：base を含まない先端は base で落として検証を回さず、落ちた検証は verify で落ちる", () => {
    const stale = judge({ ...local, base: { kind: "read", sha: BASE, contained: false } });
    expect(failed(stale)).toEqual(["base", "verify"]);
    expect(stale.conditions.find((c) => c.id === "verify")).toMatchObject({ not_run: true });
    expect(failed(judge(local, { check: FAILED }))).toEqual(["verify"]);
    // 見直しと受け入れ条件も同じ
    expect(failed(judge({ ...local, review: { tip: TIP, runs: [] } }))).toEqual([
      "review",
      "verify",
    ]);
    expect(failed(judge({ ...local, acceptance: [{ index: 1, checked: false }] }))).toEqual([
      "acceptance",
      "verify",
    ]);
  });

  it("merge で最新のコミットを読めなければ、base を満たさないとして理由を出す（PR の条件がないので、ここで落とさなければ low が通ってしまう）", () => {
    const view = judge({ ...local, level: "low", latest: null, base: null, localMerge: null });
    expect(failed(view)).toEqual(["mergeable", "base", "verify"]);
    expect(detail(view, "base")).toBe(
      "Cannot read the latest commit of the work branch, so it cannot be compared with the current tip of base",
    );
    // ready は base を判定しない（検証が最新のコミットを読めずに落ちる）
    expect(ids(judge({ ...local, level: "low", scene: "ready", latest: null }))).toEqual([
      "verify",
    ]);
  });

  it("dg ready（gatePassage の local）は PR の番号がなくても通った ready に進み、作業ブランチのないチケットは pr で止める。止める文は gh でなく dg ready と ticket move を案内する（t1241）", () => {
    const none = waivedBy("ready", false);
    const passed = judge({ ...local, scene: "ready" });
    expect(passed.pr).toBeNull();
    // PR の番号を要る形（local でない）では進まない
    expect(gatePassage(passed, none).proceed).toBe(false);
    expect(gatePassage(passed, none, { local: true })).toEqual({
      proceed: true,
      pr: null,
      sha: TIP.sha,
      overridden: [],
    });
    const noBranch = judge({ pr: { kind: "no_selector" }, recordedPr: null, scene: "ready" });
    const stop = gatePassage(noBranch, none, { local: true });
    if (stop.proceed) throw new Error("止まるはずの結果が進んだ");
    expect(stop.blocking).toContain("pr");
    const unreviewed = judge({ ...local, scene: "ready", review: { tip: TIP, runs: [] } });
    const stopped = gatePassage(unreviewed, none, { local: true });
    if (stopped.proceed) throw new Error("止まるはずの結果が進んだ");
    const { message, detail: text } = gateFailure(unreviewed, stopped, { local: true });
    expect(message).toBe(
      "t1 does not meet the quality gate (dg gate ready t1), so t1 is not moved to review",
    );
    expect(text).toContain("ask a human to move the ticket with dg ticket move t1 review");
    expect(text).toContain("then run dg ready again");
    expect(text).not.toContain("gh pr");
  });

  it("作業ブランチのないチケット（no_selector）は、この形でも pr で落ちる", () => {
    const view = judge({ pr: { kind: "no_selector" }, recordedPr: null, level: "free" });
    expect(failed(view)).toEqual(["pr", "mergeable"]);
    expect(detail(view, "pr")).toBe("The ticket has neither a PR nor a work branch");
  });

  it("mergeable の読み直しは待たない", () => {
    expect(mergeableRereadDelay("merge", { kind: "not_used" }, 0)).toBeNull();
  });
});

describe("base の今の先端を含むか（base。t1152）", () => {
  const stale: Partial<GateFacts> = { base: { kind: "read", sha: BASE, contained: false } };

  it("含めば満たし、含まなければ両方の SHA と、base を取り込んで push し直す次の手を detail に出す", () => {
    expect(detail(judge(), "base")).toBe(
      "The latest commit of the work branch (aaaaaaaa) contains the current tip of base (cccccccc)",
    );
    const unmet = detail(judge(stale), "base");
    expect(unmet).toContain(
      "The latest commit of the work branch (aaaaaaaa) does not contain the current tip of base (cccccccc)",
    );
    expect(unmet).toContain("Merge base into the work branch, push, and judge again");
  });

  it("base を取り込めない・読めないときは、理由を detail に出して満たさない", () => {
    const unread = judge({ base: { kind: "unreadable", reason: "git fetch origin main failed" } });
    expect(detail(unread, "base")).toBe(
      "Cannot read the current tip of base, so it cannot be compared with the work branch (git fetch origin main failed)",
    );
    expect(failed(unread)).toEqual(["base", "verify"]);
  });

  it("high と low の merge だけが判定し、ready と free は base が進んでいても判定しない", () => {
    for (const level of LEVELS)
      for (const stage of STAGES) {
        const view = judge({ level, scene: stage, ...stale });
        const judged = stage === "merge" && level !== "free";
        expect(ids(view).includes("base")).toBe(judged);
        expect(view.passed).toBe(!judged);
      }
  });

  it("コマンドを回さない場面（割り当てなし）でも判定する（規約の検証を手で回して確かめるので、見る先端は同じ）", () => {
    expect(failed(judge({ ...stale, verifyRuns: false }))).toEqual(["base"]);
  });

  it("含まない先端では検証を回さない（取り込んだ先端で回し直すので）。見直しは満たしたまま", () => {
    const draft = judgeBeforeCheck(facts(stale));
    expect(draft.verify).toBe("not_run");
    expect(draft.conditions.filter((c) => !c.ok).map((c) => c.id)).toEqual(["base"]);
  });

  it("PR を読めなくても、最新のコミットを読めていれば判定する。最新のコミットを読めなければ判定しない", () => {
    expect(ids(judge({ ...stale, pr: { kind: "missing", selector: "t1" } }))).toContain("base");
    expect(ids(judge({ ...stale, latest: null }))).not.toContain("base");
  });

  describe("検証の後の読み直し（検証の間に base が進む）", () => {
    const RAN: VerifyOutcome = { ...PASSED, ran: true };
    const moved = {
      latest: TIP.sha,
      base: { kind: "read", sha: OTHER, contained: false },
    } as const;

    it("読み直すのは、この判定で検証を回し、1 段目が base を満たすとしたときだけ", () => {
      const draft = (over: Partial<GateFacts> = {}) => judgeBeforeCheck(facts(over));
      expect(rereadsBase(draft(), RAN)).toBe(true);
      expect(rereadsBase(draft(), { ...FAILED, ran: true })).toBe(true);
      // 覚えた結果を使った（回していない）
      expect(rereadsBase(draft(), PASSED)).toBe(false);
      // base を判定しない（ready・free・最新のコミットを読めない）
      expect(rereadsBase(draft({ scene: "ready" }), RAN)).toBe(false);
      expect(rereadsBase(draft({ level: "free" }), RAN)).toBe(false);
      expect(rereadsBase(draft({ latest: null, base: null }), RAN)).toBe(false);
      // 1 段目がもう満たさないとした
      expect(rereadsBase(draft(stale), RAN)).toBe(false);
    });

    it("検証の間に base が進んでいれば、検証が通っていても base で落とし、base が進んだことを detail に出す", () => {
      const view = concludeGate(judgeBeforeCheck(facts()), RAN, moved);
      expect(failed(view)).toEqual(["base"]);
      expect(view.passed).toBe(false);
      expect(detail(view, "base")).toContain(
        "does not contain the current tip of base (bbbbbbbb; base moved while the verification ran)",
      );
      expect(detail(view, "base")).toContain(
        "Merge base into the work branch, push, and judge again",
      );
      // 条件の順は変えない
      expect(ids(view)).toEqual(ids(judge()));
    });

    it("読み直しても base が進んでいなければ通し、読み直せなければ満たさない", () => {
      const same = { latest: TIP.sha, base: { kind: "read", sha: BASE, contained: true } } as const;
      expect(concludeGate(judgeBeforeCheck(facts()), RAN, same)).toEqual(judge());
      const unread = concludeGate(judgeBeforeCheck(facts()), RAN, {
        latest: TIP.sha,
        base: { kind: "unreadable", reason: "git fetch origin main failed" },
      });
      expect(failed(unread)).toEqual(["base"]);
    });

    it("承認があっても、検証の間に進んだ base は越えない", () => {
      const approved = waivedBy("merge", true);
      const view = concludeGate(judgeBeforeCheck(facts(), approved), RAN, moved);
      expect(gatePassage(view, approved)).toMatchObject({ proceed: false, blocking: ["base"] });
    });
  });

  describe("統合チケット：from が to の先端を含まないときの to の側の事実（promoteBaseMet・baseMet。t1346）", () => {
    const read = (
      ownCommits: number,
      merge: "same" | "differs" | "none" | null,
    ): PromoteBaseRead => ({ kind: "read", ownCommits, merge });
    const UNREAD: PromoteBaseRead = { kind: "unreadable", reason: "git rev-list failed: bad" };
    const behind = (promote?: PromoteBaseRead): Partial<GateFacts> => ({
      base: { kind: "read", sha: BASE, contained: false, ...(promote ? { promote } : {}) },
    });

    it("満たすのは、to に自分のコミットがなく、from を to にマージした結果が from の tree と同じときだけ", () => {
      const cases: Array<[PromoteBaseRead, boolean]> = [
        // 前の統合のマージコミットだけが to にある（2 回目からの統合）
        [read(0, "same"), true],
        // マージコミットが自分の変更を持つ（手で解いた競合・足した変更・from でないブランチのマージ）
        [read(0, "differs"), false],
        // 自動マージの結果がない（競合・作れない）
        [read(0, "none"), false],
        // マージを読んでいない（集める側の漏れ）は通さない
        [read(0, null), false],
        // to に自分のコミット（hotfix など）がある。マージの結果によらない
        [read(1, null), false],
        [read(1, "same"), false],
        [read(3, "differs"), false],
        [UNREAD, false],
      ];
      for (const [fact, met] of cases) {
        expect(promoteBaseMet(fact), JSON.stringify(fact)).toBe(met);
        expect(baseMet({ contained: false, promote: fact }), JSON.stringify(fact)).toBe(met);
        // 先端が to の先端を含めば、to の側の事実によらず満たす
        expect(baseMet({ contained: true, promote: fact })).toBe(true);
        const view = judge(behind(fact));
        expect(failed(view), JSON.stringify(fact)).toEqual(met ? [] : ["base", "verify"]);
        expect(view.passed).toBe(met);
      }
    });

    it("to の側の事実を持たない（普通のチケット）は、含むかだけで決まる", () => {
      expect(baseMet({ contained: true })).toBe(true);
      expect(baseMet({ contained: false })).toBe(false);
      expect(baseMet({ contained: false, promote: undefined })).toBe(false);
      expect(failed(judge(behind()))).toEqual(["base", "verify"]);
    });

    it("満たすときは理由を、満たさないときは to にあるものと、PR で取り込む次の手を detail に出す（from に直に merge する手は出さない）", () => {
      const met = detail(judge(behind(read(0, "same"))), "base");
      expect(met).toBe(
        "The latest commit of the work branch (aaaaaaaa) does not contain the current tip of base (cccccccc), but base has no commit of its own that the branch lacks (only merge commits), and merging the branch into base gives the tree of aaaaaaaa, so the verification of that commit has seen what the merge puts on base (a promote ticket)",
      );
      const unmet = (fact: PromoteBaseRead) => {
        const text = detail(judge(behind(fact)), "base")!;
        expect(text).toContain("does not contain the current tip of base (cccccccc)");
        expect(text).toContain("Bring base into the branch through a pull request into it");
        expect(text).not.toContain("Merge base into the work branch, push");
        return text;
      };
      expect(unmet(read(2, null))).toContain(
        "base has 2 commit(s) of its own that the branch lacks",
      );
      expect(unmet(read(0, "differs"))).toContain(
        "does not give the tree of aaaaaaaa (a merge commit on base carries changes of its own)",
      );
      expect(unmet(read(0, "none"))).toContain("conflicts or could not be made");
      expect(unmet(UNREAD)).toContain("cannot be read (git rev-list failed: bad)");
    });

    it("満たす統合チケットは検証を回し、回した後に読み直す。読み直した to に自分のコミットが入っていれば落とす", () => {
      const RAN: VerifyOutcome = { ...PASSED, ran: true };
      const draft = judgeBeforeCheck(facts(behind(read(0, "same"))));
      expect(draft.verify).toBe("judge");
      expect(rereadsBase(draft, RAN)).toBe(true);
      const still = concludeGate(draft, RAN, {
        latest: TIP.sha,
        base: { kind: "read", sha: OTHER, contained: false, promote: read(0, "same") },
      });
      expect(still.passed).toBe(true);
      const moved = concludeGate(draft, RAN, {
        latest: TIP.sha,
        base: { kind: "read", sha: OTHER, contained: false, promote: read(1, null) },
      });
      expect(failed(moved)).toEqual(["base"]);
      expect(detail(moved, "base")).toContain("(bbbbbbbb; base moved while the verification ran)");
    });

    it("PR を使わない形でも同じに決める", () => {
      const local: Partial<GateFacts> = {
        pr: { kind: "not_used" },
        localMerge: { kind: "read", base: BASE, clean: true },
      };
      expect(judge({ ...local, ...behind(read(0, "same")) }).passed).toBe(true);
      expect(failed(judge({ ...local, ...behind(read(1, null)) }))).toEqual(["base", "verify"]);
    });
  });
});

describe("検証を回すか（1 段目の verify）と結論（2 段目）", () => {
  const draftCheck = (over: Partial<GateFacts> = {}, waived?: ReadonlySet<GateConditionId>) =>
    judgeBeforeCheck(facts(over), waived).verify;
  const unreviewed: Partial<GateFacts> = { review: { tip: TIP, runs: [] } };

  it("1 段目は検証のほかの条件だけを返し、すべて満たせば検証を判定する", () => {
    const draft = judgeBeforeCheck(facts());
    expect(draft.conditions.map((c) => c.id)).not.toContain("verify");
    expect(draft.verify).toBe("judge");
  });

  it("ほかの条件を 1 つでも満たさなければ検証を回さず、結論に not_run の印を付ける", () => {
    expect(draftCheck(unreviewed)).toBe("not_run");
    const view = judge(unreviewed, { check: PASSED });
    expect(view.conditions.at(-1)).toEqual({
      id: "verify",
      ok: false,
      detail:
        "The other conditions are not met, so the verification of the merge scene was not run",
      not_run: true,
    });
  });

  it("コマンドを回さない場面（割り当てなし・設定を読めない）は、ほかの条件を満たさなくても検証を判定する（時間がかからないので）", () => {
    expect(draftCheck({ ...unreviewed, verifyRuns: false })).toBe("judge");
  });

  it("low は見直しがなくても検証を判定し、free はどの事実でも検証を判定しない", () => {
    for (const stage of STAGES) {
      expect(draftCheck({ ...unreviewed, level: "low", scene: stage })).toBe("judge");
      expect(draftCheck({ level: "free", scene: stage })).toBe("out_of_scope");
      expect(draftCheck({ level: "free", scene: stage, verifyRuns: false })).toBe("out_of_scope");
    }
    // free は検証が落ちる設定でも、検証の条件を出さずに通る
    const free = judge({
      ...unreviewed,
      level: "free",
      acceptance: [{ index: 1, checked: false }],
    });
    expect(free).toMatchObject({ gate: "free", passed: true });
    expect(ids(free)).toEqual(["pr", "mergeable"]);
  });

  it("満たさない条件がすべて人の承認で越える条件なら検証を判定し、越えられない条件が残れば回さない（t884）", () => {
    const waived = waivedBy("merge", true);
    const unmarked: Partial<GateFacts> = {
      ...unreviewed,
      acceptance: [{ index: 1, checked: false }],
    };
    expect(draftCheck(unmarked)).toBe("not_run");
    expect(draftCheck(unmarked, waived)).toBe("judge");
    expect(draftCheck({ ...unmarked, pr: openPr({ mergeable: "CONFLICTING" }) }, waived)).toBe(
      "not_run",
    );
    // 越えても判定は変えない（満たさない条件は ok: false のまま）
    expect(failed(judge(unmarked, { waived }))).toEqual(["acceptance", "review"]);
  });

  it("回した検証の結果を最後の条件に入れ、落ちた検証は detail をそのまま出して通さない", () => {
    const passed = judge({}, { check: PASSED });
    expect(passed.conditions.at(-1)).toEqual({ id: "verify", ok: true, detail: PASSED.detail });
    expect(passed.passed).toBe(true);
    const low = judge({ level: "low", ...unreviewed }, { check: FAILED });
    expect(failed(low)).toEqual(["verify"]);
    expect(low.conditions.at(-1)).toEqual({ id: "verify", ok: false, detail: FAILED.detail });
    expect(low.passed).toBe(false);
  });

  it("判定すると決めた検証の結果を渡さなければエラーにし、判定しない検証の結果は使わない", () => {
    expect(() => concludeGate(judgeBeforeCheck(facts()))).toThrow("no result was given");
    const free = concludeGate(judgeBeforeCheck(facts({ level: "free" })), FAILED);
    expect(free.passed).toBe(true);
    const skipped = concludeGate(judgeBeforeCheck(facts(unreviewed)), PASSED);
    expect(skipped.conditions.at(-1)).toMatchObject({ id: "verify", ok: false, not_run: true });
  });
});

describe("dg pr ready・dg pr merge が越える条件と止める条件（gatePassage。t884）", () => {
  const approved = waivedBy("merge", true);
  const none = waivedBy("merge", false);
  const unreviewed: Partial<GateFacts> = {
    review: { tip: TIP, runs: [] },
    acceptance: [{ index: 1, checked: false }],
  };
  /** 止めたときの GATE_FAILED の detail */
  const stopped = (view: StageGateView, waived: ReadonlySet<GateConditionId>) => {
    const passage = gatePassage(view, waived);
    if (passage.proceed) throw new Error("止まるはずの結果が進んだ");
    return { ...passage, ...gateFailure(view, passage) };
  };

  it("人の承認で越えるのは merge の verify・review・fix_rounds・acceptance だけで、承認がない・ready は何も越えない", () => {
    expect([...approved].sort()).toEqual(["acceptance", "fix_rounds", "review", "verify"]);
    expect([...none]).toEqual([]);
    expect([...waivedBy("ready", true)]).toEqual([]);
    expect([...waivedBy("ready", false)]).toEqual([]);
  });

  for (const level of LEVELS)
    for (const stage of STAGES)
      it(`${level} の ${stage} は、ゲートを満たせば越えた条件なしで進み、PR の番号と判定した先端を返す`, () => {
        const view = judge({ level, scene: stage });
        expect(gatePassage(view, waivedBy(stage, false))).toEqual({
          proceed: true,
          pr: 7,
          sha: TIP.sha,
          overridden: [],
        });
      });

  it("満たさない条件があれば止め、条件と理由を 1 行ずつ出す。ready は人が gh pr ready を打つ道を案内する", () => {
    const view = judge({ scene: "ready", review: { tip: TIP, runs: [] } });
    const stop = stopped(view, waivedBy("ready", false));
    expect(stop.failed).toEqual([
      `review: No review of the last push (remote tip aaaaaaaa, committed at ${TIP.at})`,
      "verify: The other conditions are not met, so the verification of the ready scene was not run",
    ]);
    expect(stop.message).toBe(
      "t1 does not meet the quality gate (dg gate ready t1), so gh pr ready is not called",
    );
    expect(stop.detail).toContain(stop.failed.join("\n"));
    expect(stop.detail).toContain("ask a human to run gh pr ready");
    // 段が変更に合わないときの付け替え（版上げの例は出さない。t661）
    expect(stop.detail).toContain("dg ticket update t1 --gate <level>");
    expect(stop.detail).toContain("then run dg pr ready again");
    expect(stop.detail).not.toContain("version-bump");
  });

  it("ready は承認があっても越えない", () => {
    const view = judge({ scene: "ready", review: { tip: TIP, runs: [] } });
    expect(gatePassage(view, waivedBy("ready", true)).proceed).toBe(false);
  });

  it("検証が落ちれば止め、終了コードと出力の末尾を持つ検証の detail を理由に出す（t601）", () => {
    for (const stage of STAGES) {
      const stop = stopped(judge({ scene: stage }, { check: FAILED }), waivedBy(stage, false));
      expect(stop.failed).toEqual([`verify: ${FAILED.detail}`]);
      expect(stop.detail).toContain("exit 1");
      expect(stop.detail).toContain("落ちたテスト");
    }
  });

  it("merge で承認がなければ越えず、人に聞いて --approved-by を渡す道を案内する（人に gh を打たせない）", () => {
    const stop = stopped(judge(unreviewed), none);
    expect(stop.failed.map((l) => l.split(":")[0])).toEqual(["acceptance", "review", "verify"]);
    expect(stop.blocking).toEqual([]);
    expect(stop.detail).toContain("the verification of the merge scene was not run");
    expect(stop.detail).toContain("it always needs a person's approval (fixed in Core");
    expect(stop.detail).toContain("ask whether to merge anyway");
    expect(stop.detail).toContain("dg pr merge t1 --approved-by human");
    expect(stop.detail).toContain("verify, review, fix_rounds, acceptance");
    expect(stop.detail).not.toContain("ask a human to run gh pr merge");
    expect(stop.detail).not.toContain("does not override");
  });

  it("merge で承認があれば、満たさない review・acceptance を越えて進み、通った検証は越えた条件に入らない", () => {
    const view = judge(unreviewed, { waived: approved, check: PASSED });
    expect(view.passed).toBe(false);
    expect(gatePassage(view, approved)).toEqual({
      proceed: true,
      pr: 7,
      sha: TIP.sha,
      overridden: ["acceptance", "review"],
    });
  });

  it("検証・見直し・手直しの回数・受け入れ条件のどれも満たさなくても、承認があればすべて越えて進む", () => {
    const all: Partial<GateFacts> = {
      acceptance: [{ index: 1, checked: false }],
      review: {
        tip: TIP,
        runs: [
          heavy("r1", "2026-01-02T00:01:00Z"),
          heavy("r2", "2026-01-02T00:02:00Z"),
          heavy("r3", "2026-01-02T00:03:00Z"),
        ],
      },
    };
    // 承認がなければ、ほかの条件を満たさないので検証は回さず、人に聞く道を案内する
    const stop = stopped(judge(all), none);
    expect(stop.detail).toContain("the verification of the merge scene was not run");
    expect(stop.detail).toContain("ask whether to merge anyway");
    expect(stop.detail).not.toContain("does not override");
    // 承認があれば検証を回し（結果を事実として残す）、落ちた検証も越える
    const view = judge(all, { waived: approved, check: FAILED });
    expect(view.conditions.find((c) => c.id === "verify")).toMatchObject({ ok: false });
    expect(gatePassage(view, approved)).toMatchObject({
      proceed: true,
      overridden: ["acceptance", "review", "fix_rounds", "verify"],
    });
  });

  it("draft・衝突・PR の先端の食い違い・base の今の先端を含まない先端は、承認があっても越えられず、越えられない条件を案内する", () => {
    const blocked: Array<[Partial<GateFacts>, string, string]> = [
      [{ pr: openPr({ isDraft: true }) }, "pr", "pr: PR #7 is still a draft"],
      [
        { pr: openPr({ mergeable: "CONFLICTING" }) },
        "mergeable",
        "mergeable: mergeable is CONFLICTING",
      ],
      [{ latest: OTHER }, "head", "head: PR #7's head aaaaaaaa is not the latest commit"],
      // PR の先端を読めない（判定したコミットに固定できない）。head の条件が理由を持つので、理由を重ねない
      [{ pr: openPr({ head: undefined }) }, "head", "head: Cannot read the head commit of PR #7"],
      // base を取り込んで push し直せば満たせるので、人に聞かない（t1152）
      [
        { base: { kind: "read", sha: BASE, contained: false } },
        "base",
        "base: The latest commit of the work branch (aaaaaaaa) does not contain the current tip of base",
      ],
    ];
    for (const [broken, id, line] of blocked) {
      const stop = stopped(judge(broken, { waived: approved }), approved);
      expect(stop.blocking).toEqual([id]);
      expect(stop.failed.filter((l) => l.startsWith(`${id}:`))).toHaveLength(1);
      expect(stop.detail).toContain(line);
      expect(stop.detail).toContain(`A person's approval does not override ${id}`);
      expect(stop.detail).toContain("pr, mergeable, head, and base are never overridden");
      expect(stop.detail).not.toContain("ask whether to merge anyway");
    }
  });

  // PR を使う形の high と、PR を使わない形の free は、この describe のほかの件と「PR を使わない形」の件が見る
  describe("承認のある merge で、条件を 1 つだけ満たさないとき（段 × PR を使うか）", () => {
    const OVERRIDABLE: GateConditionId[] = ["acceptance", "review", "fix_rounds", "verify"];
    const local: Partial<GateFacts> = {
      pr: { kind: "not_used" },
      recordedPr: null,
      localMerge: { kind: "read", base: BASE, clean: true },
    };
    /** その条件だけを満たさない事実（verify は検証の結果で崩す） */
    const broken: Record<GateConditionId, Partial<GateFacts>> = {
      pr: { pr: openPr({ isDraft: true }) },
      acceptance: { acceptance: [{ index: 1, checked: false }] },
      review: { review: { tip: TIP, runs: [] } },
      fix_rounds: {
        review: {
          tip: TIP,
          runs: [
            heavy("r1", "2026-01-02T00:01:00Z"),
            heavy("r2", "2026-01-02T00:02:00Z"),
            heavy("r3", "2026-01-02T00:03:00Z"),
            run({ id: "r4" }),
          ],
        },
      },
      mergeable: { pr: openPr({ mergeable: "CONFLICTING" }) },
      // free は head の条件を判定しないが、先端を読めなければ固定できないので、承認があっても止める
      head: { pr: openPr({ head: undefined }) },
      base: { base: { kind: "read", sha: BASE, contained: false } },
      verify: {},
    };
    const conflictLocal: Partial<GateFacts> = {
      localMerge: { kind: "read", base: BASE, clean: false },
    };
    const scopes: Array<{
      name: string;
      level: GateLevel;
      form: Partial<GateFacts>;
      overridden: GateConditionId[];
      blocking: GateConditionId[];
      /** 段が判定しないので、満たさなくても越えた条件に入らずに進む */
      ignored: GateConditionId[];
    }> = [
      {
        name: "PR を使う形の low",
        level: "low",
        form: {},
        overridden: ["acceptance", "verify"],
        blocking: ["pr", "mergeable", "head", "base"],
        ignored: ["review", "fix_rounds"],
      },
      {
        name: "PR を使う形の free",
        level: "free",
        form: {},
        overridden: [],
        blocking: ["pr", "mergeable", "head"],
        ignored: [...OVERRIDABLE, "base"],
      },
      {
        name: "PR を使わない形の high",
        level: "high",
        form: local,
        overridden: OVERRIDABLE,
        blocking: ["mergeable", "base"],
        ignored: [],
      },
      {
        name: "PR を使わない形の low",
        level: "low",
        form: local,
        overridden: ["acceptance", "verify"],
        blocking: ["mergeable", "base"],
        ignored: ["review", "fix_rounds"],
      },
    ];

    for (const { name, level, form, overridden, blocking, ignored } of scopes) {
      const opts = { local: form === local };
      const passage = (id: GateConditionId) => {
        const unmet = opts.local && id === "mergeable" ? conflictLocal : broken[id];
        const view = judge(
          { level, ...form, ...unmet },
          { waived: approved, check: id === "verify" ? FAILED : PASSED },
        );
        return gatePassage(view, approved, opts);
      };
      it(`${name} は、${overridden.join("・") || "どの条件も"} ${overridden.length > 0 ? "だけを越えて進み" : "越えず"}、${blocking.join("・")} で止まる`, () => {
        for (const id of overridden)
          expect(passage(id), id).toMatchObject({ proceed: true, sha: TIP.sha, overridden: [id] });
        for (const id of blocking)
          expect(passage(id), id).toMatchObject({ proceed: false, blocking: [id] });
        for (const id of ignored)
          expect(passage(id), id).toMatchObject({ proceed: true, sha: TIP.sha, overridden: [] });
      });
    }
  });

  it("越えられる条件と越えられない条件がどちらも満たされなければ、越えられない条件だけを blocking に出す", () => {
    const stop = stopped(
      judge({ ...unreviewed, pr: openPr({ mergeable: "CONFLICTING" }) }, { waived: approved }),
      approved,
    );
    expect(stop.blocking).toEqual(["mergeable"]);
    expect(stop.failed.map((l) => l.split(":")[0])).toEqual([
      "acceptance",
      "review",
      "mergeable",
      "verify",
    ]);
  });

  it("free の merge で gh が PR の先端を返さなければ、理由を head: で足して止める。ready は先端に固定しないので進む（t750）", () => {
    const noHead: Partial<GateFacts> = { level: "free", pr: openPr({ head: undefined }) };
    const view = judge(noHead);
    expect(view).toMatchObject({ passed: true, sha: null });
    const stop = stopped(view, none);
    expect(stop.failed).toEqual([
      "head: cannot read the PR head commit from gh, so the merge cannot be pinned to the judged commit",
    ]);
    expect(stop.blocking).toEqual(["head"]);
    expect(gatePassage(judge({ ...noHead, scene: "ready" }), none)).toEqual({
      proceed: true,
      pr: 7,
      sha: null,
      overridden: [],
    });
  });

  it("low は見直しがなくても ready に進み、merge は受け入れ条件に印がなければ止まり、印が付けば進む（t663）", () => {
    const low: Partial<GateFacts> = { level: "low", review: { tip: null, runs: [] } };
    const unmarked = { ...low, acceptance: [{ index: 1, checked: false }] };
    expect(gatePassage(judge({ ...unmarked, scene: "ready" }), none).proceed).toBe(true);
    expect(stopped(judge(unmarked), none).failed).toEqual([
      "acceptance: Acceptance criteria 1 are not marked",
      "verify: The other conditions are not met, so the verification of the merge scene was not run",
    ]);
    expect(gatePassage(judge(low), none).proceed).toBe(true);
  });

  it("free は見直しがなく受け入れ条件に印がなくても、ready にも merge にも進む（t663）", () => {
    const free: Partial<GateFacts> = { ...unreviewed, level: "free", latest: null, base: null };
    for (const stage of STAGES)
      expect(gatePassage(judge({ ...free, scene: stage }), none)).toMatchObject({
        proceed: true,
        overridden: [],
      });
  });

  it("PR を読めなければ、どの段の ready・merge も止まる", () => {
    for (const level of LEVELS)
      for (const stage of STAGES) {
        const view = judge({
          level,
          scene: stage,
          pr: { kind: "unreadable", reason: "gh is not installed" },
          recordedPr: null,
        });
        const stop = stopped(view, waivedBy(stage, true));
        expect(stop.failed[0]).toBe("pr: Cannot check the PR: gh is not installed");
        expect(stop.blocking).toContain("pr");
      }
  });
});
