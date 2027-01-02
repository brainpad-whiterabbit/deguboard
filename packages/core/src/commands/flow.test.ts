import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  headOf,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { git } from "../../test/helpers/git-fixture.js";
import { withWrite } from "../git/write.js";
import { composeGuide } from "../guide/guide.js";
import { findGuideSection, guideSections } from "../guide/sections.js";
import { configSchema } from "../model/config.js";
import { countedCheckpoints, enterCheckpointName, type Checkpoint } from "../model/iteration.js";
import { FLOW_ENTER_STAGES, FLOW_TARGET_KINDS, type Decision } from "../model/workflow.js";
import { TEST_WORKFLOW } from "../../test/helpers/workflow.js";
import { DEFAULT_WORKFLOW, type CustomStage } from "../workflow/resolve.js";
import { runCommand, type CommandContext } from "./define.js";
import { checkpoint, type CheckpointResult } from "./checkpoint.js";
import {
  CHECKPOINT_OF,
  ENTER_GUIDE,
  FLOW_GUIDE,
  approvalOf,
  assignTargetKinds,
  enterApprovalOf,
  flowNext,
  flowStageOf,
  needsEnter,
  type FlowApproval,
  type FlowDecisions,
  type FlowFacts,
  type FlowNext,
  type FlowStageName,
} from "./flow.js";
import { assignCandidatesOf, enteredStages, flowLocalPath, passedStages } from "./flow-records.js";
import { history } from "./history.js";
import {
  iterationAdd,
  iterationClose,
  iterationCreate,
  iterationRemove,
  iterationReopen,
} from "./iteration.js";
import { planApprove, planClose, planCreate } from "./plan.js";
import { findCommand } from "./registry.js";
import { ticketCheck, ticketCreate, ticketMove, ticketUpdate } from "./ticket.js";
import { workflowSet } from "./workflow.js";

afterEach(runCleanups);

/** 流れの事実。既定は s1 の t1（in_progress）だけで、点検の関所は通っていて、候補も Plan もない */
const facts = (over: Partial<FlowFacts> = {}): FlowFacts => ({
  iteration: "s1",
  iterationClosed: false,
  targets: [{ id: "t1", status: "in_progress" }],
  releaseScope: [{ id: "t1", status: "in_progress" }],
  candidates: [],
  asked: [],
  inspected: true,
  audited: false,
  releasePassed: false,
  passedStages: [],
  entered: [],
  pendingPlans: [],
  approvedPlans: [],
  unplanned: [],
  noAssign: false,
  ...over,
});
const finished = (): Partial<FlowFacts> => ({
  targets: [
    { id: "t1", status: "done" },
    { id: "t2", status: "abandoned" },
  ],
  releaseScope: [
    { id: "t1", status: "done" },
    { id: "t2", status: "abandoned" },
  ],
});

describe("割り当ての候補（assignCandidatesOf）と、割り当てを通る対象の種類（assignTargetKinds）", () => {
  const tickets = [
    { id: "t3", status: "in_progress" },
    { id: "t1", status: "todo" },
    { id: "t2", status: "todo", iteration: "s1" },
    { id: "t4", status: "done" },
    { id: "t5", status: "abandoned" },
  ] as const;

  it.each(["tickets", "plan"] as const)(
    "%s の指定：Iteration に入っていない、終わっていないチケット（着手済みも）を ID の順に返す",
    (kind) => {
      expect(assignCandidatesOf({ kind, tickets }, false)).toEqual(["t1", "t3"]);
    },
  );

  it("Iteration の指定と、閉じた Iteration に決まった対象では、候補はない", () => {
    expect(assignCandidatesOf({ kind: "iteration", tickets }, false)).toEqual([]);
    expect(assignCandidatesOf({ kind: "tickets", tickets }, true)).toEqual([]);
    expect(assignCandidatesOf({ kind: "plan", tickets }, true)).toEqual([]);
  });

  it("割り当てを通るのは、チケットか Plan から始めた流れだけ（Iteration から始めた流れは割り当てを返さない）", () => {
    expect(assignTargetKinds()).toEqual(["tickets", "plan"]);
    // 求めた種類は、Iteration に入っていない todo が候補になる種類と同じ（候補の決め方を変えれば、ここも変わる）
    const loose = { id: "t1", status: "todo" } as const;
    expect(assignTargetKinds()).toEqual(
      FLOW_TARGET_KINDS.filter(
        (kind) => assignCandidatesOf({ kind, tickets: [loose] }, false).length > 0,
      ),
    );
  });
});

describe("flowStageOf（流れの 8 つの規則）", () => {
  it("規則 1 割り当て：割り当ての関所の記録が見ていない候補があり、見直し済みでなく、--no-assign がない", () => {
    const f = facts({ candidates: ["t2"], inspected: false });
    expect(flowStageOf(f)).toMatchObject({ name: "assign", rule: 1, tickets: ["t2"] });
    // どれか 1 つが欠ければ割り当てでなく点検
    expect(flowStageOf({ ...f, asked: ["t2"] }).name).toBe("inspect");
    expect(flowStageOf({ ...f, noAssign: true }).name).toBe("inspect");
    expect(flowStageOf({ ...f, audited: true }).name).toBe("inspect");
    expect(flowStageOf(facts({ inspected: false })).name).toBe("inspect");
  });

  it("規則 1 割り当て：記録のあとに増えた候補だけを聞き直す（人が入れないと決めた候補は聞き直さない）", () => {
    const f = facts({ candidates: ["t2", "t3"], asked: ["t2"] });
    expect(flowStageOf(f)).toMatchObject({ name: "assign", rule: 1, tickets: ["t3"] });
  });

  it("規則 2 点検：今のチケットの事実で通った点検の記録がなければ、Plan や終わりの状態によらず点検", () => {
    expect(flowStageOf(facts({ ...finished(), inspected: false }))).toMatchObject({
      name: "inspect",
      rule: 2,
    });
  });

  it("規則 3 計画：対象を含む承認待ちの Plan があれば、その Plan の承認を得る（承認済みの Plan より先）", () => {
    const f = facts({
      pendingPlans: [{ id: "p2", tickets: ["t1"] }],
      approvedPlans: [{ id: "p1", unfinished: ["t3"], finished: false }],
    });
    expect(flowStageOf(f)).toMatchObject({
      name: "plan",
      rule: 3,
      plan: "p2",
      tickets: ["t1"],
    });
  });

  it("規則 4 作業：承認済みの Plan に終わっていないチケットがあれば作業。終わったものだけの Plan は飛ばす", () => {
    const f = facts({
      approvedPlans: [
        { id: "p1", unfinished: [], finished: true },
        { id: "p3", unfinished: ["t1"], finished: false },
      ],
      unplanned: ["t4"],
    });
    expect(flowStageOf(f)).toMatchObject({
      name: "work",
      rule: 4,
      plan: "p3",
      tickets: ["t1"],
    });
  });

  it("規則 4 閉じる：承認済みの開いた Plan が終わっていれば（すべて done か abandoned）閉じる。作業の段階より後で、計画より先", () => {
    const f = facts({
      approvedPlans: [{ id: "p1", unfinished: [], finished: true }],
      unplanned: ["t4"],
    });
    expect(flowStageOf(f)).toMatchObject({
      name: "close",
      rule: 4,
      plan: "p1",
      tickets: [],
    });
    // 作業が残る Plan があれば、終わった Plan を閉じるより先に作業
    const both = facts({
      approvedPlans: [
        { id: "p1", unfinished: [], finished: true },
        { id: "p3", unfinished: ["t1"], finished: false },
      ],
    });
    expect(flowStageOf(both).name).toBe("work");
    // 閉じたあとは規則 5 の計画へ進む
    expect(flowStageOf({ ...f, approvedPlans: [] }).name).toBe("plan");
    // work を飛ばすと、閉じる手も返さない（閉じるのは作業の規則の一部）
    expect(flowStageOf(f, ["work"]).name).toBe("plan");
  });

  it("規則 5 計画：開いた Plan に入っていない todo があれば計画（Plan はまだない）", () => {
    expect(flowStageOf(facts({ unplanned: ["t4"] }))).toMatchObject({
      name: "plan",
      rule: 5,
      plan: null,
      tickets: ["t4"],
    });
  });

  it("規則 6 見直し：すべて done か abandoned で、見直し済みでない", () => {
    expect(flowStageOf(facts(finished()))).toMatchObject({ name: "audit", rule: 6 });
  });

  it("規則 7 リリース：すべて done か abandoned で、見直し済み（今 done のチケットをすべて見た見直しの記録がある）。リリースの関所を通った後も、閉じるまでリリースを返す", () => {
    const audited = facts({ ...finished(), audited: true });
    const before = flowStageOf(audited);
    expect(before).toMatchObject({ name: "release", rule: 7 });
    expect(before.reason).toContain("the release checkpoint is not passed yet");
    const after = flowStageOf({ ...audited, releasePassed: true });
    expect(after).toMatchObject({ name: "release", rule: 7 });
    expect(after.reason).toContain("the release checkpoint is passed");
  });

  it("規則 8 止まる：どれにも当たらない（PR のない in_progress だけなど）", () => {
    expect(flowStageOf(facts())).toMatchObject({ name: "stop", rule: 8, tickets: ["t1"] });
    // チケットのない Iteration は見直さない
    expect(flowStageOf(facts({ targets: [], releaseScope: [] })).name).toBe("stop");
  });

  it("Iteration が 1 つに決まらない流れ：割り当て（Iteration を決める）だけを返し、決まらなければ点検にも進まずに止まる", () => {
    const loose = facts({
      iteration: null,
      releaseScope: [],
      candidates: ["t1"],
      inspected: false,
    });
    const assign = flowStageOf(loose);
    expect(assign).toMatchObject({ name: "assign", rule: 1, tickets: ["t1"] });
    expect(assign.reason).toContain("the flow needs one Iteration");
    // 入れないと決めた（割り当ての記録が見た）・--no-assign・割り当てを飛ばす：記録を書く Iteration がないので止まる
    for (const stage of [
      flowStageOf({ ...loose, asked: ["t1"] }),
      flowStageOf({ ...loose, noAssign: true }),
      flowStageOf(loose, ["assign"]),
    ]) {
      expect(stage).toMatchObject({ name: "stop", rule: 8, tickets: ["t1"] });
      expect(stage.reason).toContain("No single Iteration is determined");
    }
    // 対象がすべて終わっていれば、見直しもリリースもないと伝える
    const done = flowStageOf(facts({ ...finished(), iteration: null, releaseScope: [] }));
    expect(done).toMatchObject({ name: "stop", rule: 8 });
    expect(done.reason).toContain("no single Iteration is determined");
  });

  it("閉じた Iteration：見直しもリリースもせず、流れを終えたとして止まる（点検はする）", () => {
    const closed = facts({ ...finished(), iterationClosed: true, audited: true });
    const stage = flowStageOf(closed);
    expect(stage).toMatchObject({ name: "stop", rule: 8 });
    expect(stage.reason).toBe("s1 is closed, and the flow is finished");
    expect(flowStageOf({ ...closed, audited: false }).name).toBe("stop");
    expect(flowStageOf({ ...closed, inspected: false }).name).toBe("inspect");
  });

  it("チケットの指定：対象が終わっても、Iteration のほかのチケットが残れば見直さない", () => {
    const f = facts({
      targets: [{ id: "t1", status: "done" }],
      releaseScope: [
        { id: "t1", status: "done" },
        { id: "t5", status: "in_progress" },
      ],
    });
    expect(flowStageOf(f).name).toBe("stop");
  });
});

describe("flow next のヘルプの文（summary）", () => {
  it("規則 7 の説明が release-<S> のチケットを数えないことを書き、文の区切りに空白が抜けない", () => {
    const rule7 = /7 release:[^/]*/.exec(flowNext.summary)?.[0] ?? "";
    expect(rule7).toContain("audited");
    expect(rule7).toContain("release-<S>");
    // 見直し済みの判定は、見直しの関所の記録と、見直しが見ない audit-<S>・release-<S> のチケットで説明する
    expect(flowNext.summary).toContain(
      "tickets labeled audit-<S> or release-<S> are not looked at",
    );
    // 文をつないだときに空白が抜けると「run.For」のように次の文に続く（t945）
    expect(flowNext.summary).not.toMatch(/[a-z)]\.[A-Z]/);
    expect(checkpoint.summary).not.toMatch(/[a-z)]\.[A-Z]/);
  });

  it("--resume を受けない（関所の記録が段階を決めるので、写して渡す値はない）", () => {
    expect(flowNext.input.safeParse({ targets: ["s1"] }).success).toBe(true);
    expect(Object.keys(flowNext.input.shape)).not.toContain("resume");
    expect(flowNext.summary).not.toContain("resume");
  });
});

describe("flowStageOf の flow.skip（飛ばした段階は返さない）", () => {
  it("割り当て・点検・計画・作業を飛ばすと、その規則を読まずに次の規則に進む", () => {
    const f = facts({ candidates: ["t2"], unplanned: ["t1"], inspected: false });
    expect(flowStageOf(f, ["assign"]).name).toBe("inspect");
    expect(flowStageOf(f, ["assign", "inspect"]).name).toBe("plan");
    expect(flowStageOf({ ...f, inspected: true, asked: ["t2"] }, ["plan"]).name).toBe("stop");
    const pending = facts({ pendingPlans: [{ id: "p1", tickets: ["t1"] }] });
    expect(flowStageOf(pending).name).toBe("plan");
    expect(flowStageOf(pending, ["plan"]).name).toBe("stop");
    const working = facts({ approvedPlans: [{ id: "p1", unfinished: ["t1"], finished: false }] });
    expect(flowStageOf(working).name).toBe("work");
    expect(flowStageOf(working, ["work"]).name).toBe("stop");
  });

  it("見直しを飛ばすと、すべて終わったときは見直しを返さずリリースを返す。リリースも飛ばすと止まる", () => {
    const done = facts(finished());
    expect(flowStageOf(done, ["audit"])).toMatchObject({
      name: "release",
      rule: 7,
    });
    expect(flowStageOf(done, ["audit", "release"])).toMatchObject({
      name: "stop",
      rule: 8,
      tickets: [],
    });
    // 飛ばさなければ、見直しの記録がないので見直し
    expect(flowStageOf(done).name).toBe("audit");
  });

  it("リリースを飛ばすと、見直しまでで止まる。見直しを終えた後にリリースを繰り返さない", () => {
    const done = facts(finished());
    expect(flowStageOf(done, ["release"]).name).toBe("audit");
    expect(flowStageOf({ ...done, audited: true }, ["release"]).name).toBe("stop");
  });

  it("飛ばさなければ今までどおり（既定の skip は空）", () => {
    const f = facts({ candidates: ["t2"] });
    expect(flowStageOf(f, [])).toEqual(flowStageOf(f));
  });
});

describe("flowStageOf の独自の段階（after の位置で返す）", () => {
  const stage = (id: string, after: CustomStage["after"]) => ({ id, after });
  /** 関所を通った段階を足した事実 */
  const passing = (f: FlowFacts, ...names: string[]): FlowFacts => ({
    ...f,
    passedStages: [...f.passedStages, ...names],
  });

  it("after の同梱の段階を終えたところで、次の同梱の段階の前に返す（assign・inspect・plan・work・audit）", () => {
    const custom = [
      stage("on-assign", "assign"),
      stage("on-inspect", "inspect"),
      stage("on-plan", "plan"),
      stage("on-work", "work"),
      stage("on-audit", "audit"),
    ];
    const of = (f: FlowFacts) => flowStageOf(f, [], custom).name;
    // 割り当ての候補が残るうちは割り当て。終えると、点検の前に assign のあとの段階
    const start = facts({ candidates: ["t2"], inspected: false, unplanned: ["t1"] });
    expect(of(start)).toBe("assign");
    const assigned = { ...start, asked: ["t2"] };
    expect(flowStageOf(assigned, [], custom)).toEqual({
      name: "on-assign",
      rule: null,
      after: "assign",
      reason:
        "The stage on-assign of this board comes after assign, and its checkpoint is not passed",
      plan: null,
      tickets: [],
    });
    // 関所を通ると次へ：点検 → inspect のあとの段階 → 計画（Plan に入っていない todo が残るうちは plan のあとの段階を返さない）
    let f = passing(assigned, "on-assign");
    expect(of(f)).toBe("inspect");
    f = { ...f, inspected: true };
    expect(of(f)).toBe("on-inspect");
    f = passing(f, "on-inspect");
    expect(of(f)).toBe("plan");
    f = { ...f, unplanned: [], pendingPlans: [{ id: "p1", tickets: ["t1"] }] };
    expect(of(f)).toBe("plan");
    // 承認されると、作業の前に plan のあとの段階
    f = {
      ...f,
      pendingPlans: [],
      approvedPlans: [{ id: "p1", unfinished: ["t1"], finished: false }],
    };
    expect(of(f)).toBe("on-plan");
    f = passing(f, "on-plan");
    expect(of(f)).toBe("work");
    // 作業が残るうちは work のあとの段階を返さない。すべて終えると、見直しの前に返す
    f = { ...f, ...finished(), approvedPlans: [] };
    expect(of(f)).toBe("on-work");
    f = passing(f, "on-work");
    expect(of(f)).toBe("audit");
    // 見直しを終えると、リリースの前に audit のあとの段階
    f = { ...f, audited: true };
    expect(of(f)).toBe("on-audit");
    expect(of(passing(f, "on-audit"))).toBe("release");
    // 独自の段階がなければ、同じ事実で今までどおり
    expect(flowStageOf(f).name).toBe("release");
  });

  it("同じ after の段階は書いた順に 1 つずつ返し、skip に書いた段階は返さない", () => {
    // 名前の順（a が先）でなく、書いた順（z-first が先）
    const custom = [stage("z-first", "work"), stage("b", "audit"), stage("a", "work")];
    const done = facts(finished());
    expect(flowStageOf(done, [], custom).name).toBe("z-first");
    expect(flowStageOf(passing(done, "z-first"), [], custom).name).toBe("a");
    expect(flowStageOf(passing(done, "z-first", "a"), [], custom).name).toBe("audit");
    expect(flowStageOf(done, ["z-first"], custom).name).toBe("a");
    // after の同梱の段階を飛ばしても、その位置で返す
    const worked = passing(done, "z-first", "a");
    expect(flowStageOf(worked, ["audit"], custom).name).toBe("b");
    expect(flowStageOf(passing(worked, "b"), ["audit"], custom).name).toBe("release");
  });

  it("release と retro のあとの段階は Iteration を閉じた後に返す。retro のあとは、振り返りの関所を通ってから", () => {
    const custom = [stage("announce", "release"), stage("follow-up", "retro")];
    const open = facts({ ...finished(), audited: true });
    // 閉じるまではリリースを返し続ける
    expect(flowStageOf(open, [], custom).name).toBe("release");
    const closed = { ...open, iterationClosed: true };
    expect(flowStageOf(closed, [], custom)).toMatchObject({ name: "announce", after: "release" });
    // 振り返りは流れの外なので、関所の記録がなければ止まる（振り返りを待つ）
    const announced = passing(closed, "announce");
    expect(flowStageOf(announced, [], custom).name).toBe("stop");
    expect(flowStageOf(passing(announced, "retro"), [], custom).name).toBe("follow-up");
    expect(flowStageOf(passing(announced, "retro", "follow-up"), [], custom).name).toBe("stop");
    // retro を飛ばす流れでは、振り返りを待たない
    expect(flowStageOf(announced, ["retro"], custom).name).toBe("follow-up");
    // release を飛ばす流れでは、すべて終えて見直しも終えたところで返す
    expect(flowStageOf(open, ["release"], custom).name).toBe("announce");
  });

  it("閉じた Iteration では、流れの途中（release より前）の段階を返さない", () => {
    const custom = [stage("on-assign", "assign"), stage("on-work", "work")];
    const closed = facts({ ...finished(), audited: true, iterationClosed: true });
    expect(flowStageOf(closed, [], custom)).toMatchObject({ name: "stop", rule: 8 });
  });
});

/** 土台の Workflow の値（flow と、マージを判定する review → done の境目の decide。既定を変えても落ちないようにテストが書いた値） */
const DEFAULT_DECISIONS: FlowDecisions = {
  flow: TEST_WORKFLOW.flow.stages,
  merge: TEST_WORKFLOW.boundaries.find((b) => b.to === "done")!.decide,
};
const STAGES = ["assign", "inspect", "plan", "work", "audit", "release"] as const;

describe("approvalOf（承認の要否は Workflow の値から決まる）", () => {
  it("--auto がなければ、値が always_ask か ask_unless_auto の段階はどれも承認を求め、止まるときは求めない", () => {
    for (const stage of STAGES)
      expect(approvalOf(stage, { auto: false, ...DEFAULT_DECISIONS }), stage).toMatchObject({
        required: true,
        auto: null,
        auto_ok: false,
      });
    expect(approvalOf("stop", { auto: false, ...DEFAULT_DECISIONS })).toEqual({
      required: false,
      what: null,
      auto: null,
      auto_ok: false,
      value: null,
      agent: "allow",
    });
  });

  it("--auto は ask_unless_auto の点検の直す行・Plan・マージを聞かずに進め、always_ask の割り当て・見直し・リリースは聞く", () => {
    const auto = (stage: Parameters<typeof approvalOf>[0]) =>
      approvalOf(stage, { auto: true, ...DEFAULT_DECISIONS });
    expect(auto("assign")).toMatchObject({
      required: true,
      auto: null,
      auto_ok: false,
      value: "flow.assign: always_ask",
      agent: "approval",
    });
    expect(auto("plan")).toMatchObject({
      required: false,
      auto: "Approving the Plan (plan approve --auto)",
      auto_ok: true,
      value: "flow.plan: ask_unless_auto",
    });
    expect(auto("work")).toMatchObject({
      required: false,
      auto_ok: true,
      value: "boundaries review → done: ask_unless_auto",
    });
    // 点検の値が決めるのは直す行だけ。削除・abandoned・閉じるはいつも聞く場所に残る
    expect(auto("inspect")).toMatchObject({
      required: true,
      what: "Deletions, abandoned, and closing",
      auto: "Fix rows that have exactly one way to fix",
      auto_ok: true,
    });
    expect(auto("audit")).toMatchObject({
      required: true,
      what: "Findings table",
      auto_ok: false,
      value: "flow.audit: always_ask",
      agent: "approval",
    });
    expect(auto("release")).toMatchObject({
      required: true,
      what: "Merging the release PR, publishing, and closing",
      auto: null,
      auto_ok: false,
      value: "flow.release: always_ask",
      agent: "approval",
    });
  });

  it("flow.release が human_only なら、関所と閉じる操作は人だけの文になり、マージと公開は人に聞く", () => {
    const release = approvalOf("release", {
      auto: true,
      ...DEFAULT_DECISIONS,
      flow: { ...DEFAULT_DECISIONS.flow, release: "human_only" },
    });
    expect(release).toMatchObject({
      required: true,
      auto: null,
      auto_ok: false,
      value: "flow.release: human_only",
      agent: "reject",
    });
    // 人だけになるのは dg が拒否するリリースの関所と Iteration を閉じる操作。リリースの PR のマージと公開は、人に聞いた後にエージェントが行う
    expect(release.what).toBe(
      "Passing the release checkpoint and closing the Iteration (only a person does them: an agent's calls of dg checkpoint release and dg iteration close are rejected, so ask a person to run them), and merging the release PR and publishing (ask a person before each one; when approved, the agent runs them)",
    );
  });

  it("flow.release が always_ask（既定）なら、リリースの段階は人だけの文にならず、マージ・公開・閉じるを人に聞く", () => {
    for (const auto of [false, true])
      expect(
        approvalOf("release", {
          auto,
          ...DEFAULT_DECISIONS,
          flow: { ...DEFAULT_DECISIONS.flow, release: "always_ask" },
        }),
      ).toEqual({
        required: true,
        what: "Merging the release PR, publishing, and closing",
        auto: null,
        auto_ok: false,
        value: "flow.release: always_ask",
        agent: "approval",
      });
  });

  it("値を変えると承認の要否が変わる：always_ask は --auto でも聞き、anyone は --auto がなくても聞かず、human_only は人に頼む", () => {
    const withValue = (
      stage: (typeof STAGES)[number],
      value: Decision,
      auto: boolean,
    ): FlowApproval =>
      approvalOf(stage, {
        auto,
        flow: { ...DEFAULT_DECISIONS.flow, [stage]: value },
        merge: stage === "work" ? value : DEFAULT_DECISIONS.merge,
      });
    for (const stage of ["assign", "plan", "work", "audit", "release"] as const) {
      expect(withValue(stage, "always_ask", true), stage).toMatchObject({
        required: true,
        auto_ok: false,
        agent: "approval",
      });
      // anyone は聞かずに進めるが、--auto が選んだのではないので auto_ok は false
      for (const auto of [false, true])
        expect(withValue(stage, "anyone", auto), stage).toMatchObject({
          required: false,
          auto: null,
          auto_ok: false,
          agent: "allow",
        });
      expect(withValue(stage, "ask_unless_auto", false), stage).toMatchObject({
        required: true,
        auto_ok: false,
        agent: "approval",
      });
      expect(withValue(stage, "ask_unless_auto", true), stage).toMatchObject({
        required: false,
        auto_ok: true,
      });
      expect(withValue(stage, "human_only", true), stage).toMatchObject({
        required: true,
        auto_ok: false,
        agent: "reject",
      });
    }
    // 点検は、直す行を聞かずに進める値でも、削除・abandoned・閉じるを聞く
    expect(withValue("inspect", "anyone", false)).toMatchObject({
      required: true,
      what: "Deletions, abandoned, and closing",
      auto_ok: false,
    });
    expect(withValue("inspect", "always_ask", true)).toMatchObject({
      required: true,
      what: "Rows to fix, and deletions, abandoned, and closing",
      auto_ok: false,
    });
  });
});

describe("needsEnter・enterApprovalOf（入る関所を返すかと、その承認の要否）", () => {
  const stage = (name: string, after: string | null = null) => ({ name, after });
  /** enter の値を書いた流れの定義。独自の段階 verify は audit のあと */
  const flowOf = (
    enter: Partial<Record<"assign" | "inspect" | "audit" | "release", Decision>>,
    verify: Decision = "anyone",
  ) => ({
    enter: { ...TEST_WORKFLOW.flow.enter, ...enter },
    custom: [
      { id: "verify", enter: verify, decide: "anyone", after: "audit", guide: "docs/v.md" },
    ] satisfies CustomStage[],
  });
  const none = { entered: [], releasePassed: false, passedStages: [] };
  const VALUES = ["always_ask", "ask_unless_auto", "human_only", "agent_only", "anyone"] as const;

  it("関所を持つ段階（CHECKPOINT_OF）は、どれも enter を持つ段階（FLOW_ENTER_STAGES）に入っている", () => {
    const entered: readonly string[] = FLOW_ENTER_STAGES;
    for (const [name, checkpointName] of Object.entries(CHECKPOINT_OF)) {
      expect(entered, name).toContain(name);
      expect(entered, name).toContain(checkpointName);
    }
  });

  it("enter を持つ段階は、どの値でも（anyone でも）、数える入る関所の記録があるまで入る関所を返す", () => {
    for (const name of ["assign", "inspect", "audit", "release"] as const) {
      for (const value of VALUES) {
        const flow = flowOf({ [name]: value });
        expect(needsEnter(stage(name), none, flow), `${name} ${value}`).toBe(true);
        // その段階の記録があれば返さない。ほかの段階の記録では返したまま
        expect(needsEnter(stage(name), { ...none, entered: [name] }, flow)).toBe(false);
        expect(needsEnter(stage(name), { ...none, entered: ["verify"] }, flow)).toBe(true);
      }
    }
  });

  it("enter を持たない段階（plan・work・close・stop）は、どの値でも入る関所を返さない", () => {
    const strict = flowOf(
      { assign: "human_only", inspect: "human_only", audit: "human_only", release: "human_only" },
      "human_only",
    );
    for (const name of ["plan", "work", "close", "stop"])
      expect(needsEnter(stage(name), none, strict), name).toBe(false);
  });

  it("独自の段階は、その段階の enter で決まる（同じ名前の同梱の段階の値は読まない）", () => {
    const verify = stage("verify", "audit");
    for (const value of VALUES) {
      expect(needsEnter(verify, none, flowOf({}, value)), value).toBe(true);
      expect(needsEnter(verify, { ...none, entered: ["verify"] }, flowOf({}, value))).toBe(false);
    }
    // 終わりの関所の記録で入ったことにするかは、独自の段階の値で分かれる（同梱の audit の値では変わらない）
    const passed = { ...none, passedStages: ["verify"] };
    expect(needsEnter(verify, passed, flowOf({ audit: "always_ask" }, "anyone"))).toBe(false);
    expect(needsEnter(verify, passed, flowOf({ audit: "anyone" }, "always_ask"))).toBe(true);
  });

  it("リリースの関所を通った後は、どの値でも、入る関所の記録がなくても返さない（入る関所のない版で通したリリースの途中）", () => {
    const passed = { entered: [], releasePassed: true, passedStages: ["release"] };
    for (const value of VALUES) {
      const flow = flowOf({ release: value, audit: value });
      expect(needsEnter(stage("release"), passed, flow), value).toBe(false);
      // ほかの段階は、リリースの関所の記録では入ったことにならない
      expect(needsEnter(stage("audit"), passed, flow), value).toBe(true);
    }
  });

  it("終わりの関所の記録だけがある段階は、anyone なら入ったものとし、ほかの値なら入る関所を返す（人に聞かずに入ったことにしない）", () => {
    for (const name of ["assign", "inspect", "audit"] as const) {
      const passed = { ...none, passedStages: [name] };
      for (const value of VALUES)
        expect(needsEnter(stage(name), passed, flowOf({ [name]: value })), `${name} ${value}`).toBe(
          value !== "anyone",
        );
    }
  });

  it("既定は、見直しとリリースに入る前に聞き（--auto の流れでは聞かずに入る）、割り当てと点検には聞かずに入る", () => {
    const d = DEFAULT_WORKFLOW.flow;
    for (const name of ["assign", "inspect"] as const)
      expect(enterApprovalOf(name, d.enter[name], false)).toMatchObject({
        required: false,
        auto_ok: false,
        agent: "allow",
      });
    for (const name of ["audit", "release"] as const) {
      expect(enterApprovalOf(name, d.enter[name], false)).toMatchObject({
        required: true,
        agent: "approval",
      });
      expect(enterApprovalOf(name, d.enter[name], true)).toMatchObject({
        required: false,
        auto_ok: true,
        agent: "allow",
      });
    }
  });

  it("承認の要否は enter の値をエージェントに当てて決まる：聞くのは段階に入るかだけ", () => {
    const what = "Entering the audit stage";
    expect(enterApprovalOf("audit", "always_ask", true)).toEqual({
      required: true,
      what,
      auto: null,
      auto_ok: false,
      value: "flow.audit.enter: always_ask",
      agent: "approval",
    });
    expect(enterApprovalOf("audit", "ask_unless_auto", false)).toMatchObject({
      required: true,
      what,
      agent: "approval",
    });
    expect(enterApprovalOf("audit", "ask_unless_auto", true)).toEqual({
      required: false,
      what: null,
      auto: what,
      auto_ok: true,
      value: "flow.audit.enter: ask_unless_auto",
      agent: "allow",
    });
    expect(enterApprovalOf("audit", "human_only", true)).toMatchObject({
      required: true,
      agent: "reject",
      auto_ok: false,
    });
    expect(enterApprovalOf("audit", "agent_only", false)).toMatchObject({
      required: false,
      agent: "allow",
      auto_ok: false,
    });
  });
});

describe("入る関所の記録の数え方（flow-records）", () => {
  const record = (name: string): Checkpoint => ({
    name,
    at: "2026-01-01T00:00:00Z",
    by: "eiki",
  });
  const records = ["inspect", "audit.enter", "audit", "verify.enter", "audit.enter", "retro"].map(
    record,
  );

  it("入る関所の記録（<段階>.enter）は入った段階に数え、終わりの関所の記録には数えない", () => {
    expect(enteredStages(records)).toEqual(["audit", "verify"]);
    expect(passedStages(records)).toEqual(["audit", "inspect", "retro"]);
    expect(enterCheckpointName("audit")).toBe("audit.enter");
  });

  it("iteration reopen より前の入る関所の記録は数えない（記録は消さない）。再開と同じ秒からは数える", () => {
    // 期待値は、テストが用意した記録の時刻と再開の時刻から求める
    const reopened_at = "2026-01-01T00:10:00Z";
    const before = { ...record("audit.enter"), at: "2026-01-01T00:09:59Z" };
    const same = { ...record("release.enter"), at: reopened_at };
    const checkpoints = [before, same];
    expect(enteredStages(countedCheckpoints({ checkpoints }))).toEqual(["audit", "release"]);
    expect(enteredStages(countedCheckpoints({ checkpoints, reopened_at }))).toEqual(["release"]);
  });

  it("点検の前の名前の記録（check・check.enter）は今の名前にして数え、ほかの名前と記録の中身は変えない（t1671）", () => {
    const basis = { facts: "abc" };
    const checkpoints = [
      { ...record("check"), basis },
      record("check.enter"),
      record("audit"),
      record("checks"),
      record("constructor"),
    ];
    expect(countedCheckpoints({ checkpoints })).toEqual([
      { ...record("inspect"), basis },
      record("inspect.enter"),
      record("audit"),
      record("checks"),
      record("constructor"),
    ]);
    // 渡した記録は書き換えない
    expect(checkpoints[0]!.name).toBe("check");
  });
});

describe("FLOW_GUIDE（段階の節）", () => {
  type Part = { topic: string; sections: readonly string[] };
  // 段階が返す本文の節の組。also があれば、そのトピックの節が後ろに続く
  const partsOf = (ref: (typeof FLOW_GUIDE)[FlowStageName]): Part[] => [
    ref,
    ...(ref.also ? [ref.also] : []),
  ];
  const bodyOf = (topic: string) =>
    readFile(new URL(`../guide/guide-${topic}.md`, import.meta.url), "utf8");

  /** 段階の節と、入る関所の節（どちらも dg flow next が guide に返す） */
  const GUIDES = { ...FLOW_GUIDE, enter: ENTER_GUIDE };

  it("段階ごとに指す guide の節が core の guide-*.md にある", async () => {
    for (const [stage, ref] of Object.entries(GUIDES))
      for (const part of partsOf(ref)) {
        const body = await bodyOf(part.topic);
        for (const section of part.sections)
          expect(findGuideSection(part.topic, body, section).heading, stage).toContain(section);
      }
  });

  // guide.text と同じ本文の 1 トピック分（config は既定値。guide.notes は空なので repoTop は読まない）
  const textOf = async (part: Part) =>
    (await composeGuide(part.topic, configSchema.parse({}), process.cwd(), part.sections)).text;

  /**
   * 本文が引用符で指す、同じトピックの節の名前。"X" の後ろの語（section・below・なし）によらず、節の見出しと同じ名前を拾う。
   * 後ろに `dg guide <topic>` が続くものは、そのトピックの節を指す（指す先があるかは lint:docs が検査する）
   */
  const sameTopicRefs = (text: string, topic: string, names: readonly string[]): string[] =>
    names.filter((name) =>
      text
        .split(`"${name}"`)
        .slice(1)
        .some((after) => {
          const other = /^(?: \([^)]*\))?(?: section)?(?: (?:of|in) `?dg guide ([a-z]+))?/.exec(
            after,
          )?.[1];
          return other === undefined || other === topic;
        }),
    );

  /** 返す本文が指すが、本文に入れない節と、その理由。読み方は guide-all の「Running the flow」の手順 2 が案内する */
  const LEFT_OUT: Record<string, Record<string, string>> = {
    work: {
      "Advancing a promote ticket":
        "長く、統合チケットのあるボードでしか要らない。要るときに dg guide work --section で読む",
      "Work that needs no PR":
        "リポジトリのファイルを変えないチケットでしか要らない。要るときに dg guide work --section で読む",
      "Choosing the next step": "流れの中では、次の段階を dg flow next が返す",
    },
    enter: {
      "Running the flow": "流れを進めるエージェントは、guide-all の全体を読んでから始めている",
    },
  };

  it("引用符で指す節は、後ろの語によらず拾い、ほかのトピックの節は拾わない", () => {
    const names = ["Flow", "Gate level", "Status"];
    const refs = (text: string) => sameTopicRefs(text, "work", names);
    expect(refs('follow "Gate level" below')).toEqual(["Gate level"]);
    expect(refs('follow "Gate level" first')).toEqual(["Gate level"]);
    expect(refs('the "Flow" section above')).toEqual(["Flow"]);
    expect(refs('the "Flow" section of `dg guide work`')).toEqual(["Flow"]);
    expect(refs('the "Flow" section of `dg guide plan`')).toEqual([]);
    expect(refs('"Flow" of `dg guide plan`, then "Flow" below')).toEqual(["Flow"]);
    expect(refs('"No such section" below, and Status')).toEqual([]);
  });

  it("返す本文が指す同じトピックの節は、返す本文の中にあるか、理由つきの例外にある", async () => {
    for (const [stage, ref] of Object.entries(GUIDES)) {
      const missing = new Set<string>();
      for (const part of partsOf(ref)) {
        const body = await bodyOf(part.topic);
        const all = guideSections(body);
        // 返す本文を節に分け直すと、指した節がその順に並ぶ
        const returned = guideSections(`# ${part.topic}\n\n${await textOf(part)}`);
        const wanted = part.sections.map((s) => findGuideSection(part.topic, body, s).name);
        expect(
          returned.map((s) => s.name),
          stage,
        ).toEqual(wanted);
        const text = returned.map((s) => s.text).join("\n\n");
        for (const s of all)
          if (
            !wanted.includes(s.name) &&
            sameTopicRefs(text, part.topic, [s.heading, s.name]).length > 0
          )
            missing.add(s.name);
      }
      // 指さなくなった例外も落とす（LEFT_OUT に古い理由を残さない）
      expect([...missing].sort(), stage).toEqual(Object.keys(LEFT_OUT[stage] ?? {}).sort());
    }
  });

  it("見直しの段階の本文に、起票するチケットのラベル audit-<S> の付け方が入る", async () => {
    expect(await textOf(FLOW_GUIDE.audit)).toContain(
      "Attach the label `audit-<S>` (for example `audit-s3`)",
    );
  });

  it("入る関所の本文に、人が断ったら段階を飛ばさずに止まることが入る", async () => {
    const text = await textOf(ENTER_GUIDE);
    expect(text.startsWith("## Entering a stage")).toBe(true);
    expect(text).toContain("When the human declines, or does not answer, stop");
    expect(text).toContain("The stage is not skipped");
  });

  it("dgall の Skill の説明（guide-all の先頭）は、段階の間で止まらないと言わず、入る関所で止まることを言う", async () => {
    const description = /^description: (.*)$/m.exec(await bodyOf("all"))![1]!;
    expect(description).not.toContain("does not stop between stages");
    expect(description).toContain("stops only at a stage's entry checkpoint");
  });
});

/** init 済みの文脈。流れの判定は同期を確かめないので、データのリモートのない雛形から写す（SY-6） */
async function ready(): Promise<CommandContext> {
  return reopenInitialized(await initializedLocalFixture());
}

const flow = async (ctx: CommandContext, input: Record<string, unknown>) => {
  const result = await runCommand(flowNext, ctx, { targets: ["s1"], ...input });
  return { ...(result.data as FlowNext), warnings: result.warnings };
};

/** s1 の関所を通す（文脈は人なので、段階の値によらず承認なしで通る） */
const pass = async (ctx: CommandContext, stage: string, input: Record<string, unknown> = {}) =>
  (await runCommand(checkpoint, ctx, { stage, targets: ["s1"], ...input }))
    .data as CheckpointResult;
/** s1 の段階の入る関所を通す（中身の手を確かめるテストが、先に入っておく） */
const enterStage = (ctx: CommandContext, stage: string, input: Record<string, unknown> = {}) =>
  pass(ctx, stage, { enter: true, ...input });

describe("dg flow next", () => {
  it("関所の記録で割り当て・点検・見直しを終えたものとして段階を進め、同じ段階で事実が変わらなければ止まる", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "候補" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });

    // 割り当ての候補はチケットの指定の、Iteration にない対象（t2）。Iteration の指定の流れは下で点検から始まる
    const pair = { targets: ["t1", "t2"] };
    // 中身の手を確かめるので、どの段階にも先に入っておく（入る関所は下の別のテスト）
    for (const stage of ["assign", "inspect", "audit", "release"]) await enterStage(ctx, stage);
    const assign = await flow(ctx, pair);
    expect(assign).toMatchObject({
      target: { iteration: "s1", tickets: ["t1", "t2"] },
      stage: { name: "assign", rule: 1, tickets: ["t2"] },
      guide: {
        topic: "assign",
        sections: ["When proposing an assignment", "Iteration"],
        command: 'dg guide assign --section "When proposing an assignment" --section Iteration',
      },
      commands: ["dg --json --actor agent iteration add s1 <tickets to add…> --approved-by human"],
      approval: { required: true, what: "Rows to add" },
    });
    // guide.text は段階の節の本文を順につないだもの（手順の節の見出しから始まり、config を埋めたもの）
    expect(assign.guide.text.startsWith("## When proposing an assignment")).toBe(true);
    expect(assign.guide.text).toContain("\n\n## Iteration\n");
    // 割り当ての関所を通すと（t2 は入れないと決めた）、割り当てを終えたものとして点検に進む
    expect(assign.checkpoint).toBe(
      "dg --json --actor agent checkpoint assign t1 t2 --approved-by human",
    );
    await pass(ctx, "assign", pair);
    expect((await flow(ctx, pair)).stage).toMatchObject({ name: "inspect", rule: 2 });
    // Iteration の指定は、Iteration にない t2 を候補にせず、割り当てを返さずに点検から始まる
    const inspect = await flow(ctx, {});
    expect(inspect.stage).toMatchObject({ name: "inspect", rule: 2 });
    expect(inspect.commands).toEqual([
      "dg --json --actor agent sync",
      "dg --json --actor agent validate",
      "dg --json --actor agent lint",
    ]);
    expect(inspect.checkpoint).toBe(
      "dg --json --actor agent checkpoint inspect s1 --approved-by human",
    );
    await pass(ctx, "inspect");

    const plan5 = await flow(ctx, {});
    expect(plan5.stage).toMatchObject({ name: "plan", rule: 5, tickets: ["t1"] });
    expect(plan5.commands).toEqual(["dg --json --actor agent plan create t1"]);
    // 計画は関所を持たない（Plan の承認の記録が受け持つ）
    expect(plan5.checkpoint).toBeNull();

    await runCommand(planCreate, ctx, { tickets: ["t1"] });
    const plan3 = await flow(ctx, { auto: true });
    expect(plan3).toMatchObject({
      stage: { name: "plan", rule: 3, plan: "p1" },
      commands: [
        // 承認のために見せる段階は、見るだけなので予約の指定（--reserve）を付けない
        "dg --json --actor agent plan show p1",
        "dg --json --actor agent plan approve p1 --auto",
      ],
      approval: { required: false },
    });
    // 承認が得られず、事実が変わらないまま同じ段階が続けば止まる。止まると返したら覚えた段階を忘れるので、次の呼び出しは段階を求め直す
    const stopped = await flow(ctx, { auto: true });
    expect(stopped).toMatchObject({ stage: { name: "stop", rule: null }, repeated: "plan" });
    expect(stopped.ask_human).toContain("The stage plan repeats");
    // 計画は関所を持たないので、関所の案内は足さない
    expect(stopped.ask_human).not.toContain("checkpoint");
    expect((await flow(ctx, { auto: true })).stage.name).toBe("plan");
    // 引数を変えて始め直した呼び出しは、同じ段階でも続いたとみなさない
    expect((await flow(ctx, {})).repeated).toBeNull();

    await runCommand(planApprove, ctx, { plan: "p1" });
    const work = await flow(ctx, {});
    expect(work).toMatchObject({
      stage: { name: "work", rule: 4, plan: "p1", tickets: ["t1"] },
      commands: [
        "dg --json --actor agent plan show p1 --reserve",
        "dg --json --actor agent next t1 --reserve",
      ],
      approval: {
        required: true,
        what: "Merging each PR (when approved, dg merge <id> --approved-by human)",
      },
      repeated: null,
    });
    expect(work.checkpoint).toBeNull();
    // 作業の段階の guide.text には、並列の手順（dg guide parallel の節）が入り、command で読み直せる
    expect(work.guide.text).toContain("## Advancing in parallel");
    expect(work.guide.text).toContain("\n\n## Merging base in before ready\n");
    expect(work.guide.text).toContain("\n\n## Who implements and fixes\n");
    // 統合チケットの節は入れず、読み方を本文が案内する
    expect(work.guide.text).not.toContain("## Advancing a promote ticket");
    expect(work.guide.text).toContain('`dg guide work --section "Advancing a promote ticket"`');
    expect(work.guide.command).toContain('&& dg guide parallel --section "Advancing in parallel"');
    // dgall の work の段は、work の選択肢で人に尋ねず、手順の終わりで flow next に戻る（guide-all の手順 4 と食い違わない）
    expect(work.guide.text).not.toContain("## Choosing the next step");
    expect(work.guide.text).not.toContain("Stop here");
    expect(work.guide.text).toContain("return to `flow next`");

    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    // 承認済みの Plan のチケットがすべて終わったので、見直しより先に Plan を閉じる（承認は求めない）
    const closing = await flow(ctx, {});
    expect(closing).toMatchObject({
      stage: { name: "close", rule: 4, plan: "p1" },
      commands: ["dg --json --actor agent plan close p1"],
      approval: { required: false },
    });
    await runCommand(planClose, ctx, { plan: "p1" });
    const audit = await flow(ctx, {});
    expect(audit.stage).toMatchObject({ name: "audit", rule: 6 });
    // 見直しの値は always_ask なので、関所は人の承認の後に呼ぶ
    expect(audit.checkpoint).toBe(
      "dg --json --actor agent checkpoint audit s1 --approved-by human",
    );
    await pass(ctx, "audit");
    const release = await flow(ctx, {});
    expect(release).toMatchObject({
      stage: { name: "release", rule: 7 },
      approval: {
        required: true,
        what: "Merging the release PR, publishing, and closing",
        value: "flow.release: always_ask",
      },
      // リリースの値は always_ask なので、関所は人の承認の後に呼ぶ
      checkpoint: "dg --json --actor agent checkpoint release s1 --approved-by human",
    });
    // リリースの関所を通った後も、閉じるまでリリースを返す（関所は返さない）。記録が足されて事実が変わったので、続いても止めない
    await pass(ctx, "release");
    const releasing = await flow(ctx, {});
    expect(releasing).toMatchObject({
      stage: { name: "release", rule: 7 },
      checkpoint: null,
      repeated: null,
    });

    // リリースして閉じた後は、リリースを繰り返さずに止まる
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    const closed = await flow(ctx, {});
    expect(closed).toMatchObject({ stage: { name: "stop", rule: 8 }, repeated: null });
    expect(closed.ask_human).toContain("s1 is closed, and the flow is finished");
  });

  it("関所を呼び忘れると同じ段階を返し続け、止まる判定が止める。関所を通すと進む（点検・見直し）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    for (const stage of ["inspect", "audit"]) await enterStage(ctx, stage);
    // 点検の手順を行っても、関所を呼ばなければ記録が足されない：次の呼び出しは同じ点検で、事実も変わらないので止まる
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    const stopped = await flow(ctx, {});
    expect(stopped).toMatchObject({ stage: { name: "stop", rule: null }, repeated: "inspect" });
    expect(stopped.ask_human).toContain(
      "The inspect checkpoint is not passed (dg checkpoint inspect s1)",
    );
    // 止まった後に呼び直しても、点検を飛ばさない（安全側に倒れる）
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    expect((await flow(ctx, {})).repeated).toBe("inspect");
    // 関所を通すと、次の段階に進む
    await pass(ctx, "inspect");
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "plan", rule: 5 });

    // 見直しも同じ：関所を呼ばなければ見直しを返し続けて止まり、リリースには進まない
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    expect((await flow(ctx, {})).stage.name).toBe("audit");
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "stop" }, repeated: "audit" });
    expect((await flow(ctx, {})).stage.name).toBe("audit");
    await pass(ctx, "audit");
    expect((await flow(ctx, {})).stage.name).toBe("release");
  });

  it("止まる判定は deguboard-local/flow/ に対象ごとに覚え、データには書かない", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    /** データのリポジトリの先端と、コミットしていない変更 */
    const data = async () =>
      (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout +
      (await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout;
    const before = await data();
    const first = await flow(ctx, {});
    const file = flowLocalPath(ctx.repo.localDir, "s1");
    expect(file).toBe(path.join(ctx.repo.localDir, "flow", "s1.json"));
    const remembered = JSON.parse(await readFile(file, "utf8")) as {
      last?: { stage: string; facts: string };
    };
    expect(remembered.last?.stage).toBe(first.stage.name);
    expect(remembered.last?.facts).toMatch(/^[0-9a-f]{16}$/);
    expect(Object.keys(remembered)).toEqual(["last"]);
    // 止まると返したら忘れる
    expect((await flow(ctx, {})).repeated).toBe("inspect");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
    // 別の対象（チケットの指定）は別のファイルに覚えるので、Iteration の指定の続きと混ざらない
    expect((await flow(ctx, { targets: ["t1"] })).repeated).toBeNull();
    expect(
      JSON.parse(await readFile(flowLocalPath(ctx.repo.localDir, "t1"), "utf8")),
    ).toMatchObject({ last: { stage: "inspect" } });
    // データのブランチにはコミットもまとめ待ちの変更も増えない
    expect(await data()).toBe(before);
  });

  it("点検の記録は、チケットの中身や出入りが変わると数えず、Status・受け入れ条件の印・段の変化では数えたまま", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A", acceptance: ["動く"] });
    await runCommand(ticketCreate, ctx, { title: "B" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await pass(ctx, "assign");
    const stageName = async () => (await flow(ctx, {})).stage.name;
    expect(await stageName()).toBe("inspect");
    await pass(ctx, "inspect");
    expect(await stageName()).toBe("plan");
    // 流れが進むと変わるもの：着手（Status・担当）・受け入れ条件の印・段
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    await runCommand(ticketUpdate, ctx, { ticket: "t1", gate: "high" });
    expect(await stageName()).not.toBe("inspect");
    // 題を直すと、前の点検は今のチケットを見ていない
    await runCommand(ticketUpdate, ctx, { ticket: "t1", title: "A（直した）" });
    expect(await stageName()).toBe("inspect");
    await pass(ctx, "inspect");
    expect(await stageName()).not.toBe("inspect");
    // Iteration にチケットが入ると、そのチケットはまだ点検していない
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t2"] });
    expect(await stageName()).toBe("inspect");
    // 記録は消さずに足す（数えなくなった記録も残る）
    await pass(ctx, "inspect");
    const names = ctx.store.require("iteration", "s1").data.checkpoints?.map((c) => c.name);
    expect(names).toEqual(["assign", "inspect", "inspect", "inspect"]);
  });

  it("前の名前（check・check.enter）で足した点検の記録は、ファイルを書き換えずに点検として数える（t1671）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await enterStage(ctx, "inspect");
    await pass(ctx, "inspect");
    // 前の版の dg が書いた形にする：同じ記録（根拠も同じ）の名前だけが前の名前
    const former = { "inspect.enter": "check.enter", inspect: "check" } as Record<string, string>;
    const written = (ctx.store.require("iteration", "s1").data.checkpoints ?? []).map((c) => ({
      ...c,
      name: former[c.name] ?? c.name,
    }));
    await withWrite(ctx, () => ctx.store.update("iteration", "s1", { checkpoints: written }), {
      message: "前の名前の記録にする",
    });
    expect(written.map((c) => c.name)).toEqual(["check.enter", "check"]);
    // 入る関所も終わりの関所も通ったまま（点検からやり直しにならない）
    const next = await flow(ctx, {});
    expect(next).toMatchObject({ stage: { name: "plan" }, enter: false });
    // 読むだけで、ファイルの名前は書き換えない
    const kept = ctx.store.require("iteration", "s1").data.checkpoints?.map((c) => c.name);
    expect(kept).toEqual(["check.enter", "check"]);
    // チケットが変われば、今の名前の記録と同じく数えない
    await runCommand(ticketUpdate, ctx, { ticket: "t1", title: "A（直した）" });
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
  });

  it("Iteration の指定は、Iteration にない todo を割り当ての候補にせず、割り当てを返さない", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "Iteration にない todo" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    // 割り当ての関所の記録がなくても、点検から始まる。関所の根拠の候補も空
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "inspect", rule: 2 });
    expect((await pass(ctx, "assign")).checkpoint.basis).toEqual({ candidates: [] });
  });

  it("割り当ての記録は見た候補を覚え、あとから増えた候補だけを聞き直す（チケットの指定）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "入れない候補" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    const pair = { targets: ["t1", "t2"] };
    expect((await flow(ctx, pair)).stage).toMatchObject({ name: "assign", tickets: ["t2"] });
    const record = await pass(ctx, "assign", pair);
    expect(record.checkpoint.basis).toEqual({ candidates: ["t2"] });
    expect((await flow(ctx, pair)).stage.name).toBe("inspect");
    // 対象に新しい候補が増えたら、その分だけを聞き直す（記録は s1 にあるので、対象を変えても見た候補は数える）
    await runCommand(ticketCreate, ctx, { title: "新しい候補" });
    const three = { targets: ["t1", "t2", "t3"] };
    expect((await flow(ctx, three)).stage).toMatchObject({ name: "assign", tickets: ["t3"] });
    await pass(ctx, "assign", three);
    expect((await flow(ctx, three)).stage.name).toBe("inspect");
  });

  it("見直しの記録は、あとからマージされたチケットがあると数えない。見直しの直し（audit-<S>）とリリースのチケット（release-<S>）は数に入れない", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    const done = (ticket: string) =>
      runCommand(ticketMove, ctx, { ticket, status: "done", override: "PR なし" });
    /** 点検の関所を通してから段階を求める（チケットの出入りで点検に戻るので） */
    const stageName = async () => {
      await pass(ctx, "inspect");
      return (await flow(ctx, {})).stage.name;
    };
    await done("t1");
    expect(await stageName()).toBe("audit");
    const audit = await pass(ctx, "audit");
    expect(audit.checkpoint.basis).toEqual({ done: ["t1"] });
    expect(await stageName()).toBe("release");
    // 見直しが起票した直し（audit-s1）がマージされても、見直しをやり直さない
    await runCommand(ticketCreate, ctx, { title: "直し", labels: ["audit-s1"], iteration: "s1" });
    await done("t2");
    expect(await stageName()).toBe("release");
    // リリースのチケット（release-s1）が残っていても終わっても、リリースのまま
    await runCommand(ticketCreate, ctx, {
      title: "版を上げる",
      labels: ["release-s1"],
      iteration: "s1",
    });
    expect(await stageName()).toBe("release");
    await done("t3");
    expect(await stageName()).toBe("release");
    // 見直しのあとに、ほかのチケットが入ってマージされたら、見直しをやり直す
    await runCommand(ticketCreate, ctx, { title: "追加", iteration: "s1" });
    await done("t4");
    expect(await stageName()).toBe("audit");
    await pass(ctx, "audit");
    expect(await stageName()).toBe("release");
  });

  it("iteration reopen より前の記録は数えない（記録は消さない）。再開のあとに通った関所は数える", async () => {
    const base = await ready();
    // 時刻を進めながら操作する（記録と再開の前後を、同じ秒に入れない）
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const ctx: CommandContext = { ...base, now: () => new Date((clock += 60_000)) };
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    for (const stage of ["inspect", "audit", "release"] as const) await pass(ctx, stage);
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "release" }, checkpoint: null });
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    await runCommand(iterationReopen, ctx, { iteration: "s1" });
    const reopened = ctx.store.require("iteration", "s1").data;
    // 記録は 3 つとも残り、どれも再開より前
    expect(reopened.checkpoints?.map((c) => c.name)).toEqual(["inspect", "audit", "release"]);
    expect(reopened.checkpoints!.every((c) => c.at < reopened.reopened_at!)).toBe(true);
    // 点検からやり直す。関所を通すたびに進み、リリースの関所ももう一度求める
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    await pass(ctx, "inspect");
    expect((await flow(ctx, {})).stage.name).toBe("audit");
    await pass(ctx, "audit");
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "release" },
      checkpoint: expect.stringContaining("checkpoint release s1"),
    });
    await pass(ctx, "release");
    expect((await flow(ctx, {})).checkpoint).toBeNull();
    expect(ctx.store.require("iteration", "s1").data.checkpoints).toHaveLength(6);
  });

  it("再開と同じ秒に通った関所の記録は数え、再開の 1 秒前の記録は数えない（時刻は秒まで）", async () => {
    const base = await ready();
    // 時計はテストが決める。再開の時刻と、その 1 秒前
    const reopenAt = new Date("2026-01-01T00:10:00Z");
    let clock = new Date(reopenAt.getTime() - 1_000);
    const ctx: CommandContext = { ...base, now: () => clock };
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    // 再開の 1 秒前に点検の関所を通して閉じ、次の秒に再開する
    await pass(ctx, "inspect");
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    clock = reopenAt;
    await runCommand(iterationReopen, ctx, { iteration: "s1" });
    const reopened = ctx.store.require("iteration", "s1").data;
    const before = reopened.checkpoints![0]!;
    // 期待値は、テストが書いた記録と再開の時刻から求める（1 秒ずれている）
    expect(Date.parse(reopened.reopened_at!) - Date.parse(before.at)).toBe(1_000);
    // 1 秒前の記録は数えないので、点検からやり直す
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    // 再開と同じ秒に通った点検は数えるので、見直しに進む
    const same = await pass(ctx, "inspect");
    expect(same.checkpoint.at).toBe(reopened.reopened_at);
    expect((await flow(ctx, {})).stage.name).toBe("audit");
  });

  it("Iteration のない流れは割り当てで Iteration を決める。入れないと決めた割り当ての記録だけをこのマシンに書き、Iteration が決まると記録は Iteration に書く", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    const loose = { targets: ["t2", "t1"] };
    const entered = await enterStage(ctx, "assign", loose);
    const assign = await flow(ctx, loose);
    expect(assign).toMatchObject({
      target: { iteration: null, tickets: ["t2", "t1"] },
      stage: { name: "assign", rule: 1, tickets: ["t1", "t2"] },
      commands: ["dg --json --actor agent iteration add <S> <tickets to add…> --approved-by human"],
      checkpoint: "dg --json --actor agent checkpoint assign t1 t2 --approved-by human",
    });
    // Iteration が決まらないうちは、点検などの関所は通せない（記録を書く場所がない）
    await expect(runCommand(checkpoint, ctx, { stage: "inspect", ...loose })).rejects.toMatchObject(
      {
        code: "REJECTED",
      },
    );
    // 入れないと決めた：割り当ての記録はこのマシンにだけ書かれ、データには何も書かれない
    const head = () => headOf(ctx);
    const before = await head();
    const declined = (await runCommand(checkpoint, ctx, { stage: "assign", ...loose }))
      .data as CheckpointResult;
    expect(declined).toMatchObject({
      iteration: null,
      local: true,
      checkpoint: { name: "assign", by: "eiki", basis: { candidates: ["t1", "t2"] } },
    });
    expect(await head()).toBe(before);
    expect(ctx.store.require("iteration", "s1").data.checkpoints).toBeUndefined();
    const local = JSON.parse(await readFile(flowLocalPath(ctx.repo.localDir, "t1 t2"), "utf8")) as {
      assign: unknown[];
    };
    expect(local.assign).toEqual([entered.checkpoint, declined.checkpoint]);
    // Iteration が決まらないので、点検には進まずに止まる（割り当ては聞き直さない）
    const stopped = await flow(ctx, loose);
    expect(stopped).toMatchObject({ stage: { name: "stop", rule: 8 }, repeated: null });
    expect(stopped.stage.reason).toContain("No single Iteration is determined");
    // 割り当てで Iteration を決めると、そこから先の記録はその Iteration に書かれる
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
    expect(await enterStage(ctx, "inspect", loose)).toMatchObject({
      iteration: "s1",
      local: false,
    });
    const inspect = await flow(ctx, loose);
    expect(inspect).toMatchObject({
      target: { iteration: "s1" },
      stage: { name: "inspect" },
      checkpoint: "dg --json --actor agent checkpoint inspect t1 t2 --approved-by human",
    });
    const passedCheck = (await runCommand(checkpoint, ctx, { stage: "inspect", ...loose }))
      .data as CheckpointResult;
    expect(passedCheck).toMatchObject({ iteration: "s1", local: false });
    expect(ctx.store.require("iteration", "s1").data.checkpoints?.map((c) => c.name)).toEqual([
      "inspect.enter",
      "inspect",
    ]);
    expect((await flow(ctx, loose)).stage.name).toBe("plan");
  });

  it("workflow.yaml の flow の値と skip に従い、--auto が聞かずに進める場面と返す段階を決める", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(ticketCreate, ctx, { title: "候補" });
    // 割り当ての候補を持つのはチケットの指定だけなので、Iteration にない t2 を含めて指定する
    const pair = { targets: ["t1", "t2"] };
    await enterStage(ctx, "assign");
    const add = "dg --json --actor agent iteration add s1 <tickets to add…>";
    // 既定（flow.assign は always_ask）：--auto でも聞いて止まり、承認の後に --approved-by で呼ぶ
    expect(await flow(ctx, { ...pair, auto: true })).toMatchObject({
      stage: { name: "assign" },
      commands: [`${add} --approved-by human`],
      approval: {
        required: true,
        what: "Rows to add",
        auto_ok: false,
        value: "flow.assign: always_ask",
      },
    });
    // ask_unless_auto にすると、--auto がなければ承認の後に --approved-by で呼び、--auto なら聞かずに進め、コマンドに --auto が付く
    // （同じ引数で続けて呼ぶと止まるので、--auto のない呼び出しを先にする）
    await runCommand(workflowSet, ctx, { definition: { flow: { assign: "ask_unless_auto" } } });
    expect(await flow(ctx, pair)).toMatchObject({
      commands: [`${add} --approved-by human`],
      approval: { required: true, what: "Rows to add", agent: "approval" },
    });
    expect(await flow(ctx, { ...pair, auto: true })).toMatchObject({
      stage: { name: "assign" },
      commands: [`${add} --auto`],
      approval: { required: false, auto_ok: true, value: "flow.assign: ask_unless_auto" },
    });
    // anyone にすると、--auto がなくても聞かず、コマンドに何も付かない
    await runCommand(workflowSet, ctx, { definition: { flow: { assign: "anyone" } } });
    expect(await flow(ctx, pair)).toMatchObject({
      commands: [add],
      approval: { required: false, auto_ok: false, agent: "allow" },
    });
    // human_only にすると、人に頼む文を返す
    await runCommand(workflowSet, ctx, { definition: { flow: { assign: "human_only" } } });
    const human = await flow(ctx, { ...pair, auto: true });
    expect(human.approval).toMatchObject({ required: true, agent: "reject" });
    expect(human.commands[0]).toMatch(/^Ask a person to run dg iteration add s1 /);
    // skip に入れた段階は返さず、次の規則へ進む
    await runCommand(workflowSet, ctx, { definition: { flow: { skip: ["assign"] } } });
    expect(await flow(ctx, { ...pair, auto: true })).toMatchObject({ stage: { name: "inspect" } });
  });

  it("ラベル release-<S> のチケットだけが残れば、リリースを返し続け、点検にも計画にも見直しにも戻らない（Iteration とチケットの指定）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    for (const stage of ["inspect", "audit"] as const) await pass(ctx, stage);
    expect((await flow(ctx, {})).stage.name).toBe("release");
    // リリースの手順が 2 つのチケットを起票しても（Iteration のチケットが増えても）、点検にも見直しにも戻らない
    await runCommand(ticketCreate, ctx, {
      title: "版を上げる PR",
      labels: ["release-s1"],
      iteration: "s1",
    });
    await runCommand(ticketCreate, ctx, {
      title: "タグと公開",
      labels: ["release-s1"],
      iteration: "s1",
    });
    const todo = await flow(ctx, {});
    expect(todo.stage).toMatchObject({ name: "release", rule: 7 });
    expect(todo.repeated).toBeNull();
    // 公開のチケットが in_progress の間も、リリースを返す
    await runCommand(ticketMove, ctx, { ticket: "t3", status: "in_progress" });
    const inProgress = await flow(ctx, {});
    expect(inProgress.stage).toMatchObject({ name: "release", rule: 7 });
    expect(inProgress.repeated).toBeNull();
    // チケットの指定でも同じ（記録は Iteration にあるので、対象の指定が違っても数える）
    expect((await flow(ctx, { targets: ["t1"] })).stage.name).toBe("release");
    // release-<S> でない todo が入れば、点検してから今までどおり計画する
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s1" });
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    await pass(ctx, "inspect");
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "plan", rule: 5, tickets: ["t4"] });
  });

  it("チケットの指定では、その Iteration を <S> にし、記録はその Iteration のものを数える。並びが違っても同じ対象", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
    const byTicket = await flow(ctx, { targets: ["t1"] });
    expect(byTicket.target).toEqual({ iteration: "s1", tickets: ["t1"] });
    expect(byTicket.stage.name).toBe("inspect");
    expect(byTicket.warnings).toEqual([]);
    // Iteration の指定で通した点検の記録は、チケットの指定の流れでも数える（会話・人・マシンをまたいで続きから進む）
    await pass(ctx, "inspect");
    expect((await flow(ctx, { targets: ["t1"] })).stage.name).toBe("plan");
    // チケットの並びが違っても同じ対象。解決した ID を並べ替えた鍵で、止まる判定を覚える
    expect((await flow(ctx, { targets: ["t1", "t2"] })).repeated).toBeNull();
    expect((await flow(ctx, { targets: ["t2", "t1"] })).repeated).toBe("plan");
    await expect(flow(ctx, { targets: ["s1", "t1"] })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("--gate を渡すと、作業の段階で段の違うチケットにだけ next の前に段を付ける。段のないチケットは high とみなし、段を下げるときは人に頼む文を返す", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "段なし" });
    await runCommand(ticketCreate, ctx, { title: "free", gate: "free" });
    await runCommand(ticketCreate, ctx, { title: "low", gate: "low" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2", "t3"] });
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2", "t3"] });
    await runCommand(planApprove, ctx, { plan: "p1" });
    const inspected = await flow(ctx, { gate: "free" });
    expect(inspected.stage.name).toBe("inspect");
    // 点検の段階には段を付ける行を入れない
    expect(inspected.commands.join(" ")).not.toContain("--gate");
    await pass(ctx, "inspect");
    const work = await flow(ctx, { gate: "free" });
    expect(work.stage.name).toBe("work");
    // 段を下げるのは Core の固定で人だけなので、エージェントが打つコマンドでなく、人に頼む文を返す
    const askPerson = (t: string) =>
      `Ask a person to run dg ticket update ${t} --gate free before the next of ${t}, and wait for it (only a person can lower the quality gate level; an agent's call is rejected)`;
    expect(work.commands).toEqual([
      "dg --json --actor agent plan show p1 --reserve",
      askPerson("t1"),
      "dg --json --actor agent next t1 --reserve",
      "dg --json --actor agent next t2 --reserve",
      askPerson("t3"),
      "dg --json --actor agent next t3 --reserve",
    ]);
    // 段を上げるのはエージェントが打てる。high は段のないチケットと同じ段なので入れない
    const high = await flow(ctx, { gate: "high" });
    expect(high.commands).toEqual([
      "dg --json --actor agent plan show p1 --reserve",
      "dg --json --actor agent next t1 --reserve",
      "dg --json --actor agent ticket update t2 --gate high",
      "dg --json --actor agent next t2 --reserve",
      "dg --json --actor agent ticket update t3 --gate high",
      "dg --json --actor agent next t3 --reserve",
    ]);
    // --gate がなければ今と同じ
    const plain = await flow(ctx, {});
    expect(plain.commands.join(" ")).not.toContain("--gate");
  });

  it("列が WIP の上限を超えると、dg next と同じ警告を出し、作業の段階で先の列を進める手を先に返す（WF-8。拒否はしない）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    for (const title of ["A", "B"]) await runCommand(ticketCreate, ctx, { title });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2"] });
    await runCommand(planApprove, ctx, { plan: "p1" });
    await runCommand(workflowSet, ctx, { definition: { wip: { in_progress: 1 } } });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    const inspect = await flow(ctx, { no_assign: true });
    expect(inspect.stage.name).toBe("inspect");
    // 着手しない段階では、上限ちょうどの列は超えていない
    expect(inspect.warnings.some((w) => w.includes("WIP limit"))).toBe(false);
    await pass(ctx, "inspect");
    const work = await flow(ctx, { no_assign: true });
    expect(work.stage.name).toBe("work");
    expect(work.warnings).toContain(
      "The In Progress column (in_progress) is at its WIP limit (1 of 1, wip in workflow.yaml), so starting another ticket goes over it",
    );
    expect(work.commands).toEqual([
      "WIP limit (in_progress): rather than starting new work, first advance a ticket in a column further along (in_progress: t1) with dg --json --actor agent next <id> --reserve. Starting is not refused",
      "dg --json --actor agent plan show p1 --reserve",
      "dg --json --actor agent next t1 --reserve",
      "dg --json --actor agent next t2 --reserve",
    ]);
  });

  it("作業の段階のチケットがどれも着手済みなら、in_progress が上限ちょうどでも警告も先の列を進める手も返さない", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    for (const title of ["A", "B"]) await runCommand(ticketCreate, ctx, { title });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2"] });
    await runCommand(planApprove, ctx, { plan: "p1" });
    await runCommand(workflowSet, ctx, { definition: { wip: { in_progress: 2 } } });
    for (const ticket of ["t1", "t2"]) {
      await runCommand(ticketMove, ctx, { ticket, status: "in_progress" });
    }
    await pass(ctx, "inspect");
    const work = await flow(ctx, { no_assign: true });
    expect(work.stage.name).toBe("work");
    expect(work.warnings.some((w) => w.includes("WIP limit"))).toBe(false);
    expect(work.commands).toEqual([
      "dg --json --actor agent plan show p1 --reserve",
      "dg --json --actor agent next t1 --reserve",
      "dg --json --actor agent next t2 --reserve",
    ]);
  });

  it("独自の段階を after の位置（同じ位置は書いた順）で返し、手順の文書の本文・関所のコマンド・承認の要否を返す。関所を通すと次へ進む", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, ctx, {
      definition: {
        flow: {
          "verify-staging": {
            decide: "always_ask",
            after: "inspect",
            guide: "docs/flow/verify-staging.md",
          },
          notify: { decide: "ask_unless_auto", after: "inspect", guide: "docs/flow/missing.md" },
        },
      },
    });
    await mkdir(path.join(ctx.repo.topLevel, "docs/flow"), { recursive: true });
    await writeFile(
      path.join(ctx.repo.topLevel, "docs/flow/verify-staging.md"),
      "# Verify on staging\n\nDeploy {{git.base_branch}} and ask a person to look.\n",
    );
    // 点検を終えるまでは点検。終えると、計画の前に inspect のあとの段階を書いた順に返す
    expect((await flow(ctx, {})).stage.name).toBe("inspect");
    await pass(ctx, "inspect");
    for (const stage of ["verify-staging", "notify"]) await enterStage(ctx, stage);
    const verify = await flow(ctx, { auto: true });
    expect(verify).toMatchObject({
      stage: { name: "verify-staging", rule: null, after: "inspect", plan: null, tickets: [] },
      repeated: null,
      // 手順の文書は書いたまま返す（config の値は埋めない）。読み直すのは path のファイル
      guide: {
        topic: "verify-staging",
        sections: [],
        text: "# Verify on staging\n\nDeploy {{git.base_branch}} and ask a person to look.",
        command: null,
        path: "docs/flow/verify-staging.md",
      },
      commands: [],
      // always_ask は --auto でも聞く
      checkpoint: "dg --json --actor agent checkpoint verify-staging s1 --approved-by human",
      approval: {
        required: true,
        what: "The decision of the verify-staging stage (its steps say what to ask)",
        auto_ok: false,
        value: "flow.verify-staging.decide: always_ask",
        agent: "approval",
      },
      ask_human: null,
      warnings: [],
    });
    // 関所を通さなければ同じ段階が続き、止まる判定が関所を名指しで止める
    const stopped = await flow(ctx, { auto: true });
    expect(stopped).toMatchObject({ stage: { name: "stop" }, repeated: "verify-staging" });
    expect(stopped.ask_human).toContain(
      "The verify-staging checkpoint is not passed (dg checkpoint verify-staging s1)",
    );
    expect((await flow(ctx, { auto: true })).stage.name).toBe("verify-staging");

    // 関所を通すと、同じ after の次の段階。文書が読めなければ、警告を出して段階は返す
    await pass(ctx, "verify-staging");
    const notify = await flow(ctx, { auto: true });
    expect(notify).toMatchObject({
      stage: { name: "notify", after: "inspect" },
      guide: { topic: "notify", text: "", command: null, path: "docs/flow/missing.md" },
      // ask_unless_auto は --auto なら聞かずに通す
      checkpoint: "dg --json --actor agent checkpoint notify s1 --auto",
      approval: { required: false, auto_ok: true, value: "flow.notify.decide: ask_unless_auto" },
      warnings: [
        "flow.notify.guide file docs/flow/missing.md cannot be read, so the stage is returned without its steps. Fix the path in workflow.yaml or add the file",
      ],
    });
    await pass(ctx, "notify");
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "plan", rule: 5 });
    // 独自の段階の記録も、同梱の段階と同じ Iteration の checkpoints に足される
    expect(ctx.store.require("iteration", "s1").data.checkpoints?.map((c) => c.name)).toEqual([
      "inspect",
      "verify-staging.enter",
      "notify.enter",
      "verify-staging",
      "notify",
    ]);
  });

  it("閉じた Iteration でも独自の段階と振り返りの関所を通せ、release のあと → 振り返り → retro のあとの段階の順に進んで止まる", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, ctx, {
      definition: {
        flow: {
          announce: { decide: "anyone", after: "release", guide: "docs/flow/announce.md" },
          "follow-up": { decide: "anyone", after: "retro", guide: "docs/flow/follow-up.md" },
        },
      },
    });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    for (const stage of ["inspect", "audit", "release"] as const) await pass(ctx, stage);
    // 閉じるまではリリースを返し続け、release のあとの段階を返さない
    expect((await flow(ctx, {})).stage.name).toBe("release");
    await runCommand(iterationClose, ctx, { iteration: "s1" });

    // 閉じると release のあとの段階。閉じた Iteration に関所の記録を足せる
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "announce", after: "release" });
    await pass(ctx, "announce");
    // 振り返りの関所の記録がなければ、流れを終えたとして止まる（振り返りは flow next が返さない）
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "stop", rule: 8 });
    await pass(ctx, "retro");
    expect((await flow(ctx, {})).stage).toMatchObject({ name: "follow-up", after: "retro" });
    await pass(ctx, "follow-up");
    const finished = await flow(ctx, {});
    expect(finished.stage).toMatchObject({ name: "stop", rule: 8 });
    expect(finished.ask_human).toContain("s1 is closed, and the flow is finished");
    const s1 = ctx.store.require("iteration", "s1").data;
    expect(s1.status).toBe("closed");
    expect(s1.checkpoints?.map((c) => c.name)).toEqual([
      "inspect",
      "audit",
      "release",
      "announce",
      "retro",
      "follow-up",
    ]);
  });

  it("config の guide.notes は、独自の段階があっても同梱の段階の手順に補足を足す（独自の段階の文書には足さない）", async () => {
    const base = await ready();
    await runCommand(iterationCreate, base, { name: "S1" });
    await runCommand(ticketCreate, base, { title: "A" });
    await runCommand(iterationAdd, base, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, base, {
      definition: {
        flow: { verify: { decide: "anyone", after: "inspect", guide: "docs/verify.md" } },
      },
    });
    await mkdir(path.join(base.repo.topLevel, "docs"), { recursive: true });
    await writeFile(path.join(base.repo.topLevel, "docs/verify.md"), "Verify it.\n");
    await writeFile(path.join(base.repo.topLevel, "docs/inspect-notes.md"), "点検の補足\n");
    const ctx: CommandContext = {
      ...base,
      config: configSchema.parse({ guide: { notes: { inspect: "docs/inspect-notes.md" } } }),
    };
    for (const stage of ["inspect", "verify"]) await enterStage(ctx, stage);
    // 同梱の段階：手順の節の見出しの直後に補足が入る
    const inspect = await flow(ctx, {});
    expect(inspect.stage.name).toBe("inspect");
    expect(inspect.guide.text.split("\n").slice(0, 3)).toEqual([
      "## Inspect steps",
      "",
      "点検の補足",
    ]);
    expect(inspect.warnings).toEqual([]);
    // 独自の段階：文書の本文だけ
    await pass(ctx, "inspect");
    const verify = await flow(ctx, {});
    expect(verify.stage.name).toBe("verify");
    expect(verify.guide.text).toBe("Verify it.");
  });

  it("enter を持つ段階は、中身の手より先に入る関所を返す。anyone ならエージェントが承認なしで通して記録でき、ほかの値なら通すまで中身の手を返さず、断られて止まった後も同じ関所から続く", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, ctx, {
      definition: {
        flow: {
          audit: { enter: "always_ask", decide: "always_ask" },
          release: { enter: "ask_unless_auto", decide: "always_ask" },
          verify: {
            enter: "human_only",
            decide: "anyone",
            after: "audit",
            guide: "docs/verify.md",
          },
        },
      },
    });
    await mkdir(path.join(ctx.repo.topLevel, "docs"), { recursive: true });
    await writeFile(path.join(ctx.repo.topLevel, "docs/verify.md"), "Verify it.\n");
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    // enter が anyone の点検も入る関所を返す。承認は求めず、--auto の流れでもコマンドに何も付かない
    const open = {
      stage: { name: "inspect" },
      enter: true,
      guide: { topic: "all", sections: ["Entering a stage"] },
      commands: [],
      checkpoint: "dg --json --actor agent checkpoint inspect s1 --enter",
      approval: {
        required: false,
        what: null,
        auto_ok: false,
        value: "flow.inspect.enter: anyone",
        agent: "allow",
      },
      ask_human: null,
    };
    expect(await flow(ctx, {})).toMatchObject(open);
    expect(await flow(ctx, { auto: true })).toMatchObject(open);
    // エージェントがそのまま通せ、入った人が承認者なしで残る。通ると中身の手を返す
    const agent: CommandContext = {
      ...ctx,
      actor: { ...ctx.actor, kind: "agent", id: "eiki/agent" },
    };
    const entered = (await pass(agent, "inspect", { enter: true })).checkpoint;
    expect(entered).toMatchObject({ name: "inspect.enter", by: "eiki/agent" });
    expect(entered).not.toHaveProperty("approved_by");
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "inspect" },
      enter: false,
      guide: { topic: "inspect" },
    });
    await pass(ctx, "inspect");

    // 見直し（always_ask）：中身の手（手順・コマンド・終わりの関所）でなく、入る関所だけを返す。--auto でも聞く
    const entering = await flow(ctx, { auto: true });
    expect(entering).toMatchObject({
      stage: { name: "audit", rule: 6 },
      enter: true,
      repeated: null,
      guide: {
        topic: "all",
        sections: ["Entering a stage"],
        command: 'dg guide all --section "Entering a stage"',
        path: null,
      },
      commands: [],
      checkpoint: "dg --json --actor agent checkpoint audit s1 --enter --approved-by human",
      approval: {
        required: true,
        what: "Entering the audit stage",
        auto_ok: false,
        value: "flow.audit.enter: always_ask",
        agent: "approval",
      },
      ask_human: null,
    });
    expect(entering.guide.text.startsWith("## Entering a stage")).toBe(true);
    expect(entering.guide.text).not.toContain("## Audit steps");
    // 人が断ると記録は足されない：次の呼び出しは同じ入る関所で、事実も変わらないので止まる（見直しを飛ばしてリリースに進まない）
    const stopped = await flow(ctx, { auto: true });
    expect(stopped).toMatchObject({ stage: { name: "stop" }, enter: false, repeated: "audit" });
    expect(stopped.ask_human).toContain(
      "The entry checkpoint of audit is not passed (dg checkpoint audit s1 --enter)",
    );
    // 再開すると、同じ入る関所から続く
    expect(await flow(ctx, { auto: true })).toMatchObject({
      stage: { name: "audit" },
      enter: true,
      checkpoint: entering.checkpoint,
    });
    // 終わりの関所の記録では入ったことにならない。入る関所を通すと、段階の中身の手を返す
    expect((await pass(ctx, "audit", { enter: true })).checkpoint.name).toBe("audit.enter");
    const audit = await flow(ctx, { auto: true });
    expect(audit).toMatchObject({
      stage: { name: "audit", rule: 6 },
      enter: false,
      repeated: null,
      guide: { topic: "audit" },
      commands: ["dg --json --actor agent ticket list --label audit-s1"],
      checkpoint: "dg --json --actor agent checkpoint audit s1 --approved-by human",
      approval: { what: "Findings table", value: "flow.audit: always_ask" },
    });
    await pass(ctx, "audit");

    // 独自の段階（human_only）：入る関所は人に頼む文で、手順の文書は入った後に返す
    const custom = await flow(ctx, {});
    expect(custom).toMatchObject({
      stage: { name: "verify", after: "audit" },
      enter: true,
      guide: { topic: "all", path: null },
      commands: [],
      approval: { required: true, value: "flow.verify.enter: human_only", agent: "reject" },
      warnings: [],
    });
    expect(custom.checkpoint).toMatch(/^Ask a person to run dg checkpoint verify s1 --enter /);
    await pass(ctx, "verify", { enter: true });
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "verify" },
      enter: false,
      guide: { topic: "verify", text: "Verify it.", path: "docs/verify.md" },
      checkpoint: "dg --json --actor agent checkpoint verify s1",
    });
    await pass(ctx, "verify");

    // リリース（ask_unless_auto）：--auto がなければ聞き、--auto の流れでは聞かずに入る（コマンドに --auto が付く）
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "release", rule: 7 },
      enter: true,
      checkpoint: "dg --json --actor agent checkpoint release s1 --enter --approved-by human",
      approval: { required: true, what: "Entering the release stage", agent: "approval" },
    });
    expect(await flow(ctx, { auto: true })).toMatchObject({
      stage: { name: "release" },
      enter: true,
      checkpoint: "dg --json --actor agent checkpoint release s1 --enter --auto",
      approval: {
        required: false,
        auto: "Entering the release stage",
        auto_ok: true,
        value: "flow.release.enter: ask_unless_auto",
        agent: "allow",
      },
    });
    await pass(ctx, "release", { enter: true });
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "release" },
      enter: false,
      commands: ["dg --json --actor agent iteration show s1"],
      checkpoint: "dg --json --actor agent checkpoint release s1 --approved-by human",
    });
    expect(ctx.store.require("iteration", "s1").data.checkpoints?.map((c) => c.name)).toEqual([
      "inspect.enter",
      "inspect",
      "audit.enter",
      "audit",
      "verify.enter",
      "verify",
      "release.enter",
    ]);
  });

  it("iteration reopen より前の入る関所の記録は数えず、再開のあとはもう一度入る関所を返す", async () => {
    const base = await ready();
    // 時刻を進めながら操作する（記録と再開の前後を、同じ秒に入れない）
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const ctx: CommandContext = { ...base, now: () => new Date((clock += 60_000)) };
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, ctx, {
      definition: { flow: { audit: { enter: "always_ask", decide: "always_ask" } } },
    });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "PR なし" });
    await pass(ctx, "inspect");
    await pass(ctx, "audit", { enter: true });
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "audit" }, enter: false });
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    await runCommand(iterationReopen, ctx, { iteration: "s1" });
    const reopened = ctx.store.require("iteration", "s1").data;
    // 記録は残り、どれも再開より前（期待値は、書かれた記録と再開の時刻から求める）
    expect(reopened.checkpoints?.map((c) => c.name)).toEqual(["inspect", "audit.enter"]);
    expect(reopened.checkpoints!.every((c) => c.at < reopened.reopened_at!)).toBe(true);
    await pass(ctx, "inspect");
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "audit" }, enter: true });
    await pass(ctx, "audit", { enter: true });
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "audit" }, enter: false });
  });

  it("Iteration の決まらない流れの割り当ての入る関所は、このマシンに記録して数える", async () => {
    const ctx = await ready();
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    await runCommand(workflowSet, ctx, {
      definition: { flow: { assign: { enter: "always_ask", decide: "always_ask" } } },
    });
    const loose = { targets: ["t1", "t2"] };
    expect(await flow(ctx, loose)).toMatchObject({
      target: { iteration: null },
      stage: { name: "assign", rule: 1 },
      enter: true,
      commands: [],
      checkpoint: "dg --json --actor agent checkpoint assign t1 t2 --enter --approved-by human",
    });
    const head = () => headOf(ctx);
    const before = await head();
    const entered = (await runCommand(checkpoint, ctx, { stage: "assign", enter: true, ...loose }))
      .data as CheckpointResult;
    expect(entered).toMatchObject({
      stage: "assign",
      enter: true,
      iteration: null,
      local: true,
      checkpoint: { name: "assign.enter", by: "eiki" },
    });
    // 入っただけで、まだ候補を見ていないので、根拠は添えない（候補は聞き直す）
    expect(entered.checkpoint).not.toHaveProperty("basis");
    expect(await head()).toBe(before);
    expect(await flow(ctx, loose)).toMatchObject({
      stage: { name: "assign", rule: 1, tickets: ["t1", "t2"] },
      enter: false,
      checkpoint: "dg --json --actor agent checkpoint assign t1 t2 --approved-by human",
    });
  });

  it("入る関所の記録がなく終わりの関所の記録だけの Iteration（enter が anyone で入る関所を返さなかった版で進めたもの）は、終えた段階に戻らず、段階をやり直しても入り直しを求めない", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    for (const title of ["A", "候補", "あとの候補", "あとから入る"])
      await runCommand(ticketCreate, ctx, { title });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await runCommand(workflowSet, ctx, {
      definition: {
        flow: {
          assign: { enter: "anyone", decide: "always_ask" },
          inspect: { enter: "anyone", decide: "always_ask" },
          audit: { enter: "anyone", decide: "always_ask" },
          release: { enter: "anyone", decide: "always_ask" },
          verify: {
            enter: "anyone",
            decide: "anyone",
            after: "audit",
            guide: "docs/verify.md",
          },
        },
      },
    });
    const done = (ticket: string) =>
      runCommand(ticketMove, ctx, { ticket, status: "done", override: "PR なし" });

    // 割り当て：終えた割り当てに戻らない。あとから増えた候補で戻るときも、中身の手を返す
    await pass(ctx, "assign", { targets: ["t1", "t2"] });
    expect((await flow(ctx, { targets: ["t1", "t2"] })).stage.name).toBe("inspect");
    expect(await flow(ctx, { targets: ["t1", "t2", "t3"] })).toMatchObject({
      stage: { name: "assign", tickets: ["t3"] },
      enter: false,
    });
    // 点検：終えた点検に戻らない。チケットが変わって戻るときも、中身の手を返す
    await pass(ctx, "inspect");
    expect((await flow(ctx, {})).stage.name).toBe("plan");
    await runCommand(ticketUpdate, ctx, { ticket: "t1", title: "A（直した）" });
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "inspect" }, enter: false });
    await pass(ctx, "inspect");
    // 見直しと独自の段階：終えた段階に戻らない。あとからマージされて見直しに戻るときも、中身の手を返す
    await done("t1");
    await pass(ctx, "audit");
    expect((await flow(ctx, {})).stage.name).toBe("verify");
    await pass(ctx, "verify");
    expect((await flow(ctx, {})).stage.name).toBe("release");
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t4"] });
    await done("t4");
    await pass(ctx, "inspect");
    expect(await flow(ctx, {})).toMatchObject({ stage: { name: "audit" }, enter: false });
    await pass(ctx, "audit");
    // リリース：関所を通した後は、閉じるまで中身の手を返す
    await pass(ctx, "release");
    expect(await flow(ctx, {})).toMatchObject({
      stage: { name: "release" },
      enter: false,
      commands: ["dg --json --actor agent iteration show s1"],
      checkpoint: null,
    });
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    expect((await flow(ctx, {})).stage.name).toBe("stop");
  });

  it("Iteration の決まらない流れで、このマシンに終わりの関所の記録だけがある割り当ても、入り直しを求めない", async () => {
    const ctx = await ready();
    for (const title of ["A", "B", "C"]) await runCommand(ticketCreate, ctx, { title });
    for (const [iteration, ticket] of [
      ["s1", "t1"],
      ["s2", "t2"],
    ] as const) {
      await runCommand(iterationCreate, ctx, { name: iteration });
      await runCommand(iterationAdd, ctx, { iteration, tickets: [ticket] });
    }
    const all = { targets: ["t1", "t2", "t3"] };
    expect(await pass(ctx, "assign", all)).toMatchObject({ local: true });
    expect((await flow(ctx, all)).stage.name).toBe("stop");
    // t2 が Iteration から出ると、その分の割り当てに戻る
    await runCommand(iterationRemove, ctx, { iteration: "s2", tickets: ["t2"] });
    expect(await flow(ctx, all)).toMatchObject({
      stage: { name: "assign", tickets: ["t2"] },
      enter: false,
    });
  });

  it("registry に flow.next として載り、読み取りだけ。関所は checkpoint として載る", () => {
    expect(findCommand("flow.next")).toMatchObject({ write: false, group: "flow" });
    expect(findCommand("checkpoint")).toMatchObject({ write: true, group: "checkpoint" });
  });

  it("関所の記録は dg history に出る（通った段階と、コミットの題の承認者）", async () => {
    const ctx = await ready();
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    await pass(ctx, "inspect");
    await pass(ctx, "audit", { enter: true });
    await pass(ctx, "audit");
    const log = (await runCommand(history, ctx, { iteration: "s1" })).data;
    const passedStages = log.events
      .filter((e) => e.kind === "iteration" && e.id === "s1")
      .flatMap((e) =>
        e.changes.filter((c) => c.field === "checkpoint").map((c) => [c.to, e.subject]),
      );
    expect(passedStages).toEqual([
      ["inspect", "Checkpoint inspect of s1"],
      // 入る関所の記録は <段階>.enter の名前で出る
      ["audit.enter", "Checkpoint audit.enter of s1"],
      ["audit", "Checkpoint audit of s1"],
    ]);
  });
});
