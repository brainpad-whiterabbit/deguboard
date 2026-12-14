// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "@deguboard/core";
import { App } from "../app.js";
import { ClientError } from "../client/http.js";
import { setLanguage } from "../l10n.js";
import { StoreProvider } from "../store.js";
import { BRANCHING_KEYS, branchingStarts, mockClient } from "../test-helpers.js";
import type {
  BranchingChange,
  BranchingMode,
  BranchingSetResult,
  BranchingView,
  ConfigField,
} from "../types.js";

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
  // 5 つの値と関係のない文字の項目（モードを書いても入力中の値が残ることを確かめる）
  {
    key: "worktree.root",
    type: "string",
    summary: "worktree を置く場所",
    description: "worktree を置く場所",
    default: "",
    scope: "local",
    clears_to_default: false,
  },
];

const GIT_FLOW: BranchingMode = {
  mode: "git-flow",
  develop: "dev",
  main: "main",
  hotfixLabel: "urgent",
  hotfixPrefix: "fix",
};

/** core が返す 5 つの値の前後（画面は core の判定をしないので、データは手で組む） */
const change = (
  key: BranchingChange["key"],
  before: string | string[],
  after: string | string[],
): BranchingChange => ({
  key,
  before,
  after,
  changed: JSON.stringify(before) !== JSON.stringify(after),
});

/** git-flow（develop が dev）の値から env（main → staging → prod）に書き換える前後 */
const TO_ENV: BranchingChange[] = [
  change("git.base_branch", "dev", "main"),
  change("git.label_bases", ["urgent=main"], []),
  change("git.label_prefixes", ["urgent=fix"], []),
  change("git.promotions", ["dev=main"], ["main=staging", "staging=prod"]),
  change("merge.base_methods", [], ["staging=merge", "prod=merge"]),
];

/**
 * 設定画面の client。config.branching は reading（今の値から読み取ったモード）と、その入れ始めの中の値（starts）を返す。
 * config.branching.set は plan（入力から core が返す結果を決める、テストごとのデータ）を返し、dry_run でなければ
 * 読み取ったモードを書いたモードに替える（書いた後の読み直しで画面が変わることを確かめるため）
 */
function setClient(options: {
  reading: BranchingView["mode"];
  base?: string;
  local?: Record<string, unknown>;
  plan?: (input: Record<string, unknown>) => Omit<BranchingSetResult, "dry_run">;
}) {
  const client = mockClient();
  let reading = options.reading;
  const config = { git: { base_branch: options.base ?? "main" }, commit: { mode: "each" } };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? {
          config,
          team: config,
          local: options.local ?? {},
          defaults: defaultConfig(),
          fields: FIELDS,
        }
      : config;
  client.handlers["config.branching"] = () =>
    ({
      mode: reading,
      graph: { lanes: [], forks: [], merges: [] },
      keys: BRANCHING_KEYS,
      starts: branchingStarts(reading, config.git.base_branch),
    }) satisfies BranchingView;
  client.handlers["config.branching.set"] = (raw) => {
    const input = raw as Record<string, unknown>;
    const result = options.plan!(input);
    if (!input["dry_run"]) reading = result.mode;
    return { ...result, dry_run: input["dry_run"] === true };
  };
  const sets = () =>
    client.calls
      .filter((c) => c.name === "config.branching.set")
      .map((c) => c.input as Record<string, unknown>);
  return { client, sets };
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
/** 欄の値：文字の欄はその文字、一覧の欄は札の並び */
const shownValues = (form: HTMLElement) =>
  Object.fromEntries(
    [...form.querySelectorAll<HTMLElement>("[data-mode-value]")].map((row) => [
      `${row.getAttribute("data-mode-value")}（${row.querySelector("label")!.textContent}）`,
      row.querySelector(".config-list")
        ? [...row.querySelectorAll(".config-list-item code")].map((e) => e.textContent)
        : row.querySelector<HTMLInputElement>("input")!.value,
    ]),
  );
const confirmBox = () => screen.queryByRole("alertdialog", { name: "ブランチ戦略の保存の確認" });
/** 確かめの枠の表の行：キー・変更前・変更後 */
const changeRows = () =>
  [...confirmBox()!.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );

describe("設定画面のブランチ戦略の節で、モードと中の値を選んで 5 つの値を書く（t1380）", () => {
  it("4 つのモードから選べ、選ぶとそのモードの中の値の欄を出す。入れ始めは、読み取ったモードならその値、ほかのモードは core の返した既定", async () => {
    const { client, sets } = setClient({ reading: GIT_FLOW, base: "dev" });
    const form = await mount(client);
    expect([...modeSelect(form).options].map((o) => o.value)).toEqual([
      "",
      "github-flow",
      "long-lived",
      "git-flow",
      "env",
    ]);
    // 選ぶまでは中の値の欄も「変更を確かめる」も出さない
    expect(form.querySelectorAll("[data-mode-value]")).toHaveLength(0);
    expect(within(form).queryByText("変更を確かめる")).toBeNull();

    choose(form, "git-flow");
    expect(shownValues(form)).toEqual({
      "develop（集めるブランチ）": "dev",
      "main（統合先）": "main",
      "hotfixLabel（hotfix のラベル）": "urgent",
      "hotfixPrefix（hotfix の接頭辞）": "fix",
    });
    choose(form, "github-flow");
    expect(shownValues(form)).toEqual({ "base（基準のブランチ）": "dev" });
    choose(form, "long-lived");
    expect(shownValues(form)).toEqual({
      "base（基準のブランチ）": "dev",
      "branches（長く続くブランチ）": ["feature/*"],
    });
    choose(form, "env");
    expect(shownValues(form)).toEqual({
      "base（基準のブランチ）": "dev",
      "envs（環境の並び）": ["staging", "production"],
    });
    // 選んだだけでは core を呼ばない
    expect(sets()).toEqual([]);
  });

  it("今の値がカスタムなら、どのモードも core の返した既定（今の git.base_branch が base）から入れ始める", async () => {
    const { client } = setClient({ reading: { mode: "custom" }, base: "trunk" });
    const form = await mount(client);
    choose(form, "git-flow");
    expect(shownValues(form)).toMatchObject({
      "develop（集めるブランチ）": "trunk",
      "main（統合先）": "main",
    });
    choose(form, "env");
    expect(shownValues(form)).toEqual({
      "base（基準のブランチ）": "trunk",
      "envs（環境の並び）": ["staging", "production"],
    });
  });

  it("保存の前に 5 つの値の変更前と変更後を見せ、「保存する」で同じ入力を書いて、設定とモードを読み直す", async () => {
    const { client, sets } = setClient({
      reading: GIT_FLOW,
      base: "dev",
      plan: () => ({
        mode: { mode: "env", base: "main", envs: ["staging", "prod"] },
        previous: GIT_FLOW,
        changes: TO_ENV,
      }),
    });
    const form = await mount(client);
    choose(form, "env");
    // 中の値を入れる：base を書き換え、環境の並びから production を外して prod を足す
    const row = (key: string) => form.querySelector<HTMLElement>(`[data-mode-value="${key}"]`)!;
    fireEvent.change(within(row("base")).getByRole("textbox"), { target: { value: "main" } });
    fireEvent.click(within(row("envs")).getByRole("button", { name: "production を外す" }));
    const add = within(row("envs")).getByRole("textbox");
    fireEvent.change(add, { target: { value: "prod" } });
    fireEvent.click(within(row("envs")).getByRole("button", { name: "足す" }));
    expect(confirmBox()).toBeNull();

    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    // core には、選んだモードと欄の値を dry_run で渡す（何も書かない）
    const input = { mode: "env", base: "main", envs: ["staging", "prod"] };
    expect(sets()).toEqual([{ ...input, dry_run: true }]);
    expect(confirmBox()!.textContent).toContain(
      "モード env の値で、チームの config.yaml の 5 つの値を置き換える",
    );
    // 選んだモードが使わないキーは、変更後が空になる
    expect(changeRows()).toEqual([
      ["git.base_branch", "dev", "main"],
      ["git.label_bases", "[urgent=main]", "空"],
      ["git.label_prefixes", "[urgent=fix]", "空"],
      ["git.promotions", "[dev=main]", "[main=staging, staging=prod]"],
      ["merge.base_methods", "空", "[staging=merge, prod=merge]"],
    ]);
    // 読み取れたモードからの書き換えでは、カスタムの注意は出さない
    expect(confirmBox()!.querySelector(".config-branching-custom")).toBeNull();
    expect(confirmBox()!.querySelector("[data-own]")).toBeNull();

    const shows = () => client.calls.filter((c) => c.name === "config.show").length;
    const before = shows();
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(sets()).toEqual([{ ...input, dry_run: true }, input]));
    // 書いたら欄を閉じ、設定とモードを読み直して、書いたことを知らせる
    await waitFor(() =>
      expect(document.querySelector(".config-branching-mode")!.textContent).toContain("env"),
    );
    expect(shows()).toBeGreaterThan(before);
    expect(confirmBox()).toBeNull();
    const after = document.querySelector<HTMLElement>(".config-branching-set")!;
    expect(modeSelect(after).value).toBe("");
    expect(screen.getByRole("status").textContent).toBe(
      "保存した: ブランチ戦略の値を env の値にした",
    );
    // モードの名前を config に書く呼び出しはない（書くのは config.branching.set だけ）
    expect(client.calls.filter((c) => c.name === "config.set")).toEqual([]);
  });

  it("モードを書いても、書いた 5 つの値のほかの項目の入力中の値は残す", async () => {
    const { client, sets } = setClient({
      reading: GIT_FLOW,
      base: "dev",
      plan: () => ({
        mode: { mode: "env", base: "main", envs: ["staging", "production"] },
        previous: GIT_FLOW,
        changes: TO_ENV,
      }),
    });
    const form = await mount(client);
    const field = (key: string) =>
      document.querySelector<HTMLInputElement>(`[data-key="${key}"] input.config-text`)!;
    // 保存の前（欄を離れる前）の入力：書く 5 つの値の 1 つと、関係のない項目
    fireEvent.change(field("git.base_branch"), { target: { value: "typed" } });
    fireEvent.change(field("worktree.root"), { target: { value: "../typed" } });

    choose(form, "env");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(sets()).toHaveLength(2));
    await screen.findByText("保存した: ブランチ戦略の値を env の値にした");
    // 書いたキーの入力中の値は捨てて読み直した値を出し、関係のない項目の入力中の値はそのまま残す
    await waitFor(() => expect(field("git.base_branch").value).toBe("dev"));
    expect(field("worktree.root").value).toBe("../typed");
    expect(client.calls.filter((c) => c.name === "config.set")).toEqual([]);
  });

  it("モードを書いて消す項目の下のメッセージは書いた 5 つの値のキーだけで、ほかの項目の保存のメッセージは残す（t1385）", async () => {
    const { client, sets } = setClient({
      reading: GIT_FLOW,
      base: "dev",
      plan: () => ({
        mode: { mode: "env", base: "main", envs: ["staging", "production"] },
        previous: GIT_FLOW,
        changes: TO_ENV,
      }),
    });
    client.handlers["config.set"] = (raw) => {
      const { key } = raw as { key: string };
      throw new ClientError({ code: "VALIDATION_FAILED", message: `${key} の値が正しくない` });
    };
    const form = await mount(client);
    const row = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
    const input = (key: string) => row(key).querySelector<HTMLInputElement>("input.config-text")!;
    // 書く 5 つの値の 1 つと、関係のない項目の保存が拒まれて、それぞれの下にメッセージが出ている
    // （どちらも保存の前に確かめる項目なので、欄の下の「保存する」で保存する）
    for (const key of ["git.base_branch", "worktree.root"]) {
      fireEvent.change(input(key), { target: { value: "bad" } });
      fireEvent.blur(input(key));
      fireEvent.click(within(row(key)).getByText("保存する"));
      expect((await within(row(key)).findByRole("alert")).textContent).toBe(
        `保存できない: ${key} の値が正しくない`,
      );
    }

    choose(form, "env");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    fireEvent.click(within(confirmBox()!).getByText("保存する"));
    await waitFor(() => expect(sets()).toHaveLength(2));
    await screen.findByText("保存した: ブランチ戦略の値を env の値にした");
    // 書いたキーのメッセージは古いので消し、関係のない項目のメッセージは残す
    expect(within(row("git.base_branch")).queryByRole("alert")).toBeNull();
    expect(within(row("worktree.root")).getByRole("alert").textContent).toBe(
      "保存できない: worktree.root の値が正しくない",
    );
  });

  it("今の値がカスタムのときは、手で入れた決まりが消えることを確かめの枠に出す。中の値の名前は core の入力の名前で渡す", async () => {
    const { client, sets } = setClient({
      reading: { mode: "custom" },
      plan: () => ({
        mode: { ...GIT_FLOW, develop: "develop", hotfixLabel: "hotfix", hotfixPrefix: "hotfix" },
        previous: { mode: "custom" },
        changes: [
          change("git.base_branch", "main", "develop"),
          change("git.label_bases", ["core=lts"], ["hotfix=main"]),
          change("git.label_prefixes", [], ["hotfix=hotfix"]),
          change("git.promotions", [], ["develop=main"]),
          change("merge.base_methods", ["lts=rebase"], []),
        ],
      }),
    });
    const form = await mount(client);
    choose(form, "git-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    expect(sets()).toEqual([
      {
        mode: "git-flow",
        develop: "develop",
        main: "main",
        hotfix_label: "hotfix",
        hotfix_prefix: "hotfix",
        dry_run: true,
      },
    ]);
    expect(confirmBox()!.querySelector(".config-branching-custom")!.textContent).toBe(
      "今の値はカスタム（どのモードの値とも一致しない）。手で入れた決まりは消え、選んだモードの値に置き換わる",
    );
    expect(changeRows()).toContainEqual(["git.label_bases", "[core=lts]", "[hotfix=main]"]);
    expect(changeRows()).toContainEqual(["merge.base_methods", "[lts=rebase]", "空"]);
  });

  it("「自分」の設定に同じキーの上書きがあるときは、チームの値を書いても上書きが効き続けることを出す", async () => {
    const { client } = setClient({
      reading: { mode: "github-flow", base: "main" },
      local: { "git.base_branch": "mine", "commit.mode": "manual" },
      plan: () => ({
        mode: { mode: "github-flow", base: "trunk" },
        previous: { mode: "github-flow", base: "main" },
        changes: [
          change("git.base_branch", "main", "trunk"),
          change("git.label_bases", [], []),
          change("git.label_prefixes", [], []),
          change("git.promotions", [], []),
          change("merge.base_methods", [], []),
        ],
      }),
    });
    const form = await mount(client);
    choose(form, "github-flow");
    fireEvent.change(within(form).getByLabelText("基準のブランチ"), { target: { value: "trunk" } });
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
    // 5 つの値のキーの上書きだけを出す（commit.mode は書かないので出さない）
    const own = [...confirmBox()!.querySelectorAll("[data-own]")];
    expect(own.map((e) => e.getAttribute("data-own"))).toEqual(["git.base_branch"]);
    expect(own[0]!.textContent).toBe(
      "git.base_branch は「自分」の設定で mine に上書きしている。チームの値を書いても、自分にはその上書きが効き続ける",
    );
    // 変わらない値は、変わらないことを添える
    expect(changeRows()).toContainEqual(["git.label_bases", "空", "空 （変わらない）"]);
  });

  it("確かめの枠で「やめる」か、欄を書き換えると、書かずに確かめをやり直す。変わる値がなければ保存のボタンを出さない", async () => {
    const same: BranchingChange[] = BRANCHING_KEYS.map((key) =>
      change(
        key as BranchingChange["key"],
        key === "git.base_branch" ? "main" : [],
        key === "git.base_branch" ? "main" : [],
      ),
    );
    const { client, sets } = setClient({
      reading: { mode: "github-flow", base: "main" },
      plan: () => ({
        mode: { mode: "github-flow", base: "main" },
        previous: { mode: "github-flow", base: "main" },
        changes: same,
      }),
    });
    const form = await mount(client);
    choose(form, "github-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() => expect(confirmBox()).toBeTruthy());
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
    expect(sets().every((input) => input["dry_run"] === true)).toBe(true);
  });

  it("core が拒んだら、理由を欄の下に出して何も書かない", async () => {
    const { client, sets } = setClient({
      reading: { mode: "github-flow", base: "main" },
      plan: () => {
        throw new ClientError({
          code: "VALIDATION_FAILED",
          message: "値が正しくない",
          detail: "main=main",
        });
      },
    });
    const form = await mount(client);
    choose(form, "git-flow");
    fireEvent.click(within(form).getByText("変更を確かめる"));
    await waitFor(() =>
      expect(within(form).getByText("確かめられない: 値が正しくない（main=main）")).toBeTruthy(),
    );
    expect(confirmBox()).toBeNull();
    expect(sets()).toHaveLength(1);
  });

  it("書き先はチームの config.yaml だけなので、「自分」のタブには出さない", async () => {
    const { client } = setClient({ reading: { mode: "github-flow", base: "main" } });
    await mount(client);
    fireEvent.click(screen.getByRole("tab", { name: /^自分/ }));
    expect(document.querySelector(".config-branching-set")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "チーム" }));
    expect(document.querySelector(".config-branching-set")).toBeTruthy();
  });

  it("英語の表示では、欄と確かめの枠を英語で出す", async () => {
    setLanguage("en");
    try {
      const { client } = setClient({
        reading: GIT_FLOW,
        base: "dev",
        plan: () => ({
          mode: { mode: "env", base: "dev", envs: ["staging", "production"] },
          previous: { mode: "custom" },
          changes: TO_ENV,
        }),
      });
      window.location.hash = "#/config";
      render(
        <StoreProvider client={client}>
          <App />
        </StoreProvider>,
      );
      const select = await screen.findByLabelText<HTMLSelectElement>("Choose a mode and write it");
      fireEvent.change(select, { target: { value: "env" } });
      expect(screen.getByLabelText("Environments in order")).toBeTruthy();
      fireEvent.click(screen.getByText("Review the changes"));
      const box = await screen.findByRole("alertdialog", {
        name: "Confirm saving the branching strategy",
      });
      expect(box.textContent).toContain("The current values are custom");
      expect(box.textContent).toContain("Empty");
      expect(within(box).getByText("Save")).toBeTruthy();
    } finally {
      setLanguage("ja");
    }
  });
});
