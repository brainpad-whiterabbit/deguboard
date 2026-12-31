// 遷移の権限の組み合わせ（今の状態 × 移る先 × 主体 × 方針の値 × 承認の渡し方）を、git なしで確かめる（WF-1・WF-9・EX-7。test/viewpoints.yaml の
// フレーム「遷移の権限」）。期待する値は製品の表や関数から計算せず、ここに書く（同じ誤りが両方に入らないように）。
// 判定の結果が保存（コミットの文）と gh の呼び出し（PR のコメント）につながることは、commands-flow-ticket.test.ts と pr.test.ts の代表の件が見る。
// 値 1 つを主体に当てる表（judgeDecision）と、方針の引き方の細部（operationPolicy）は workflow/workflow.test.ts にもある

import { describe, expect, it } from "vitest";
import { overTestWorkflow } from "../../test/helpers/workflow.js";
import { DeguboardError } from "../errors.js";
import type { Status } from "../model/common.js";
import type { Ticket } from "../model/ticket.js";
import { workflowDefinitionSchema, type Condition, type Decision } from "../model/workflow.js";
import type { Facts } from "../workflow/conditions.js";
import { operationPolicy, resolveWorkflow, type OperationPolicy } from "../workflow/resolve.js";
import { advancePolicy } from "./advance.js";
import type { ActorInfo, CommandContext } from "./define.js";
import {
  approverOf,
  grantedNote,
  hasRecord,
  rejectUnjudgedAuto,
  requirePermission,
  type PermissionInput,
} from "./permission.js";

/** 人（eiki）と、別のユーザのエージェント（claude/agent）。agent の --approved-by human は claude になる */
const HUMAN: ActorInfo = { kind: "human", user: "eiki", userSource: "flag", id: "eiki" };
const AGENT: ActorInfo = { kind: "agent", user: "claude", userSource: "flag", id: "claude/agent" };

/** 判定が読むのは主体だけ（ストアも git も読まない）ので、主体だけの文脈を渡す */
const ctxOf = (actor: ActorInfo) => ({ actor }) as unknown as CommandContext;
const human = ctxOf(HUMAN);
const agent = ctxOf(AGENT);

/** 値 1 つ・条件なしの方針（境目 1 つを越える動き・例外の動きに当たる） */
const policyOf = (
  decisions: readonly Decision[],
  requires: readonly Condition[] = [],
): OperationPolicy => ({ source: "boundaries", name: "P", decisions, requires });

/** 投げられた dg のエラー。通れば undefined */
function errorOf(run: () => unknown): DeguboardError | undefined {
  try {
    run();
    return undefined;
  } catch (e) {
    if (e instanceof DeguboardError) return e;
    throw e;
  }
}

/** 拒否の種類。文の先頭で見分ける（文の全体と案内は下の「拒否の文と案内」で確かめる） */
const KINDS: ReadonlyArray<[string, RegExp]> = [
  ["asks", /^(The Workflow|dg) asks for a person's approval for /],
  ["limits", /^(The Workflow|dg) limits .* to a person /],
  ["leaves", /^(The Workflow|dg) leaves .* to an agent /],
  ["not-auto-place", /^--auto goes ahead without asking only where the value is ask_unless_auto, /],
  ["agent-override", /^--override is for a person only/],
  ["unmet", /^The conditions for .* are not met: /],
  ["auto-by-human", /^--auto is for an agent /],
  ["auto-combined", /^--auto cannot be combined /],
  ["approver-is-agent", /^--approved-by takes the person who approved /],
];

/**
 * 方針を主体と入力に当てた結果を 1 語にする。通れば passed（記録が残るときは、承認者・--auto・強制の理由を続ける）、
 * 拒否なら種類の名前（VALIDATION_FAILED は頭に invalid: を付ける）
 */
function attempt(
  ctx: CommandContext,
  policy: OperationPolicy,
  input: PermissionInput = {},
  facts?: Facts,
): string {
  let granted;
  try {
    granted = requirePermission(ctx, policy, input, "moving t1", { facts });
  } catch (e) {
    if (!(e instanceof DeguboardError)) throw e;
    const kind = KINDS.find(([, pattern]) => pattern.test(e.message))?.[0] ?? e.message;
    if (e.code === "VALIDATION_FAILED") return `invalid:${kind}`;
    expect(e.code, e.message).toBe("TRANSITION_REJECTED");
    return kind;
  }
  return [
    "passed",
    ...(granted.approver !== null ? [`approver=${granted.approver}`] : []),
    ...(granted.auto ? ["auto"] : []),
    ...(granted.override !== null ? [`override=${granted.override}`] : []),
  ].join(" ");
}

describe("方針の値 × 主体 × 承認の渡し方（requirePermission。WF-1・EX-7）", () => {
  const approved = "passed approver=claude";
  const forced = "passed override=急ぎ";

  it("5 つの値ごとに、人・人の強制・エージェント・人の承認つき・--auto の結果が表のとおりになる", () => {
    // [値, 人, 人（--override）, エージェント, エージェント（--approved-by human）, エージェント（--auto）]
    const expected = [
      ["human_only", "passed", forced, "limits", "limits", "not-auto-place"],
      ["always_ask", "passed", forced, "asks", approved, "not-auto-place"],
      ["ask_unless_auto", "passed", forced, "asks", approved, "passed approver=claude/agent auto"],
      ["anyone", "passed", forced, "passed", approved, "not-auto-place"],
      ["agent_only", "leaves", forced, "passed", approved, "not-auto-place"],
    ] as const;
    const actual = expected.map(([decide]) => {
      const policy = policyOf([decide]);
      return [
        decide,
        attempt(human, policy),
        attempt(human, policy, { override: "急ぎ" }),
        attempt(agent, policy),
        attempt(agent, policy, { approved_by: "human" }),
        attempt(agent, policy, { auto: true }),
      ];
    });
    expect(actual).toEqual(expected);
  });

  it("値によらず拒む渡し方：エージェントの --override、人の --auto、--auto と承認・強制の併用、--approved-by にエージェントの ID", () => {
    const all = ["human_only", "always_ask", "ask_unless_auto", "anyone", "agent_only"] as const;
    for (const decide of all) {
      const policy = policyOf([decide]);
      const results = [
        attempt(agent, policy, { override: "急ぎ" }),
        attempt(agent, policy, { override: "急ぎ", approved_by: "human" }),
        attempt(agent, policy, { override: "急ぎ", auto: true }),
        attempt(human, policy, { auto: true }),
        attempt(human, policy, { auto: true, override: "急ぎ" }),
        attempt(agent, policy, { auto: true, approved_by: "human" }),
        attempt(agent, policy, { approved_by: "agent" }),
        attempt(agent, policy, { approved_by: "eiki/agent" }),
        attempt(human, policy, { approved_by: "agent" }),
      ];
      expect(results, decide).toEqual([
        "agent-override",
        "agent-override",
        "agent-override",
        "invalid:auto-by-human",
        "invalid:auto-by-human",
        "invalid:auto-combined",
        "invalid:approver-is-agent",
        "invalid:approver-is-agent",
        "invalid:approver-is-agent",
      ]);
    }
  });

  it("承認者は human なら自分のユーザ本人、ユーザ名ならその人になり、承認の要らない値や人の操作に渡しても記録に残る", () => {
    expect(attempt(agent, policyOf(["always_ask"]), { approved_by: "eiki" })).toBe(
      "passed approver=eiki",
    );
    expect(attempt(agent, policyOf(["anyone"]), { approved_by: "eiki" })).toBe(
      "passed approver=eiki",
    );
    expect(attempt(human, policyOf(["always_ask"]), { approved_by: "human" })).toBe(
      "passed approver=eiki",
    );
    expect(attempt(human, policyOf(["anyone"]), { approved_by: "bob" })).toBe(
      "passed approver=bob",
    );
    // 人の強制と承認者は一緒に残る。agent_only を人が越えるのは --override だけで、承認者だけでは越えない
    expect(attempt(human, policyOf(["agent_only"]), { approved_by: "bob" })).toBe("leaves");
    expect(attempt(human, policyOf(["agent_only"]), { approved_by: "bob", override: "急ぎ" })).toBe(
      "passed approver=bob override=急ぎ",
    );
    expect(approverOf(agent, undefined, "x")).toBeNull();
    expect(approverOf(agent, "human", "x")).toBe("claude");
    expect(approverOf(human, "human", "x")).toBe("eiki");
  });

  it("いくつかの値（境目を飛ばす動き）は厳しいほうが効き、--auto は人の承認を求める値が ask_unless_auto だけのときに効く", () => {
    // [値の並び, 人, エージェント, エージェント（--approved-by human）, エージェント（--auto）]
    const auto = "passed approver=claude/agent auto";
    const expected = [
      [["anyone", "human_only"], "passed", "limits", "limits", "not-auto-place"],
      [["human_only", "anyone"], "passed", "limits", "limits", "not-auto-place"],
      [["ask_unless_auto", "always_ask"], "passed", "asks", approved, "not-auto-place"],
      [["always_ask", "ask_unless_auto"], "passed", "asks", approved, "not-auto-place"],
      [["ask_unless_auto", "anyone"], "passed", "asks", approved, auto],
      [["anyone", "ask_unless_auto", "agent_only"], "leaves", "asks", approved, auto],
      [["ask_unless_auto", "ask_unless_auto"], "passed", "asks", approved, auto],
      [["anyone", "agent_only"], "leaves", "passed", approved, "not-auto-place"],
      [["always_ask", "human_only", "agent_only"], "leaves", "limits", "limits", "not-auto-place"],
    ] as const;
    const actual = expected.map(([decisions]) => {
      const policy = policyOf(decisions);
      return [
        decisions,
        attempt(human, policy),
        attempt(agent, policy),
        attempt(agent, policy, { approved_by: "human" }),
        attempt(agent, policy, { auto: true }),
      ];
    });
    expect(actual).toEqual(expected);
  });
});

describe("越える条件（requires）と事実", () => {
  const policy = policyOf(["ask_unless_auto"], ["deps_done", "!pr_draft"]);
  const met = { deps_done: true, pr_draft: false };

  it("事実を渡さない操作（pr ready・pr merge）は条件を見ず、渡した操作はすべての条件を満たすときだけ通る。不明な事実は否定でも満たさない", () => {
    expect(attempt(human, policy)).toBe("passed");
    expect(attempt(human, policy, {}, met)).toBe("passed");
    expect(attempt(human, policy, {}, { deps_done: false, pr_draft: false })).toBe("unmet");
    expect(attempt(human, policy, {}, { deps_done: true, pr_draft: true })).toBe("unmet");
    expect(attempt(human, policy, {}, { deps_done: true })).toBe("unmet");
    expect(attempt(human, policy, {}, {})).toBe("unmet");
    // 条件のない方針は、事実が空でも通る
    expect(attempt(human, policyOf(["anyone"]), {}, {})).toBe("passed");
  });

  it("満たさない条件は人の強制（--override）だけが越え、人の承認も --auto も越えない。承認が要る値では、条件より先に承認を求める", () => {
    const unmetFacts = { deps_done: false };
    expect(attempt(human, policy, { override: "急ぎ" }, unmetFacts)).toBe("passed override=急ぎ");
    expect(attempt(agent, policy, {}, unmetFacts)).toBe("asks");
    expect(attempt(agent, policy, { approved_by: "human" }, unmetFacts)).toBe("unmet");
    expect(attempt(agent, policy, { auto: true }, unmetFacts)).toBe("unmet");
    expect(attempt(agent, policy, { approved_by: "human" }, met)).toBe("passed approver=claude");
    expect(attempt(agent, policy, { auto: true }, met)).toBe("passed approver=claude/agent auto");
    // 拒む値は、条件を満たしていても拒む
    expect(attempt(agent, policyOf(["human_only"], ["deps_done"]), {}, met)).toBe("limits");
  });

  it("満たさない条件だけを方針の名前と並べ、進め方を人（CLI の --override）とエージェント（人に頼む）で言い分ける", () => {
    const byHuman = errorOf(() =>
      requirePermission(human, policy, {}, "moving t1 from todo to in_progress", {
        facts: { deps_done: false },
      }),
    );
    expect(byHuman).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The conditions for moving t1 from todo to in_progress are not met: deps_done, !pr_draft (requires of P)",
      detail:
        'To go ahead anyway, run the command from the dg CLI with --override "reason" (the board cannot pass it)',
    });
    const byAgent = errorOf(() =>
      requirePermission(agent, policy, { approved_by: "human" }, "moving t1", {
        facts: { deps_done: true, pr_draft: true },
      }),
    );
    expect(byAgent).toMatchObject({
      message: "The conditions for moving t1 are not met: !pr_draft (requires of P)",
      detail: 'Only a person can go ahead without them, with --override "reason"',
    });
  });
});

describe("拒否の文と案内", () => {
  const named = (decisions: readonly Decision[], over: Partial<OperationPolicy> = {}) => ({
    ...policyOf(decisions),
    name: "boundaries review → done",
    ...over,
  });
  const what = "moving t1 from review to done";
  const reject = (ctx: CommandContext, policy: OperationPolicy, input: PermissionInput = {}) =>
    errorOf(() => requirePermission(ctx, policy, input, what));

  it("承認を求める文は方針の名前と値を出し、--auto の道は ask_unless_auto だけに案内する。操作ごとの案内（note）は文の終わりに足す", () => {
    const always = reject(agent, named(["always_ask"]));
    expect(always).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow asks for a person's approval for moving t1 from review to done (boundaries review → done: always_ask)",
      detail:
        "Ask a person, and only when the person approves, run the command again with --approved-by human. A person's instruction to do exactly this counts as the approval. Never pass --approved-by without it",
    });
    const unless = reject(agent, named(["ask_unless_auto"]));
    expect(unless!.message).toBe(
      "The Workflow asks for a person's approval for moving t1 from review to done (boundaries review → done: ask_unless_auto)",
    );
    expect(unless!.detail).toBe(
      "Ask a person, and only when the person approves, run the command again with --approved-by human. A person's instruction to do exactly this counts as the approval. Never pass --approved-by without it. In a flow that a person started with --auto (dg flow next --auto), run the command again with --auto instead, which goes ahead without asking and records the agent as the approver",
    );
    const noted = errorOf(() =>
      requirePermission(agent, named(["always_ask"]), {}, what, { note: "Tell the person why" }),
    );
    expect(noted!.detail).toMatch(/Never pass --approved-by without it\. Tell the person why$/);
  });

  it("人だけに限る文と、エージェントに任せる文は、頼む相手と越え方を案内する。飛ばす動きは値を並べて出す", () => {
    expect(
      reject(agent, named(["human_only", "anyone"], { name: "boundaries a → b, b → c" })),
    ).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow limits moving t1 from review to done to a person (boundaries a → b, b → c: human_only, anyone)",
      detail: "Ask a person to run the command (without --actor agent)",
    });
    expect(reject(human, named(["agent_only"]))).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow leaves moving t1 from review to done to an agent (boundaries review → done: agent_only)",
      detail: 'A person can force it with --override "reason"',
    });
    expect(reject(agent, named(["anyone"]), { override: "急ぎ" })).toMatchObject({
      code: "TRANSITION_REJECTED",
      message: "--override is for a person only, and an agent cannot use it",
      detail:
        "Ask a person to run the command with --override and the reason (without --actor agent)",
    });
  });

  it("効かない場面の --auto は、付けなければどうなるか（聞かない・承認が要る・人だけ）で案内を分ける", () => {
    const message = (value: string) =>
      `--auto goes ahead without asking only where the value is ask_unless_auto, and moving t1 from review to done is not such a place (boundaries review → done: ${value})`;
    const auto = { auto: true };
    expect(reject(agent, named(["anyone"]), auto)).toMatchObject({
      code: "TRANSITION_REJECTED",
      message: message("anyone"),
      detail: "No approval is asked here, so run the command again without --auto",
    });
    expect(reject(agent, named(["agent_only"]), auto)!.detail).toBe(
      "No approval is asked here, so run the command again without --auto",
    );
    expect(reject(agent, named(["always_ask"]), auto)).toMatchObject({
      message: message("always_ask"),
      detail:
        "--auto never skips this approval. Ask a person, and only when the person approves, run the command again with --approved-by human and without --auto",
    });
    expect(reject(agent, named(["ask_unless_auto", "always_ask"]), auto)).toMatchObject({
      message: message("ask_unless_auto, always_ask"),
    });
    expect(reject(agent, named(["human_only"]), auto)).toMatchObject({
      message: message("human_only"),
      detail: "Ask a person to run the command (without --actor agent)",
    });
  });

  it("引数の誤り（人の --auto・併用・エージェントの承認者）は VALIDATION_FAILED で、直し方を案内する", () => {
    expect(reject(human, named(["ask_unless_auto"]), { auto: true })).toMatchObject({
      code: "VALIDATION_FAILED",
      message:
        "--auto is for an agent in a flow that goes ahead without asking, and a person does not need it",
      detail: "Run the command again without --auto",
    });
    expect(
      reject(agent, named(["ask_unless_auto"]), { auto: true, approved_by: "human" }),
    ).toMatchObject({
      code: "VALIDATION_FAILED",
      message: "--auto cannot be combined with --approved-by or --override",
    });
    expect(reject(agent, named(["always_ask"]), { approved_by: "agent" })).toMatchObject({
      code: "VALIDATION_FAILED",
      message:
        "--approved-by takes the person who approved moving t1 from review to done, and claude/agent is an agent",
    });
  });
});

describe("状態の組 25 通りに当たる規則（operationPolicy）と、主体ごとの結果", () => {
  // どの規則も違う値にして、当たった規則を結果から見分けられるようにする
  const wf = resolveWorkflow(
    workflowDefinitionSchema.parse(
      overTestWorkflow({
        boundaries: [
          { from: "todo", to: "in_progress", requires: ["deps_done"], decide: "ask_unless_auto" },
          { from: "in_progress", to: "review", requires: ["branch_pushed"], decide: "anyone" },
          { from: "review", to: "done", requires: ["pr_merged"], decide: "always_ask" },
        ],
        exceptions: { abandon: "human_only", back: "agent_only", reopen: "ask_unless_auto" },
      }),
    ),
  );
  const approved = "passed approver=claude";
  const auto = "passed approver=claude/agent auto";
  const no = "not-auto-place";
  // 規則ごとの [方針の名前, 値, 越える条件, 人, エージェント, エージェント（--approved-by human）, エージェント（--auto）]
  const RULES = {
    start: [
      "boundaries todo → in_progress",
      ["ask_unless_auto"],
      ["deps_done"],
      ["passed", "asks", approved, auto],
    ],
    submit: [
      "boundaries in_progress → review",
      ["anyone"],
      ["branch_pushed"],
      ["passed", "passed", approved, no],
    ],
    finish: [
      "boundaries review → done",
      ["always_ask"],
      ["pr_merged"],
      ["passed", "asks", approved, no],
    ],
    "start+submit": [
      "boundaries todo → in_progress, in_progress → review",
      ["ask_unless_auto", "anyone"],
      ["deps_done", "branch_pushed"],
      ["passed", "asks", approved, auto],
    ],
    "submit+finish": [
      "boundaries in_progress → review, review → done",
      ["anyone", "always_ask"],
      ["branch_pushed", "pr_merged"],
      ["passed", "asks", approved, no],
    ],
    all: [
      "boundaries todo → in_progress, in_progress → review, review → done",
      ["ask_unless_auto", "anyone", "always_ask"],
      ["deps_done", "branch_pushed", "pr_merged"],
      ["passed", "asks", approved, no],
    ],
    abandon: ["exceptions.abandon", ["human_only"], [], ["passed", "limits", "limits", no]],
    back: ["exceptions.back", ["agent_only"], [], ["leaves", "passed", approved, no]],
    reopen: ["exceptions.reopen", ["ask_unless_auto"], [], ["passed", "asks", approved, auto]],
    // 同じ状態への移動は、どの規則にも当たらない（ticket move はその前に REJECTED で拒む）
    same: ["none", ["anyone"], [], ["passed", "passed", approved, no]],
  } as const;
  // [今の状態, 移る先, 当たる規則]
  const PAIRS: ReadonlyArray<[Status, Status, keyof typeof RULES]> = [
    ["todo", "todo", "same"],
    ["todo", "in_progress", "start"],
    ["todo", "review", "start+submit"],
    ["todo", "done", "all"],
    ["todo", "abandoned", "abandon"],
    ["in_progress", "todo", "back"],
    ["in_progress", "in_progress", "same"],
    ["in_progress", "review", "submit"],
    ["in_progress", "done", "submit+finish"],
    ["in_progress", "abandoned", "abandon"],
    ["review", "todo", "back"],
    ["review", "in_progress", "back"],
    ["review", "review", "same"],
    ["review", "done", "finish"],
    ["review", "abandoned", "abandon"],
    ["done", "todo", "reopen"],
    ["done", "in_progress", "reopen"],
    ["done", "review", "reopen"],
    ["done", "done", "same"],
    ["done", "abandoned", "abandon"],
    ["abandoned", "todo", "reopen"],
    ["abandoned", "in_progress", "reopen"],
    ["abandoned", "review", "reopen"],
    ["abandoned", "done", "reopen"],
    ["abandoned", "abandoned", "same"],
  ];

  it("表は 5 つの状態のすべての組を 1 度ずつ持つ", () => {
    const statuses = ["todo", "in_progress", "review", "done", "abandoned"];
    const pairs = new Set(PAIRS.map(([from, to]) => `${from} → ${to}`));
    expect(PAIRS).toHaveLength(25);
    expect(pairs.size).toBe(25);
    for (const [from, to] of PAIRS) {
      expect(statuses).toContain(from);
      expect(statuses).toContain(to);
    }
  });

  it.each(PAIRS)("%s → %s は %s の規則で決まる", (from, to, rule) => {
    const [name, decisions, requires, results] = RULES[rule];
    const policy = operationPolicy(wf, { command: "ticket.move", move: { from, to } });
    expect({ name: policy.name, decisions: policy.decisions, requires: policy.requires }).toEqual({
      name,
      decisions,
      requires,
    });
    expect([
      attempt(human, policy),
      attempt(agent, policy),
      attempt(agent, policy, { approved_by: "human" }),
      attempt(agent, policy, { auto: true }),
    ]).toEqual(results);
  });

  it("PR を進める操作（ready・merge）は、今の状態が行き先より手前なら今の状態から、手前になければ行き先の手前の境目だけを越える", () => {
    const ctx = {
      actor: AGENT,
      store: { requireWorkflow: () => ({ resolved: wf }) },
    } as unknown as CommandContext;
    const nameOf = (stage: "ready" | "merge", status: Status) =>
      advancePolicy(ctx, { status } as Ticket, stage, `pr.${stage}`).name;
    const statuses = ["todo", "in_progress", "review", "done", "abandoned"] as const;
    expect(statuses.map((s) => [s, nameOf("ready", s)])).toEqual([
      ["todo", "boundaries todo → in_progress, in_progress → review"],
      ["in_progress", "boundaries in_progress → review"],
      ["review", "boundaries in_progress → review"],
      ["done", "boundaries in_progress → review"],
      ["abandoned", "boundaries in_progress → review"],
    ]);
    expect(statuses.map((s) => [s, nameOf("merge", s)])).toEqual([
      ["todo", "boundaries todo → in_progress, in_progress → review, review → done"],
      ["in_progress", "boundaries in_progress → review, review → done"],
      ["review", "boundaries review → done"],
      ["done", "boundaries review → done"],
      ["abandoned", "boundaries review → done"],
    ]);
    // 飛ばすマージ（in_progress のままのチケット）は、手前の境目の値も効く：review → done だけなら承認で通る値でも、--auto は効かない
    const skipping = advancePolicy(ctx, { status: "in_progress" } as Ticket, "merge", "pr.merge");
    expect(skipping.decisions).toEqual(["anyone", "always_ask"]);
  });
});

describe("記録の文（コミットの文に足す承認者と強制の理由）", () => {
  it("承認者・--auto・強制した人と理由を括弧で足し、理由の改行と続く空白は 1 つの空白にする。記録がなければ空", () => {
    expect(grantedNote(agent, { approver: null, override: null, auto: false })).toBe("");
    expect(grantedNote(agent, { approver: "claude", override: null, auto: false })).toBe(
      " (approved by claude)",
    );
    expect(grantedNote(agent, { approver: "claude/agent", override: null, auto: true })).toBe(
      " (approved by claude/agent with --auto)",
    );
    expect(
      grantedNote(human, { approver: null, override: "  PR を使わない\n  作業 ", auto: false }),
    ).toBe(" (override by eiki: PR を使わない 作業)");
    expect(grantedNote(human, { approver: "bob", override: "急ぎ", auto: false })).toBe(
      " (approved by bob; override by eiki: 急ぎ)",
    );
  });

  it("承認・強制・--auto のどれかを渡した操作だけが、その操作のコミットに記録を残す", () => {
    expect(hasRecord({})).toBe(false);
    expect(hasRecord({ auto: false })).toBe(false);
    expect(hasRecord({ approved_by: "human" })).toBe(true);
    expect(hasRecord({ override: "急ぎ" })).toBe(true);
    expect(hasRecord({ auto: true })).toBe(true);
  });

  it("何も判定しない呼び出しに付けた --auto は拒み、付けなければ何もしない", () => {
    expect(errorOf(() => rejectUnjudgedAuto(agent, {}, "this update of t1"))).toBeUndefined();
    expect(
      errorOf(() => rejectUnjudgedAuto(agent, { auto: true }, "this update of t1")),
    ).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "--auto goes ahead without asking only where the value is ask_unless_auto, and this update of t1 asks for no approval",
      detail: "Run the command again without --auto",
    });
    expect(
      errorOf(() => rejectUnjudgedAuto(human, { auto: true }, "this update of t1")),
    ).toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
