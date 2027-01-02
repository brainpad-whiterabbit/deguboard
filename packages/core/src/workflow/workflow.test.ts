import { describe, expect, it } from "vitest";
import { z } from "zod";
import { overTestWorkflow, TEST_WORKFLOW } from "../../test/helpers/workflow.js";
import {
  ACTORS,
  BOUNDARIES,
  DECISIONS,
  FLOW_BUNDLED_STAGES,
  WORKFLOW_ITEMS,
} from "../model/workflow.js";
import { STATUSES, type Status } from "../model/common.js";
import { evaluateCondition, judgeDecision, judgeDecisions, parseCondition } from "./conditions.js";
import { RECONCILE_TRIGGERS, reconcileStatus, regressionWarnings } from "./reconcile.js";
import {
  crossedBoundaries,
  DEFAULT_WORKFLOW,
  defaultWorkflowFile,
  exceptionMoveOf,
  movePermissions,
  operationPolicy,
  requiresForTicket,
  writtenForm,
  type ResolvedWorkflow,
} from "./resolve.js";
import { validateWorkflow } from "./validate.js";

/** 定義の指摘の [code, severity] */
const found = (raw: unknown) =>
  validateWorkflow(raw, "workflow.yaml").issues.map((i) => [i.code, i.severity]);

describe("条件", () => {
  it("不明な事実は否定でも偽と読む", () => {
    expect(evaluateCondition("pr_draft", {})).toBe(false);
    expect(evaluateCondition("!pr_draft", {})).toBe(false);
    expect(evaluateCondition("!pr_draft", { pr_draft: false })).toBe(true);
    expect(parseCondition("!nope")).toBeUndefined();
  });
});

describe("権限の 5 つの値の判定（WF-1）", () => {
  it("値ごとに、人・エージェント（普段）・エージェント（聞かずに進める流れ）の結果が表のとおりになる", () => {
    const table = DECISIONS.map((d) => [
      d,
      judgeDecision(d, "human"),
      judgeDecision(d, "agent"),
      judgeDecision(d, "agent", true),
    ]);
    expect(table).toEqual([
      ["human_only", "allow", "reject", "reject"],
      ["always_ask", "allow", "approval", "approval"],
      ["ask_unless_auto", "allow", "approval", "allow"],
      ["anyone", "allow", "allow", "allow"],
      ["agent_only", "override", "allow", "allow"],
    ]);
  });

  it("照合はエージェントと同じ側に数え、聞かずに進める流れは人の結果を変えない", () => {
    for (const d of DECISIONS) {
      expect(judgeDecision(d, "reconcile"), d).toBe(judgeDecision(d, "agent"));
      expect(judgeDecision(d, "reconcile", true), d).toBe(judgeDecision(d, "agent", true));
      expect(judgeDecision(d, "human", true), d).toBe(judgeDecision(d, "human"));
    }
  });

  it("いくつかの値は、同じ主体に当てた厳しいほうの結果になる", () => {
    expect(judgeDecisions([], "agent")).toBe("allow");
    expect(judgeDecisions(["anyone", "always_ask"], "agent")).toBe("approval");
    expect(judgeDecisions(["always_ask", "human_only", "anyone"], "agent")).toBe("reject");
    expect(judgeDecisions(["anyone", "agent_only"], "human")).toBe("override");
    expect(judgeDecisions(["human_only", "agent_only"], "agent")).toBe("reject");
    expect(judgeDecisions(["ask_unless_auto", "always_ask"], "agent", true)).toBe("approval");
  });
});

describe("操作に当てる方針（operationPolicy）", () => {
  const move = (wf: ResolvedWorkflow, from: Status, to: Status) =>
    operationPolicy(wf, { command: "ticket.move", move: { from, to } });

  it("Status の動きは、abandoned へは abandon、終わった Status からは reopen、ほかの前へ進まない動きは back で、前へ進む動きは例外に当たらない", () => {
    const names = STATUSES.flatMap((from) =>
      STATUSES.filter((to) => to !== from).map((to) => [from, to, exceptionMoveOf(from, to)]),
    );
    expect(names).toEqual([
      ["todo", "in_progress", undefined],
      ["todo", "review", undefined],
      ["todo", "done", undefined],
      ["todo", "abandoned", "abandon"],
      ["in_progress", "todo", "back"],
      ["in_progress", "review", undefined],
      ["in_progress", "done", undefined],
      ["in_progress", "abandoned", "abandon"],
      ["review", "todo", "back"],
      ["review", "in_progress", "back"],
      ["review", "done", undefined],
      ["review", "abandoned", "abandon"],
      ["done", "todo", "reopen"],
      ["done", "in_progress", "reopen"],
      ["done", "review", "reopen"],
      ["done", "abandoned", "abandon"],
      ["abandoned", "todo", "reopen"],
      ["abandoned", "in_progress", "reopen"],
      ["abandoned", "review", "reopen"],
      ["abandoned", "done", "reopen"],
    ]);
    expect(exceptionMoveOf("review", "review")).toBeUndefined();
  });

  it("例外の動きは exceptions の値で、条件なしで決まる", () => {
    const wf = validateWorkflow(
      { exceptions: { abandon: "always_ask", back: "agent_only", reopen: "anyone" } },
      "x.yaml",
    ).workflow!;
    expect(move(wf, "review", "abandoned")).toEqual({
      source: "exceptions",
      name: "exceptions.abandon",
      decisions: ["always_ask"],
      requires: [],
    });
    expect(move(wf, "review", "todo")).toMatchObject({
      name: "exceptions.back",
      decisions: ["agent_only"],
    });
    expect(move(wf, "done", "review")).toMatchObject({
      name: "exceptions.reopen",
      decisions: ["anyone"],
    });
  });

  it("隣へ進む動きは、その境目の requires と decide で決まる", () => {
    expect(move(TEST_WORKFLOW, "todo", "in_progress")).toEqual({
      source: "boundaries",
      name: "boundaries todo → in_progress",
      decisions: ["ask_unless_auto"],
      requires: ["deps_done"],
    });
    expect(move(TEST_WORKFLOW, "review", "done")).toMatchObject({
      decisions: ["ask_unless_auto"],
      requires: ["pr_merged"],
    });
  });

  it("境目を飛ばす動きは、間の境目をすべて越える：条件は和になり、値は並んで厳しいほうが効く", () => {
    const wf = validateWorkflow(
      {
        boundaries: [
          { from: "todo", to: "in_progress", requires: ["deps_done"], decide: "anyone" },
          { from: "in_progress", to: "review", requires: ["branch_pushed"], decide: "human_only" },
          {
            from: "review",
            to: "done",
            requires: ["pr_merged", "deps_done"],
            decide: "always_ask",
          },
        ],
      },
      "x.yaml",
    ).workflow!;
    expect(crossedBoundaries(wf, "in_progress", "done").map((b) => b.to)).toEqual([
      "review",
      "done",
    ]);
    expect(crossedBoundaries(wf, "review", "todo")).toEqual([]);
    const skipped = move(wf, "todo", "done");
    expect(skipped).toEqual({
      source: "boundaries",
      name: "boundaries todo → in_progress, in_progress → review, review → done",
      decisions: ["anyone", "human_only", "always_ask"],
      requires: ["deps_done", "branch_pushed", "pr_merged"],
    });
    // todo → in_progress だけなら聞かずにできるエージェントも、飛ばすと human_only の境目で拒否される
    expect(judgeDecisions(move(wf, "todo", "in_progress").decisions, "agent")).toBe("allow");
    expect(judgeDecisions(skipped.decisions, "agent")).toBe("reject");
    // in_progress を越えない動き（review → done）には、手前の human_only は効かない
    expect(judgeDecisions(move(wf, "review", "done").decisions, "agent")).toBe("approval");
  });

  it("Status を変えない操作は、どれにも当たらず誰でもできる（Core の固定・flow・governance に当たる操作はまだない）", () => {
    for (const command of ["ticket.create", "ticket.update", "iteration.close", "workflow.set"]) {
      const policy = operationPolicy(DEFAULT_WORKFLOW, { command });
      expect(policy, command).toEqual({
        source: "none",
        name: "none",
        decisions: ["anyone"],
        requires: [],
      });
      for (const actor of ACTORS)
        expect(judgeDecisions(policy.decisions, actor), `${command} ${actor}`).toBe("allow");
    }
  });

  it("exceptions は boundaries より先に見る：どの動きも、例外に当たれば境目の値を使わない", () => {
    const wf = validateWorkflow(
      {
        boundaries: BOUNDARIES.map((b) => ({
          ...b,
          requires: ["pr_merged"],
          decide: "human_only",
        })),
        exceptions: { abandon: "anyone", back: "anyone", reopen: "anyone" },
      },
      "x.yaml",
    ).workflow!;
    for (const m of movePermissions(wf)) {
      const exception = exceptionMoveOf(m.from, m.to);
      expect(m.policy, `${m.from} → ${m.to}`).toMatch(
        exception ? new RegExp(`^exceptions\\.${exception}$`) : /^boundaries /,
      );
      expect([m.from, m.to, m.agent, m.requires.length > 0]).toEqual([
        m.from,
        m.to,
        exception ? "allow" : "reject",
        !exception,
      ]);
    }
  });

  it("ブランチなしで着手したチケット（in_progress・review で branch がない）には、ブランチと PR の事実の条件を当てない", () => {
    const requires = ["deps_done", "pr_merged", "!pr_draft", "branch_pushed"] as const;
    for (const status of ["in_progress", "review"] as const) {
      expect(requiresForTicket(requires, { status }), status).toEqual(["deps_done"]);
      // ブランチがあれば、どの条件も当てる
      expect(requiresForTicket(requires, { status, branch: "t1-x" }), status).toEqual(requires);
    }
    // 着手していない todo（と終わった Status）には当てたまま
    for (const status of ["todo", "done", "abandoned"] as const)
      expect(requiresForTicket(requires, { status }), status).toEqual(requires);
  });

  it("既定の Workflow の動きごとの権限（dg workflow show の moves）", () => {
    const rows = movePermissions(DEFAULT_WORKFLOW).map((m) => [
      `${m.from} → ${m.to}`,
      m.human,
      m.agent,
      m.requires.join(","),
    ]);
    expect(rows).toEqual([
      ["todo → in_progress", "allow", "approval", "deps_done"],
      ["todo → review", "allow", "approval", "deps_done"],
      ["todo → done", "allow", "approval", "deps_done,pr_merged"],
      ["todo → abandoned", "allow", "approval", ""],
      ["in_progress → todo", "allow", "allow", ""],
      ["in_progress → review", "allow", "allow", ""],
      ["in_progress → done", "allow", "approval", "pr_merged"],
      ["in_progress → abandoned", "allow", "approval", ""],
      ["review → todo", "allow", "allow", ""],
      ["review → in_progress", "allow", "allow", ""],
      ["review → done", "allow", "approval", "pr_merged"],
      ["review → abandoned", "allow", "approval", ""],
      ["done → todo", "allow", "approval", ""],
      ["done → in_progress", "allow", "approval", ""],
      ["done → review", "allow", "approval", ""],
      ["done → abandoned", "allow", "approval", ""],
      ["abandoned → todo", "allow", "approval", ""],
      ["abandoned → in_progress", "allow", "approval", ""],
      ["abandoned → review", "allow", "approval", ""],
      ["abandoned → done", "allow", "approval", ""],
    ]);
  });
});

describe("省いた項目の既定", () => {
  it("どの項目も省いた定義は指摘なしで読め、Core の既定になる", () => {
    const { issues, workflow } = validateWorkflow({}, "workflow.yaml");
    expect(issues).toEqual([]);
    expect(workflow).toEqual(DEFAULT_WORKFLOW);
    expect(workflow).toMatchObject({
      labels: {
        todo: "Todo",
        in_progress: "In Progress",
        review: "Review",
        done: "Done",
        abandoned: "Abandoned",
      },
      boundaries: [
        { from: "todo", to: "in_progress", requires: ["deps_done"], decide: "ask_unless_auto" },
        { from: "in_progress", to: "review", requires: [], decide: "anyone" },
        { from: "review", to: "done", requires: ["pr_merged"], decide: "ask_unless_auto" },
      ],
      exceptions: { abandon: "always_ask", back: "anyone", reopen: "always_ask" },
      wip: { in_progress: 5, review: 3 },
      flow: {
        stages: {
          assign: "always_ask",
          inspect: "ask_unless_auto",
          plan: "ask_unless_auto",
          audit: "always_ask",
          release: "always_ask",
          retro: "always_ask",
        },
        custom: [],
        skip: [],
      },
      governance: {
        delete: "human_only",
        config: "always_ask",
        reassign: "always_ask",
        epic: "always_ask",
        create: "always_ask",
      },
    });
    expect(workflow).not.toHaveProperty("fields");
    expect(workflow).not.toHaveProperty("transitions");
  });

  it("前の版の fields（チケットの任意フィールド）は未知の項目として警告にとどめ、読まずにほかの項目を使う", () => {
    const { issues, workflow } = validateWorkflow(
      { states: { done: { label: "Shipped" } }, fields: [{ id: "estimate", type: "number" }] },
      "workflow.yaml",
    );
    expect(issues).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "workflow_item_unknown",
        message: "Unknown item fields. It is not read",
      }),
    ]);
    expect(workflow?.labels.done).toBe("Shipped");
    expect(workflow).not.toHaveProperty("fields");
  });

  it("6 つの項目のどれを 1 つだけ省いても、省いた項目は dg init が置く既定の workflow.yaml と同じ値になる", () => {
    const bundled = defaultWorkflowFile() as Record<string, unknown>;
    const items = ["states", "boundaries", "exceptions", "wip", "flow", "governance"];
    expect(Object.keys(bundled)).toEqual(items);
    // 同梱の既定そのものも Core の既定と同じ Workflow になる
    expect(validateWorkflow(bundled, "workflow.yaml")).toMatchObject({
      issues: [],
      workflow: DEFAULT_WORKFLOW,
    });
    for (const omitted of items) {
      const { [omitted]: _omitted, ...rest } = bundled;
      const { issues, workflow } = validateWorkflow(rest, "workflow.yaml");
      expect(issues, omitted).toEqual([]);
      expect(workflow, omitted).toEqual(DEFAULT_WORKFLOW);
    }
  });

  it("書いた鍵だけが替わり、同じ項目の書いていない鍵は既定のまま。wip は書いた列だけに上限が付く", () => {
    const { issues, workflow } = validateWorkflow(
      {
        states: { review: { label: "Client Review" } },
        boundaries: [{ from: "review", to: "done", requires: ["branch_merged"] }],
        exceptions: { abandon: "anyone" },
        wip: { review: 2 },
        flow: { release: "human_only", skip: ["retro"] },
        governance: { create: "anyone" },
      },
      "workflow.yaml",
    );
    expect(issues).toEqual([]);
    expect(workflow?.labels).toMatchObject({ review: "Client Review", todo: "Todo" });
    expect(workflow?.boundaries).toEqual([
      DEFAULT_WORKFLOW.boundaries[0],
      DEFAULT_WORKFLOW.boundaries[1],
      // decide を省いた境目は、その境目の既定の値
      { from: "review", to: "done", requires: ["branch_merged"], decide: "ask_unless_auto" },
    ]);
    expect(workflow?.exceptions).toEqual({
      abandon: "anyone",
      back: "anyone",
      reopen: "always_ask",
    });
    expect(workflow?.wip).toEqual({ review: 2 });
    expect(workflow?.flow).toMatchObject({
      stages: { release: "human_only", assign: "always_ask" },
      skip: ["retro"],
    });
    expect(workflow?.governance).toMatchObject({ create: "anyone", delete: "human_only" });
  });

  it("補った Workflow を書く形に戻して読み直すと、同じ Workflow になる（workflow show の definition を workflow set に渡せる）", () => {
    const { workflow } = validateWorkflow(
      {
        states: { done: { label: "Shipped" } },
        flow: { "deploy-staging": { decide: "always_ask", after: "audit", guide: "docs/d.md" } },
        boundaries: [{ from: "review", to: "done", decide: "human_only" }],
      },
      "workflow.yaml",
    );
    const written = writtenForm(workflow!);
    // verify は既定を持たないので、場面を書いていなければ項目ごと書かない
    expect(Object.keys(written)).toEqual(WORKFLOW_ITEMS.filter((k) => k !== "verify"));
    expect(validateWorkflow(written, "workflow.yaml")).toMatchObject({ issues: [], workflow });
  });

  it("verify は書いた場面だけを持ち、既定はない。名前は 1 つでも複数でも書け、書く形に戻して読み直しても同じになる（t1668）", () => {
    expect(DEFAULT_WORKFLOW.verify).toEqual({});
    expect(writtenForm(DEFAULT_WORKFLOW)).not.toHaveProperty("verify");
    const { workflow, issues } = validateWorkflow(
      { verify: { merge: ["related", "fast"], push: "related", ready: ["fast"] } },
      "workflow.yaml",
    );
    expect(issues).toEqual([]);
    // 読んだ値は、場面の順（VERIFY_SCENES）に揃え、名前はいつも並び（1 つでも）で持つ
    expect(Object.entries(workflow!.verify)).toEqual([
      ["push", ["related"]],
      ["ready", ["fast"]],
      ["merge", ["related", "fast"]],
    ]);
    // 書く形は、名前が 1 つなら文字列、複数なら並び
    const written = writtenForm(workflow!);
    expect(Object.keys(written)).toEqual(WORKFLOW_ITEMS);
    expect(written.verify).toEqual({ push: "related", ready: "fast", merge: ["related", "fast"] });
    expect(validateWorkflow(written, "workflow.yaml")).toMatchObject({ issues: [], workflow });
    // 場面を書かない verify（{}）は、書いていないのと同じ
    expect(validateWorkflow({ verify: {} }, "workflow.yaml").workflow?.verify).toEqual({});
  });
});

describe("定義の検証（WF-3）", () => {
  it("前の版の reconcile は読まず、きっかけが Core の固定だと警告する。書いた規則は照合に効かない", () => {
    const { issues, workflow } = validateWorkflow(
      {
        reconcile: [{ when: ["branch_exists"], status: "done" }],
        states: { review: { label: "レビュー" } },
      },
      "x.yaml",
    );
    expect(issues.map((i) => [i.code, i.severity])).toEqual([["workflow_item_unknown", "warning"]]);
    expect(issues[0]?.message).toContain("reconcile is no longer read");
    expect(workflow).not.toHaveProperty("reconcile");
    expect(workflow?.labels.review).toBe("レビュー");
    // 書いた規則（branch_exists → done）ではなく、Core のきっかけ（branch_exists → in_progress）で判定する
    expect(reconcileStatus(workflow!, "in_progress", { branch_exists: true })).toEqual({
      kind: "none",
    });
  });

  it("前の版の transitions は読まず、boundaries と exceptions に書くよう警告する。ほかの項目と既定の境目は使う", () => {
    const { issues, workflow } = validateWorkflow(
      {
        transitions: [{ from: "todo", to: "in_progress", requires: ["deps_done"], by: ["human"] }],
        wip: { review: 1 },
      },
      "workflow.yaml",
    );
    expect(issues.map((i) => [i.code, i.severity])).toEqual([["workflow_item_unknown", "warning"]]);
    expect(issues[0]?.message).toContain("transitions is no longer read");
    expect(issues[0]?.message).toContain("boundaries");
    expect(workflow).not.toHaveProperty("transitions");
    expect(workflow?.wip).toEqual({ review: 1 });
    expect(workflow?.boundaries).toEqual(DEFAULT_WORKFLOW.boundaries);
  });

  it("未知の項目は警告にとどめて残りを読む。前の形の id・name・labels・steps も未知の項目になる", () => {
    const { issues, workflow } = validateWorkflow(
      {
        id: "general",
        name: "General",
        labels: { review: "Old" },
        steps: [{ id: "implement" }],
        boundries: [],
        wip: { review: 1 },
      },
      "workflow.yaml",
    );
    expect(issues.map((i) => [i.code, i.severity, i.message])).toEqual(
      ["id", "name", "labels", "steps", "boundries"].map((key) => [
        "workflow_item_unknown",
        "warning",
        `Unknown item ${key}. It is not read`,
      ]),
    );
    // 前の形の labels は読まない（表示名は states の label）
    expect(workflow?.labels.review).toBe("Review");
    expect(workflow?.wip).toEqual({ review: 1 });
  });

  it("増やした Status は名指しでエラーになる", () => {
    const { issues } = validateWorkflow(
      { states: { qa: { label: "QA" }, review: { label: "R" } } },
      "workflow.yaml",
    );
    expect(issues.map((i) => [i.code, i.severity])).toEqual([["workflow_status_unknown", "error"]]);
    expect(issues[0]?.message).toContain("Status qa does not exist");
  });

  it("3 つの境目でない組・同じ境目の重複・未知の事実はエラーになる", () => {
    expect(
      found({
        boundaries: [
          { from: "todo", to: "review" },
          { from: "review", to: "in_progress" },
          { from: "todo", to: "in_progress", requires: ["tests_pass"] },
          { from: "todo", to: "in_progress" },
        ],
      }),
    ).toEqual([
      ["workflow_boundary_unknown", "error"],
      ["workflow_boundary_unknown", "error"],
      ["workflow_condition_unknown", "error"],
      ["workflow_boundary_duplicate", "error"],
    ]);
  });

  it("未知の値・項目の中の未知の鍵・形の違いは、形の誤りの 1 件になり Workflow を返さない", () => {
    for (const raw of [
      { boundaries: [{ from: "todo", to: "in_progress", decide: "everyone" }] },
      { boundaries: [{ from: "todo", to: "in_progress", trigger: "branch_exists" }] },
      { exceptions: { abandon: "nobody" } },
      { exceptions: { skip: "anyone" } },
      { exceptions: { abandon: { from: "todo", to: "abandoned" } } },
      { governance: { purge: "human_only" } },
      { governance: { delete: "sometimes" } },
      { wip: { in_progress: 0 } },
      { wip: { qa: 2 } },
      { states: { review: { name: "R" } } },
      { flow: { assign: "everyone" } },
      // 独自の段階の形の誤りは、形の誤りに名指しの指摘が付く（下の after のテスト）
      { states: [] },
    ]) {
      const { issues, workflow } = validateWorkflow(raw, "workflow.yaml");
      expect(workflow, JSON.stringify(raw)).toBeUndefined();
      expect(
        issues.map((i) => i.code),
        JSON.stringify(raw),
      ).toEqual(["workflow_schema"]);
    }
  });

  it("verify に書けるのは 7 つの場面と config の名前だけで、ない場面とコマンド（空白や記号のある文字列・空の並び）は名指しの誤りになり Workflow を返さない（t1668・t1636）", () => {
    const problems = (raw: unknown) => {
      const { issues, workflow } = validateWorkflow(raw, "workflow.yaml");
      expect(workflow, JSON.stringify(raw)).toBeUndefined();
      expect(issues[0]?.code).toBe("workflow_schema");
      return issues.slice(1).map((i) => `${i.code} ${i.message}`);
    };
    // ない場面は受け付けない
    expect(problems({ verify: { deploy: "full" } })).toEqual([
      "workflow_verify verify.deploy: unknown scene. The scenes are push, review, ready, merge, audit, release, publish",
    ]);
    // Iteration の流れの場面（audit・release・publish）は受ける
    const iterationScenes = validateWorkflow(
      { verify: { audit: "full", release: ["full", "scan"], publish: "scan" } },
      "workflow.yaml",
    );
    expect(iterationScenes.issues).toEqual([]);
    expect(iterationScenes.workflow?.verify).toEqual({
      audit: ["full"],
      release: ["full", "scan"],
      publish: ["scan"],
    });
    // Workflow にコマンドは書けない（1 つの文字列でも、並びの中でも）。空の並びも書けない（割り当てないなら場面を省く）
    for (const command of ["mise run test", "verify:fast", "a.b", "", ["mise run test"], [], 3]) {
      const [message, ...rest] = problems({ verify: { ready: command } });
      expect(rest, JSON.stringify(command)).toEqual([]);
      expect(message, JSON.stringify(command)).toContain(
        "workflow_verify verify.ready: write one name under verify in config.yaml, or a list of them",
      );
      expect(message).toContain("A command cannot be written in the Workflow");
    }
    expect(problems({ verify: ["fast"] })).toEqual([
      "workflow_verify verify: write the scenes (push, review, ready, merge, audit, release, publish), each with one or more names under verify in config.yaml",
    ]);
    // 誤りが 2 つあれば、どちらも場所つきで出す
    expect(problems({ verify: { ready: "fast", merge: [""], deploy: "full" } })).toHaveLength(2);
  });

  it("場面の名前のうち同梱の段階でないもの（push・review・ready・merge・publish）は、独自の段階の名前に使えない（t1668・t1636）", () => {
    // audit と release は同梱の段階の名前でもあるので、段階の値として読む
    for (const scene of ["push", "review", "ready", "merge", "publish"]) {
      const { issues } = validateWorkflow(
        { flow: { [scene]: { decide: "always_ask", after: "work", guide: "docs/x.md" } } },
        "workflow.yaml",
      );
      expect(issues.map((i) => `${i.severity} ${i.code} ${i.message}`)).toEqual([
        `error workflow_flow_stage flow.${scene}: ${scene} is a scene of the verification (verify: push, review, ready, merge, audit, release, publish), so your own stage cannot use it`,
      ]);
    }
  });

  it("点検の段階の前の名前 check は、値 1 つでも独自の段階の形でも誤りにし、書き直す先を伝える（t1671）", () => {
    // 前の名前の記録は点検として数えるので、独自の段階の名前にすると記録を取り違える
    for (const value of [
      "ask_unless_auto",
      { decide: "always_ask", after: "work", guide: "docs/x.md" },
    ]) {
      const { issues } = validateWorkflow({ flow: { check: value } }, "workflow.yaml");
      expect(issues.map((i) => `${i.severity} ${i.code} ${i.message}`)).toEqual([
        "error workflow_flow_stage flow.check: check is the former name of the inspect stage, and checkpoint records under that name count as inspect. Write the value under flow.inspect, or give your own stage another name",
      ]);
    }
  });

  it("flow は同梱の段階の値・独自の段階（decide・after・guide）・skip を読み、未知の段階と skip の未知の名前をエラーにする", () => {
    const custom = { decide: "always_ask", after: "work", guide: "docs/flow/deploy.md" };
    const { issues, workflow } = validateWorkflow(
      {
        flow: { audit: "human_only", "deploy-staging": custom, skip: ["retro", "deploy-staging"] },
      },
      "workflow.yaml",
    );
    expect(issues).toEqual([]);
    // 独自の段階の省いた enter は既定で補う
    expect(workflow?.flow.custom).toEqual([{ id: "deploy-staging", ...custom, enter: "anyone" }]);
    expect(workflow?.flow.skip).toEqual(["retro", "deploy-staging"]);
    expect(workflow?.flow.stages.audit).toBe("human_only");

    // 独自の段階には decide・after・guide が要る（値だけでは同梱の段階の書き間違いと見分けられない）
    expect(found({ flow: { asign: "anyone" } })).toEqual([["workflow_flow_stage", "error"]]);
    // 同梱の段階に after・guide は書けない
    expect(found({ flow: { audit: custom } })).toEqual([["workflow_flow_stage", "error"]]);
    // work は権限の値を持たない
    expect(found({ flow: { work: "anyone" } })).toEqual([["workflow_flow_stage", "error"]]);
    expect(found({ flow: { Deploy_Staging: custom } })).toEqual([["workflow_flow_stage", "error"]]);
    expect(found({ flow: { skip: "retro" } })).toEqual([["workflow_schema", "error"]]);
    expect(found({ flow: { skip: ["nope"] } })).toEqual([["workflow_flow_skip", "error"]]);
    expect(found({ flow: { assign: ["retro"] } })).toEqual([["workflow_flow_stage", "error"]]);
  });

  it("同梱の段階は値 1 つ（decide の省略形）でも {enter, decide} でも読め、省いた鍵は既定になる。独自の段階も enter を持てる", () => {
    const { issues, workflow } = validateWorkflow(
      {
        flow: {
          // 値 1 つ：decide の省略形。enter は既定
          assign: "human_only",
          // 2 つとも書く
          inspect: { enter: "always_ask", decide: "anyone" },
          // 片方だけ書く：もう片方は既定
          audit: { enter: "human_only" },
          release: { decide: "agent_only" },
          retro: {},
          // enter を持たない plan も decide は鍵で書ける
          plan: { decide: "human_only" },
          verify: { enter: "ask_unless_auto", decide: "anyone", after: "work", guide: "docs/v.md" },
        },
      },
      "workflow.yaml",
    );
    expect(issues).toEqual([]);
    const d = DEFAULT_WORKFLOW.flow;
    expect(workflow?.flow.stages).toEqual({
      assign: "human_only",
      inspect: "anyone",
      plan: "human_only",
      audit: d.stages.audit,
      release: "agent_only",
      retro: d.stages.retro,
    });
    expect(workflow?.flow.enter).toEqual({
      assign: "anyone",
      inspect: "always_ask",
      audit: "human_only",
      release: d.enter.release,
      retro: "anyone",
    });
    expect(workflow?.flow.custom).toEqual([
      {
        id: "verify",
        enter: "ask_unless_auto",
        decide: "anyone",
        after: "work",
        guide: "docs/v.md",
      },
    ]);
    // 2 つの書き方は同じ Workflow になる
    expect(validateWorkflow({ flow: { assign: "human_only" } }, "workflow.yaml").workflow).toEqual(
      validateWorkflow({ flow: { assign: { decide: "human_only" } } }, "workflow.yaml").workflow,
    );
    // 既定の enter は、見直しとリリースが ask_unless_auto（エージェントは聞いてから入り、--auto の流れでは聞かずに入る）、ほかは anyone
    expect(d.enter).toEqual({
      assign: "anyone",
      inspect: "anyone",
      audit: "ask_unless_auto",
      release: "ask_unless_auto",
      retro: "anyone",
    });
  });

  it("書く形（workflow show の definition）は、enter が既定と違う段階だけを {enter, decide} と enter つきで書き、ほかは enter を書かない", () => {
    const { workflow } = validateWorkflow(
      {
        flow: {
          audit: { enter: "human_only" },
          // 既定と同じ enter を書いても、書く形では省く
          release: { enter: DEFAULT_WORKFLOW.flow.enter.release, decide: "human_only" },
          verify: { decide: "anyone", after: "work", guide: "docs/v.md" },
          deploy: { enter: "always_ask", decide: "anyone", after: "audit", guide: "docs/d.md" },
        },
      },
      "workflow.yaml",
    );
    const d = DEFAULT_WORKFLOW.flow.stages;
    const written = writtenForm(workflow!);
    expect(written.flow).toEqual({
      assign: d.assign,
      inspect: d.inspect,
      plan: d.plan,
      audit: { enter: "human_only", decide: d.audit },
      release: "human_only",
      retro: d.retro,
      verify: { decide: "anyone", after: "work", guide: "docs/v.md" },
      deploy: { enter: "always_ask", decide: "anyone", after: "audit", guide: "docs/d.md" },
      skip: [],
    });
    // 省いた enter は読み直すと既定に戻るので、同じ Workflow になる
    expect(validateWorkflow(written, "workflow.yaml")).toMatchObject({ issues: [], workflow });
  });

  it("enter を書いていないボードの書く形（dg init の既定のファイルを含む）は、enter を知らない版（v1.10.0）の flow の形で読める", () => {
    // v1.10.0 の workflowDefinitionSchema の flow の写し（packages/core/src/model/workflow.ts）。同梱の段階は値 1 つだけで、
    // 独自の段階は decide・after・guide だけの strictObject。この版は {enter, decide} も独自の段階の enter も形の誤りにする
    const decision = z.enum(DECISIONS);
    const v1_10_0Flow = z.record(
      z.string(),
      z.union([
        decision,
        z.strictObject({
          decide: decision,
          after: z.enum(FLOW_BUNDLED_STAGES),
          guide: z.string().min(1),
        }),
        z.array(z.string()),
      ]),
    );
    expect(v1_10_0Flow.safeParse(defaultWorkflowFile().flow).success).toBe(true);
    const { workflow } = validateWorkflow(
      {
        flow: {
          release: "human_only",
          verify: { decide: "anyone", after: "work", guide: "docs/v.md" },
          skip: ["retro"],
        },
      },
      "workflow.yaml",
    );
    expect(v1_10_0Flow.safeParse(writtenForm(workflow!).flow).success).toBe(true);
    // 既定と違う enter は書くしかなく、その版では読めない（利用者向けの文書が言う）
    const changed = validateWorkflow({ flow: { audit: { enter: "anyone" } } }, "workflow.yaml");
    expect(v1_10_0Flow.safeParse(writtenForm(changed.workflow!).flow).success).toBe(false);
  });

  it("plan と work に書いた enter・enter の未知の値・同梱の段階の知らない鍵と after・guide・独自の段階の鍵の不足を、名指しで誤りにする", () => {
    const messages = (raw: unknown) =>
      validateWorkflow(raw, "workflow.yaml")
        .issues.filter((i) => i.code === "workflow_flow_stage")
        .map((i) => i.message);
    const noEnter = (stage: string) =>
      `flow.${stage}.enter: the ${stage} stage has no enter to set. enter is for assign, inspect, audit, release, retro, and your own stages`;
    expect(messages({ flow: { plan: { enter: "anyone" } } })).toEqual([noEnter("plan")]);
    expect(messages({ flow: { plan: { enter: "anyone", decide: "human_only" } } })).toEqual([
      noEnter("plan"),
    ]);
    expect(messages({ flow: { work: { enter: "anyone" } } })).toEqual([noEnter("work")]);
    // work は decide も持たない
    expect(messages({ flow: { work: { decide: "anyone" } } })).toEqual([
      "flow.work: the work stage has no value to set",
    ]);
    // 形の誤り（未知の値・知らない鍵）には、どの鍵かの指摘が付く
    const values = "human_only, always_ask, ask_unless_auto, anyone, agent_only";
    for (const [raw, message] of [
      [{ flow: { audit: { enter: "everyone" } } }, `flow.audit.enter: write one of ${values}`],
      [
        { flow: { verify: { enter: 1, decide: "anyone", after: "work", guide: "docs/v.md" } } },
        `flow.verify.enter: write one of ${values}`,
      ],
      [
        { flow: { audit: { enter: "anyone", entry: "anyone" } } },
        "flow.audit: unknown entry. A bundled stage takes a value, or enter and decide",
      ],
      // 同梱の段階に書いた after・guide は、独自の段階の形にも合わないので形の検査だけが落ちる。書いた鍵を名指しする
      [
        { flow: { assign: { enter: "anyone", after: "work" } } },
        "flow.assign: after is for your own stages. A bundled stage takes a value, or enter and decide",
      ],
      [
        { flow: { audit: { decide: "anyone", guide: "docs/a.md" } } },
        "flow.audit: guide is for your own stages. A bundled stage takes a value, or enter and decide",
      ],
      [
        { flow: { inspect: { after: "work", guide: "docs/c.md" } } },
        "flow.inspect: after and guide are for your own stages. A bundled stage takes a value, or enter and decide",
      ],
    ] as const) {
      const { issues, workflow } = validateWorkflow(raw, "workflow.yaml");
      expect(workflow, message).toBeUndefined();
      expect(issues.map((i) => [i.code, i.message])).toEqual([
        ["workflow_schema", "The Workflow definition has the wrong shape"],
        ["workflow_flow_stage", message],
      ]);
    }
    // 独自の段階の形に合うと形の検査は通り、同じ文で指摘する
    expect(
      messages({ flow: { audit: { decide: "anyone", after: "work", guide: "docs/a.md" } } }),
    ).toEqual([
      "flow.audit: after and guide are for your own stages. A bundled stage takes a value, or enter and decide",
    ]);
    // enter・decide だけでは独自の段階にならない
    expect(messages({ flow: { verify: { enter: "anyone" } } })).toEqual([
      "flow.verify: your own stage needs decide, after, guide",
    ]);
  });

  it("独自の段階の after に書けるのは同梱の段階（work を含む）だけで、decide・after・guide の誤りを名指しで指摘する", () => {
    const stage = (over: Record<string, unknown>) => ({
      flow: {
        "deploy-staging": {
          decide: "always_ask",
          after: "audit",
          guide: "docs/deploy.md",
          ...over,
        },
        verify: { decide: "anyone", after: "work", guide: "docs/verify.md" },
      },
    });
    const messages = (raw: unknown) =>
      validateWorkflow(raw, "workflow.yaml")
        .issues.filter((i) => i.code === "workflow_flow_stage")
        .map((i) => i.message);
    for (const after of FLOW_BUNDLED_STAGES) expect(found(stage({ after })), after).toEqual([]);
    // 独自の段階の名前・dg flow next が返すほかの名前（close・stop）・知らない名前は書けない
    for (const after of ["verify", "close", "stop", "nope", 1]) {
      const { issues, workflow } = validateWorkflow(stage({ after }), "workflow.yaml");
      expect(workflow, String(after)).toBeUndefined();
      expect(issues.map((i) => [i.code, i.severity])).toEqual([
        ["workflow_schema", "error"],
        ["workflow_flow_stage", "error"],
      ]);
      expect(issues[1]!.message).toContain(
        "flow.deploy-staging.after: write one of the bundled stages (assign, inspect, plan, work, audit, release, retro)",
      );
    }
    expect(messages(stage({ decide: "sometimes" }))).toEqual([
      "flow.deploy-staging.decide: write one of human_only, always_ask, ask_unless_auto, anyone, agent_only",
    ]);
    expect(messages(stage({ guide: "" }))).toEqual([
      "flow.deploy-staging.guide: write the path of the document of the stage's steps, relative to the repository",
    ]);
    expect(messages({ flow: { "deploy-staging": { decide: "always_ask" } } })).toEqual([
      "flow.deploy-staging: your own stage needs after, guide",
    ]);
    // 形の正しい Workflow には足さない
    expect(messages(stage({}))).toEqual([]);
  });

  it("独自の段階の名前は小文字・数字・- だけで、dg flow next が自分で返す close・stop は使えない", () => {
    const custom = { decide: "always_ask", after: "work", guide: "docs/flow/deploy.md" };
    for (const name of ["deploy-staging", "deploy2", "2nd-check", "a"])
      expect(found({ flow: { [name]: custom } }), name).toEqual([]);
    // 先頭の - も受けない（dg checkpoint <名前> でオプションと読まれる）
    for (const name of ["Deploy", "deploy_staging", "deploy staging", "-deploy", "デプロイ", "a.b"])
      expect(found({ flow: { [name]: custom } }), name).toEqual([["workflow_flow_stage", "error"]]);
    for (const name of ["close", "stop"])
      expect(found({ flow: { [name]: custom } }), name).toEqual([["workflow_flow_stage", "error"]]);
  });
});

describe("照合", () => {
  // 土台の Workflow（helpers/workflow.ts。Core の既定を変えても落ちないようにテストが書いた値）
  const sd = TEST_WORKFLOW;
  const withBoundaries = (boundaries: unknown[]) =>
    validateWorkflow(overTestWorkflow({ boundaries }), "workflow.yaml").workflow!;

  it("きっかけは Core の固定：ブランチができた → in_progress、下書きでない PR が開いた → review、PR かブランチがマージされた → done", () => {
    expect(RECONCILE_TRIGGERS).toEqual([
      { when: ["pr_merged"], status: "done" },
      { when: ["branch_merged"], status: "done" },
      { when: ["pr_open", "!pr_draft"], status: "review" },
      { when: ["branch_exists"], status: "in_progress" },
    ]);
    expect(DEFAULT_WORKFLOW).not.toHaveProperty("reconcile");
    expect(reconcileStatus(sd, "todo", { branch_exists: true, deps_done: true })).toEqual({
      kind: "advance",
      to: "in_progress",
      trigger: { when: ["branch_exists"], status: "in_progress" },
    });
  });

  it("PR を使わない進め方（PR のないチケット）は、PR を使う進め方と同じ Workflow のまま、ブランチのマージで review からも in_progress からも done に進む", () => {
    // gh がなく PR の事実が不明のときも、gh が「PR はない」と答えたとき（PR の事実がどれも偽）も同じ
    for (const prFacts of [{}, { pr_open: false, pr_draft: false, pr_merged: false }]) {
      for (const from of ["review", "in_progress"] as const) {
        expect(
          reconcileStatus(sd, from, { branch_exists: true, branch_merged: true, ...prFacts }),
          from,
        ).toMatchObject({
          kind: "advance",
          to: "done",
          trigger: { when: ["branch_merged"] },
        });
      }
    }
    // マージされていなければ進まない
    expect(reconcileStatus(sd, "review", { branch_exists: true })).toEqual({ kind: "none" });
  });

  it("PR のあるチケットには requires の PR の事実を当て、PR がマージされていなければブランチのマージだけでは done に進めない", () => {
    expect(
      reconcileStatus(
        sd,
        "review",
        { branch_merged: true, pr_open: true, pr_merged: false },
        { pr: 7 },
      ),
    ).toMatchObject({
      kind: "blocked",
      to: "done",
      policy: "boundaries review → done",
      unmet: ["pr_merged"],
      humanOnly: false,
    });
    // gh が「その番号の PR はない」と答えた（PR の事実がどれも偽）ときも、読めた事実として当てる
    expect(
      reconcileStatus(
        sd,
        "review",
        { branch_merged: true, pr_open: false, pr_draft: false, pr_merged: false },
        { pr: 7 },
      ),
    ).toMatchObject({ kind: "blocked", unmet: ["pr_merged"] });
  });

  it("PR の番号があっても PR の事実を読めなかった（gh がない・失敗した）チケットは、PR のないチケットと同じに、ブランチのマージで done に進む（ST-6）", () => {
    for (const from of ["review", "in_progress"] as const) {
      expect(
        reconcileStatus(sd, from, { branch_exists: true, branch_merged: true }, { pr: 7 }),
        from,
      ).toMatchObject({ kind: "advance", to: "done", trigger: { when: ["branch_merged"] } });
    }
    // PR の事実でない条件は当てたまま
    const wf = withBoundaries([
      { from: "review", to: "done", requires: ["pr_merged", "branch_pushed"] },
    ]);
    expect(reconcileStatus(wf, "review", { branch_merged: true }, { pr: 7 })).toMatchObject({
      kind: "blocked",
      unmet: ["branch_pushed"],
    });
    // マージされていなければ進まない
    expect(reconcileStatus(sd, "review", { branch_exists: true }, { pr: 7 })).toEqual({
      kind: "none",
    });
  });

  it("squash マージ（pr_merged だけが真でブランチは消えた）でも review → done に進む", () => {
    expect(
      reconcileStatus(
        sd,
        "review",
        { branch_exists: false, branch_merged: false, pr_merged: true, pr_open: false },
        { pr: 7 },
      ),
    ).toMatchObject({
      kind: "advance",
      to: "done",
    });
  });

  it("in_progress から PR が開いていれば review に進み、draft なら進まない", () => {
    expect(
      reconcileStatus(
        sd,
        "in_progress",
        { branch_exists: true, pr_open: true, pr_draft: false },
        { pr: 7 },
      ),
    ).toMatchObject({ kind: "advance", to: "review" });
    expect(
      reconcileStatus(sd, "in_progress", { branch_exists: true, pr_open: true }, { pr: 7 }),
    ).toMatchObject({ kind: "none" });
  });

  it("越える境目の requires を満たすときだけ進める。飛ばす動きは間の境目の requires がすべて効く", () => {
    // 既定の todo → in_progress は deps_done。依存が終わっていなければ、ブランチがあっても進めない
    expect(reconcileStatus(sd, "todo", { branch_exists: true, deps_done: false })).toEqual({
      kind: "blocked",
      to: "in_progress",
      trigger: { when: ["branch_exists"], status: "in_progress" },
      policy: "boundaries todo → in_progress",
      unmet: ["deps_done"],
      humanOnly: false,
    });
    // 不明な事実は偽と読む
    expect(reconcileStatus(sd, "todo", { branch_exists: true })).toMatchObject({
      kind: "blocked",
      unmet: ["deps_done"],
    });
    const wf = withBoundaries([
      { from: "in_progress", to: "review", requires: ["branch_pushed"] },
      { from: "review", to: "done", requires: ["pr_merged"] },
    ]);
    const merged = { pr_merged: true, pr_open: false };
    // in_progress → done は in_progress → review の requires も越える
    expect(
      reconcileStatus(wf, "in_progress", { ...merged, branch_pushed: false }, { pr: 7 }),
    ).toMatchObject({
      kind: "blocked",
      to: "done",
      policy: "boundaries in_progress → review, review → done",
      unmet: ["branch_pushed"],
    });
    expect(
      reconcileStatus(wf, "in_progress", { ...merged, branch_pushed: true }, { pr: 7 }),
    ).toMatchObject({ kind: "advance", to: "done" });
    // review からは review → done の requires だけ
    expect(
      reconcileStatus(wf, "review", { ...merged, branch_pushed: false }, { pr: 7 }),
    ).toMatchObject({ kind: "advance", to: "done" });
  });

  it("エージェントの側として decide を当て、human_only の境目は越えない。人の承認を求める値は、事実を作る操作が判定を済ませているので止めない", () => {
    const merged = { pr_merged: true, pr_open: false };
    const decided = (decide: string) =>
      reconcileStatus(
        withBoundaries([{ from: "review", to: "done", requires: ["pr_merged"], decide }]),
        "review",
        merged,
        { pr: 7 },
      );
    expect(decided("human_only")).toMatchObject({
      kind: "blocked",
      to: "done",
      policy: "boundaries review → done",
      unmet: [],
      humanOnly: true,
    });
    for (const decide of ["always_ask", "ask_unless_auto", "anyone", "agent_only"])
      expect(decided(decide), decide).toMatchObject({ kind: "advance", to: "done" });
    // 飛ばす動きは、間の境目の厳しいほうの値が効く
    const wf = withBoundaries([{ from: "in_progress", to: "review", decide: "human_only" }]);
    expect(reconcileStatus(wf, "in_progress", merged, { pr: 7 })).toMatchObject({
      kind: "blocked",
      humanOnly: true,
    });
    expect(reconcileStatus(wf, "review", merged, { pr: 7 })).toMatchObject({ kind: "advance" });
  });

  it("照合は前進だけで、done・abandoned は動かさず、手前を指すきっかけでは書き換えない", () => {
    expect(reconcileStatus(sd, "done", { branch_exists: true })).toEqual({ kind: "terminal" });
    expect(reconcileStatus(sd, "abandoned", { branch_merged: true })).toEqual({ kind: "terminal" });
    expect(reconcileStatus(sd, "review", { branch_exists: true, pr_open: false })).toEqual({
      kind: "none",
    });
  });

  it("消えたブランチと閉じた PR は警告だけ返す", () => {
    expect(regressionWarnings("in_progress", { branch_exists: false })).toHaveLength(1);
    expect(
      regressionWarnings("review", { branch_exists: true, pr_open: false, pr_merged: false }),
    ).toHaveLength(1);
    expect(regressionWarnings("review", { branch_exists: true })).toEqual([]);
    // PR がまだないだけなら閉じた PR ではない
    expect(
      regressionWarnings(
        "review",
        { branch_exists: true, pr_open: false, pr_merged: false },
        { prMissing: true },
      ),
    ).toEqual([]);
    expect(regressionWarnings("done", { branch_exists: false })).toEqual([]);
  });
});
