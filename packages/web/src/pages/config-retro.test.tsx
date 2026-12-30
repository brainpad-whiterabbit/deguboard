// @vitest-environment jsdom
// 設定画面の振り返りの節（config-retro.tsx）を、設定画面に載せて確かめる。検索欄の横の絞り込みでの当たり方と数は config-counts.test.ts が見る
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ASK_PERSPECTIVE_KEY, configFields, defaultConfig } from "@deguboard/core";
import { App } from "../app.js";
import { createHost, HostProvider } from "../host.js";
import { setLanguage } from "../l10n.js";
import { DEFAULT_VALUES } from "../l10n-core.js";
import { StoreProvider } from "../store.js";
import { configShowRest, mockClient } from "../test-helpers.js";
import type { RetroPerspective } from "../types.js";
import { createUiState, memoryBackend } from "../ui-state.js";
import { RETRO_ITEM_PREFIX, retroChanges } from "./config-retro.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
});

/** 項目は、画面を読み終えた合図に名前を待つ commit.mode だけ。ほかの項目の出し方は config.test.tsx が確かめる */
const FIELDS = configFields().filter((f) => f.key === "commit.mode");

function configClient() {
  const client = mockClient();
  const config = { commit: { mode: "batch" } };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? { config, team: config, local: {}, ...configShowRest(), fields: FIELDS }
      : config;
  return { client, config };
}

function mount(client: ReturnType<typeof mockClient>) {
  window.location.hash = "#/config";
  render(
    <StoreProvider client={client}>
      <App />
    </StoreProvider>,
  );
}

/** エージェントに頼む入力欄まで開けるよう、Host（見た目の状態はメモリ）で包んで載せる */
function mountWithHost(client: ReturnType<typeof mockClient>) {
  window.location.hash = "#/config";
  render(
    <StoreProvider client={client}>
      {/* 拡張ホストのない Host は見た目の状態を使い回すので、テストごとの置き場に差し替える（前のテストの小窓を戻さない） */}
      <HostProvider
        host={{ ...createHost("sidebar", null), state: createUiState(memoryBackend()) }}
      >
        <App />
      </HostProvider>
    </StoreProvider>,
  );
}

describe("設定画面の振り返りの節（retro.perspectives を読むだけで出す）", () => {
  /** 指標を 2 つ持つ観点と、定義のない観点。core の retroPerspectiveSchema と同じ形 */
  const RETRO: Record<string, RetroPerspective> = {
    review: {
      name: "見直しの効き目",
      question: "見直しは不具合をマージの前に見つけたか",
      metrics: {
        "first-pass-rate": {
          definition: "最初の見直しで通ったチケットの割合。手直しの Run を数える",
          sources: ["dg metrics show --iteration <S>"],
          unmeasured: "見逃した不具合",
          grade: { better: "higher", a: 0.8, b: 0.6 },
        },
        "fix-rounds": {
          definition: "手直しの回数の平均",
          sources: ["dg run list --ticket <id>", "gh pr view <n>"],
        },
      },
    },
    cost: { name: "コスト", question: "時間とトークンはどこに使われたか", metrics: {} },
  };
  const retroClient = () => {
    const { client, config } = configClient();
    Object.assign(config, { retro: { perspectives: structuredClone(RETRO) } });
    return client;
  };
  const section = () => screen.getByRole("region", { name: "振り返り" });
  const perspectiveOf = (id: string) =>
    document.querySelector<HTMLElement>(`[data-perspective="${id}"]`)!;
  /** 指標の ID のチップ */
  const chipOf = (key: string) =>
    document.querySelector<HTMLButtonElement>(`button[data-metric="${key}"]`)!;
  const expanded = (key: string) => chipOf(key).getAttribute("aria-expanded") === "true";
  /** 開いた指標の定義（閉じていれば null） */
  const detailOf = (key: string) =>
    document.querySelector<HTMLElement>(`[data-metric-detail="${key}"]`);
  const openDetails = () =>
    [...document.querySelectorAll("[data-metric-detail]")].map((e) =>
      e.getAttribute("data-metric-detail"),
    );

  it("観点をほかの項目と同じ行（名前・ID・指標の数、下に問いを切らずに）で出し、入力欄も畳む三角も置かない", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    const s = section();
    expect(within(s).getByText("dg retro metric")).toBeTruthy();
    expect(
      [...s.querySelectorAll("[data-perspective]")].map((e) => [
        e.classList.contains("config-field"),
        e.querySelector(":scope > .config-field-head")!.textContent,
        e.querySelector(":scope > .config-summary")!.textContent,
      ]),
    ).toEqual([
      // どちらも既定の同じ ID の観点から名前と問いを書き換えているので「変更あり」が付く
      [true, "見直しの効き目review変更あり指標 2", "見直しは不具合をマージの前に見つけたか"],
      [true, "コストcost変更あり指標なし", "時間とトークンはどこに使われたか"],
    ]);
    expect(perspectiveOf("review").querySelector(".config-key")!.textContent).toBe("review");
    // 観点も指標も <details> で畳まない（畳むのは節そのものだけ）
    expect(s.querySelectorAll("details:not(.config-fold)")).toHaveLength(0);
    // ボタンは観点ごとの頼む吹き出しと、指標のチップだけ
    expect(
      s.querySelectorAll("input, select, textarea, button:not(.ask-bubble, .config-retro-chip)"),
    ).toHaveLength(0);
    expect(s.querySelectorAll("button.ask-bubble")).toHaveLength(2);
  });

  it("観点の行の吹き出しから、その観点の ID を渡して /dgretro を頼む依頼文を開く（ask は key に retro.perspectives.<id> を受ける）", async () => {
    const client = retroClient();
    mountWithHost(client);
    await screen.findByText("コミットの仕方");
    const head = perspectiveOf("review").querySelector<HTMLElement>(":scope > .config-field-head")!;
    fireEvent.click(
      within(head).getByRole("button", { name: "エージェントに頼む（振り返りの観点 review）" }),
    );
    // 候補は core が決めた振り返るの 1 つだけ
    await waitFor(() => expect(screen.getAllByRole("menuitem")).toHaveLength(1));
    fireEvent.click(screen.getByRole("menuitem", { name: /振り返る/ }));
    const composer = await screen.findByRole("region", { name: "エージェントに頼む" });
    fireEvent.click(within(composer).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer).getByLabelText("全文", { selector: "pre" }).textContent).toBe(
        "/dgretro\n観点 review だけで振り返って",
      ),
    );
    expect(RETRO_ITEM_PREFIX).toBe(ASK_PERSPECTIVE_KEY);
    const asks = client.calls.filter((c) => c.name === "ask").map((c) => c.input);
    expect(asks.map((i) => (i as { key?: string }).key)).toEqual(
      asks.map(() => "retro.perspectives.review"),
    );
    expect(asks.length).toBeGreaterThan(0);
  });

  it("指標は観点の行の下に ID のチップで並べ、定義・出どころ・測れないものは押したときだけ出す", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    const chips = [
      ...perspectiveOf("review").querySelectorAll<HTMLButtonElement>(
        ":scope > .config-retro-chips > button",
      ),
    ];
    expect(chips.map((e) => [e.type, e.textContent, e.getAttribute("aria-expanded")])).toEqual([
      ["button", "first-pass-rate", "false"],
      ["button", "fix-rounds", "false"],
    ]);
    // 閉じている間は定義の文を出さない
    expect(openDetails()).toEqual([]);
    expect(screen.queryByText(/最初の見直しで通ったチケットの割合/)).toBeNull();
    // 指標のない観点はチップの並びを置かない
    expect(perspectiveOf("cost").querySelector(".config-retro-chips")).toBeNull();

    fireEvent.click(chipOf("review.first-pass-rate"));
    expect(expanded("review.first-pass-rate")).toBe(true);
    const detail = detailOf("review.first-pass-rate")!;
    expect(chipOf("review.first-pass-rate").getAttribute("aria-controls")).toBe(detail.id);
    const dl = within(detail.querySelector("dl")!);
    expect(dl.getByText("最初の見直しで通ったチケットの割合。手直しの Run を数える")).toBeTruthy();
    expect(dl.getByText("dg metrics show --iteration <S>")).toBeTruthy();
    expect(dl.getByText("見逃した不具合")).toBeTruthy();

    // もう 1 つ押すと両方を開いて出し、測れないもののない指標はその見出しを出さない
    fireEvent.click(chipOf("review.fix-rounds"));
    expect(openDetails()).toEqual(["review.first-pass-rate", "review.fix-rounds"]);
    expect(within(detailOf("review.fix-rounds")!).queryByText("この指標で測れないもの")).toBeNull();

    // もう一度押すと閉じる
    fireEvent.click(chipOf("review.first-pass-rate"));
    expect(expanded("review.first-pass-rate")).toBe(false);
    expect(chipOf("review.first-pass-rate").hasAttribute("aria-controls")).toBe(false);
    expect(openDetails()).toEqual(["review.fix-rounds"]);
  });

  it("評価の基準のある指標は定義に良い向きと A・B の境目を出し、基準のない指標は見出しごと出さない", async () => {
    const { client, config } = configClient();
    const perspectives = structuredClone(RETRO);
    // 低いほど良い指標（境目は A が B より小さい）
    perspectives["review"]!.metrics["heavy-per-reviewed"] = {
      definition: "見直したチケット 1 件あたりの重い指摘の数",
      sources: ["dg metrics show --iteration <S> --by ticket"],
      grade: { better: "lower", a: 0.5, b: 1.5 },
    };
    Object.assign(config, { retro: { perspectives } });
    mount(client);
    await screen.findByText("コミットの仕方");
    for (const key of [
      "review.first-pass-rate",
      "review.fix-rounds",
      "review.heavy-per-reviewed",
    ]) {
      fireEvent.click(chipOf(key));
    }
    const metricOf = (key: string) => detailOf(key)!;
    const gradeOf = (key: string) =>
      metricOf(key).querySelector(".config-retro-grade")?.textContent ?? null;
    expect(gradeOf("review.first-pass-rate")).toBe(
      "高いほど良い。0.8 以上は A、0.6 以上は B、ほかは C",
    );
    expect(gradeOf("review.heavy-per-reviewed")).toBe(
      "低いほど良い。0.5 以下は A、1.5 以下は B、ほかは C",
    );
    expect(within(metricOf("review.first-pass-rate")).getByText("評価の基準")).toBeTruthy();
    expect(gradeOf("review.fix-rounds")).toBeNull();
    expect(within(metricOf("review.fix-rounds")).queryByText("評価の基準")).toBeNull();
  });

  it("指標のない観点に「指標なし」の札と、振り返りで提案して承認すると出ることの 1 行を出す", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    const cost = within(perspectiveOf("cost"));
    expect(cost.getByText("指標なし").classList.contains("badge")).toBe(true);
    expect(cost.getByText("指標は振り返りで提案し、人が承認するとここに出る")).toBeTruthy();
    expect(within(perspectiveOf("review")).queryByText(/指標は振り返りで提案し/)).toBeNull();
  });

  it("検索は観点の名前・問いと指標の ID・数え方・出どころ・測れないもの・評価の基準に当たり、当たった指標の定義を開いて出す", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    const search = screen.getByLabelText("設定を検索");
    const shown = () => ({
      perspectives: [...document.querySelectorAll("[data-perspective]")].map((e) =>
        e.getAttribute("data-perspective"),
      ),
      metrics: [...document.querySelectorAll("[data-metric]")].map((e) =>
        e.getAttribute("data-metric"),
      ),
    });
    // 観点の問いに当たる：指標のチップをすべて出し、定義は閉じたまま
    fireEvent.change(search, { target: { value: "マージの前" } });
    expect(shown()).toEqual({
      perspectives: ["review"],
      metrics: ["review.first-pass-rate", "review.fix-rounds"],
    });
    expect(openDetails()).toEqual([]);
    // 観点の名前（指標のない観点）
    fireEvent.change(search, { target: { value: "コスト" } });
    expect(shown()).toEqual({ perspectives: ["cost"], metrics: [] });
    // 指標の出どころ・ID・数え方の 2 文目・測れないもの・評価の基準（画面に出す文。基準のない指標には当たらない）に当たる：
    // 当たった指標だけを、定義を開いて出す
    for (const [query, key] of [
      ["GH PR", "review.fix-rounds"],
      ["first-pass", "review.first-pass-rate"],
      ["Run を数える", "review.first-pass-rate"],
      ["見逃した", "review.first-pass-rate"],
      ["高いほど良い", "review.first-pass-rate"],
      ["0.6 以上は B", "review.first-pass-rate"],
    ] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(shown()).toEqual({ perspectives: ["review"], metrics: [key] });
      expect(expanded(key)).toBe(true);
      expect(openDetails()).toEqual([key]);
    }
    // 当たって開いた定義も、チップを押せば閉じられる
    fireEvent.click(chipOf("review.first-pass-rate"));
    expect(openDetails()).toEqual([]);
    // 検索語が変わると押した分を忘れ、当たった指標をまた開く
    fireEvent.change(search, { target: { value: "見逃し" } });
    expect(openDetails()).toEqual(["review.first-pass-rate"]);
    // どれにも当たらなければ節を出さない
    fireEvent.change(search, { target: { value: "見つからない" } });
    expect(screen.queryByRole("region", { name: "振り返り" })).toBeNull();
    expect(screen.getByText("該当する設定がない")).toBeTruthy();
    // 設定の項目に当たらず振り返りだけに当たるときは「該当する設定がない」を出さない
    fireEvent.change(search, { target: { value: "見逃した" } });
    expect(screen.queryByText("該当する設定がない")).toBeNull();
    // 検索を消すと畳む
    fireEvent.change(search, { target: { value: "" } });
    expect(openDetails()).toEqual([]);
    expect(expanded("review.first-pass-rate")).toBe(false);
  });

  it("英語の表示では節の文字列を英語の訳で出す（観点の名前と問いは書いたまま）", async () => {
    setLanguage("en");
    try {
      mount(retroClient());
      await screen.findByText("Commit mode");
      const s = screen.getByRole("region", { name: "Retro" });
      expect(within(s).getByText("Metrics: 2")).toBeTruthy();
      expect(within(s).getByText("No metrics")).toBeTruthy();
      fireEvent.click(chipOf("review.first-pass-rate"));
      // 定義の文は dg retro が照らす正本なので訳さず、書いたまま出す
      expect(
        within(s).getByText("最初の見直しで通ったチケットの割合。手直しの Run を数える"),
      ).toBeTruthy();
      expect(within(s).getByText("How to count")).toBeTruthy();
      expect(
        within(s).getByText(
          "Higher is better. 0.8 or more is A, 0.6 or more is B, and anything else is C",
        ),
      ).toBeTruthy();
      expect(within(s).getByText("コスト")).toBeTruthy();
    } finally {
      setLanguage("ja");
    }
  });

  describe("既定の観点の訳（t939）", () => {
    const DEFAULTS = defaultConfig().retro.perspectives;
    const jaOf = (text: string) => DEFAULT_VALUES[text]!.ja!;
    /**
     * outcome・review は既定のまま（review は指標を持つ）。spec は名前だけ、cost は問いだけを書き換えた観点。
     * flow は既定にない ID で、名前と問いが既定の outcome と同じ文の観点
     */
    const perspectives = (): Record<string, RetroPerspective> => ({
      outcome: structuredClone(DEFAULTS["outcome"]!),
      review: { ...structuredClone(DEFAULTS["review"]!), metrics: RETRO["review"]!.metrics },
      spec: { ...structuredClone(DEFAULTS["spec"]!), name: "Ticket quality" },
      cost: { ...structuredClone(DEFAULTS["cost"]!), question: "Where did the tokens go?" },
      flow: structuredClone(DEFAULTS["outcome"]!),
    });
    const client = () => {
      const { client, config } = configClient();
      Object.assign(config, { retro: { perspectives: perspectives() } });
      return client;
    };
    const rows = () =>
      [...document.querySelectorAll("[data-perspective]")].map((e) => [
        e.getAttribute("data-perspective"),
        e.querySelector(".config-name")!.textContent,
        e.querySelector(".config-retro-question")!.textContent,
      ]);

    it("既定の 8 観点は名前と問いのどちらも日本語の訳を持つ", () => {
      expect(Object.keys(DEFAULTS)).toHaveLength(8);
      expect(DEFAULT_VALUES[DEFAULTS["scale"]!.name]?.ja).toBe("規模");
      for (const [id, p] of Object.entries(DEFAULTS)) {
        expect(DEFAULT_VALUES[p.name]?.ja, id).toBeTruthy();
        expect(DEFAULT_VALUES[p.question]?.ja, id).toBeTruthy();
      }
    });

    it("日本語の表示では、名前と問いの両方が既定のままの観点を日本語の訳で出し、片方でも書き換えた観点と既定にない観点は書いたまま出す", async () => {
      mount(client());
      await screen.findByText("コミットの仕方");
      const d = DEFAULTS;
      expect(rows()).toEqual([
        ["outcome", "成果", jaOf(d["outcome"]!.question)],
        ["review", "見直しの効き目", jaOf(d["review"]!.question)],
        // 名前だけ書き換えた：問いも訳さない
        ["spec", "Ticket quality", d["spec"]!.question],
        // 問いだけ書き換えた：名前も訳さない
        ["cost", "Cost", "Where did the tokens go?"],
        // 既定にない ID：同じ文でも既定とみなさない
        ["flow", "Outcome", d["outcome"]!.question],
      ]);
      // 指標を持つ観点も、名前と問いが既定のままなら訳す（指標の定義は訳さない）
      expect(perspectiveOf("review").querySelector(".config-retro-count")!.textContent).toBe(
        "指標 2",
      );
      // 検索は出している文（訳）に当てる
      fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value: "成果" } });
      expect(rows().map((r) => r[0])).toEqual(["outcome"]);
    });

    it("英語の表示では、既定のままの観点を core の英語の文のまま出す", async () => {
      setLanguage("en");
      try {
        mount(client());
        await screen.findByText("Commit mode");
        const d = DEFAULTS;
        expect(rows().slice(0, 2)).toEqual([
          ["outcome", "Outcome", d["outcome"]!.question],
          ["review", "Review effectiveness", d["review"]!.question],
        ]);
      } finally {
        setLanguage("ja");
      }
    });

    it("名前か問いを書き換えた観点と既定にない観点に、ほかの項目と同じ左の線と「変更あり」の札を付け、既定のままの観点には付けない", async () => {
      mount(client());
      await screen.findByText("コミットの仕方");
      const marks = () =>
        [...document.querySelectorAll<HTMLElement>("[data-perspective]")].map((e) => [
          e.getAttribute("data-perspective"),
          e.classList.contains("modified"),
          e.querySelector(".config-modified")?.textContent ?? null,
        ]);
      expect(marks()).toEqual([
        ["outcome", false, null],
        // 指標を足しても、名前と問いが既定のままなら変更なし（既定の観点は指標を持たない）
        ["review", false, null],
        ["spec", true, "変更あり"],
        ["cost", true, "変更あり"],
        ["flow", true, "変更あり"],
      ]);
      // 札の title に既定（表示言語の訳）を出し、既定にない観点はそう出す
      const title = (id: string) =>
        perspectiveOf(id).querySelector(".config-modified")!.getAttribute("title");
      expect(title("spec")).toBe(
        `既定は ${jaOf(DEFAULTS["spec"]!.name)}: ${jaOf(DEFAULTS["spec"]!.question)}`,
      );
      expect(title("flow")).toBe("既定にない観点");
    });

    it("retroChanges は名前か問いを書き換えた観点と、既定にない観点だけを返す", () => {
      expect(Object.keys(retroChanges(perspectives(), DEFAULTS))).toEqual(["spec", "cost", "flow"]);
    });
  });
});
