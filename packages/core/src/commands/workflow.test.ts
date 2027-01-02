import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman } from "../../test/helpers/commands-context.js";
import {
  createFixture,
  createFixtureFrom,
  git,
  removeRemotes,
  type Fixture,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { TEST_WORKFLOW_FILE } from "../../test/helpers/workflow.js";
import { recordBaseline } from "../git/outside.js";
import { VERIFY_SCENES } from "../model/verify.js";
import { DECISIONS } from "../model/workflow.js";
import { pathExists } from "../storage/exists.js";
import { decisionEffects, workflowDiagramKeys } from "../workflow/diagram.js";
import {
  DEFAULT_WORKFLOW,
  WORKFLOW_ROW_KINDS,
  defaultWorkflowFile,
  movePermissions,
  writtenForm,
} from "../workflow/resolve.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { assignTargetKinds } from "./flow.js";
import { commands } from "./registry.js";
import { configSet } from "./config.js";
import { commit, init } from "./setup.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketMove, ticketShow } from "./ticket.js";
import { workflowSet, workflowShow, workflowValidate } from "./workflow.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function fixture(): Promise<Fixture> {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  return f;
}

/**
 * init まで済ませ、書き込みのたびにコミットする（commit.mode: each）雛形から写す（init はテストファイルで 1 度だけ）。
 * 既定はデータのリモートのない雛形で、Workflow の検証と書き込みを取り込みと push なしで確かめる（SY-6）。
 * withRemote は push.mode auto の push と別の clone での読み取りを確かめる workflow set のテストだけが使う
 */
async function eachFixture(withRemote = false): Promise<Fixture> {
  const setup = async (l: Layout) => {
    const first = await openContext({
      cwd: l.cloneA,
      initialize: {},
      actor: { kind: "human", user: "eiki" },
    });
    await runCommand(init, first, {});
    await runCommand(configSet, first, { key: "commit.mode", value: "each" });
    await runCommand(commit, first, {});
    if (!withRemote) await removeRemotes(l.cloneA);
  };
  const f = await createFixtureFrom(
    withRemote ? "initialized-each" : "initialized-each-local",
    setup,
  );
  cleanups.push(f.cleanup);
  return f;
}

/** 写した先の clone A をエージェントの文脈で開く */
const openAgent = (f: Fixture) =>
  openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "eiki" } });

async function gitOut(ctx: CommandContext, args: string[]): Promise<string> {
  return (await git(ctx.repo.dataDir, args)).stdout.trim();
}

async function commitCount(ctx: CommandContext): Promise<number> {
  return Number(await gitOut(ctx, ["rev-list", "--count", "HEAD"]));
}

const workflowFile = (ctx: CommandContext) => path.join(ctx.repo.dataDir, "workflow.yaml");

async function workflowText(ctx: CommandContext): Promise<string> {
  return readFile(workflowFile(ctx), "utf8");
}

/** workflow.yaml を直に書き換え、利用者が直した状態にして索引を作り直す（dg の外の変更の検査の基準。SY-8） */
async function writeWorkflowFile(ctx: CommandContext, text: string): Promise<void> {
  await writeFile(workflowFile(ctx), text);
  await recordBaseline(ctx.repo);
  await ctx.store.rescan();
}

const strict = {
  states: { review: { label: "Client Review" } },
  boundaries: [{ from: "review", to: "done", decide: "human_only" }],
};

describe("init", () => {
  it("既定の workflow.yaml を 1 つ置き、workflows/ は作らない。--template はない", async () => {
    const f = await fixture();
    const first = await openContext({
      cwd: f.cloneA,
      initialize: {},
      actor: { kind: "human", user: "eiki" },
    });
    const r = await runCommand(init, first, {});
    expect(r.data.created).toContain("workflow.yaml");
    expect(await pathExists(path.join(first.repo.dataDir, "workflows"))).toBe(false);
    expect((await readdir(first.repo.dataDir)).filter((name) => name.includes("workflow"))).toEqual(
      ["workflow.yaml"],
    );
    // dg がファイルに書くコメントも dg の出力なので英語（CL-8）
    const text = await workflowText(first);
    expect(text.startsWith("# The board's Workflow. Placed by dg init")).toBe(true);
    // 置くファイルは enter を書かない（enter を知らない版の dg が読める形。workflow/resolve.ts の writtenForm）
    expect(text).not.toContain("enter");
    // 置いた既定は Core の既定と同じ Workflow で、指摘もない
    expect(first.store.workflow).toMatchObject({ exists: true, resolved: DEFAULT_WORKFLOW });
    expect(first.store.issues).toEqual([]);
    expect(Object.keys(init.input.shape)).not.toContain("template");
  });

  it("誤りがあって読めない workflow.yaml も書き換えず、workflow set で直せる", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const broken = "boundaries:\n  - { from: review, to: done, requires: [nope] }\n";
    await writeWorkflowFile(ctx, broken);
    expect(ctx.store.workflow).toBeUndefined();
    const again = await openContext({ cwd: f.cloneA, initialize: {} });
    const r = await runCommand(init, again, {});
    expect(r.data.created).toEqual([]);
    expect(await workflowText(ctx)).toBe(broken);

    const fixed = await runCommand(workflowSet, again, { definition: {} });
    expect(fixed.data).toMatchObject({ created: false, after: writtenForm(DEFAULT_WORKFLOW) });
    expect(again.store.issues.filter((i) => i.path === "workflow.yaml")).toEqual([]);
  });
});

describe("workflow のコマンド", () => {
  it("show・validate・set だけがあり、list はない。どれも Workflow の ID を取らない", () => {
    const names = commands.filter((c) => c.group === "workflow").map((c) => c.name);
    expect(names.sort()).toEqual(["workflow.set", "workflow.show", "workflow.validate"]);
    expect(Object.keys(workflowShow.input.shape)).toEqual([]);
    expect(Object.keys(workflowValidate.input.shape)).toEqual([]);
    expect(Object.keys(workflowSet.input.shape)).toEqual(["definition", "approved_by"]);
  });
});

describe("workflow show", () => {
  it("workflow.yaml がなければ exists: false で、どの項目も Core の既定を返す", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await git(ctx.repo.dataDir, ["rm", "--quiet", "workflow.yaml"]);
    await git(ctx.repo.dataDir, ["commit", "--quiet", "-m", "remove workflow.yaml"]);
    await recordBaseline(ctx.repo);
    await ctx.store.rescan();
    const shown = await runCommand(workflowShow, ctx, {});
    expect(shown.data).toMatchObject({
      path: "workflow.yaml",
      exists: false,
      definition: writtenForm(DEFAULT_WORKFLOW),
      labels: DEFAULT_WORKFLOW.labels,
      moves: movePermissions(DEFAULT_WORKFLOW),
    });
    expect(shown.data).not.toHaveProperty("transitions");
    expect(shown.data.definition).not.toHaveProperty("transitions");
    // 6 つの項目は dg init が置く既定と同じ値
    expect(shown.data.definition).toMatchObject(defaultWorkflowFile());
    const validated = await runCommand(workflowValidate, ctx, {});
    expect(validated.data).toEqual({ ok: true, exists: false, issues: [] });
  });

  it("states の label で書き換えた表示名を labels に返し、default_labels は書き換える前の core の既定のまま（画面が同じ文の Status だけを訳す）", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await runCommand(workflowSet, asHuman(ctx), { definition: strict });
    const shown = await runCommand(workflowShow, ctx, {});
    expect(shown.data.exists).toBe(true);
    expect(shown.data.labels).toMatchObject({ review: "Client Review", todo: "Todo" });
    expect(shown.data.definition.states).toMatchObject({ review: { label: "Client Review" } });
    expect(shown.data.default_labels).toEqual({
      todo: "Todo",
      in_progress: "In Progress",
      review: "Review",
      done: "Done",
      abandoned: "Abandoned",
    });
    // moves は、書き換えた境目の値を人とエージェントに当てた結果（飛ばす動きにも効く）
    expect(shown.data.moves.filter((m) => m.to === "done" && m.from !== "abandoned")).toEqual(
      (["todo", "in_progress", "review"] as const).map((from) =>
        expect.objectContaining({ from, to: "done", human: "allow", agent: "reject" }),
      ),
    );
  });

  it("sections は workflow.yaml の項目を行にし、省いた値も既定で埋めて、行ごとに値の種類と既定と違うかを返す（設定画面は写すだけ。UI-14）", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const rowsOf = async () => {
      const { sections } = (await runCommand(workflowShow, ctx, {})).data;
      return {
        sections,
        row: (key: string) => sections.flatMap((s) => s.rows).find((r) => r.key === key),
      };
    };

    // 既定のままなら、どの節も行も modified: false で、値は既定と同じ
    const before = await rowsOf();
    expect(before.sections.map((s) => [s.key, s.modified])).toEqual([
      ["states", false],
      ["boundaries", false],
      ["exceptions", false],
      ["wip", false],
      ["flow", false],
      ["governance", false],
      ["verify", false],
    ]);
    expect(before.sections.map((s) => s.rows.map((r) => r.key))).toEqual([
      ["todo", "in_progress", "review", "done", "abandoned"].map((s) => `states.${s}.label`),
      ["todo.in_progress", "in_progress.review", "review.done"].flatMap((b) => [
        `boundaries.${b}.requires`,
        `boundaries.${b}.decide`,
      ]),
      ["exceptions.abandon", "exceptions.back", "exceptions.reopen"],
      ["wip.in_progress", "wip.review"],
      // 段階の行（decide）の次に、その段階に入る値（enter）の行。plan は enter を持たない
      [
        "flow.assign",
        "flow.assign.enter",
        "flow.inspect",
        "flow.inspect.enter",
        "flow.plan",
        "flow.audit",
        "flow.audit.enter",
        "flow.release",
        "flow.release.enter",
        "flow.retro",
        "flow.retro.enter",
        "flow.skip",
      ],
      ["delete", "config", "reassign", "epic", "create", "labels"].map((o) => `governance.${o}`),
      // 割り当てていない場面も行を持つ
      VERIFY_SCENES.map((s) => `verify.${s}`),
    ]);
    for (const r of before.sections.flatMap((s) => s.rows))
      expect(r.value, r.key).toEqual(r.default);
    // どの行も値の種類を持つ：表示名は name、越える条件は fact、WIP の上限は limit、skip は stage、場面の検証は verification、ほかは権限の値（decision）
    const kindOf = (key: string) =>
      key.startsWith("states.")
        ? "name"
        : key.startsWith("boundaries.") && key.endsWith(".requires")
          ? "fact"
          : key.startsWith("wip.")
            ? "limit"
            : key === "flow.skip"
              ? "stage"
              : key.startsWith("verify.")
                ? "verification"
                : "decision";
    expect(before.sections.flatMap((s) => s.rows).map((r) => [r.key, r.kind])).toEqual(
      before.sections.flatMap((s) => s.rows).map((r) => [r.key, kindOf(r.key)]),
    );
    // ヘルプは行の項目 kind と、その値をすべて説明する
    expect(workflowShow.summary).toContain("kind (what the value is:");
    for (const k of WORKFLOW_ROW_KINDS) expect(workflowShow.summary, k).toContain(`${k}, `);
    expect(before.row("boundaries.review.done.requires")).toEqual({
      key: "boundaries.review.done.requires",
      kind: "fact",
      value: ["pr_merged"],
      default: ["pr_merged"],
      modified: false,
    });
    expect(before.row("flow.skip")).toMatchObject({ value: [], default: [], modified: false });
    // enter の既定は、見直しとリリースが ask_unless_auto、ほかは anyone
    for (const [s, value] of [
      ["assign", "anyone"],
      ["inspect", "anyone"],
      ["audit", "ask_unless_auto"],
      ["release", "ask_unless_auto"],
      ["retro", "anyone"],
    ])
      expect(before.row(`flow.${s}.enter`)).toEqual({
        key: `flow.${s}.enter`,
        kind: "decision",
        value,
        default: value,
        modified: false,
      });

    // 一部だけを書く：書いた値は既定と違う行になり、省いた値は既定のまま出る
    await runCommand(workflowSet, asHuman(ctx), {
      definition: {
        ...strict,
        wip: { todo: 8, review: 3 },
        flow: {
          audit: { enter: "always_ask" },
          release: "human_only",
          "deploy-staging": { decide: "always_ask", after: "audit", guide: "docs/deploy.md" },
          verify: { enter: "human_only", decide: "anyone", after: "work", guide: "docs/verify.md" },
          // 独自の段階の名前は、境目の鍵と同じ requires でもよい
          requires: { decide: "human_only", after: "plan", guide: "docs/requires.md" },
          skip: ["retro"],
        },
        governance: { create: "always_ask" },
      },
    });
    const after = await rowsOf();
    expect(after.sections.map((s) => [s.key, s.modified])).toEqual([
      ["states", true],
      ["boundaries", true],
      ["exceptions", false],
      ["wip", true],
      ["flow", true],
      ["governance", false],
      ["verify", false],
    ]);
    expect(after.row("states.review.label")).toEqual({
      key: "states.review.label",
      kind: "name",
      value: "Client Review",
      default: "Review",
      modified: true,
    });
    expect(after.row("states.todo.label")).toMatchObject({ value: "Todo", modified: false });
    expect(after.row("boundaries.review.done.decide")).toMatchObject({
      value: "human_only",
      default: "ask_unless_auto",
      modified: true,
    });
    // 境目を書いて requires を省くと条件なしになる（既定の pr_merged と違う）
    expect(after.row("boundaries.review.done.requires")).toMatchObject({
      value: [],
      default: ["pr_merged"],
      modified: true,
    });
    expect(after.row("boundaries.todo.in_progress.decide")).toMatchObject({ modified: false });
    // wip は項目ごと替わる：書いた列と既定で上限のある列が行になり、上限を外した列は null
    expect(after.sections.find((s) => s.key === "wip")!.rows).toEqual([
      { key: "wip.todo", kind: "limit", value: 8, default: null, modified: true },
      { key: "wip.in_progress", kind: "limit", value: null, default: 5, modified: true },
      { key: "wip.review", kind: "limit", value: 3, default: 3, modified: false },
    ]);
    expect(after.row("flow.release")).toMatchObject({
      value: "human_only",
      default: "always_ask",
      modified: true,
    });
    expect(after.row("flow.assign")).toMatchObject({ value: "always_ask", modified: false });
    // 独自の段階は既定を持たず、after と guide を添える
    expect(after.row("flow.deploy-staging")).toEqual({
      key: "flow.deploy-staging",
      kind: "decision",
      value: "always_ask",
      modified: true,
      custom: { after: "audit", guide: "docs/deploy.md" },
    });
    // requires という名前の独自の段階の行は、鍵が .requires で終わっても権限の値（境目の越える条件の fact ではない）
    expect(after.row("flow.requires")).toEqual({
      key: "flow.requires",
      kind: "decision",
      value: "human_only",
      modified: true,
      custom: { after: "plan", guide: "docs/requires.md" },
    });
    expect(after.row("flow.requires.enter")).toMatchObject({ kind: "decision", value: "anyone" });
    expect(after.row("boundaries.review.done.requires")).toMatchObject({ kind: "fact" });
    expect(after.row("flow.skip")).toMatchObject({ kind: "stage" });
    // enter だけを書いた段階は、enter の行だけが既定と違い、decide は既定のまま
    expect(after.row("flow.audit.enter")).toEqual({
      key: "flow.audit.enter",
      kind: "decision",
      value: "always_ask",
      default: "ask_unless_auto",
      modified: true,
    });
    expect(after.row("flow.audit")).toMatchObject({ modified: false });
    // 値 1 つで書いた段階（release: human_only）の enter は既定のまま
    expect(after.row("flow.release.enter")).toMatchObject({
      value: "ask_unless_auto",
      modified: false,
    });
    // 独自の段階の enter は既定を持つ行で、省けば既定のまま
    expect(after.row("flow.deploy-staging.enter")).toEqual({
      key: "flow.deploy-staging.enter",
      kind: "decision",
      value: "anyone",
      default: "anyone",
      modified: false,
    });
    expect(after.row("flow.verify.enter")).toEqual({
      key: "flow.verify.enter",
      kind: "decision",
      value: "human_only",
      default: "anyone",
      modified: true,
    });
    // definition は enter が既定と違う段階だけを {enter, decide} と enter つきで書き、ほかは enter を書かない
    // （enter を知らない版の dg が読める形。workflow/resolve.ts の writtenForm）
    const { definition } = (await runCommand(workflowShow, ctx, {})).data;
    expect(definition.flow).toEqual({
      assign: after.row("flow.assign")!.value,
      inspect: after.row("flow.inspect")!.value,
      plan: after.row("flow.plan")!.value,
      audit: { enter: "always_ask", decide: after.row("flow.audit")!.value },
      release: "human_only",
      retro: after.row("flow.retro")!.value,
      "deploy-staging": { decide: "always_ask", after: "audit", guide: "docs/deploy.md" },
      verify: { enter: "human_only", decide: "anyone", after: "work", guide: "docs/verify.md" },
      requires: { decide: "human_only", after: "plan", guide: "docs/requires.md" },
      skip: ["retro"],
    });
    expect(after.row("flow.skip")).toMatchObject({ value: ["retro"], default: [], modified: true });
    // 既定と同じ値を書いた行は、既定と違わない
    expect(after.row("governance.create")).toMatchObject({ value: "always_ask", modified: false });
  });

  // 並びの組み合わせは workflow/diagram.test.ts が網羅する。ここは書いた workflow.yaml が show の diagram と effects に出る経路だけ
  it("diagram は書いた独自の段階と skip を並びに入れて sections の行をすべて指し、effects は権限の 5 つの値の効き方を返す。ヘルプが足した項目を説明する", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await runCommand(workflowSet, asHuman(ctx), {
      definition: {
        flow: {
          verify: { decide: "anyone", after: "work", guide: "docs/verify.md" },
          skip: ["audit"],
        },
      },
    });
    const { diagram, effects, sections } = (await runCommand(workflowShow, ctx, {})).data;
    expect(diagram.stages.map((s) => `${s.id}${s.skipped ? " (skipped)" : ""}`)).toEqual([
      "assign",
      "inspect",
      "plan",
      "work",
      "verify",
      "audit (skipped)",
      "release",
      "retro",
    ]);
    // 割り当てを通る対象の種類は、段階の決め方から求めた値（flow.ts の assignTargetKinds）がそのまま図に出る
    expect(assignTargetKinds()).not.toHaveLength(0);
    expect(diagram.stages.find((s) => s.id === "assign")?.targets).toEqual(assignTargetKinds());
    expect(workflowDiagramKeys(diagram).sort()).toEqual(
      sections
        .flatMap((s) => s.rows)
        .map((r) => r.key)
        .sort(),
    );
    expect(effects).toEqual(decisionEffects());
    expect(effects.map((e) => e.decision)).toEqual([...DECISIONS]);
    for (const item of [
      "diagram.stages",
      "skipped",
      "targets",
      "steps",
      "diagram.exceptions",
      "diagram.governance",
      "diagram.skip",
      "effects",
      "agent_auto",
    ])
      expect(workflowShow.summary, item).toContain(item);
  });

  // 名前ごとの結果の組み合わせは model/verify.test.ts が網羅する。ここは書いた 2 つのファイルが show に出る経路だけ
  it("sections は場面に割り当てた検証の名前を行に出し、verifications は config の今のコマンドを引いて返す。config に名前がなくなっても返す", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const fast = ["mise", "run", "verify:fast"];
    await runCommand(configSet, asHuman(ctx), { key: "verify.fast", value: fast });
    await runCommand(workflowSet, asHuman(ctx), { definition: { verify: { ready: "fast" } } });
    const shown = (await runCommand(workflowShow, ctx, {})).data;
    expect(shown.sections.find((s) => s.key === "verify")?.rows).toContainEqual({
      key: "verify.ready",
      kind: "verification",
      value: ["fast"],
      default: [],
      modified: true,
    });
    expect(shown.verifications).toEqual([
      { name: "fast", state: "defined", command: fast, config_key: "verify.fast" },
    ]);
    for (const item of ["verifications", "config_key", "scenes", "verify.push"])
      expect(workflowShow.summary, item).toContain(item);

    // 手で書き換えて名前がなくなったとき（dg は指されている名前を消さない）
    await writeWorkflowFile(ctx, "verify:\n  ready: gone\n");
    expect((await runCommand(workflowShow, ctx, {})).data.verifications).toEqual([
      { name: "gone", state: "undefined", command: null, config_key: null },
    ]);
  });

  it("Run の step の語彙と表示名は Core の固定で、workflow.yaml に書いても変わらない", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const r = await runCommand(workflowSet, asHuman(ctx), {
      definition: { steps: [{ id: "deploy", label: "Deploy" }] },
    });
    expect(r.warnings.some((w) => w.includes("Unknown item steps"))).toBe(true);
    const shown = await runCommand(workflowShow, ctx, {});
    expect(shown.data.steps).toEqual([
      { id: "investigate", label: "Investigate" },
      { id: "implement", label: "Implement" },
      { id: "review", label: "Review" },
      { id: "fix", label: "Fix" },
      { id: "merge", label: "Merge" },
    ]);
    expect(shown.data.definition).not.toHaveProperty("steps");
    expect(shown.data.definition).not.toHaveProperty("id");
    expect(shown.data.definition).not.toHaveProperty("name");
    expect(shown.data.definition).not.toHaveProperty("labels");
  });
});

describe("workflow validate", () => {
  it("読み込み時と同じ指摘（未知の項目・値・事実、増やした Status）を返し、誤りがあれば ok: false", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await writeWorkflowFile(
      ctx,
      [
        "name: Old",
        "states:",
        "  qa: { label: QA }",
        "boundaries:",
        "  - { from: todo, to: in_progress, requires: [tests_pass] }",
        "",
      ].join("\n"),
    );
    // 読み込み時の指摘（ストアの issues）と同じものを返す
    const loaded = ctx.store.issues.filter((i) => i.path === "workflow.yaml");
    const r = await runCommand(workflowValidate, ctx, {});
    expect(r.data.issues).toEqual(loaded);
    expect(r.data.ok).toBe(false);
    expect(r.data.issues.map((i) => [i.code, i.severity])).toEqual([
      ["workflow_item_unknown", "warning"],
      ["workflow_status_unknown", "error"],
      ["workflow_condition_unknown", "error"],
    ]);
    // 誤りのある Workflow は使わない
    expect(ctx.store.workflow).toBeUndefined();
    await expect(runCommand(workflowShow, ctx, {})).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 値の誤り（未知の権限の値）は形の誤りとして返す
    await writeWorkflowFile(ctx, "exceptions:\n  abandon: nobody\n");
    const shape = await runCommand(workflowValidate, ctx, {});
    expect(shape.data.issues.map((i) => i.code)).toEqual(["workflow_schema"]);

    // 未知の項目だけなら警告で、Workflow は使える
    await writeWorkflowFile(ctx, "name: Old\nwip:\n  review: 2\n");
    const warned = await runCommand(workflowValidate, ctx, {});
    expect(warned.data).toMatchObject({ ok: true, exists: true });
    expect(warned.data.issues.map((i) => i.severity)).toEqual(["warning"]);
    expect(ctx.store.workflow?.resolved.wip).toEqual({ review: 2 });
  });

  it("flow の plan と work に書いた enter を誤りとして指摘し、enter を持つ段階の 2 つの書き方は指摘しない", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await writeWorkflowFile(
      ctx,
      [
        "flow:",
        "  assign: { enter: always_ask, decide: always_ask }",
        "  inspect: ask_unless_auto",
        "  plan: { enter: anyone, decide: ask_unless_auto }",
        "  work: { enter: anyone }",
        "",
      ].join("\n"),
    );
    const r = await runCommand(workflowValidate, ctx, {});
    expect(r.data.ok).toBe(false);
    expect(r.data.issues.map((i) => [i.code, i.severity, i.message])).toEqual([
      [
        "workflow_flow_stage",
        "error",
        "flow.plan.enter: the plan stage has no enter to set. enter is for assign, inspect, audit, release, retro, and your own stages",
      ],
      [
        "workflow_flow_stage",
        "error",
        "flow.work.enter: the work stage has no enter to set. enter is for assign, inspect, audit, release, retro, and your own stages",
      ],
    ]);
    expect(ctx.store.workflow).toBeUndefined();
  });
});

describe("workflow set", () => {
  it("検証を通った定義で置き換え、1 コミットで push し、前と後と変わった項目を返す", async () => {
    const f = await eachFixture(true);
    const ctx = await openAgent(f);
    const commits = await commitCount(ctx);
    const r = await runCommand(workflowSet, asHuman(ctx), { definition: strict });
    expect(r.data).toMatchObject({
      path: "workflow.yaml",
      created: false,
      before: writtenForm(DEFAULT_WORKFLOW),
      after: { states: { review: { label: "Client Review" } } },
    });
    expect(r.data.changed).toEqual(["states", "boundaries"]);
    expect(r.data).not.toHaveProperty("removed");
    expect(r.write).toMatchObject({ committed: true, pushed: true });
    expect(await commitCount(ctx)).toBe(commits + 1);
    expect(await gitOut(ctx, ["log", "-1", "--format=%s"])).toBe("Replace workflow.yaml");
    expect(await workflowText(ctx)).toContain("label: Client Review");

    // 別の clone でも読める
    const b = await openContext({ cwd: f.cloneB, initialize: {} });
    const shown = await runCommand(workflowShow, b, {});
    expect(shown.data.labels.review).toBe("Client Review");
  });

  it("workflow.yaml がなければ作り、前の版の workflows/ が残っていれば同じコミットで消す", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const dir = path.join(ctx.repo.dataDir, "workflows");
    await mkdir(dir);
    await writeFile(path.join(dir, "general.yaml"), "id: general\nname: General\n");
    await git(ctx.repo.dataDir, ["rm", "--quiet", "workflow.yaml"]);
    await git(ctx.repo.dataDir, ["add", "workflows"]);
    await git(ctx.repo.dataDir, ["commit", "--quiet", "-m", "the form of earlier versions"]);
    await recordBaseline(ctx.repo);
    await ctx.store.rescan();
    // workflows/ は読まない：workflow.yaml がないので Core の既定で動く
    expect(ctx.store.workflow).toMatchObject({ exists: false, resolved: DEFAULT_WORKFLOW });
    // 残っている間は workflow validate が警告し、workflow set を案内する（誤りではないので ok のまま）
    const stale = await runCommand(workflowValidate, ctx, {});
    expect(stale.data).toMatchObject({ ok: true, exists: false });
    expect(stale.data.issues.map((i) => [i.severity, i.code, i.path])).toEqual([
      ["warning", "retired_workflows_dir", "workflows"],
    ]);
    expect(stale.data.issues[0]?.message).toContain("dg workflow set");

    const r = await runCommand(workflowSet, asHuman(ctx), { definition: { wip: { review: 1 } } });
    expect(r.data).toMatchObject({ created: true, changed: ["wip"], removed: "workflows" });
    expect(await pathExists(dir)).toBe(false);
    expect(await gitOut(ctx, ["log", "-1", "--format=%s"])).toBe("Create workflow.yaml");
    expect(await gitOut(ctx, ["status", "--porcelain"])).toBe("");
    expect(await gitOut(ctx, ["ls-files", "workflows"])).toBe("");
    expect((await runCommand(workflowValidate, ctx, {})).data.issues).toEqual([]);
  });

  it("WF-3 の誤りと形の誤りは何も書かずに拒否し、指摘を detail に返す", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const before = await workflowText(ctx);
    const commits = await commitCount(ctx);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ states: { qa: { label: "QA" } } }, "Status qa does not exist"],
      [{ boundaries: [{ from: "todo", to: "done" }] }, "todo → done is not a boundary"],
      [
        { boundaries: [{ from: "review", to: "done", requires: ["approved"] }] },
        "boundaries[0]: unknown condition approved",
      ],
      [{ flow: { skip: ["nope"] } }, "flow.skip: unknown stage nope"],
      [{ governance: { delete: "nobody" } }, "The Workflow definition has the wrong shape"],
      [
        { exceptions: { abandon: { from: "todo", to: "abandoned" } } },
        "The Workflow definition has the wrong shape",
      ],
    ];
    for (const [definition, message] of cases) {
      const error = await runCommand(workflowSet, asHuman(ctx), { definition }).catch(
        (e: unknown) => e,
      );
      expect(error, message).toMatchObject({ code: "VALIDATION_FAILED" });
      const { message: m, detail } = error as { message: string; detail?: string };
      expect(`${m}\n${detail ?? ""}`).toContain(message);
    }
    expect(await workflowText(ctx)).toBe(before);
    expect(await commitCount(ctx)).toBe(commits);
    expect(await gitOut(ctx, ["status", "--porcelain"])).toBe("");
    expect(ctx.store.workflow?.resolved).toEqual(DEFAULT_WORKFLOW);
  });

  it("定義は必須", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await expect(runCommand(workflowSet, asHuman(ctx), {} as never)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("未知の項目は警告にとどめて書く", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    const r = await runCommand(workflowSet, asHuman(ctx), { definition: { boundries: [] } });
    expect(r.write).toMatchObject({ committed: true });
    expect(r.warnings.some((w) => w.includes("Unknown item boundries"))).toBe(true);
  });

  it("前の版の transitions を残した workflow.yaml は、警告を出して読め、既定の境目で判定する（カンバンは止まらない）", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    await writeWorkflowFile(
      ctx,
      "transitions:\n  - { from: todo, to: in_progress, requires: [deps_done] }\n",
    );
    const validated = await runCommand(workflowValidate, ctx, {});
    expect(validated.data).toMatchObject({ ok: true, exists: true });
    expect(validated.data.issues.map((i) => [i.code, i.severity])).toEqual([
      ["workflow_item_unknown", "warning"],
    ]);
    expect(validated.data.issues[0]?.message).toContain("transitions is no longer read");
    expect(ctx.store.workflow?.resolved).toEqual(DEFAULT_WORKFLOW);
    // 既定の todo → in_progress の requires（deps_done）が、前に transitions に書いていた条件と同じに効く
    const dep = await runCommand(ticketCreate, ctx, { title: "先", approved_by: "human" });
    const t = await runCommand(ticketCreate, ctx, {
      title: "後",
      depends_on: [dep.data.id],
      approved_by: "human",
    });
    await expect(
      runCommand(ticketClaim, ctx, {
        ticket: t.data.id,
        without_branch: true,
        no_run: true,
        approved_by: "human",
      }),
    ).rejects.toMatchObject({
      code: "TRANSITION_REJECTED",
      message: expect.stringContaining("deps_done"),
    });
    const claimed = await runCommand(ticketClaim, ctx, {
      ticket: dep.data.id,
      without_branch: true,
      no_run: true,
      approved_by: "human",
    });
    expect(claimed.data.status).toBe("in_progress");
  });

  it("Workflow を置き換えても既存のチケットが読め、どのチケットも新しい制約で遷移する（チケットの workflow は Workflow を選ばない）", async () => {
    const f = await eachFixture();
    const ctx = await openAgent(f);
    // 置き換える前の Workflow も値を書く（起票と着手がエージェントに承認で通る値。init が置く既定に頼らない）
    await runCommand(workflowSet, asHuman(ctx), { definition: TEST_WORKFLOW_FILE });
    const a = await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
    await runCommand(ticketClaim, ctx, {
      no_worktree: true,
      ticket: a.data.id,
      branch: "t1-a",
      approved_by: "human",
    });
    const b = await runCommand(ticketCreate, ctx, {
      title: "B",
      workflow: "general",
      approved_by: "human",
    });
    await runCommand(workflowSet, asHuman(ctx), { definition: strict });

    const again = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "eiki" } });
    expect(again.store.issues).toEqual([]);
    const shown = await runCommand(ticketShow, again, { ticket: a.data.id });
    expect(shown.data.status).toBe("in_progress");
    await expect(
      runCommand(ticketMove, again, { ticket: b.data.id, status: "done" }),
    ).rejects.toMatchObject({ code: "TRANSITION_REJECTED" });
  });
});
