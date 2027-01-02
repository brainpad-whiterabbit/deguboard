// Workflow の図の並び（dg workflow show の diagram）と、権限の値ごとの効き方（effects）

import { describe, expect, it } from "vitest";
import { STATUSES } from "../model/common.js";
import {
  DECISIONS,
  EXCEPTION_MOVES,
  FLOW_TARGET_KINDS,
  type FlowTargetKind,
} from "../model/workflow.js";
import { VERIFY_SCENES } from "../model/verify.js";
import { judgeDecision } from "./conditions.js";
import { decisionEffects, workflowDiagram, workflowDiagramKeys } from "./diagram.js";
import { DEFAULT_WORKFLOW, exceptionMoveOf, resolveWorkflow, workflowSections } from "./resolve.js";

/** 図に渡す、割り当てを通る流れの対象の種類（ここでは決まった値を渡す。規則から求めた値は commands/workflow.test.ts が見る） */
const ASSIGN_KINDS: readonly FlowTargetKind[] = ["tickets", "plan"];

/** 独自の段階（同じ after に 2 つ、別の after に 1 つ。1 つは requires という名前）と skip のある Workflow */
const CUSTOM = resolveWorkflow({
  // 既定で上限のある in_progress を外し、流れの外の列（abandoned）と上限のなかった列（todo）に付ける
  wip: { todo: 9, review: 2, abandoned: 4 },
  flow: {
    security: { decide: "always_ask", after: "audit", guide: "docs/security.md" },
    design: { decide: "anyone", after: "plan", guide: "docs/design.md" },
    requires: { enter: "human_only", decide: "agent_only", after: "plan", guide: "docs/r.md" },
    skip: ["retro", "work", "design"],
  },
});

describe("図の並び（workflowDiagram）", () => {
  it("既定の Workflow は、同梱の段階を進む順に返し、値を持たない場所（plan の enter、work の enter と decide）は null", () => {
    const { stages } = workflowDiagram(DEFAULT_WORKFLOW, ASSIGN_KINDS);
    expect(stages.map(({ steps: _steps, scenes: _scenes, ...s }) => s)).toEqual([
      {
        id: "assign",
        after: null,
        skipped: false,
        enter: "flow.assign.enter",
        decide: "flow.assign",
        // 割り当てだけが対象の種類を選ぶ（Iteration から始めた流れは返さない）
        targets: ["tickets", "plan"],
      },
      {
        id: "inspect",
        after: null,
        skipped: false,
        enter: "flow.inspect.enter",
        decide: "flow.inspect",
        targets: null,
      },
      { id: "plan", after: null, skipped: false, enter: null, decide: "flow.plan", targets: null },
      { id: "work", after: null, skipped: false, enter: null, decide: null, targets: null },
      {
        id: "audit",
        after: null,
        skipped: false,
        enter: "flow.audit.enter",
        decide: "flow.audit",
        targets: null,
      },
      {
        id: "release",
        after: null,
        skipped: false,
        enter: "flow.release.enter",
        decide: "flow.release",
        targets: null,
      },
      {
        id: "retro",
        after: null,
        skipped: false,
        enter: "flow.retro.enter",
        decide: "flow.retro",
        targets: null,
      },
    ]);
    // steps を持つのは実装の段階だけ
    expect(stages.filter((s) => s.steps).map((s) => s.id)).toEqual(["work"]);
  });

  it("実装の段階は、チケットの Status と 3 つの境目を進む順に交互に返し、表示名・WIP の上限・条件・決める人の行のキーを持つ。上限の行のない列の wip は null", () => {
    const work = workflowDiagram(DEFAULT_WORKFLOW, ASSIGN_KINDS).stages.find(
      (s) => s.id === "work",
    );
    expect(work?.steps?.filter((s) => s.kind !== "scene")).toEqual([
      { kind: "status", status: "todo", label: "states.todo.label", wip: null },
      {
        kind: "boundary",
        from: "todo",
        to: "in_progress",
        requires: "boundaries.todo.in_progress.requires",
        decide: "boundaries.todo.in_progress.decide",
      },
      {
        kind: "status",
        status: "in_progress",
        label: "states.in_progress.label",
        wip: "wip.in_progress",
      },
      {
        kind: "boundary",
        from: "in_progress",
        to: "review",
        requires: "boundaries.in_progress.review.requires",
        decide: "boundaries.in_progress.review.decide",
      },
      { kind: "status", status: "review", label: "states.review.label", wip: "wip.review" },
      {
        kind: "boundary",
        from: "review",
        to: "done",
        requires: "boundaries.review.done.requires",
        decide: "boundaries.review.done.decide",
      },
      { kind: "status", status: "done", label: "states.done.label", wip: null },
    ]);
  });

  it("検証の 7 つの場面を、どれも 1 か所だけ、回る場所に置く：push・見直し・ready は review へ越える前、マージは done へ越える前、ほかは audit とリリースの段階", () => {
    const { stages } = workflowDiagram(CUSTOM, ASSIGN_KINDS);
    const order = stages
      .find((s) => s.id === "work")!
      .steps!.map((s) =>
        s.kind === "status" ? s.status : s.kind === "scene" ? s.verify : `→ ${s.to}`,
      );
    expect(order).toEqual([
      "todo",
      "→ in_progress",
      "in_progress",
      "verify.push",
      "verify.review",
      "verify.ready",
      "→ review",
      "review",
      "verify.merge",
      "→ done",
      "done",
    ]);
    // 段階の場面は、段階を外していても独自の段階があっても、その段階にだけ付く
    expect(
      stages.filter((s) => s.scenes.length > 0).map((s) => [s.id, s.scenes.map((c) => c.scene)]),
    ).toEqual([
      ["audit", ["audit"]],
      ["release", ["release", "publish"]],
    ]);
    // 場面を足したのに、置いた場所が図に出ない（Status でも段階でもない）ことがないように、一覧と突き合わせる
    const placed = stages.flatMap((s) => [
      ...(s.steps ?? []).flatMap((c) => (c.kind === "scene" ? c.scene : [])),
      ...s.scenes.map((c) => c.scene),
    ]);
    expect(placed).toEqual([...VERIFY_SCENES]);
  });

  it("割り当ての targets は、渡された対象の種類を対象の種類の並びの順にしたもので、どの種類でも通るなら null。独自の段階は対象の種類を選ばない", () => {
    // 値は持たない：呼ぶ側（commands/workflow.ts の workflowShowDiagram）が段階の決め方から求めて渡す
    const targetsOf = (kinds: readonly FlowTargetKind[]) =>
      workflowDiagram(DEFAULT_WORKFLOW, kinds).stages.find((s) => s.id === "assign")?.targets;
    expect(targetsOf(["plan", "tickets"])).toEqual(["tickets", "plan"]);
    expect(targetsOf(["iteration"])).toEqual(["iteration"]);
    expect(targetsOf([])).toEqual([]);
    expect(targetsOf([...FLOW_TARGET_KINDS])).toBeNull();
    expect(
      workflowDiagram(CUSTOM, ASSIGN_KINDS)
        .stages.filter((s) => s.targets)
        .map((s) => s.id),
    ).toEqual(["assign"]);
  });

  it("流れの外の動きの from と to は、Status のどの組でも動きの種類の判定（exceptionMoveOf）と合う", () => {
    const { exceptions } = workflowDiagram(DEFAULT_WORKFLOW, ASSIGN_KINDS);
    expect(exceptions.map((e) => [e.move, e.from, e.to])).toEqual([
      ["abandon", ["todo", "in_progress", "review", "done"], ["abandoned"]],
      ["back", ["in_progress", "review"], ["todo", "in_progress"]],
      ["reopen", ["done", "abandoned"], ["todo", "in_progress", "review", "done"]],
    ]);
    // 判定がその動きにする組の両端は、どれも from と to に入り、from と to に余りはない
    for (const move of EXCEPTION_MOVES) {
      const e = exceptions.find((x) => x.move === move)!;
      const pairs = STATUSES.flatMap((from) =>
        STATUSES.filter((to) => exceptionMoveOf(from, to) === move).map((to) => [from, to]),
      );
      expect(new Set(e.from), move).toEqual(new Set(pairs.map((p) => p[0])));
      expect(new Set(e.to), move).toEqual(new Set(pairs.map((p) => p[1])));
    }
  });

  it("流れの外の動き・カンバンの管理・外す段階は、段階の並びの外に返す。abandoned の表示名と上限は abandon に付く", () => {
    const d = workflowDiagram(DEFAULT_WORKFLOW, ASSIGN_KINDS);
    expect(d.exceptions.map(({ from: _from, to: _to, ...e }) => e)).toEqual([
      {
        move: "abandon",
        decide: "exceptions.abandon",
        status: { status: "abandoned", label: "states.abandoned.label", wip: null },
      },
      { move: "back", decide: "exceptions.back", status: null },
      { move: "reopen", decide: "exceptions.reopen", status: null },
    ]);
    expect(d.governance.map((g) => [g.operation, g.decide])).toEqual(
      ["delete", "config", "reassign", "epic", "create", "labels"].map((o) => [
        o,
        `governance.${o}`,
      ]),
    );
    expect(d.skip).toBe("flow.skip");
    expect(workflowDiagram(CUSTOM, ASSIGN_KINDS).exceptions[0]?.status?.wip).toBe("wip.abandoned");
  });

  it("独自の段階は after の段階の後に書いた順で入り、skip にある段階（同梱・実装・独自）は落とさずに skipped: true で返す", () => {
    const { stages } = workflowDiagram(CUSTOM, ASSIGN_KINDS);
    expect(stages.map((s) => [s.id, s.after, s.skipped])).toEqual([
      ["assign", null, false],
      ["inspect", null, false],
      ["plan", null, false],
      // 同じ after の 2 つは書いた順（security より後に書いたが、after が先の段階なので先に来る）
      ["design", "plan", true],
      ["requires", "plan", false],
      ["work", null, true],
      ["audit", null, false],
      ["security", "audit", false],
      ["release", null, false],
      ["retro", null, true],
    ]);
    // 独自の段階はどれも enter と decide の行を持つ。外した実装の段階も steps を持つ
    expect(stages.find((s) => s.id === "requires")).toMatchObject({
      enter: "flow.requires.enter",
      decide: "flow.requires",
    });
    expect(stages.find((s) => s.id === "work")?.steps).toHaveLength(11);
  });

  it.each([
    ["既定", DEFAULT_WORKFLOW],
    ["独自の段階と skip のある", CUSTOM],
    // 上限を 1 つも書かない（既定で上限のある列の行は null で残る）
    ["wip を空にした", resolveWorkflow({ wip: {} })],
  ])(
    "%s Workflow で、sections のどの行も図のちょうど 1 か所に当たり、図は sections にないキーを指さない",
    (_name, wf) => {
      const rows = workflowSections(wf)
        .flatMap((s) => s.rows)
        .map((r) => r.key);
      const keys = workflowDiagramKeys(workflowDiagram(wf, ASSIGN_KINDS));
      // 同じキーが 2 か所に出ない
      expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
      expect([...keys].sort()).toEqual([...rows].sort());
    },
  );
});

describe("権限の値ごとの効き方（decisionEffects）", () => {
  it("5 つの値を、人・エージェント・--auto の流れのエージェントに当てた結果を返す", () => {
    expect(decisionEffects().map((e) => [e.decision, e.human, e.agent, e.agent_auto])).toEqual([
      ["human_only", "allow", "reject", "reject"],
      ["always_ask", "allow", "approval", "approval"],
      ["ask_unless_auto", "allow", "approval", "allow"],
      ["anyone", "allow", "allow", "allow"],
      ["agent_only", "override", "allow", "allow"],
    ]);
  });

  it("どの値の結果も、値の判定の関数（judgeDecision）と同じ", () => {
    const effects = decisionEffects();
    expect(effects.map((e) => e.decision)).toEqual([...DECISIONS]);
    for (const e of effects) {
      expect(e.human, e.decision).toBe(judgeDecision(e.decision, "human"));
      expect(e.agent, e.decision).toBe(judgeDecision(e.decision, "agent"));
      expect(e.agent_auto, e.decision).toBe(judgeDecision(e.decision, "agent", true));
    }
  });
});
