// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  branchingGraphOf,
  configFields,
  decideBranchingSet,
  defaultConfig,
  type BranchingChange,
} from "@deguboard/core";
import { App } from "../app.js";
import { ClientError } from "../client/http.js";
import { setLanguage } from "../l10n.js";
import { StoreProvider } from "../store.js";
import { BRANCHING_KEYS, branchingStarts, mockClient } from "../test-helpers.js";
import type { BranchingMode, BranchingSetResult, BranchingView, ConfigField } from "../types.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
});

/** 節に出す項目（commit.mode は画面を読み終えた合図に名前を待つ項目）。ほかの項目の出し方は config.test.tsx が確かめる */
const FIELDS: ConfigField[] = [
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
  // ブランチ戦略の値と関係のない文字の項目（モードを書いても入力中の値が残ることを確かめる）
  {
    key: "worktree.root",
    type: "string",
    summary: "worktree を置く場所",
    description: "worktree を置く場所",
    default: "",
    scope: "local",
    clears_to_default: false,
  },
  // モードと単位（行を持たず、先頭の欄で変える）は core の定義のまま
  ...configFields().filter((f) => f.key.startsWith("git.branching.")),
];

const GITHUB_DEV: BranchingMode = { mode: "github-flow", base: "dev" };

/** core が返すブランチ戦略の値の前後（画面は core の判定をしないので、データは手で組む） */
const change = (key: BranchingChange["key"], before: string, after: string): BranchingChange => ({
  key,
  before,
  after,
  changed: before !== after,
});

/** github-flow（base が dev）の値から base を main に書き換える前後 */
const TO_MAIN: BranchingChange[] = [change("git.base_branch", "dev", "main")];
const GITHUB_MAIN: BranchingMode = { mode: "github-flow", base: "main" };

/** core と同じ決まりで組む、モードの値のグラフ。開いている Epic・Iteration はない */
const graphOf = (mode: BranchingMode) =>
  branchingGraphOf({
    values: {
      git: {
        base_branch: mode.base,
        branching: { mode: mode.mode, unit: mode.mode === "feature" ? mode.unit : "epic" },
      },
    },
    mergeMethod: "squash",
    reviewMode: "pr",
    epics: [],
    iterations: [],
  });

/** core の決定（decideBranchingSet）に、画面が渡した入力をそのまま通す plan。断る決定はエラーにする */
const corePlan = (git: object) => (input: Record<string, unknown>) => {
  const team = { ...defaultConfig(), git: { ...defaultConfig().git, ...git } };
  const decision = decideBranchingSet(
    team,
    input as unknown as Parameters<typeof decideBranchingSet>[1],
  );
  if (decision.kind === "reject")
    throw new ClientError({ code: "VALIDATION_FAILED", message: decision.message });
  const { mode, previous, changes } = decision;
  return { mode, previous, changes };
};

/**
 * 設定画面の client。config.show と config.branching は、書いた後はその値を返す。config.branching は reading（今の値から読み取ったモード）と、その入れ始めの中の値（starts）を返す。
 * config.branching.set は plan（入力から core が返す結果を決める、テストごとのデータ）を返し、dry_run でなければ
 * 読み取ったモードを書いたモードに替える（書いた後の読み直しで画面が変わることを確かめるため）
 */
function setClient(options: {
  reading: BranchingView["mode"];
  base?: string;
  /** github-flow のまま config に残っている単位 */
  unit?: string;
  /** グラフは、返したモードから core と同じ決まりで足す */
  plan?: (input: Record<string, unknown>) => Omit<BranchingSetResult, "dry_run" | "graph">;
}) {
  const client = mockClient();
  let reading = options.reading;
  const config = {
    git: {
      base_branch: options.base ?? "main",
      branching: {
        mode: reading.mode as string,
        unit: options.unit ?? (reading.mode === "feature" ? reading.unit : "epic"),
      },
    },
    commit: { mode: "each" },
  };
  const put = (key: string, value: unknown) => {
    if (key === "git.base_branch") config.git.base_branch = String(value);
    else Object.assign(config.git.branching, { [key.split(".")[2]!]: value });
  };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? {
          config,
          team: config,
          local: {},
          defaults: defaultConfig(),
          fields: FIELDS,
        }
      : config;
  client.handlers["config.branching"] = () =>
    ({
      mode: reading,
      graph: graphOf(reading),
      keys: BRANCHING_KEYS,
      ...branchingStarts(reading),
    }) satisfies BranchingView;
  client.handlers["config.branching.set"] = (raw) => {
    const input = raw as Record<string, unknown>;
    const result = (options.plan ?? corePlan(config.git))(input);
    if (!input["dry_run"]) {
      reading = result.mode;
      for (const c of result.changes) put(c.key, c.after);
    }
    return { ...result, graph: graphOf(result.mode), dry_run: input["dry_run"] === true };
  };
  client.handlers["config.set"] = (raw) => {
    const { key, value } = raw as { key: string; value: unknown };
    put(key, value);
    return structuredClone(config);
  };
  const sets = () =>
    client.calls
      .filter((c) => c.name === "config.branching.set")
      .map((c) => c.input as Record<string, unknown>);
  /** 書いた呼び出し（図の下見と確かめの dry_run を除く） */
  const writes = () => sets().filter((input) => input["dry_run"] !== true);
  return { client, sets, writes };
}

async function mount(client: ReturnType<typeof mockClient>) {
  window.location.hash = "#/config";
  render(
    <StoreProvider client={client}>
      <App />
    </StoreProvider>,
  );
  await screen.findByText("コミットの仕方");
  return waitFor(() => {
    const form = document.querySelector<HTMLElement>(".config-branching-set");
    expect(form).toBeTruthy();
    return form!;
  });
}

const modeSelect = (form: HTMLElement) =>
  within(form).getByLabelText<HTMLSelectElement>("モードを選んで書く");
const choose = (form: HTMLElement, mode: string) =>
  fireEvent.change(modeSelect(form), { target: { value: mode } });
/** 欄の値（文字の欄か選択欄） */
const shownValues = (form: HTMLElement) =>
  Object.fromEntries(
    [...form.querySelectorAll<HTMLElement>("[data-mode-value]")].map((row) => [
      `${row.getAttribute("data-mode-value")}（${row.querySelector("label")!.textContent}）`,
      row.querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!.value,
    ]),
  );
const confirmBox = () => screen.queryByRole("alertdialog", { name: "ブランチ戦略の保存の確認" });
/** 確かめの枠の表の行：キー・変更前・変更後 */
const changeRows = () =>
  [...confirmBox()!.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );

describe("設定画面のブランチ戦略の節で、モードと中の値を選んでブランチ戦略の値を書く（t1380）", () => {
  it("core の返したモードから選べ、選ぶとそのモードの中の値の欄を出す。入れ始めは core の返した今の値", async () => {
    const { client, sets } = setClient({ reading: GITHUB_DEV, base: "dev" });
    const form = await mount(client);
    expect([...modeSelect(form).options].map((o) => o.value)).toEqual([
      "",
      "github-flow",
      "feature",
    ]);
    // 選ぶまでは中の値の欄も「変更を確かめる」も出さない
    expect(form.querySelectorAll("[data-mode-value]")).toHaveLength(0);
    expect(within(form).queryByText("変更を確かめる")).toBeNull();

    choose(form, "github-flow");
    expect(shownValues(form)).toEqual({ "base（基準のブランチ）": "dev" });
    // 選んだだけでは書かない（図の下見を dry_run で聞くだけ）
    await waitFor(() =>
      expect(sets()).toEqual([{ mode: "github-flow", base: "dev", dry_run: true }]),
    );
  });

  it("保存の前にブランチ戦略の値の変更前と変更後を見せ、「保存する」で同じ入力を書いて、設定とモードを読み直す", async () => {
    const { client, sets, writes } = setClient({
      reading: GITHUB_DEV,
      base: "dev",
      plan: () => ({ mode: GITHUB_MAIN, previous: GITHUB_DEV, changes: TO_MAIN }),
    });
    const form = await mount(client);
    choose(form, "github-flow");
    // 中の値を入れる：base を書き換える
    const row = (key: string) => form.querySelector<HTMLElement>(`[data-mode-value="${key}"]`)!;
    fireEvent.change(within(row("base")).getByRole("textbox"), { target: { value: "main" } });
    expect(confirmBox()).toBeNull();

    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    // core には、選んだモードと欄の値を dry_run で渡す（何も書かない）
    const input = { mode: "github-flow", base: "main" };
    expect(sets().at(-1)).toEqual({ ...input, dry_run: true });
    expect(confirmBox()!.textContent).toContain(
      "モード github-flow の値で、チームの config.yaml のブランチ戦略の値を置き換える",
    );
    expect(changeRows()).toEqual([["git.base_branch", "dev", "main"]]);

    const shows = () => client.calls.filter((c) => c.name === "config.show").length;
    const before = shows();
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toEqual([input]));
    // 書いたら欄を閉じ、設定とモードを読み直して、書いたことを知らせる
    await waitFor(() =>
      expect(document.querySelector(".config-branching-mode")!.textContent).toContain(
        "基準のブランチ: main",
      ),
    );
    expect(shows()).toBeGreaterThan(before);
    expect(confirmBox()).toBeNull();
    const after = document.querySelector<HTMLElement>(".config-branching-set")!;
    expect(modeSelect(after).value).toBe("");
    expect(screen.getByRole("status").textContent).toBe(
      "チームに保存した（全員に届く）: ブランチ戦略の値を github-flow の値にした",
    );
    // 項目を 1 つずつ書く呼び出しはない（モードも中の値も、書くのは config.branching.set だけ）
    expect(client.calls.filter((c) => c.name === "config.set")).toEqual([]);
  });

  it("feature を選ぶと単位の選択欄が出て、選んだ単位を dg config branching set と同じ前後で確かめて書く。github-flow では単位の欄を出さず、渡さない（t1437）", async () => {
    // 前後は、dg config branching set と同じ core の決定（decideBranchingSet）に、画面が渡した入力をそのまま通して作る
    const { client, sets } = setClient({ reading: GITHUB_DEV, base: "dev" });
    const form = await mount(client);
    choose(form, "github-flow");
    expect(within(form).queryByLabelText("feature ブランチの単位")).toBeNull();

    choose(form, "feature");
    expect(shownValues(form)).toEqual({
      "base（基準のブランチ）": "dev",
      "unit（feature ブランチの単位）": "epic",
    });
    const unit = within(form).getByLabelText<HTMLSelectElement>("feature ブランチの単位");
    expect([...unit.options].map((o) => [o.value, o.textContent])).toEqual([
      ["epic", "Epic ごと"],
      ["iteration", "Iteration ごと"],
    ]);
    fireEvent.change(unit, { target: { value: "iteration" } });
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    const input = { mode: "feature", base: "dev", unit: "iteration" };
    expect(sets().at(-1)).toEqual({ ...input, dry_run: true });
    expect(changeRows()).toEqual([
      ["git.base_branch", "dev", "dev （変わらない）"],
      ["git.branching.mode", "github-flow", "feature"],
      ["git.branching.unit", "epic", "iteration"],
    ]);
    // 確かめた後に単位を選び直すと、前の値の前後は古いので枠を閉じる
    fireEvent.change(unit, { target: { value: "epic" } });
    expect(confirmBox()).toBeNull();
    fireEvent.change(unit, { target: { value: "iteration" } });
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(sets()).toContainEqual(input));
    await waitFor(() =>
      expect(document.querySelector(".config-branching-mode")!.textContent).toContain(
        "feature ブランチの単位: iteration",
      ),
    );

    // github-flow に替えると単位の欄は消え、core が拒む unit を渡さない
    const after = document.querySelector<HTMLElement>(".config-branching-set")!;
    choose(after, "feature");
    expect(shownValues(after)["unit（feature ブランチの単位）"]).toBe("iteration");
    choose(after, "github-flow");
    expect(shownValues(after)).toEqual({ "base（基準のブランチ）": "dev" });
    fireEvent.click(within(after).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    expect(sets().at(-1)).toEqual({ mode: "github-flow", base: "dev", dry_run: true });
  });

  it("モードを書いても、書いたブランチ戦略の値のほかの項目の入力中の値は残す", async () => {
    const { client, writes } = setClient({
      reading: GITHUB_DEV,
      base: "dev",
      plan: () => ({ mode: GITHUB_MAIN, previous: GITHUB_DEV, changes: TO_MAIN }),
    });
    const form = await mount(client);
    const field = (key: string) =>
      document.querySelector<HTMLInputElement>(`[data-key="${key}"] input.config-text`)!;
    // 保存の前（欄を離れる前）の入力：書くブランチ戦略の値の 1 つと、関係のない項目
    fireEvent.change(field("git.base_branch"), { target: { value: "typed" } });
    fireEvent.change(field("worktree.root"), { target: { value: "../typed" } });

    choose(form, "github-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await screen.findByText(
      "チームに保存した（全員に届く）: ブランチ戦略の値を github-flow の値にした",
    );
    // 書いたキーの入力中の値は捨てて読み直した値を出し、関係のない項目の入力中の値はそのまま残す
    await waitFor(() => expect(field("git.base_branch").value).toBe("main"));
    expect(field("worktree.root").value).toBe("../typed");
    expect(client.calls.filter((c) => c.name === "config.set")).toEqual([]);
  });

  it("モードを書いて消す項目の下のメッセージは書いたブランチ戦略の値のキーだけで、ほかの項目の保存のメッセージは残す（t1385）", async () => {
    const { client, writes } = setClient({
      reading: GITHUB_DEV,
      base: "dev",
      plan: () => ({ mode: GITHUB_MAIN, previous: GITHUB_DEV, changes: TO_MAIN }),
    });
    client.handlers["config.set"] = (raw) => {
      const { key } = raw as { key: string };
      throw new ClientError({ code: "VALIDATION_FAILED", message: `${key} の値が正しくない` });
    };
    const form = await mount(client);
    const row = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
    const input = (key: string) => row(key).querySelector<HTMLInputElement>("input.config-text")!;
    // 書くブランチ戦略の値の 1 つと、関係のない項目の保存が拒まれて、それぞれの下にメッセージが出ている
    // （どちらも保存の前に確かめる項目なので、欄の下の「保存する」で保存する）
    for (const key of ["git.base_branch", "worktree.root"]) {
      fireEvent.change(input(key), { target: { value: "bad" } });
      fireEvent.blur(input(key));
      fireEvent.click(within(row(key)).getByText("保存する"));
      expect((await within(row(key)).findByRole("alert")).textContent).toBe(
        `保存できない: ${key} の値が正しくない`,
      );
    }

    choose(form, "github-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await screen.findByText(
      "チームに保存した（全員に届く）: ブランチ戦略の値を github-flow の値にした",
    );
    // 書いたキーのメッセージは古いので消し、関係のない項目のメッセージは残す
    expect(within(row("git.base_branch")).queryByRole("alert")).toBeNull();
    expect(within(row("worktree.root")).getByRole("alert").textContent).toBe(
      "保存できない: worktree.root の値が正しくない",
    );
  });

  it("確かめの枠で「やめる」か、欄を書き換えると、書かずに確かめをやり直す。変わらない値にはその旨を添え、変わる値がなければ保存のボタンを出さない", async () => {
    const { client, writes } = setClient({
      reading: GITHUB_MAIN,
      plan: () => ({
        mode: GITHUB_MAIN,
        previous: GITHUB_MAIN,
        changes: [change("git.base_branch", "main", "main")],
      }),
    });
    const form = await mount(client);
    choose(form, "github-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    expect(changeRows()).toEqual([["git.base_branch", "main", "main （変わらない）"]]);
    expect(confirmBox()!.textContent).toContain("変わる値はない");
    expect(within(confirmBox()!).queryByText("保存する")).toBeNull();

    fireEvent.click(within(confirmBox()!).getByText("やめる"));
    expect(confirmBox()).toBeNull();
    // 欄の値は残り、もう一度確かめられる
    expect(shownValues(form)).toEqual({ "base（基準のブランチ）": "main" });
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    // 確かめた後に欄を書き換えると、前の値の前後は古いので枠を閉じる
    fireEvent.change(within(form).getByLabelText("基準のブランチ"), { target: { value: "trunk" } });
    expect(confirmBox()).toBeNull();
    // 空の欄があるうちは確かめられない
    fireEvent.change(within(form).getByLabelText("基準のブランチ"), { target: { value: " " } });
    expect(within(form).getByText<HTMLButtonElement>("変更を確かめる").disabled).toBe(true);
    // 書き込みは 1 回もしていない
    expect(writes()).toEqual([]);
  });

  it("core が拒んだら、理由を欄の下に出して何も書かない", async () => {
    const { client, writes } = setClient({
      reading: { mode: "github-flow", base: "main" },
      plan: () => {
        throw new ClientError({
          code: "VALIDATION_FAILED",
          message: "値が正しくない",
          detail: "git.base_branch",
        });
      },
    });
    const form = await mount(client);
    choose(form, "github-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() =>
      expect(
        within(form).getByText("確かめられない: 値が正しくない（git.base_branch）"),
      ).toBeTruthy(),
    );
    expect(confirmBox()).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("英語の表示では、欄と確かめの枠を英語で出す", async () => {
    setLanguage("en");
    try {
      const { client } = setClient({
        reading: GITHUB_DEV,
        base: "dev",
        plan: () => ({ mode: GITHUB_MAIN, previous: GITHUB_DEV, changes: TO_MAIN }),
      });
      window.location.hash = "#/config";
      render(
        <StoreProvider client={client}>
          <App />
        </StoreProvider>,
      );
      const select = await screen.findByLabelText<HTMLSelectElement>("Choose a mode and write it");
      fireEvent.change(select, { target: { value: "github-flow" } });
      const form = document.querySelector<HTMLElement>(".config-branching-set")!;
      expect(within(form).getByLabelText("Base branch")).toBeTruthy();
      fireEvent.click(screen.getByText("Review the changes"));
      const box = await screen.findByRole("alertdialog", {
        name: "Confirm saving the branching strategy",
      });
      expect(box.textContent).toContain("Replace the branching values in the team's config.yaml");
      expect(within(box).getByText("Save")).toBeTruthy();
    } finally {
      setLanguage("ja");
    }
  });
});

describe("選んだモードの図の下見（t1449）", () => {
  const overview = () => document.querySelector<HTMLElement>(".config-branching-overview")!;
  const heading = () => overview().querySelector(".config-branching-mode")!.textContent!;
  const merges = () =>
    [...overview().querySelectorAll(".config-branching-merges li")].map((e) => e.textContent);
  const CURRENT = ["<id>-<value> → main squash"];
  const FEATURE = [
    "<id>-<value> → main squash",
    "<id>-<value> → <ID>-<value> squash",
    "<ID>-<value> → main 統合 merge",
  ];
  const isPreview = () => heading().includes("まだ保存していない");
  const setBase = (form: HTMLElement, value: string) =>
    fireEvent.change(within(form).getByLabelText("基準のブランチ"), { target: { value } });

  it("欄は図の上にあり、選ぶと書かずに図がその値のものに変わって、保存していないと言葉で出す。やめると今の値の図に戻る", async () => {
    const { client, writes } = setClient({ reading: GITHUB_MAIN });
    const form = await mount(client);
    expect(form.nextElementSibling).toBe(overview());
    expect(merges()).toEqual(CURRENT);
    expect(heading()).toContain("読み取ったモード");

    choose(form, "feature");
    await waitFor(() => expect(merges()).toEqual(FEATURE));
    expect(heading()).toContain("選んだモードの下見");
    expect(isPreview()).toBe(true);
    expect(heading()).toContain("feature ブランチの単位: epic");
    expect(
      screen.getByRole("img", { name: "選んだモードの git のグラフの下見（まだ保存していない）" }),
    ).toBeTruthy();
    expect(overview().textContent).toContain("例：Epic ごとに 1 本");
    fireEvent.change(within(form).getByLabelText("feature ブランチの単位"), {
      target: { value: "iteration" },
    });
    await waitFor(() => expect(overview().textContent).toContain("例：Iteration ごとに 1 本"));
    setBase(form, "trunk");
    await waitFor(() => expect(merges()).toContain("<ID>-<value> → trunk 統合 merge"));

    fireEvent.click(within(form).getByText("やめる"));
    expect(merges()).toEqual(CURRENT);
    expect(isPreview()).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("選んだ値が今の値と同じなら下見にせず、今の値の図を出す", async () => {
    const { client } = setClient({ reading: GITHUB_MAIN });
    const form = await mount(client);
    choose(form, "feature");
    await waitFor(() => expect(isPreview()).toBe(true));
    choose(form, "github-flow");
    await waitFor(() => expect(isPreview()).toBe(false));
    await waitFor(() => expect(overview().getAttribute("aria-busy")).toBe("false"));
    expect(heading()).toContain("読み取ったモード");
    expect(merges()).toEqual(CURRENT);
  });

  it("graph を返さない答え（前の版の core）では、下見にせず今の値の図を保つ", async () => {
    const { client, sets } = setClient({ reading: GITHUB_MAIN });
    const answer = client.handlers["config.branching.set"]!;
    client.handlers["config.branching.set"] = (input) => ({
      ...(answer(input) as BranchingSetResult),
      graph: undefined,
    });
    const form = await mount(client);
    choose(form, "feature");
    await waitFor(() => expect(sets()).toHaveLength(1));
    await waitFor(() => expect(overview().getAttribute("aria-busy")).toBe("false"));
    expect(heading()).toContain("読み取ったモード");
    expect(merges()).toEqual(CURRENT);
    expect(within(overview()).queryByRole("alert")).toBeNull();
  });

  it("先に聞いて後に返った古い答えでは、新しい図を置き換えず、やめた後にも下見を出さない", async () => {
    const { client } = setClient({ reading: GITHUB_MAIN });
    const answer = client.handlers["config.branching.set"]!;
    const held: { base: unknown; release(): void }[] = [];
    client.handlers["config.branching.set"] = (input) =>
      new Promise((resolve) =>
        held.push({
          base: (input as Record<string, unknown>)["base"],
          release: () => resolve(answer(input)),
        }),
      );
    const form = await mount(client);
    choose(form, "feature");
    await waitFor(() => expect(held).toHaveLength(1));
    // 答えを待つ間は、今の値の図を今の値の見出しのまま残す
    expect(isPreview()).toBe(false);
    expect(overview().getAttribute("aria-busy")).toBe("true");
    setBase(form, "new");
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!.release());
    expect(merges()).toContain("<ID>-<value> → new 統合 merge");
    await act(async () => held[0]!.release());
    expect(merges()).toContain("<ID>-<value> → new 統合 merge");

    setBase(form, "late");
    await waitFor(() => expect(held).toHaveLength(3));
    fireEvent.click(within(form).getByText("やめる"));
    await act(async () => held[2]!.release());
    expect(merges()).toEqual(CURRENT);
    expect(isPreview()).toBe(false);
  });

  it("文字の欄を続けて打つ間は聞かず、打ち終えた値だけを聞く", async () => {
    const { client, sets } = setClient({ reading: GITHUB_MAIN });
    const form = await mount(client);
    choose(form, "github-flow");
    await waitFor(() => expect(sets()).toHaveLength(1));
    for (const value of ["t", "tr", "trunk"]) setBase(form, value);
    await waitFor(() => expect(merges()).toEqual(["<id>-<value> → trunk squash"]));
    expect(sets().map((input) => input["base"])).toEqual(["main", "trunk"]);
  });

  it("下見を断られたら理由を出して今の値の図に戻し、欄はそのまま使える。空の欄があるときは聞かずにその旨を出す", async () => {
    const plan = corePlan({ base_branch: "main" });
    const { client, sets } = setClient({
      reading: GITHUB_MAIN,
      plan: (input) => {
        if (input["base"] === "bad")
          throw new ClientError({ code: "VALIDATION_FAILED", message: "値が正しくない" });
        return plan(input);
      },
    });
    const form = await mount(client);
    choose(form, "feature");
    await waitFor(() => expect(isPreview()).toBe(true));
    setBase(form, "bad");
    const failed = "選んだ値の図を出せないので、図は今の値のもの: 値が正しくない";
    await waitFor(() => expect(within(overview()).getByRole("alert").textContent).toBe(failed));
    expect(isPreview()).toBe(false);
    expect(merges()).toEqual(CURRENT);

    const asked = sets().length;
    setBase(form, " ");
    expect(within(overview()).getByRole("alert").textContent).toBe(
      "空の欄があるので、図は今の値のもの",
    );
    expect(sets()).toHaveLength(asked);

    setBase(form, "good");
    await waitFor(() => expect(merges()).toContain("<ID>-<value> → good 統合 merge"));
    expect(within(overview()).queryByRole("alert")).toBeNull();
  });
});

describe("モードと単位を、行を持たずに先頭の欄だけで扱う（t1450）", () => {
  const overview = () => document.querySelector<HTMLElement>(".config-branching-overview")!;
  const heading = () => overview().querySelector(".config-branching-mode")!.textContent!;
  const marks = () =>
    [...document.querySelectorAll("[data-changed]")].map((e) => e.textContent!.replace("↺", ""));
  const reset = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name: `${name} を既定に戻す` }));
  const FEATURE_ITERATION: BranchingMode = { mode: "feature", base: "dev", unit: "iteration" };

  it("保存の直後、config.branching と config.show の新しい答えが届くまでの間も、保存前の値と図へ戻らない", async () => {
    const { client, writes } = setClient({ reading: GITHUB_MAIN });
    const form = await mount(client);
    choose(form, "feature");
    await waitFor(() => expect(heading()).toContain("まだ保存していない"));
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());

    const held: (() => void)[] = [];
    for (const name of ["config.branching", "config.show"]) {
      const answer = client.handlers[name]!;
      client.handlers[name] = (input) =>
        new Promise((resolve) => held.push(() => resolve(answer(input))));
    }
    // 途中で一瞬でも戻らないか、見出しと図の書き換わりをすべて記録する
    const seen: string[] = [];
    const record = () =>
      seen.push(`${heading()} / ${overview().querySelectorAll("[data-merge]").length}`);
    const observer = new MutationObserver(record);
    observer.observe(document.querySelector(".config-branching")!, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
    });
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await waitFor(() => expect(heading()).toContain("読み取ったモード"));
    expect(held.length).toBeGreaterThanOrEqual(2);
    const saved = () => {
      expect(heading()).toContain("feature");
      expect(heading()).not.toContain("まだ保存していない");
      expect(overview().querySelectorAll("[data-merge]")).toHaveLength(3);
      expect(marks()).toEqual(["ブランチ戦略のモード: feature 変更あり"]);
    };
    saved();
    await act(async () => {
      for (const release of held) release();
    });
    saved();
    observer.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((s) => !s.includes("feature") || !s.endsWith("/ 3"))).toEqual([]);
  });

  it("既定のままなら印を出さない。モードを既定に戻すと、欄と図を既定の値にして前後を確かめ、「保存する」で書く", async () => {
    const { client, sets, writes } = setClient({ reading: FEATURE_ITERATION, base: "dev" });
    const form = await mount(client);
    expect(marks()).toEqual([
      "ブランチ戦略のモード: feature 変更あり",
      "feature ブランチの単位: iteration 変更あり",
    ]);
    reset("ブランチ戦略のモード");
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    expect(modeSelect(form).value).toBe("github-flow");
    const input = { mode: "github-flow", base: "dev" };
    expect(sets()).toContainEqual({ ...input, dry_run: true });
    expect(changeRows()[1]).toEqual(["git.branching.mode", "feature", "github-flow"]);
    await waitFor(() => expect(heading()).toContain("選んだモードの下見"));
    expect(writes()).toEqual([]);
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toEqual([input]));
    await waitFor(() => expect(marks()).toEqual(["feature ブランチの単位: iteration 変更あり"]));
  });

  it("feature モードの単位を既定に戻すと、モードと base はそのままで単位だけが変わる前後を確かめて書く", async () => {
    const { client, writes } = setClient({ reading: FEATURE_ITERATION, base: "dev" });
    await mount(client);
    reset("feature ブランチの単位");
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    expect(changeRows()).toEqual([
      ["git.base_branch", "dev", "dev （変わらない）"],
      ["git.branching.mode", "feature", "feature （変わらない）"],
      ["git.branching.unit", "iteration", "epic"],
    ]);
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(writes()).toEqual([{ mode: "feature", base: "dev", unit: "epic" }]));
    await waitFor(() => expect(marks()).toEqual(["ブランチ戦略のモード: feature 変更あり"]));
  });

  it("github-flow に残った単位は、同じ確かめの枠を通して config.set で既定に戻す。やめると書かず、断られたら理由を欄に出す", async () => {
    const { client, sets } = setClient({ reading: GITHUB_MAIN, unit: "iteration" });
    const form = await mount(client);
    const configSets = () => client.calls.filter((c) => c.name === "config.set");
    const answer = client.handlers["config.set"]!;
    expect(marks()).toEqual(["feature ブランチの単位: iteration 変更あり"]);
    reset("feature ブランチの単位");
    expect(confirmBox()!.textContent).toContain(
      "チームの config.yaml の git.branching.unit を既定の値に戻す",
    );
    expect(changeRows()).toEqual([["git.branching.unit", "iteration", "epic"]]);
    // 確かめの間は、ほかの値を選べない
    expect(modeSelect(form).disabled).toBe(true);
    fireEvent.click(within(confirmBox()!).getByText("やめる"));
    expect(confirmBox()).toBeNull();
    expect(configSets()).toEqual([]);

    client.handlers["config.set"] = () => {
      throw new ClientError({ code: "APPROVAL_REQUIRED", message: "承認が要る" });
    };
    reset("feature ブランチの単位");
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    expect((await within(form).findByRole("alert")).textContent).toBe("保存できない: 承認が要る");

    client.handlers["config.set"] = answer;
    reset("feature ブランチの単位");
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(marks()).toEqual([]));
    expect(configSets().at(-1)!.input).toEqual({ key: "git.branching.unit", value: "epic" });
    expect(within(form).queryByRole("alert")).toBeNull();
    expect(sets()).toEqual([]);
  });
});
