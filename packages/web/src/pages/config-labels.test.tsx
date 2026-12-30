// @vitest-environment jsdom
// 設定画面のラベルの節（config-labels.tsx）を、設定画面に載せて確かめる。検索欄の横の絞り込みでの当たり方と数は config-counts.test.ts が見る
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { configFields, LABEL_AXIS_CANDIDATES, labelAxesState } from "@deguboard/core";
import { App } from "../app.js";
import { setLanguage } from "../l10n.js";
import { DEFAULT_VALUES } from "../l10n-core.js";
import { StoreProvider } from "../store.js";
import { configShowRest, mockClient } from "../test-helpers.js";
import type { LabelAxis } from "../types.js";
import { shownLabelAxes } from "./config-labels.js";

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

describe("設定画面のラベルの節（labels.axes を読むだけで出す。t1181）", () => {
  const candidate = (name: string) => LABEL_AXIS_CANDIDATES.find((c) => c.name === name)!;
  const jaOf = (text: string) => DEFAULT_VALUES[text]!.ja!;
  /** area は候補のまま、kind は説明を書き換えた軸、team は候補にない軸 */
  const AXES: LabelAxis[] = [
    { name: "area", description: candidate("area").description },
    { name: "kind", description: "What the change does" },
    { name: "team", description: "担当のチーム" },
  ];
  /**
   * axes を渡さなければ labels.axes を書いていないチームの config。core と同じく軸の状態を label_axes_state で
   * （core の labelAxesState で決めて）返す。state を渡すと、軸と食い違う状態を返す
   */
  const labelsClient = (axes?: LabelAxis[], state = labelAxesState(axes)) => {
    const { client, config } = configClient();
    Object.assign(config, { labels: axes === undefined ? {} : { axes: structuredClone(axes) } });
    const show = client.handlers["config.show"]!;
    client.handlers["config.show"] = (input) => {
      const out = show(input) as object;
      return (input as { fields?: boolean }).fields ? { ...out, label_axes_state: state } : out;
    };
    return client;
  };
  const section = () => screen.queryByRole("region", { name: "ラベル" });
  const rows = () =>
    [...document.querySelectorAll("[data-axis]")].map((e) => [
      e.getAttribute("data-axis"),
      e.querySelector(".config-name")!.textContent,
      e.querySelector(".config-summary")!.textContent,
    ]);

  it("軸を名前と説明の行で出し、候補のままの軸の説明だけを表示言語の訳で出す。入力欄もボタンも置かない", async () => {
    mount(labelsClient(AXES));
    await screen.findByText("コミットの仕方");
    const s = section()!;
    expect(within(s).getByText("dg label axis set")).toBeTruthy();
    expect(rows()).toEqual([
      ["area", "area", jaOf(candidate("area").description)],
      // 説明を書き換えた軸は、候補にある名前でも書いたまま出す
      ["kind", "kind", "What the change does"],
      ["team", "team", "担当のチーム"],
    ]);
    expect(s.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
    expect(s.querySelector(".empty")).toBeNull();
  });

  it("書いていないときは「まだ決めていない」、[] のときは「使わないと決めている」の 1 行を出して見分ける", async () => {
    mount(labelsClient());
    await screen.findByText("コミットの仕方");
    expect(within(section()!).getByText(/軸をまだ決めていない/)).toBeTruthy();
    expect(rows()).toEqual([]);
    cleanup();
    mount(labelsClient([]));
    await screen.findByText("コミットの仕方");
    expect(within(section()!).getByText(/軸を使わないと決めている/)).toBeTruthy();
    expect(within(section()!).queryByText(/軸をまだ決めていない/)).toBeNull();
    expect(rows()).toEqual([]);
  });

  it("軸の状態は config.show の label_axes_state を出すだけで、labels.axes から自分で見分けない", async () => {
    // labels.axes は書いていないが、core が off と返せば「使わないと決めている」を出す
    mount(labelsClient(undefined, "off"));
    await screen.findByText("コミットの仕方");
    expect(within(section()!).getByText(/軸を使わないと決めている/)).toBeTruthy();
    expect(within(section()!).queryByText(/軸をまだ決めていない/)).toBeNull();
  });

  it("検索は軸の名前と出している説明（訳）に当たり、当たらなければ節ごと出さない", async () => {
    mount(labelsClient(AXES));
    await screen.findByText("コミットの仕方");
    const search = (value: string) =>
      fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value } });
    search("KIND");
    expect(rows().map((r) => r[0])).toEqual(["kind"]);
    search(jaOf(candidate("area").description));
    expect(rows().map((r) => r[0])).toEqual(["area"]);
    search("どの軸にも当たらない語");
    expect(section()).toBeNull();
  });

  it("英語の表示では、候補のままの軸の説明を core の英語の文のまま出し、節の文字列を英語の訳で出す", async () => {
    setLanguage("en");
    try {
      mount(labelsClient(AXES));
      await screen.findByText("Commit mode");
      const s = screen.getByRole("region", { name: "Labels" });
      expect(s.querySelector('[data-axis="area"] .config-summary')!.textContent).toBe(
        candidate("area").description,
      );
      cleanup();
      mount(labelsClient());
      await screen.findByText("Commit mode");
      expect(screen.getByText("No axes decided yet (labels can be given freely)")).toBeTruthy();
    } finally {
      setLanguage("ja");
    }
  });

  it("軸の候補の説明は 5 つとも日本語の訳を持ち、shownLabelAxes は候補を渡さなければどの軸も書いたまま返す", () => {
    expect(LABEL_AXIS_CANDIDATES).toHaveLength(5);
    for (const c of LABEL_AXIS_CANDIDATES)
      expect(DEFAULT_VALUES[c.description]?.ja, c.name).toBeTruthy();
    expect(shownLabelAxes(AXES, [])).toEqual(AXES);
    expect(shownLabelAxes(AXES, LABEL_AXIS_CANDIDATES).map((a) => a.description)).toEqual([
      jaOf(candidate("area").description),
      "What the change does",
      "担当のチーム",
    ]);
  });
});
