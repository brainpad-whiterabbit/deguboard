// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "@deguboard/core";
import { App } from "../app.js";
import { ClientError } from "../client/http.js";
import { setLanguage } from "../l10n.js";
import { StoreProvider, useStore, type Store } from "../store.js";
import { BRANCHING_KEYS, branchingStarts, mockClient } from "../test-helpers.js";
import type { BranchingLane, BranchingView, ConfigField } from "../types.js";
import { branchingLayout, modeValues } from "./config-branching.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
});

/**
 * 節に関わる項目だけを core と同じ形で持つ（説明は短くしたもの）。git.remote は Git の節に残る項目、commit.mode は画面を
 * 読み終えた合図に名前を待つ項目。ほかの項目の出し方は config.test.tsx が確かめる
 */
const FIELDS: ConfigField[] = [
  {
    key: "git.remote",
    type: "string",
    summary: "リモート",
    description: "リモート",
    default: "origin",
    scope: "local",
    clears_to_default: true,
  },
  {
    key: "git.base_branch",
    type: "string",
    summary: "基準",
    description: "基準",
    default: "main",
    scope: "team",
    clears_to_default: true,
  },
  {
    key: "commit.mode",
    type: "enum",
    options: ["each", "batch", "manual"],
    summary: "書き込みをいつコミットするか",
    description: "書き込みをいつコミットするか",
    default: "batch",
    scope: "local",
    clears_to_default: false,
  },
  {
    key: "merge.delete_branch",
    type: "boolean",
    summary: "マージの後に消す",
    description: "マージの後に消す",
    default: false,
    scope: "team",
    clears_to_default: false,
  },
];

const lane = (
  name: string,
  kind: BranchingLane["kind"],
  extra: Partial<BranchingLane> = {},
): BranchingLane => ({
  name,
  kind,
  base: null,
  default: false,
  labels: [],
  epics: [],
  iterations: [],
  ...extra,
});

/**
 * git-flow の形に、Epic e3 の base（dg が作った feature/login）と、パターンのレーン（release/*）と、
 * dg merge が拒む合流を足したグラフ。画面は core の判定をしないので、データは手で組む
 */
const GIT_FLOW: BranchingView = {
  mode: {
    mode: "git-flow",
    develop: "develop",
    main: "main",
    hotfixLabel: "hotfix",
    hotfixPrefix: "hotfix",
  },
  graph: {
    lanes: [
      lane("develop", "branch", { default: true }),
      lane("main", "branch", { labels: ["hotfix"] }),
      lane("release/*", "pattern"),
      lane("feature/login", "branch", { epics: ["e3"] }),
      lane("<id>-<value>", "work", { base: "develop" }),
      lane("hotfix/<id>-<value>", "work", { base: "main", labels: ["hotfix"] }),
      lane("<id>-<value>", "work", { base: "feature/login" }),
      lane("<id>-<value>", "work", { base: "release/*" }),
    ],
    forks: [
      { from: "develop", to: "feature/login", kind: "base", created: true },
      { from: "develop", to: "<id>-<value>", kind: "work", created: null },
      { from: "main", to: "hotfix/<id>-<value>", kind: "work", created: null },
      { from: "feature/login", to: "<id>-<value>", kind: "work", created: null },
      { from: "release/*", to: "<id>-<value>", kind: "work", created: null },
    ],
    merges: [
      { from: "<id>-<value>", to: "develop", kind: "work", method: "squash", refused: false },
      { from: "hotfix/<id>-<value>", to: "main", kind: "work", method: "squash", refused: false },
      {
        from: "<id>-<value>",
        to: "feature/login",
        kind: "work",
        method: "squash",
        refused: false,
      },
      { from: "<id>-<value>", to: "release/*", kind: "work", method: "rebase", refused: true },
      { from: "develop", to: "main", kind: "promote", method: "merge", refused: false },
      { from: "feature/login", to: "develop", kind: "promote", method: "merge", refused: false },
    ],
  },
  keys: BRANCHING_KEYS,
  starts: branchingStarts({
    mode: "git-flow",
    develop: "develop",
    main: "main",
    hotfixLabel: "hotfix",
    hotfixPrefix: "hotfix",
  }),
};

/**
 * 設定画面の client。config.show・config.set はチームの値だけを持つ。config.branching は、view を渡さなければ core と同じく
 * チームの git.base_branch だけの config を github-flow と読み、その base の作業ブランチを squash で戻すグラフを返す
 * （保存した値で変わることを確かめるため）
 */
function branchingClient(view?: BranchingView | (() => BranchingView)) {
  const client = mockClient();
  const config = {
    git: { remote: "origin", base_branch: "main" },
    commit: { mode: "each" },
    merge: { delete_branch: false },
  };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? { config, team: config, local: {}, defaults: defaultConfig(), fields: FIELDS }
      : config;
  client.handlers["config.set"] = (input) => {
    const { key, value } = input as { key: string; value: unknown };
    const [top, leaf] = key.split(".") as [keyof typeof config, string];
    (config[top] as Record<string, unknown>)[leaf] = value;
    return config;
  };
  client.handlers["config.branching"] = () => {
    if (typeof view === "function") return view();
    if (view) return view;
    const base = config.git.base_branch;
    return {
      mode: { mode: "github-flow", base },
      graph: {
        lanes: [lane(base, "branch", { default: true }), lane("<id>-<value>", "work", { base })],
        forks: [{ from: base, to: "<id>-<value>", kind: "work", created: null }],
        merges: [
          { from: "<id>-<value>", to: base, kind: "work", method: "squash", refused: false },
        ],
      },
      keys: BRANCHING_KEYS,
      starts: branchingStarts({ mode: "github-flow", base }),
    } satisfies BranchingView;
  };
  return { client, config };
}

/** 画面の外の変化のあと store を読み直させるため、描いた store を受け取る */
const probed: { store: Store | null } = { store: null };
function StoreProbe() {
  const store = useStore();
  useEffect(() => {
    probed.store = store;
  });
  return null;
}

function mount(client: ReturnType<typeof mockClient>) {
  window.location.hash = "#/config";
  render(
    <StoreProvider client={client}>
      <StoreProbe />
      <App />
    </StoreProvider>,
  );
}

/**
 * 描き直しと、その後に続く非同期の処理（読み直し・応答の反映）が終わるまで act で流す。
 * 1 tick の待ち（setTimeout 0）では、描き直しや後から始まる要求を取りこぼすので、流しきってから確かめる
 */
async function settle() {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

const fieldOf = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
const section = () => screen.queryByRole("region", { name: "ブランチ戦略" });
const modeText = () => section()!.querySelector(".config-branching-mode")!.textContent;
const drawnLanes = () =>
  [...section()!.querySelectorAll("svg [data-lane]")].map(
    (e) => `${e.getAttribute("data-kind")}:${e.getAttribute("data-lane")}`,
  );
const mergeItems = () =>
  [...section()!.querySelectorAll(".config-branching-merges li")].map((e) => e.textContent);

describe("設定画面のブランチ戦略の節（config.branching を読むだけで描く。t1370）", () => {
  it("ブランチに関わる項目を 1 つの節に集め、先頭に読み取ったモードと中の値、git のグラフを出す。入力欄はブランチの項目にだけある", async () => {
    const { client } = branchingClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const s = await waitFor(() => {
      const found = section();
      expect(found?.querySelector(".config-branching-graph")).toBeTruthy();
      return found!;
    });
    expect(client.calls).toContainEqual({ name: "config.branching", input: {} });
    // ブランチ戦略の項目（git.base_branch・merge.delete_branch）はこの節にあり、Git の節にはない
    expect(within(s).getByText("git.base_branch")).toBeTruthy();
    expect(within(s).getByText("merge.delete_branch")).toBeTruthy();
    const git = screen.getByRole("region", { name: "Git" });
    expect(within(git).queryByText("git.base_branch")).toBeNull();
    expect(within(git).getByText("git.remote")).toBeTruthy();
    // 先頭はモードとグラフで、項目の行より前にある
    const overview = s.querySelector(".config-branching")!;
    expect(overview.compareDocumentPosition(fieldOf("git.base_branch"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(modeText()).toContain("読み取ったモード");
    expect(modeText()).toContain("github-flow");
    expect(modeText()).toContain("基準のブランチ: main");
    expect(drawnLanes()).toEqual(["branch:main", "work:<id>-<value>"]);
    expect(mergeItems()).toEqual(["<id>-<value> → main squash"]);
    // モードとグラフは読むだけ：先頭の入力欄は、図の直下のモードを選んで書く欄（config-branching-set.tsx）のものだけ
    const controls = [...overview.querySelectorAll("input, select, textarea, button")];
    expect(controls.filter((c) => !c.closest(".config-branching-set"))).toEqual([]);
    expect(overview.querySelector(".config-branching-figure")!.nextElementSibling).toBe(
      overview.querySelector(".config-branching-set"),
    );
  });

  it("git.base_branch のほかの項目は「個別に調整」に畳み、見出しに項目の数とチームで変えた数を出す", async () => {
    const { client, config } = branchingClient();
    // チームが既定（false）から変えた項目
    config.merge.delete_branch = true;
    mount(client);
    await screen.findByText("コミットの仕方");
    const s = await waitFor(() => {
      const found = section();
      expect(found?.querySelector(".config-branching-graph")).toBeTruthy();
      return found!;
    });
    const more = s.querySelector<HTMLDetailsElement>('[data-group="branching-more"]')!;
    // 基準のブランチは畳まず、モードを選んで書く欄の下に出す
    expect(more.contains(fieldOf("git.base_branch"))).toBe(false);
    expect(s.querySelector(".config-branching")!.compareDocumentPosition(more)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(more.contains(fieldOf("merge.delete_branch"))).toBe(true);
    // チームが既定から変えた項目があっても既定では閉じ、見出しにその数を出す
    expect(more.open).toBe(false);
    const head = more.querySelector("summary")!;
    const fields = more.querySelectorAll("[data-key]").length;
    expect(head.querySelector(".config-group-count")!.textContent).toBe(`${fields} 項目`);
    const changed = [...more.querySelectorAll("[data-key]")].filter((e) =>
      e.classList.contains("modified"),
    ).length;
    expect(changed).toBeGreaterThan(0);
    expect(head.querySelector(".config-group-changed")!.textContent).toBe(`変更 ${changed}`);
  });

  it("検索か絞り込みが「個別に調整」の項目に当たったら開いて出し、当たらなければ出さない", async () => {
    const { client, config } = branchingClient();
    // 「チームで変えた」の絞り込みに当たる項目
    config.merge.delete_branch = true;
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(section()?.querySelector(".config-branching-graph")).toBeTruthy());
    const more = () => document.querySelector<HTMLDetailsElement>('[data-group="branching-more"]');
    const search = (value: string) =>
      fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
        target: { value },
      });
    search("merge.delete_branch");
    await settle();
    expect(more()!.open).toBe(true);
    expect(more()!.contains(fieldOf("merge.delete_branch"))).toBe(true);
    search("git.base_branch");
    await settle();
    expect(more()).toBeNull();
    search("");
    await settle();
    expect(more()!.open).toBe(false);
    fireEvent.click(
      within(screen.getByRole("group", { name: "設定を絞り込む" })).getByRole("button", {
        name: /^チームで変えた/,
      }),
    );
    await settle();
    expect(more()!.open).toBe(true);
  });

  it("どのモードの値とも一致しなければ、中の値の代わりにカスタムと出す", async () => {
    const { client } = branchingClient({ ...GIT_FLOW, mode: { mode: "custom" } });
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("カスタム"));
    expect(modeText()).toContain("どのモードの値とも一致しない");
    expect(modeText()).not.toContain("基準のブランチ");
  });

  it("グラフは core のレーン・分かれ目・合流を描くだけ：作業ブランチは base のすぐ下、統合と拒まれる合流は印を付けて出す", async () => {
    const { client } = branchingClient(GIT_FLOW);
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("git-flow"));
    expect(modeText()).toContain("集めるブランチ: develop");
    expect(modeText()).toContain("hotfix の接頭辞: hotfix");
    expect(drawnLanes()).toEqual([
      "branch:develop",
      "work:<id>-<value>",
      "branch:main",
      "work:hotfix/<id>-<value>",
      "pattern:release/*",
      "work:<id>-<value>",
      "branch:feature/login",
      "work:<id>-<value>",
    ]);
    // レーンの下の 1 行：既定の base・導くラベル・base にする Epic
    const notes = [...section()!.querySelectorAll(".config-branching-note")].map(
      (e) => e.textContent,
    );
    expect(notes).toContain("既定の base");
    expect(notes).toContain("作業ブランチ · ラベル hotfix のチケット");
    expect(notes).toContain("e3 の base");
    expect(mergeItems()).toEqual([
      "<id>-<value> → develop squash",
      "hotfix/<id>-<value> → main squash",
      "<id>-<value> → feature/login squash",
      "<id>-<value> → release/* rebase （review.mode が local の dg merge は squash でないので拒む）",
      "develop → main 統合 merge",
      "feature/login → develop 統合 merge",
    ]);
    const svg = section()!.querySelector("svg")!;
    expect(svg.querySelectorAll(".config-branching-merge.promote.dot")).toHaveLength(2);
    expect(svg.querySelectorAll(".config-branching-merge.refused.dot")).toHaveLength(1);
    expect(within(section()!).getByText("rebase（拒まれる）")).toBeTruthy();
  });

  it("節の値を保存すると config.branching を読み直し、モードとグラフを新しい値で描き直す", async () => {
    const { client } = branchingClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: main"));
    const input = within(fieldOf("git.base_branch")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "develop" } });
    fireEvent.blur(input);
    fireEvent.click(within(fieldOf("git.base_branch")).getByText("保存する"));
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: develop"));
    expect(drawnLanes()).toEqual(["branch:develop", "work:<id>-<value>"]);
    expect(mergeItems()).toEqual(["<id>-<value> → develop squash"]);
  });

  it("画面の外で変わったあとの store の読み直しでも config.branching を読み直し、モードとレーンを描き直す", async () => {
    // Epic・Iteration の base は設定画面の外（dg epic update --base など）で変わり、store の読み直し（入口の reload や自動の取り込み）だけが合図になる
    let view: BranchingView | null = null;
    const { client } = branchingClient();
    const base = client.handlers["config.branching"]!;
    client.handlers["config.branching"] = (input) => view ?? base(input);
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: main"));
    view = GIT_FLOW;
    // 画面は読み込み中の印（store.loading）が下りたのを合図に読み直すので、印が立った描画を先に流す
    // （1 つの act で reload を待つと、立てて下ろすまでがまとめて描かれ、印の変化が画面に届かない）
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = probed.store!.reload();
    });
    await act(() => reloaded);
    await waitFor(() => expect(modeText()).toContain("git-flow"));
    expect(drawnLanes()).toEqual([
      "branch:develop",
      "work:<id>-<value>",
      "branch:main",
      "work:hotfix/<id>-<value>",
      "pattern:release/*",
      "work:<id>-<value>",
      "branch:feature/login",
      "work:<id>-<value>",
    ]);
    // 画面では何も保存していない
    expect(client.calls.filter((c) => c.name === "config.set")).toEqual([]);
  });

  it("後に始めた読み直しの応答だけを出し、先に始めて後に返った古い応答で戻さない", async () => {
    const { client } = branchingClient();
    const pending: (() => void)[] = [];
    const base = client.handlers["config.branching"]!;
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: main"));
    // 保存の後の読み直しを止めておき、その間に次の値を保存して読み直す
    client.handlers["config.branching"] = () => {
      const old = base({});
      return new Promise((resolve) => pending.push(() => resolve(old)));
    };
    const box = within(fieldOf("merge.delete_branch")).getByRole<HTMLInputElement>("checkbox");
    fireEvent.click(box);
    await waitFor(() => expect(pending.length).toBeGreaterThan(0));
    await waitFor(() => expect(box.disabled).toBe(false));
    client.handlers["config.branching"] = () => ({ ...GIT_FLOW, mode: { mode: "custom" } });
    fireEvent.click(box);
    await waitFor(() => expect(modeText()).toContain("カスタム"));
    // 止めていた古い応答が後から返っても、描き直さない
    for (const resolve of pending) resolve();
    await settle();
    expect(modeText()).toContain("カスタム");
  });

  it("読めなければ理由を節の中に出し、項目の欄はそのまま使える", async () => {
    const { client } = branchingClient(() => {
      throw new ClientError({ code: "INTERNAL", message: "読めない理由" });
    });
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() =>
      expect(within(section()!).getByText("ブランチ戦略を読めない: 読めない理由")).toBeTruthy(),
    );
    expect(within(fieldOf("git.base_branch")).getByRole("textbox")).toBeTruthy();
  });

  it("英語の表示では、節の名前とモードの中の値の名前を英語で出す", async () => {
    setLanguage("en");
    try {
      const { client } = branchingClient(GIT_FLOW);
      mount(client);
      await screen.findByText("Commit mode");
      const s = screen.getByRole("region", { name: "Branching strategy" });
      await waitFor(() =>
        expect(s.querySelector(".config-branching-mode")!.textContent).toContain(
          "Branch that collects the work: develop",
        ),
      );
      expect(within(s).getByText("Mode read from the values")).toBeTruthy();
    } finally {
      setLanguage("ja");
    }
  });
});

describe("ブランチ戦略の節の部品", () => {
  it("branchingLayout は作業ブランチを base のすぐ下に並べ、どの分かれ目と合流にも座標を付ける。Epic の base は分かれ目から始める", () => {
    const layout = branchingLayout(GIT_FLOW.graph);
    expect(layout.rows.map((r) => r.lane.name)).toEqual([
      "develop",
      "<id>-<value>",
      "main",
      "hotfix/<id>-<value>",
      "release/*",
      "<id>-<value>",
      "feature/login",
      "<id>-<value>",
    ]);
    // 作業ブランチは base ごとに別の行（name と base の組で一意）
    expect(new Set(layout.rows.map((r) => r.key)).size).toBe(8);
    expect(layout.works).toHaveLength(4);
    expect(layout.works.every((w) => w.forked && w.merge !== undefined)).toBe(true);
    expect(layout.baseForks).toHaveLength(1);
    expect(layout.promotes.map((p) => `${p.merge.from}>${p.merge.to}`)).toEqual([
      "develop>main",
      "feature/login>develop",
    ]);
    // 作業ブランチの線は base の分かれ目より右から、統合はどの作業ブランチの合流より右に置く
    const feature = layout.rows.find((r) => r.lane.name === "feature/login")!;
    const develop = layout.rows.find((r) => r.lane.name === "develop")!;
    expect(feature.x0).toBeGreaterThan(develop.x0);
    const lastWork = Math.max(
      ...layout.rows.filter((r) => r.lane.kind === "work").map((r) => r.x1),
    );
    expect(Math.min(...layout.promotes.map((p) => p.x))).toBeGreaterThan(lastWork);
    expect(layout.width).toBeGreaterThan(Math.max(...layout.promotes.map((p) => p.x)));
  });

  it("modeValues はモードの値を表示名と値の組にし、環境の並びは統合の順に矢印でつなぐ", () => {
    expect(modeValues({ mode: "env", base: "main", envs: ["staging", "production"] })).toEqual([
      ["基準のブランチ", "main"],
      ["環境の並び", "staging → production"],
    ]);
    expect(
      modeValues({ mode: "long-lived", base: "main", branches: ["feature/*", "release/*"] }),
    ).toEqual([
      ["基準のブランチ", "main"],
      ["長く続くブランチ", "feature/*, release/*"],
    ]);
    expect(modeValues({ mode: "custom" })).toEqual([]);
  });
});
