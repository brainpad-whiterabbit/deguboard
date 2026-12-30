// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { configFields, defaultConfig } from "@deguboard/core";
import { App } from "../app.js";
import { ClientError } from "../client/http.js";
import { setLanguage } from "../l10n.js";
import { StoreProvider, useStore, type Store } from "../store.js";
import { BRANCHING_KEYS, branchingStarts, configShowRest, mockClient } from "../test-helpers.js";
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
  // モードと単位（説明の検索も確かめる）とマージの項目は core の定義のまま
  ...configFields().filter((f) => f.key.startsWith("git.branching.") || f.key.startsWith("merge.")),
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
  epics: [],
  iterations: [],
  example: null,
  ...extra,
});

/**
 * develop を base にする github-flow に、Epic e3 の base（dg が作った feature/login）と、Iteration s4 の base（release/1.x）を
 * 足したグラフ。画面は core の判定をしないので、データは手で組む
 */
const WITH_GROUPS: BranchingView = {
  mode: { mode: "github-flow", base: "develop" },
  graph: {
    lanes: [
      lane("develop", "branch", { default: true }),
      lane("feature/login", "branch", { epics: ["e3"] }),
      lane("release/1.x", "branch", { iterations: ["s4"] }),
      lane("<id>-<value>", "work", { base: "develop" }),
      lane("<id>-<value>", "work", { base: "feature/login" }),
      lane("<id>-<value>", "work", { base: "release/1.x" }),
    ],
    forks: [
      { from: "develop", to: "feature/login", kind: "base", created: true },
      { from: "develop", to: "release/1.x", kind: "base", created: false },
      { from: "develop", to: "<id>-<value>", kind: "work", created: null },
      { from: "feature/login", to: "<id>-<value>", kind: "work", created: null },
      { from: "release/1.x", to: "<id>-<value>", kind: "work", created: null },
    ],
    merges: [
      { from: "<id>-<value>", to: "develop", kind: "work", method: "squash" },
      { from: "<id>-<value>", to: "feature/login", kind: "work", method: "squash" },
      { from: "<id>-<value>", to: "release/1.x", kind: "work", method: "squash" },
      { from: "feature/login", to: "develop", kind: "promote", method: "merge" },
    ],
  },
  keys: BRANCHING_KEYS,
  ...branchingStarts({ mode: "github-flow", base: "develop" }),
};

/**
 * 設定画面の client。config.show・config.set はチームの値だけを持つ。config.branching は、view を渡さなければ core と同じく
 * チームの git.base_branch だけの config を github-flow と読み、その base の作業ブランチを squash で戻すグラフを返す
 * （保存した値で変わることを確かめるため）
 */
function branchingClient(view?: BranchingView | (() => BranchingView)) {
  const client = mockClient();
  const config = {
    git: { remote: "origin", base_branch: "main", branching: defaultConfig().git.branching },
    commit: { mode: "each" },
    merge: defaultConfig().merge,
  };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? { config, team: config, local: {}, ...configShowRest(), fields: FIELDS }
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
        merges: [{ from: "<id>-<value>", to: base, kind: "work", method: "squash" }],
      },
      keys: BRANCHING_KEYS,
      ...branchingStarts({ mode: "github-flow", base }),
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
    // モードとグラフは読むだけ：先頭の入力欄は、図の上のモードを選んで書く欄（config-branching-set.tsx）のものだけ
    const controls = [...overview.querySelectorAll("input, select, textarea, button")];
    expect(controls.filter((c) => !c.closest(".config-branching-set"))).toEqual([]);
    expect(overview.firstElementChild).toBe(overview.querySelector(".config-branching-set"));
    expect(overview.lastElementChild!.contains(s.querySelector(".config-branching-figure"))).toBe(
      true,
    );
  });

  it("merge.* の 3 項目だけを「マージの設定」に畳み、見出しに項目の数とチームで変えた数を出す。モードと単位は行を出さない", async () => {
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
    // 基準のブランチは畳まず、図の下に出す
    expect(more.contains(fieldOf("git.base_branch"))).toBe(false);
    expect(s.querySelector(".config-branching")!.compareDocumentPosition(more)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(more.contains(fieldOf("merge.delete_branch"))).toBe(true);
    // チームが既定から変えた項目があっても既定では閉じ、見出しにその数を出す
    expect(more.open).toBe(false);
    const head = more.querySelector("summary")!;
    expect(head.querySelector("h4")!.textContent).toBe("マージの設定");
    expect([...more.querySelectorAll("[data-key]")].map((e) => e.getAttribute("data-key"))).toEqual(
      ["merge.method", "merge.delete_branch", "merge.update_base"],
    );
    expect(head.querySelector(".config-group-count")!.textContent).toBe("3 項目");
    expect(head.querySelector(".config-group-changed")!.textContent).toBe("変更 1");
    expect(fieldOf("git.branching.mode")).toBeNull();
    expect(fieldOf("git.branching.unit")).toBeNull();
    // 節の見出しの数には、行のないモードと単位も入れる
    expect(s.querySelector("summary .config-group-count")!.textContent).toBe("6 項目");
  });

  it("検索か絞り込みが「マージの設定」の項目に当たったら開いて出し、当たらなければ出さない", async () => {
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

  it("検索がモードか単位の名前・キー・説明に当たると、先頭の欄の「詳しく」を開いて当たった項目を出す。絞り込みでは欄に印を出す（t1450）", async () => {
    const { client, config } = branchingClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(section()?.querySelector(".config-branching-graph")).toBeTruthy());
    const about = () =>
      document.querySelector<HTMLDetailsElement>(".config-branching-set .config-field-more");
    const keys = () => [...about()!.querySelectorAll(".config-key")].map((e) => e.textContent);
    const search = async (value: string) => {
      fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
        target: { value },
      });
      await settle();
    };
    expect(about()!.open).toBe(false);
    expect(keys()).toEqual(["git.branching.mode", "git.branching.unit"]);
    for (const [query, hits] of [
      ["ブランチ戦略のモード", ["git.branching.mode"]],
      // モードの詳しい説明にも単位のキーがある
      ["git.branching.unit", ["git.branching.mode", "git.branching.unit"]],
      // 詳しい説明にだけある文
      ["Epic に入っていないチケットは", ["git.branching.unit"]],
    ] as const) {
      await search(query);
      expect(section()!.querySelector<HTMLDetailsElement>(".config-fold")!.open, query).toBe(true);
      expect(screen.getByLabelText("モードを選んで書く"), query).toBeTruthy();
      expect(about()!.open, query).toBe(true);
      expect(keys(), query).toEqual(hits);
      expect(document.querySelector('[data-group="branching-more"]'), query).toBeNull();
    }
    await search("どの項目にも当たらない語");
    expect(section()).toBeNull();
    await search("");
    expect(about()!.open).toBe(false);

    // 「チームで変えた」は、モードを変えていれば当たり、数と印が揃う
    const team = () =>
      within(screen.getByRole("group", { name: "設定を絞り込む" })).getByRole("button", {
        name: /^チームで変えた/,
      });
    const count = () => Number(team().querySelector(".config-filter-count")!.textContent);
    const before = count();
    config.git.branching = { mode: "feature", unit: "epic" };
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = probed.store!.reload();
    });
    await act(() => reloaded);
    await waitFor(() => expect(count()).toBe(before + 1));
    fireEvent.click(team());
    await settle();
    expect(
      [...section()!.querySelectorAll("[data-changed]")].map((e) => e.getAttribute("data-changed")),
    ).toEqual(["git.branching.mode"]);
    expect(section()!.querySelector("[data-changed]")!.textContent).toContain("feature ↺変更あり");
  });

  it("行を持たないモードと単位も、先頭の欄の見出しと「詳しく」からエージェントに頼める（t1450）", async () => {
    const { client } = branchingClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(section()?.querySelector(".config-branching-graph")).toBeTruthy());
    const form = document.querySelector<HTMLElement>(".config-branching-set")!;
    for (const key of ["git.branching.mode", "git.branching.unit"])
      expect(
        form.querySelectorAll(`[aria-label="エージェントに頼む（設定の項目 ${key}）"]`),
        key,
      ).toHaveLength(1);
  });

  it("グラフは core のレーン・分かれ目・合流を描くだけ：作業ブランチは base のすぐ下、統合の合流は印を付けて出す", async () => {
    const { client } = branchingClient(WITH_GROUPS);
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: develop"));
    expect(drawnLanes()).toEqual([
      "branch:develop",
      "work:<id>-<value>",
      "branch:feature/login",
      "work:<id>-<value>",
      "branch:release/1.x",
      "work:<id>-<value>",
    ]);
    // レーンの下の 1 行：既定の base・作業ブランチ・base にする Epic と Iteration
    const notes = [...section()!.querySelectorAll(".config-branching-note")].map(
      (e) => e.textContent,
    );
    expect(notes).toContain("既定の base");
    expect(notes).toContain("作業ブランチ");
    expect(notes).toContain("e3 の base");
    expect(notes).toContain("s4 の base");
    expect(mergeItems()).toEqual([
      "<id>-<value> → develop squash",
      "<id>-<value> → feature/login squash",
      "<id>-<value> → release/1.x squash",
      "feature/login → develop 統合 merge",
    ]);
    const svg = section()!.querySelector("svg.config-branching-graph")!;
    expect(svg.querySelectorAll(".config-branching-merge.promote.dot")).toHaveLength(1);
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
    view = WITH_GROUPS;
    // 画面は読み込み中の印（store.loading）が下りたのを合図に読み直すので、印が立った描画を先に流す
    // （1 つの act で reload を待つと、立てて下ろすまでがまとめて描かれ、印の変化が画面に届かない）
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = probed.store!.reload();
    });
    await act(() => reloaded);
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: develop"));
    expect(drawnLanes()).toEqual([
      "branch:develop",
      "work:<id>-<value>",
      "branch:feature/login",
      "work:<id>-<value>",
      "branch:release/1.x",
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
    client.handlers["config.branching"] = () => WITH_GROUPS;
    fireEvent.click(box);
    await waitFor(() => expect(modeText()).toContain("基準のブランチ: develop"));
    // 止めていた古い応答が後から返っても、描き直さない
    for (const resolve of pending) resolve();
    await settle();
    expect(modeText()).toContain("基準のブランチ: develop");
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
      const { client } = branchingClient();
      mount(client);
      await screen.findByText("Commit mode");
      const s = screen.getByRole("region", { name: "Branching strategy" });
      await waitFor(() =>
        expect(s.querySelector(".config-branching-mode")!.textContent).toContain(
          "Base branch: main",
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
    const layout = branchingLayout(WITH_GROUPS.graph);
    expect(layout.rows.map((r) => r.lane.name)).toEqual([
      "develop",
      "<id>-<value>",
      "feature/login",
      "<id>-<value>",
      "release/1.x",
      "<id>-<value>",
    ]);
    // 作業ブランチは base ごとに別の行（名前が同じでも base で一意）
    expect(new Set(layout.rows.map((r) => r.key)).size).toBe(6);
    expect(layout.works).toHaveLength(3);
    expect(layout.works.every((w) => w.forked && w.merge !== undefined)).toBe(true);
    expect(layout.baseForks).toHaveLength(2);
    expect(layout.promotes.map((p) => `${p.merge.from}>${p.merge.to}`)).toEqual([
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

  it("branchingLayout は統合の線が 2 本以上あっても、方法の文字をレーンの線・統合の線・点に重ねない（t1450）", () => {
    // 統合が 3 本：2 本目と 3 本目の行の中点は、ちょうど別のレーンの行に当たりうる
    const groups = ["e1-a", "e2-b", "e3-c"];
    const work = "<id>-<value>";
    const layout = branchingLayout({
      lanes: [
        lane("main", "branch", { default: true }),
        ...groups.map((g) => lane(g, "branch", { epics: [g.slice(0, 2)] })),
        ...["main", ...groups].map((base) => lane(work, "work", { base })),
      ],
      forks: groups.map((to) => ({ from: "main", to, kind: "base" as const, created: true })),
      merges: groups.map((from) => ({
        from,
        to: "main",
        kind: "promote" as const,
        method: "merge" as const,
      })),
    });
    expect(layout.promotes).toHaveLength(3);
    // 文字の枠（10.5px の 5 字を広めに見積もる）
    const boxes = layout.promotes.map((p) => ({
      left: p.labelX,
      right: p.labelX + 5 * 7,
      top: p.labelY - 10,
      bottom: p.labelY + 3,
    }));
    for (const box of boxes) {
      for (const r of layout.rows)
        expect(
          r.x1 > box.left && r.x0 < box.right && r.y + 2 > box.top && r.y - 2 < box.bottom,
          `${r.lane.name}（y ${r.y}）の線`,
        ).toBe(false);
      // 統合の線は x から x + 20 の間を縦に通り、終わりに半径 5.5 の点がある
      for (const p of layout.promotes) {
        expect(p.x < box.right && p.x + 20 > box.left, "統合の線").toBe(false);
        expect(
          p.x + 14.5 < box.right && p.x + 25.5 > box.left && p.toY + 5.5 > box.top,
          "合流の点",
        ).toBe(false);
      }
      expect(box.right).toBeLessThanOrEqual(layout.width);
      expect(box.bottom).toBeLessThanOrEqual(layout.height);
    }
  });

  it("modeValues はモードの値を表示名と値の組にする", () => {
    expect(modeValues({ mode: "github-flow", base: "main" })).toEqual([["基準のブランチ", "main"]]);
  });
});
