// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ASK_WORKFLOW_KEY,
  BOUNDARIES,
  DECISIONS,
  DEFAULT_WORKFLOW,
  FACT_NAMES,
  FLOW_BUNDLED_STAGES,
  VERIFY_SCENES,
  WORKFLOW_ROW_KINDS,
  assignedVerifications,
  decisionEffects,
  resolveWorkflow,
  verifyFields,
  workflowDiagramKeys,
  workflowSections,
  workflowShowDiagram,
  type WorkflowDefinition,
} from "@deguboard/core";
import { overTestWorkflow } from "../../../core/test/helpers/workflow.js";
import { App } from "../app.js";
import { createHost, HostProvider } from "../host.js";
import { setLanguage } from "../l10n.js";
import { DEFAULT_VALUES } from "../l10n-core.js";
import { StoreProvider } from "../store.js";
import { fixture, mockClient } from "../test-helpers.js";
import type { WorkflowView } from "../types.js";
import { createUiState, memoryBackend } from "../ui-state.js";
import {
  WORKFLOW_ITEM_PREFIX,
  workflowMarkOf,
  workflowRowName,
  workflowSectionName,
  workflowValueWord,
} from "./config-workflow.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
});

/**
 * 一部だけを書いた workflow.yaml：表示名を 1 つ、完了の境目の decide、リリースの段階、見直しの段階の enter、独自の段階、skip。ほかは省く。
 * sections・diagram・effects は core がこの定義から作る（dg workflow show と同じ。画面は写すだけ）
 */
const WRITTEN: WorkflowDefinition = {
  states: { review: { label: "Client Review" } },
  boundaries: [{ from: "review", to: "done", requires: ["pr_merged"], decide: "human_only" }],
  wip: { in_progress: 5 },
  flow: {
    audit: { enter: "always_ask", decide: "always_ask" },
    release: "human_only",
    "deploy-staging": { decide: "always_ask", after: "audit", guide: "docs/flow/deploy.md" },
    skip: ["retro"],
  },
};

/**
 * WRITTEN を、どの値も書いた土台の定義（core の test/helpers/workflow.ts）に重ねたもの。省いた値が Core の既定に落ちないので、
 * 値そのものを確かめるテストが使う（既定を変えても落ちない）。省いた値が既定で出ることを確かめるテストは WRITTEN を使う
 */
const WRITTEN_OVER_BASE = overTestWorkflow(WRITTEN) as WorkflowDefinition;

/**
 * どの列にも上限を書いた形と、上限の値を持つ行。書いていない列の行は Core の既定に上限があるときだけ出る（wip は項目ごと替わるので
 * 土台の値も残らない）ため、上限の行の有無を確かめるテストはこれを重ねる
 */
const WIP_ON_EVERY_STATUS = { todo: 9, in_progress: 5, review: 3, done: 9, abandoned: 9 };
const WIP_ROWS = [
  "status-todo",
  "status-in_progress",
  "status-review",
  "status-done",
  "exception-abandon",
];

/** 検証のコマンドを置いた config の verify（scan は使い回し方を添えた形） */
const CHECKS = {
  related: ["mise", "run", "verify:related"],
  fast: ["sh", "-c", "pnpm lint && pnpm test"],
  full: ["mise", "run", "verify:full"],
  scan: { command: ["mise", "run", "scan"], reuse: "never" as const },
};
/** 場面に検証を割り当てた Workflow。公開の前は 2 つ、review は割り当てなし、ready は config に定義のない名前も指す */
const WITH_CHECKS = {
  ...WRITTEN_OVER_BASE,
  verify: {
    push: "related",
    ready: ["fast", "gone"],
    merge: "fast",
    audit: "full",
    release: "full",
    publish: ["full", "scan"],
  },
} satisfies WorkflowDefinition;

function workflowView(def: WorkflowDefinition, over: Partial<WorkflowView> = {}): WorkflowView {
  const resolved = resolveWorkflow(def);
  return {
    labels: resolved.labels,
    default_labels: DEFAULT_WORKFLOW.labels,
    moves: [],
    steps: [],
    exists: true,
    sections: workflowSections(resolved),
    diagram: workflowShowDiagram(resolved),
    effects: decisionEffects(),
    verifications: assignedVerifications({ kind: "read", verify: CHECKS }, resolved.verify),
    ...over,
  };
}

function client(workflow: WorkflowView = workflowView(WRITTEN)) {
  return mockClient(fixture({ workflow }));
}

/** 設定画面を開き、Workflow のタブに移る。エージェントに頼む入力欄まで開けるよう Host で包む */
async function mount(c: ReturnType<typeof mockClient>) {
  window.location.hash = "#/config";
  render(
    <StoreProvider client={c}>
      <HostProvider
        host={{ ...createHost("sidebar", null), state: createUiState(memoryBackend()) }}
      >
        <App />
      </HostProvider>
    </StoreProvider>,
  );
  fireEvent.click(await screen.findByRole("tab", { name: "Workflow" }));
}

/** Workflow のタブを開き、図が出るまで待つ */
async function mountFlow(c: ReturnType<typeof mockClient>) {
  await mount(c);
  await waitFor(() => expect(sectionOf("flow")).toBeTruthy());
}

const panel = () => screen.getByRole("tabpanel");
const sectionOf = (key: string) =>
  document.querySelector<HTMLElement>(`section[data-section="${key}"]`)!;
/** 行（data-row）と、出ている行の並び（節を渡せばその節の中だけ） */
const flowRow = (id: string) => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
const flowRows = (root: ParentNode = document) =>
  [...root.querySelectorAll("[data-row]")].map((r) => r.getAttribute("data-row"));
/** 検索に当たった（薄くない）行の並び */
const litRows = () =>
  [...document.querySelectorAll("[data-row]:not(.dim)")].map((r) => r.getAttribute("data-row"));
/** 行の頭（値のある行はボタン） */
const head = (id: string) => flowRow(id).querySelector<HTMLElement>(".config-flow-head")!;
/** 行の右の列ごとの、印の種類（印がなければ文） */
const marks = (id: string) =>
  [...head(id).querySelectorAll(".config-flow-cell")].map(
    (c) => c.querySelector("[data-mark]")?.getAttribute("data-mark") ?? c.textContent,
  );
/** 行を開き、値ごとの [種類, キー, 値（既定の添え書きを含む）] を返す */
const openRow = (id: string) => {
  if (head(id).getAttribute("aria-expanded") === "false") fireEvent.click(head(id));
  return [...flowRow(id).querySelectorAll(".config-flow-value")].map((v) =>
    [".config-flow-part", ".config-key", ".config-flow-now"].map(
      (s) => v.querySelector(s)!.textContent,
    ),
  );
};
const toggleAll = (name: "すべて開く" | "すべて閉じる") =>
  fireEvent.click(screen.getByRole("button", { name }));
const jaOf = (text: string) => DEFAULT_VALUES[text]?.ja ?? text;

describe("設定画面の Workflow のタブ（workflow.yaml を読むだけで出す。UI-14）", () => {
  it("2 つ目のタブ「Workflow」に、流れの図と、その下に流れの外の動きとカンバンの管理を出し、入力欄と保存の操作を置かない", async () => {
    await mountFlow(client(workflowView(WRITTEN_OVER_BASE)));
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["設定", "Workflow"]);
    expect(screen.getByRole("tab", { name: "Workflow" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    // 読むだけの帯：どのファイルの値かと、変えるには頼むこと
    const note = within(panel()).getByRole("note");
    expect(note.textContent).toContain("カンバンの流れと権限（読むだけ）");
    expect(within(note).getByText("workflow.yaml")).toBeTruthy();
    expect(note.textContent).toContain("吹き出しからエージェントに頼む");
    expect(
      [...document.querySelectorAll("section[data-section]")].map((s) => [
        s.querySelector("h3")!.textContent,
        s.querySelector(".config-section-head .config-key")!.textContent,
      ]),
    ).toEqual([
      ["流れの段階とチケットの Status", "flow"],
      ["流れの外の動き", "exceptions"],
      ["カンバンの管理", "governance"],
    ]);
    expect(screen.getByRole("region", { name: "流れの段階とチケットの Status" })).toBe(
      sectionOf("flow"),
    );
    // どの節も図と同じ形の行で、表は残っていない
    expect(document.querySelector("table")).toBeNull();
    // 入力欄は検索だけで、保存の操作はない
    expect([...panel().querySelectorAll("input, select, textarea")]).toEqual([
      screen.getByLabelText("設定を検索"),
    ]);
    expect(panel().querySelector(".config-saved")).toBeNull();
    // 設定のタブの中身は出さない
    expect(screen.queryByText("チームの設定と自分の上書き")).toBeNull();
  });

  it("段階・Status・境目を core の diagram の順に並べ、Status と境目は実装の段階の中の線に入れる", async () => {
    const c = client(workflowView(WRITTEN_OVER_BASE));
    await mountFlow(c);
    const stages = c.data.workflow.diagram.stages;
    expect(
      [...document.querySelectorAll("[data-stage]")].map((s) => s.getAttribute("data-stage")),
    ).toEqual(stages.map((s) => s.id));
    expect(flowRows(sectionOf("flow"))).toEqual([
      "stage-assign",
      "stage-inspect",
      "stage-plan",
      "stage-work",
      "status-todo",
      "boundary-todo-in_progress",
      "status-in_progress",
      "scene-push",
      "scene-review",
      "scene-ready",
      "boundary-in_progress-review",
      "status-review",
      "scene-merge",
      "boundary-review-done",
      "status-done",
      "stage-audit",
      "scene-audit",
      "stage-deploy-staging",
      "stage-release",
      "scene-release",
      "scene-publish",
      "stage-retro",
      "skip",
    ]);
    // チケットの線は実装の段階の中だけにあり、その前後に分かれる線と戻る線がある
    const work = document.querySelector<HTMLElement>('[data-stage="work"]')!;
    expect(document.querySelectorAll(".config-flow-ticket")).toHaveLength(11);
    expect(work.querySelectorAll(".config-flow-steps .config-flow-ticket")).toHaveLength(11);
    expect(document.querySelectorAll(".config-flow-curve")).toHaveLength(2);
    expect(
      [...work.children].map((e) => (e.querySelector(".config-flow-curve") ? "curve" : e.tagName)),
    ).toEqual(["DIV", "curve", "OL", "curve"]);
    // どの行にも流れの線が通り、値の行（流れから外す段階）にだけ線がない
    expect(
      [...sectionOf("flow").querySelectorAll("[data-row]")]
        .filter((r) => !r.querySelector(".config-flow-trunk"))
        .map((r) => r.getAttribute("data-row")),
    ).toEqual(["skip"]);
  });

  it("流れの外の動きとカンバンの管理の操作を、図の下に線のない同じ形の行で並べ、決める人を図と同じ印で出す", async () => {
    const c = client(
      workflowView({
        ...WRITTEN_OVER_BASE,
        states: { done: { label: "Shipped" }, abandoned: { label: "Dropped" } },
        exceptions: { abandon: "always_ask", back: "anyone", reopen: "agent_only" },
        wip: { abandoned: 7 },
      }),
    );
    await mountFlow(c);
    const outside = [
      "exception-abandon",
      "exception-back",
      "exception-reopen",
      ...c.data.workflow.diagram.governance.map((g) => `governance-${g.operation}`),
    ];
    expect([...flowRows(sectionOf("exceptions")), ...flowRows(sectionOf("governance"))]).toEqual(
      outside,
    );
    expect(outside.filter((id) => flowRow(id).querySelector(".config-flow-rail"))).toEqual([]);
    // 名前と、行き先か元の Status（表示名）
    expect(
      outside
        .slice(0, 3)
        .map((id) =>
          [".config-name", ".config-flow-note"].map((s) => head(id).querySelector(s)!.textContent),
        ),
    ).toEqual([
      ["やめる", "→ Dropped"],
      ["前へ戻す", "↑ 前の Status へ"],
      ["終わりから戻す", "↑ Shipped・Dropped から"],
    ]);
    expect(outside.slice(0, 3).map(marks)).toEqual([["ask"], ["free"], ["agent"]]);
    expect(head("governance-delete").textContent).toBe("チケットの削除決める人 人だけ");
    // 流れの線に載らない列（abandoned）の表示名と上限は、そこへ動かす「やめる」の行を開くと読める
    expect(openRow("exception-abandon").map(([part, key]) => [part, key])).toEqual([
      ["決める人", "exceptions.abandon"],
      ["表示名", "states.abandoned.label"],
      ["上限", "wip.abandoned"],
    ]);
    expect(openRow("exception-abandon")[1]![2]).toMatch(/^Dropped/);
    expect(openRow("governance-delete")).toEqual([
      ["決める人", "governance.delete", "人だけ human_only"],
    ]);
  });

  it("外した段階は並びに残して破線で出し、印の代わりに「外した段階」と出す。外す段階の値はその行からも読める", async () => {
    await mountFlow(client(workflowView(WRITTEN_OVER_BASE)));
    expect(
      [...document.querySelectorAll("[data-skipped]")].map((s) => s.getAttribute("data-stage")),
    ).toEqual(["retro"]);
    expect(
      [...document.querySelectorAll(".config-flow-trunk.cut, .config-flow-node.cut")].map((e) =>
        e.closest("[data-row]")!.getAttribute("data-row"),
      ),
    ).toEqual(["stage-retro", "stage-retro"]);
    expect(marks("stage-retro")).toEqual(["外した段階"]);
    expect(openRow("stage-retro").map(([part, key]) => [part, key])).toEqual([
      ["入る", "flow.retro.enter"],
      ["終わり", "flow.retro"],
      ["外す段階", "flow.skip"],
    ]);
    expect(marks("skip")).toEqual(["振り返り"]);
    expect(openRow("skip")).toEqual([["外す段階", "flow.skip", "振り返り retro既定は 空"]]);
  });

  it("実装の段階を外しても、チケットの Status と境目はそのまま出し、流れの線だけを破線にする", async () => {
    await mountFlow(client(workflowView({ ...WRITTEN_OVER_BASE, flow: { skip: ["work"] } })));
    const work = document.querySelector<HTMLElement>('[data-stage="work"]')!;
    expect(work.querySelectorAll(".config-flow-steps [data-row]")).toHaveLength(11);
    expect(work.querySelectorAll(".config-flow-trunk:not(.cut)")).toHaveLength(0);
    expect(work.querySelectorAll(".config-flow-node.ticket.cut")).toHaveLength(0);
  });

  it("誰が決めるかを、入る・終わりの列に印と言葉で出し、決める人のない場所は「—」、上限のない列は「上限なし」にする", async () => {
    await mountFlow(client(workflowView(WRITTEN_OVER_BASE)));
    expect(marks("stage-assign")).toEqual(["free", "ask"]);
    expect(marks("stage-inspect")).toEqual(["free", "auto"]);
    expect(marks("stage-audit")).toEqual(["ask", "ask"]);
    expect(marks("stage-release")[1]).toBe("people");
    expect(marks("boundary-todo-in_progress")).toEqual(["auto"]);
    expect(marks("boundary-in_progress-review")).toEqual(["free"]);
    expect(marks("boundary-review-done")).toEqual(["people"]);
    // 値を持たない場所（計画に入る・実装の両方）は「—」で、読み上げには「値なし」と渡す
    const none = expect.stringMatching(/—値なし$/) as string;
    expect(marks("stage-plan")).toEqual([none, "auto"]);
    expect(marks("stage-work")).toEqual([none, none]);
    // Status の行の右には列の上限を出す。上限の行のない列（todo）も、既定の上限を外した列（review）も同じ「上限なし」
    expect(marks("status-in_progress")).toEqual(["上限 5"]);
    expect(["status-todo", "status-review", "status-done"].map(marks)).toEqual([
      ["上限なし"],
      ["上限なし"],
      ["上限なし"],
    ]);
    // 列の見出しは、上限（Status の行）と決める人（境目の行）の両方を言う
    const heads = document.querySelector('[data-stage="work"] > .config-flow-heads')!;
    expect(heads.textContent).toBe("チケットごと上限・決める人");
    // 読み上げの名前に、名前・条件・列の見出し・印の言葉が入る
    expect(head("boundary-todo-in_progress").textContent).toBe(
      "着手条件：依存先が終わった決める人 auto 以外",
    );
    expect(head("stage-inspect").textContent).toContain("入る 聞かない終わり auto 以外");
  });

  it("5 つの権限の値は、印の形も言葉も違い、「印の意味」で印・言葉・説明・元の値を読める", async () => {
    await mountFlow(client());
    const legend = document.querySelector<HTMLElement>(".config-flow-legend")!;
    expect(legend.querySelector("summary")!.textContent).toBe("印の意味");
    const items = [...legend.querySelectorAll("li")];
    expect(items.map((i) => i.querySelector("code")!.textContent)).toEqual([...DECISIONS]);
    // 色（svg の class）を除いた形どうしを比べる
    expect(new Set(items.map((i) => i.querySelector("svg")!.innerHTML)).size).toBe(5);
    expect(new Set(items.map((i) => i.querySelector("strong")!.textContent)).size).toBe(5);
    expect(items.map((i) => i.querySelector("span")!.textContent)).toEqual([
      "人だけができる",
      "エージェントはいつも人に聞く",
      "人に聞く。--auto で始めた流れでは聞かない",
      "だれでも聞かずにできる",
      "エージェントだけ（人は --override で越える）",
    ]);
  });

  it("行は最初すべて閉じていて、押すと種類・キー・値が値ごとに出る。既定と違う値には既定も添える", async () => {
    await mountFlow(client());
    const buttons = [...document.querySelectorAll("button.config-flow-head")];
    // 値のない実装の段階だけは押せない
    expect(flowRows().length - buttons.length).toBe(1);
    expect(head("stage-work").tagName).toBe("DIV");
    expect(new Set(buttons.map((b) => b.getAttribute("aria-expanded")))).toEqual(
      new Set(["false"]),
    );
    expect(document.querySelector(".config-flow-value")).toBeNull();

    expect(openRow("boundary-review-done")).toEqual([
      [
        "決める人",
        "boundaries.review.done.decide",
        "人だけ human_only既定は エージェントは --auto のほかは人に聞く（ask_unless_auto）",
      ],
      ["条件", "boundaries.review.done.requires", "PR がマージされた pr_merged"],
    ]);
    // 開いた行だけが開き、ボタンは開いた値を指す
    const button = head("boundary-review-done");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-controls")!)).toBe(
      flowRow("boundary-review-done").querySelector(".config-flow-values"),
    );
    expect(document.querySelectorAll(".config-flow-values")).toHaveLength(1);
    // 省いた値は既定のまま出す。既定のままの表示名は表示言語の訳で出し（UI-11）、書き換えた表示名は書いたまま、既定は訳で添える
    expect(openRow("status-todo")).toEqual([["表示名", "states.todo.label", jaOf("Todo")]]);
    expect(openRow("status-review")).toEqual([
      ["表示名", "states.review.label", `Client Review既定は ${jaOf("Review")}`],
      // wip は書いた列だけに上限が付く：既定で上限のある review は「上限なし」になる
      ["上限", "wip.review", "上限なし既定は 3"],
    ]);
    expect(openRow("boundary-in_progress-review")[1]).toEqual([
      "条件",
      "boundaries.in_progress.review.requires",
      "空",
    ]);
    // もう一度押すと閉じる
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(flowRow("boundary-review-done").querySelector(".config-flow-value")).toBeNull();
  });

  it("「すべて開く」で全行の値を出し、「すべて閉じる」で戻す。sections のどの行も、タブのどこかで読めて頼める", async () => {
    const c = client();
    await mountFlow(c);
    // 1 つだけ開いているときは、まだ「すべて開く」
    openRow("stage-audit");
    toggleAll("すべて開く");
    expect(document.querySelectorAll('.config-flow-head[aria-expanded="false"]')).toHaveLength(0);
    const keys = c.data.workflow.sections.flatMap((s) => s.rows.map((r) => r.key));
    for (const key of keys)
      expect(
        within(panel()).getAllByRole("button", {
          name: `エージェントに頼む（Workflow の項目 ${key}）`,
        }).length,
        key,
      ).toBeGreaterThan(0);
    // 同じ値が 2 か所に出るのは、外した段階の行にも出す flow.skip だけ
    const shown = [...document.querySelectorAll("[data-key]")].map((e) =>
      e.getAttribute("data-key")!.slice(WORKFLOW_ITEM_PREFIX.length),
    );
    expect([...shown].sort()).toEqual(
      [...workflowDiagramKeys(c.data.workflow.diagram), "flow.skip"].sort(),
    );
    toggleAll("すべて閉じる");
    expect(document.querySelectorAll('.config-flow-head[aria-expanded="true"]')).toHaveLength(0);
    expect(document.querySelector(".config-flow-value")).toBeNull();
  });

  it("既定から変えた値のある行には、閉じたままでも左の線と「変更あり」が付き、独自の段階には「独自の段階」が付く（core の modified を写す）", async () => {
    const c = client();
    await mountFlow(c);
    const modified = [...document.querySelectorAll("[data-row].modified")].map((r) => [
      r.getAttribute("data-row"),
      [...r.querySelectorAll(".badge")].map((b) => b.textContent),
    ]);
    expect(modified).toEqual([
      ["status-review", ["変更あり"]],
      ["boundary-review-done", ["変更あり"]],
      ["stage-audit", ["変更あり"]],
      ["stage-deploy-staging", ["独自の段階"]],
      ["stage-release", ["変更あり"]],
      ["stage-retro", ["変更あり"]],
      ["skip", ["変更あり"]],
    ]);
    expect(document.querySelectorAll("[data-row]:not(.modified) .badge")).toHaveLength(0);
  });

  it("独自の段階を開くと、値と一緒に after・guide が出る。独自の段階の enter を変えると「変更あり」も付く", async () => {
    await mountFlow(
      client(
        workflowView({
          flow: {
            "deploy-staging": {
              enter: "human_only",
              decide: "always_ask",
              after: "audit",
              guide: "docs/flow/deploy.md",
            },
          },
        }),
      ),
    );
    expect(marks("stage-deploy-staging")).toEqual(["people", "ask"]);
    expect(
      [...head("stage-deploy-staging").querySelectorAll(".badge")].map((b) => b.textContent),
    ).toEqual(["独自の段階", "変更あり"]);
    expect(openRow("stage-deploy-staging")).toEqual([
      ["入る", "flow.deploy-staging.enter", "人だけ human_only既定は だれでも（anyone）"],
      [
        "終わり",
        "flow.deploy-staging",
        "エージェントはいつも人に聞く always_askafter audit guide docs/flow/deploy.md",
      ],
    ]);
    // 同梱の段階には札も after・guide もない
    openRow("stage-audit");
    expect(flowRow("stage-audit").querySelector(".badge, .config-workflow-custom")).toBeNull();
  });

  it("requires という名前の独自の段階は、キーが .requires で終わっても、事実でなく権限の値の言葉で出す（表は行の値の種類で引く）", async () => {
    const def: WorkflowDefinition = {
      ...WRITTEN_OVER_BASE,
      flow: {
        ...WRITTEN_OVER_BASE.flow,
        requires: { decide: "human_only", after: "plan", guide: "docs/flow/requires.md" },
      },
    };
    const c = client(workflowView(def));
    await mountFlow(c);
    expect(marks("stage-requires")).toEqual(["free", "people"]);
    expect(openRow("stage-requires")[1]).toEqual([
      "終わり",
      "flow.requires",
      "人だけ human_onlyafter plan guide docs/flow/requires.md",
    ]);
    // 値の言葉での検索にも当たる
    fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value: "人だけ" } });
    expect(litRows()).toContain("stage-requires");
  });

  it("割り当ての行に、チケットか Plan から始めたときだけ通ることを出し、流れの audit は「リポジトリの見直し」、境目は「見直しに出す」と出す", async () => {
    await mountFlow(client());
    expect(head("stage-assign").textContent).toContain("チケットか Plan から始めたときだけ通る");
    expect(document.querySelectorAll(".config-flow-stages > li")).toHaveLength(8);
    expect(
      [...document.querySelectorAll("[data-row]")].filter((r) =>
        r.textContent!.includes("から始めたときだけ"),
      ),
    ).toHaveLength(1);
    expect(head("stage-audit").textContent).toContain("リポジトリの見直し");
    expect(head("boundary-in_progress-review").textContent).toContain("見直しに出す");
  });

  it("添え書きの元（割り当てを通る対象の種類、流れの外の動きの行き先と戻し元）は core の図から写し、画面に規則を持たない", async () => {
    const view = workflowView({
      ...WRITTEN_OVER_BASE,
      states: { done: { label: "Shipped" }, abandoned: { label: "Dropped" } },
    });
    const noteOf = (id: string) => head(id).querySelector(".config-flow-note")?.textContent;
    // core の規則が変わったときの値を、図に直に書いて渡す
    const changed = {
      ...view.diagram,
      stages: view.diagram.stages.map((s) => ({ ...s, targets: null })),
      exceptions: view.diagram.exceptions.map((e) =>
        e.move === "abandon"
          ? { ...e, to: ["done" as const, "abandoned" as const] }
          : e.move === "reopen"
            ? { ...e, from: ["review" as const, "done" as const, "abandoned" as const] }
            : e,
      ),
    };
    await mountFlow(client({ ...view, diagram: changed }));
    // 対象の種類を選ばなくなった割り当てには、通る場合を添えない
    expect(noteOf("stage-assign")).toBeUndefined();
    expect(noteOf("exception-abandon")).toBe("→ Shipped・Dropped");
    expect(noteOf("exception-reopen")).toBe(`↑ ${jaOf("Review")}・Shipped・Dropped から`);
    cleanup();
    // core が今返す値では、対象の種類を持つ段階（割り当て）のどれにも文がある（文のない組み合わせを core が返すと落ちる）
    await mountFlow(client(view));
    const limited = view.diagram.stages.filter((s) => s.targets);
    expect(limited.map((s) => s.id)).toEqual(["assign"]);
    for (const s of limited) expect(noteOf(`stage-${s.id}`), s.id).toBeTruthy();
  });

  it("workflow.yaml がなければ、どの値も既定で出してそう知らせる。Workflow をまだ読めていないときは読み込み中を出す", async () => {
    await mountFlow(client(workflowView({}, { exists: false })));
    expect(screen.getByText("workflow.yaml がないので、どの値も既定の値")).toBeTruthy();
    expect(document.querySelectorAll(".modified")).toHaveLength(0);
    expect(marks("skip")).toEqual(["なし"]);
    cleanup();
    const failing = client();
    failing.handlers["workflow.show"] = () => {
      throw new Error("workflow.yaml を読めない");
    };
    await mount(failing);
    expect(within(panel()).getByText("読み込み中…")).toBeTruthy();
    expect(document.querySelector("section[data-section]")).toBeNull();
  });

  it("開いた行の値と節の見出しの吹き出しから、workflow.<key> を core の ask に渡して /dgconfig の依頼文を開く。画面は workflow.yaml を書かない", async () => {
    expect(WORKFLOW_ITEM_PREFIX).toBe(ASK_WORKFLOW_KEY);
    const c = client();
    await mountFlow(c);
    for (const key of ["flow", "exceptions", "governance"])
      expect(
        within(sectionOf(key).querySelector<HTMLElement>(".config-section-head")!).getAllByRole(
          "button",
          { name: `エージェントに頼む（Workflow の節 ${key}）` },
        ),
      ).toHaveLength(1);
    toggleAll("すべて開く");
    // 候補は画面で組まず、節と行の組（= を付けた workflow.<key>）を ask-menu に渡して引く
    await waitFor(() =>
      expect(
        c.calls
          .filter((x) => x.name === "ask-menu")
          .flatMap((x) => (x.input as { sets: string[] }).sets),
      ).toEqual(
        expect.arrayContaining(
          c.data.workflow.sections.flatMap((s) => s.rows.map((r) => `=workflow.${r.key}`)),
        ),
      ),
    );
    fireEvent.click(
      within(flowRow("stage-release")).getByRole("button", {
        name: "エージェントに頼む（Workflow の項目 flow.release）",
      }),
    );
    await waitFor(() => expect(screen.getAllByRole("menuitem")).toHaveLength(1));
    fireEvent.click(screen.getByRole("menuitem", { name: /設定を説明・変更する/ }));
    const composer = await screen.findByRole("region", { name: "エージェントに頼む" });
    fireEvent.click(within(composer).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer).getByLabelText("全文", { selector: "pre" }).textContent).toBe(
        "/dgconfig workflow.flow.release",
      ),
    );
    // 頼んでも行は閉じない
    expect(head("stage-release").getAttribute("aria-expanded")).toBe("true");
    const asks = c.calls.filter((x) => x.name === "ask").map((x) => x.input);
    expect(asks.length).toBeGreaterThan(0);
    expect(
      asks.every(
        (i) =>
          (i as { key?: string }).key === "workflow.flow.release" &&
          (i as { targets: string[] }).targets.length === 0,
      ),
    ).toBe(true);
    // 画面からは workflow.yaml も設定も書かない
    expect(c.calls.filter((x) => /^(workflow|config)\.(set|unset)$/.test(x.name))).toEqual([]);
  });

  it("節の見出しの吹き出しは、その項目の全体（workflow.<項目>）を /dgconfig に頼む", async () => {
    const c = client();
    await mountFlow(c);
    fireEvent.click(
      within(sectionOf("governance")).getByRole("button", {
        name: "エージェントに頼む（Workflow の節 governance）",
      }),
    );
    await waitFor(() => expect(screen.getAllByRole("menuitem")).toHaveLength(1));
    fireEvent.click(screen.getByRole("menuitem", { name: /設定を説明・変更する/ }));
    const composer = await screen.findByRole("region", { name: "エージェントに頼む" });
    fireEvent.click(within(composer).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer).getByLabelText("全文", { selector: "pre" }).textContent).toBe(
        "/dgconfig workflow.governance",
      ),
    );
  });

  it("検証の 7 つの場面の行に、割り当てた検証の名前とコマンドを、閉じたまま書いた順にすべて出す。割り当てのない場面は「回さない」、config に定義のない名前はそう出す", async () => {
    await mountFlow(client(workflowView(WITH_CHECKS)));
    const checksOf = (scene: string) =>
      [...flowRow(`scene-${scene}`).querySelectorAll("[data-check]")].map((li) => [
        li.getAttribute("data-check"),
        (li.querySelector("button") ?? li.querySelector(".error"))!.textContent,
      ]);
    expect(Object.fromEntries(VERIFY_SCENES.map((s) => [s, checksOf(s)]))).toEqual({
      push: [["related", "mise run verify:related"]],
      review: [],
      ready: [
        // 空白を含む引数は、区切りと見分けられるよう囲む
        ["fast", 'sh -c "pnpm lint && pnpm test"'],
        ["gone", "config.yaml に定義がない"],
      ],
      merge: [["fast", 'sh -c "pnpm lint && pnpm test"']],
      audit: [["full", "mise run verify:full"]],
      release: [["full", "mise run verify:full"]],
      publish: [
        ["full", "mise run verify:full"],
        ["scan", "mise run scan"],
      ],
    });
    expect(head("scene-review").textContent).toBe("見直しの前の検証回さない");
    expect(flowRows().filter((id) => flowRow(id!).textContent!.includes("回さない"))).toEqual([
      "scene-review",
    ]);
    // どの場面の名前にも「検証」が入る
    for (const s of VERIFY_SCENES) expect(head(`scene-${s}`).textContent, s).toContain("検証");
    // 定義のない名前には、移る先のボタンを出さない
    expect(flowRow("scene-ready").querySelectorAll("[data-check=gone] button")).toHaveLength(0);
    // 検証の名前・コマンド・「検証」で探せる
    const input = screen.getByLabelText("設定を検索");
    for (const [query, rows] of [
      ["mise run scan", ["scene-publish"]],
      ["定義がない", ["scene-ready"]],
      ["回さない", ["scene-review"]],
      ["検証", VERIFY_SCENES.map((s) => `scene-${s}`)],
    ] as const) {
      fireEvent.change(input, { target: { value: query } });
      expect(litRows(), query).toEqual(rows);
    }
  });

  it("どの場面にも割り当てがなければ 7 つとも「回さない」と出し、config.yaml を読めなければ、名前とその理由を出す", async () => {
    await mountFlow(client(workflowView(WRITTEN_OVER_BASE)));
    for (const s of VERIFY_SCENES) expect(marks(`scene-${s}`), s).toEqual(["回さない"]);
    expect(document.querySelector("[data-check]")).toBeNull();
    cleanup();
    await mountFlow(
      client(
        workflowView(WITH_CHECKS, {
          verifications: assignedVerifications(
            { kind: "unreadable", reason: "x" },
            resolveWorkflow(WITH_CHECKS).verify,
          ),
        }),
      ),
    );
    expect(flowRow("scene-push").querySelector("[data-check]")!.textContent).toBe(
      "related config.yaml を読めないので、コマンドがわからない",
    );
    expect(document.querySelector("[data-check] button")).toBeNull();
  });

  it("検証のコマンドを押すと、検索を外して設定のタブへ移り、閉じた節も開いて、その検証の欄にフォーカスを移す", async () => {
    const c = client(workflowView(WITH_CHECKS));
    const show = c.handlers["config.show"]!;
    c.handlers["config.show"] = (input) => ({
      ...(show(input) as object),
      team: { verify: CHECKS },
      fields: verifyFields(CHECKS),
    });
    await mountFlow(c);
    const input = screen.getByLabelText<HTMLInputElement>("設定を検索");
    fireEvent.change(input, { target: { value: "scan" } });
    fireEvent.click(
      within(flowRow("scene-publish")).getByRole("button", { name: "mise run scan" }),
    );
    expect(screen.getByRole("tab", { name: "設定" }).getAttribute("aria-selected")).toBe("true");
    expect(input.value).toBe("");
    // 使い回し方を添えた形の検証の鍵（verify.<名前>.command）の欄
    const field = document.querySelector('.config-field[data-key="verify.scan.command"]')!;
    await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
    expect(document.activeElement!.tagName).toBe("INPUT");
    expect(field.closest("details.config-fold")!.hasAttribute("open")).toBe(true);
    // 移るだけで、何も書かない
    expect(c.calls.filter((x) => /^(workflow|config)\.(set|unset)$/.test(x.name))).toEqual([]);
  });

  it("検証の場面の行を開くと、割り当ての変更を workflow.verify.<場面> で /dgconfig に頼める。割り当てのない場面からも頼める", async () => {
    await mountFlow(client(workflowView(WITH_CHECKS)));
    expect(openRow("scene-publish")).toEqual([["検証", "verify.publish", "fullscan既定は 空"]]);
    expect(openRow("scene-review")).toEqual([["検証", "verify.review", "空"]]);
    fireEvent.click(
      within(flowRow("scene-review")).getByRole("button", {
        name: "エージェントに頼む（Workflow の項目 verify.review）",
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: /設定を説明・変更する/ }));
    const composer = await screen.findByRole("region", { name: "エージェントに頼む" });
    fireEvent.click(within(composer).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer).getByLabelText("全文", { selector: "pre" }).textContent).toBe(
        "/dgconfig workflow.verify.review",
      ),
    );
  });

  it("検索に当たらない行は消さずに薄くし、線と節を残す。1 つも当たらなければそう知らせる", async () => {
    await mountFlow(client());
    const input = screen.getByLabelText("設定を検索");
    expect(input.getAttribute("placeholder")).toBe("Workflow を検索（名前・キー・値）");
    const search = (value: string) => fireEvent.change(input, { target: { value } });
    const all = flowRows();
    const rails = () => document.querySelectorAll(".config-flow-rail").length;
    const lines = rails();
    expect(litRows()).toEqual(all);
    search("flow.release");
    expect(litRows()).toEqual(["stage-release"]);
    // 当たった行も閉じたまま
    expect(head("stage-release").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("該当する設定がない")).toBeNull();
    // 当たらない行も開ける
    expect(openRow("stage-audit")).toHaveLength(2);
    search("当たらない語");
    expect(litRows()).toEqual([]);
    expect(screen.getByText("該当する設定がない")).toBeTruthy();
    // どの検索でも、行・線・節は同じだけ残る
    expect(flowRows()).toEqual(all);
    expect(rails()).toBe(lines);
    expect(document.querySelectorAll("section[data-section]")).toHaveLength(3);
    // 空白だけなら検索していないのと同じ
    search("  ");
    expect(litRows()).toEqual(all);
  });

  it.each([
    { language: "ja", one: "1 行が当たった", many: "行が当たった", none: "該当する設定がない" },
    { language: "en", one: "1 row matches", many: "rows match", none: "No matching settings" },
  ] as const)(
    "検索している間だけ、当たった行の数か、当たらない知らせのどちらか 1 文を、初めからある role=status に出す（$language）",
    async ({ language, one, many, none }) => {
      setLanguage(language);
      try {
        await mountFlow(client());
        const input = within(panel()).getByRole("searchbox");
        const search = (value: string) => fireEvent.change(input, { target: { value } });
        // 文が変わる前から同じ要素がないと、読み上げられないことがある
        const status = within(panel()).getByRole("status");
        expect(status.textContent).toBe("");
        search("flow.release");
        expect(litRows()).toHaveLength(1);
        expect(status.textContent).toBe(one);
        search("flow");
        expect(litRows().length).toBeGreaterThan(1);
        expect(status.textContent).toBe(`${litRows().length} ${many}`);
        search("zzz");
        expect(status.textContent).toBe(none);
        expect(within(panel()).getAllByText(none)).toEqual([status]);
        search("  ");
        expect(status.textContent).toBe("");
        expect(within(panel()).getAllByRole("status")).toEqual([status]);
      } finally {
        setLanguage("ja");
      }
    },
  );

  it("検索は、行に見えている名前・印の言葉・添えた文と、中の値の名前・キー・値のどれでも当たる", async () => {
    const exceptions = { abandon: "always_ask", back: "anyone", reopen: "agent_only" } as const;
    await mountFlow(
      client(workflowView({ ...WRITTEN_OVER_BASE, exceptions, wip: WIP_ON_EVERY_STATUS })),
    );
    const input = screen.getByLabelText("設定を検索");
    const governance = ["delete", "config", "reassign", "epic", "create", "labels"].map(
      (o) => `governance-${o}`,
    );
    const withMark = (mark: string) =>
      flowRows().filter((id) => flowRow(id!).querySelector(`[data-mark="${mark}"]`));
    for (const [query, rows] of [
      // 図に見えている名前。値を持たない実装の段階にも当たる
      ["実装", ["stage-work"]],
      ["完了にする", ["boundary-review-done"]],
      ["やめる", ["exception-abandon"]],
      ["依存先が終わった", ["boundary-todo-in_progress"]],
      ["Client Review", ["status-review"]],
      // 右の列の言葉
      ["上限 5", ["status-in_progress"]],
      ["外した段階", ["stage-retro"]],
      // キー（大文字小文字は区別しない。workflow. を付けた形でも当たる）
      ["REVIEW.DONE", ["boundary-review-done"]],
      ["workflow.exceptions.back", ["exception-back"]],
      // どのキーにも付く workflow. の中の文字では当てない
      ["work", ["stage-work"]],
      ["workflow", flowRows().filter((id) => id !== "stage-work")],
      // 節の名前：その節の行をすべて（図が兼ねる節も）
      ["カンバンの管理", governance],
      ["流れの外の動き", ["exception-abandon", "exception-back", "exception-reopen"]],
      ["WIP の上限", WIP_ROWS],
      // 独自の段階の guide
      ["docs/flow", ["stage-deploy-staging"]],
      // 印の短い言葉。外した段階は印を出さないが、中の値（振り返りに入る：だれでも）に当たる
      [
        "聞かない",
        flowRows().filter((id) => withMark("free").includes(id) || id === "stage-retro"),
      ],
      ["auto 以外", withMark("auto")],
      ["AI だけ", ["exception-reopen"]],
      ["人だけ", ["boundary-review-done", "stage-release", "governance-delete"]],
      ["human_only", ["boundary-review-done", "stage-release", "governance-delete"]],
    ] as const) {
      fireEvent.change(input, { target: { value: query } });
      expect(litRows(), query).toEqual(rows);
    }
    expect(withMark("free").length).toBeGreaterThan(0);
    expect(withMark("auto").length).toBeGreaterThan(0);
  });

  // 画面に出る英語の文は l10n-screens の snapshot が見るので、ここでは画面に出ない（検索だけが使う）名前を確かめる
  it("英語の表示では、検索だけが使う節・値・段階に入る値の名前も英語で当たる", async () => {
    setLanguage("en");
    try {
      await mountFlow(client(workflowView({ ...WRITTEN_OVER_BASE, wip: WIP_ON_EVERY_STATUS })));
      const input = within(panel()).getByRole("searchbox");
      for (const [query, rows] of [
        ["WIP limits", WIP_ROWS],
        ["Display name of todo", ["status-todo"]],
        ["Who decides to finish", ["boundary-review-done"]],
        ["Entering release", ["stage-release"]],
        ["Entering deploy-staging", ["stage-deploy-staging"]],
      ] as const) {
        fireEvent.change(input, { target: { value: query } });
        expect(litRows(), query).toEqual(rows);
      }
    } finally {
      setLanguage("ja");
    }
  });
});

describe("Workflow のタブの部品", () => {
  it("core が返すどの節と行にも名前がある（項目を足したときの漏れを防ぐ）。独自の段階は ID を名前にする", () => {
    // wip はどの列にも上限を書いた形で、5 つの列の行を出させる
    const all = workflowSections(
      resolveWorkflow({ wip: { todo: 1, in_progress: 1, review: 1, done: 1, abandoned: 1 } }),
    );
    for (const s of all) {
      expect(workflowSectionName(s.key), s.key).not.toBe(s.key);
      for (const r of s.rows) {
        expect(workflowRowName(r.key), r.key).not.toBe(r.key);
        // 同梱の段階の enter の行は、鍵の最後の部分や独自の段階の形でなく、段階の名前から作った名前を持つ
        expect(workflowRowName(r.key), r.key).not.toBe("enter");
        expect(workflowRowName(r.key), r.key).not.toBe(`${r.key.split(".")[1]} に入る`);
      }
    }
    expect(workflowSectionName("unknown")).toBe("unknown");
    expect(workflowRowName("flow.release")).toBe("リリース");
    expect(workflowRowName("flow.release.enter")).toBe("リリースに入る");
    expect(workflowRowName("flow.deploy-staging")).toBe("deploy-staging");
    expect(workflowRowName("flow.deploy-staging.enter")).toBe("deploy-staging に入る");
  });

  it("図のどの境目にも名前がある（キーの矢印のまま出さない）", async () => {
    await mountFlow(client());
    for (const b of BOUNDARIES)
      expect(head(`boundary-${b.from}-${b.to}`).textContent, `${b.from} → ${b.to}`).not.toContain(
        "→",
      );
  });

  it("印は値の名前でなく core の効き方（effects）から決め、5 つの値に 5 つの印を当てる。効き方のない値には印を当てない", () => {
    expect(decisionEffects().map((e) => [e.decision, workflowMarkOf(e)])).toEqual([
      ["human_only", "people"],
      ["always_ask", "ask"],
      ["ask_unless_auto", "auto"],
      ["anyone", "free"],
      ["agent_only", "agent"],
    ]);
    expect(workflowMarkOf(undefined)).toBeUndefined();
  });

  it("core のどの権限の値・事実・同梱の段階にも言葉があり、どの表で引くかは行の値の種類（kind）で決める（表示名と WIP の上限は言葉を持たない）", () => {
    for (const d of DECISIONS) expect(workflowValueWord("decision", d), d).toBeDefined();
    for (const f of FACT_NAMES) {
      const word = workflowValueWord("fact", f);
      expect(word, f).toBeDefined();
      expect(workflowValueWord("fact", `!${f}`)).toBe(`否定：${word}`);
    }
    for (const s of FLOW_BUNDLED_STAGES) expect(workflowValueWord("stage", s), s).toBeDefined();
    // 独自の段階と知らない値は言葉を持たない
    expect(workflowValueWord("stage", "deploy-staging")).toBeUndefined();
    expect(workflowValueWord("fact", "unknown")).toBeUndefined();
    // ほかの種類の表では引かない：表示名に権限の値と同じ文字を書いても訳さない
    for (const kind of WORKFLOW_ROW_KINDS.filter((k) => k !== "decision"))
      expect(workflowValueWord(kind, "anyone"), kind).toBeUndefined();
    expect(workflowValueWord("limit", "3")).toBeUndefined();
  });

  it("core が返すどの行の値も、その行の値の種類の表で言葉を引ける（種類を足したときの漏れを防ぐ）", () => {
    const rows = workflowSections(resolveWorkflow(WRITTEN_OVER_BASE)).flatMap((s) => s.rows);
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(WORKFLOW_ROW_KINDS));
    const worded = {
      name: false,
      limit: false,
      fact: true,
      decision: true,
      stage: true,
      verification: false,
    };
    for (const r of rows)
      for (const v of Array.isArray(r.value) ? r.value : r.value === null ? [] : [String(r.value)])
        expect(workflowValueWord(r.kind, v) !== undefined, `${r.key} ${v}`).toBe(worded[r.kind]);
  });
});
