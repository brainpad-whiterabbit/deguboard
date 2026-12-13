// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../l10n.js";
import { DEFAULT_VALUES } from "../l10n-core.js";
import { App } from "../app.js";
import { ClientError } from "../client/http.js";
import { createHost, HostProvider } from "../host.js";
import { toggleRoute } from "../router.js";
import { StoreProvider } from "../store.js";
import { mockClient } from "../test-helpers.js";
import { createUiState, memoryBackend } from "../ui-state.js";
import type {
  BranchingLane,
  BranchingView,
  ConfigField,
  ConfigShowView,
  DataRemoteView,
  LabelAxis,
  RetroPerspective,
} from "../types.js";
import { branchingLayout, modeValues } from "./config-branching.js";
import {
  ASK_PERSPECTIVE_KEY,
  configFields,
  dataRemoteNameOf,
  dataRemoteViewOf,
  decideDataRemote,
  defaultConfig,
  GUIDE_TOPICS,
  LABEL_AXIS_CANDIDATES,
  labelAxesState,
} from "@deguboard/core";
import {
  CONFIRM_KEYS,
  RETRO_ITEM_PREFIX,
  clearsToDefault,
  formatValue,
  groupOf,
  isModified,
  fieldMatch,
  metricSummary,
  retroChanges,
  nameOf,
  remoteHintOf,
  shownLabelAxes,
  shownRetroPerspectives,
  valueAt,
} from "./config.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
});

/**
 * core の configFields と同じ形の項目（説明は短くしたもの）。scope は core と同じ：local は個人で上書きできる項目。
 * models.sample だけは core にない作りものの項目：保存の前に確かめない・既定が空でない文字列で、個人で上書きできる項目を、
 * 自分のタブで空にしたときの動きを試すため（core の local の項目にはこの組み合わせがない）。
 * clears_to_default（空にすると既定に戻る）も core と同じで、既定が空でない文字列の項目だけ true。
 * 要約（summary）は書いていない項目では説明と同じ文にする（画面は「詳しく」を出さない）。
 * 要約と詳しい説明を分ける項目・例・空のときの動き・選択肢ごとの説明は、core と同じ形で一部の項目にだけ持たせる
 */
const FIELDS: ConfigField[] = (
  [
    {
      key: "git.remote",
      type: "string",
      description:
        "Git remote of the code (work branches and pull requests). The kanban data also syncs with it unless git.data_remote is set",
      default: "origin",
      scope: "local",
      clears_to_default: true,
    },
    {
      key: "git.base_branch",
      type: "string",
      description: "基準",
      default: "main",
      scope: "team",
      clears_to_default: true,
    },
    {
      key: "worktree.root",
      type: "string",
      description: "置き場所",
      default: "../<repo>.worktrees",
      scope: "local",
      clears_to_default: true,
    },
    {
      key: "commit.mode",
      type: "enum",
      options: ["each", "batch", "manual"],
      summary: "チケットの書き込みをいつコミットするか",
      description: "each: 書き込みのたびにコミット / batch: まとめてコミット / manual: 手で決める",
      option_descriptions: {
        each: "書き込みのたびにコミットする",
        batch: "作業ツリーに残してまとめてコミットする",
        manual: "dg commit のときだけコミットする",
      },
      default: "batch",
      scope: "local",
      clears_to_default: false,
    },
    {
      key: "push.mode",
      type: "enum",
      options: ["auto", "manual"],
      description: "auto: コミットのたびに push",
      default: "auto",
      scope: "local",
      clears_to_default: false,
    },
    {
      key: "metrics.read_transcripts",
      type: "boolean",
      description: "会話記録を読む",
      default: false,
      scope: "team",
      clears_to_default: false,
    },
    {
      key: "notify.approvals",
      type: "boolean",
      description: "承認待ちが増えたら通知する",
      default: true,
      scope: "local",
      clears_to_default: false,
    },
    {
      key: "actions.test",
      type: "list",
      summary: "品質ゲートの検査が回すコマンド",
      description: "テストのコマンドの引数配列",
      example: ["mise", "run", "check"],
      empty: "検査を判定しない",
      default: [],
      scope: "team",
      clears_to_default: false,
    },
    {
      key: "merge.delete_branch",
      type: "boolean",
      description: "マージしたら作業ブランチを消す",
      default: false,
      scope: "team",
      clears_to_default: false,
    },
    // 選択肢の配列の項目は今のスキーマにないが、部品は core の項目の定義（option_descriptions）に従うので、仮の項目で確かめる
    {
      key: "review.sample_choices",
      type: "list",
      description: "聞かずに選ぶ判断",
      option_descriptions: {
        assign: "割り当て",
        check: "直し方が 1 つの点検",
        plan: "Plan の承認",
        audit: "見直しの表",
        accept: "受け入れ条件の確認",
      },
      default: ["assign", "check", "plan", "audit", "accept"],
      scope: "team",
      clears_to_default: false,
    },
    {
      key: "models.light",
      type: "string",
      summary: "段階 light に使うモデル",
      description: "Plan の段階 light と調べものに使うモデル。空なら親のモデル",
      example: "haiku",
      empty: "親のモデル",
      default: "",
      scope: "local",
      clears_to_default: false,
    },
    {
      key: "models.sample",
      type: "string",
      description: "作りものの項目",
      default: "inherit",
      scope: "local",
      clears_to_default: true,
    },
    {
      key: "worktree.setup",
      type: "list",
      description: "準備のコマンド",
      default: [],
      scope: "team",
      clears_to_default: false,
    },
    // guide.notes.* は core と同じく、どの topic も同じ文を持つ
    ...["work", "plan"].map((topic) => ({
      key: `guide.notes.${topic}`,
      type: "string" as const,
      summary: "ガイドの見出しの直後に差し込む文書",
      description: "差し込む文書のパス。リポジトリの外は読まない",
      example: "docs/notes.md",
      empty: "何も差し込まない",
      default: "",
      scope: "team" as const,
      clears_to_default: false,
    })),
  ] satisfies (Omit<ConfigField, "summary"> & { summary?: string })[]
).map((f) => ({ summary: f.description, ...f }));

function configClient(initialLocal: Record<string, unknown> = {}) {
  const client = mockClient();
  const config = {
    git: { remote: "origin", base_branch: "main" },
    worktree: { root: "../<repo>.worktrees", setup: [] as string[] },
    commit: { mode: "each" },
    push: { mode: "auto" },
    metrics: { read_transcripts: false },
    notify: { approvals: true },
    actions: { test: ["mise", "run", "check"] },
    merge: { delete_branch: false },
    review: { sample_choices: ["assign", "check", "plan", "audit", "accept"] },
    models: { light: "", sample: "inherit" },
    guide: { notes: { work: "docs/work-notes.md", plan: "" } },
  };
  /** 個人の上書き（ドット区切りの項目名 → 値）。core と同じく config.show は local で返し、重ねた値は config で返す */
  const local: Record<string, unknown> = { ...initialLocal };
  const merged = () => {
    const out = structuredClone(config) as Record<string, unknown>;
    for (const [key, value] of Object.entries(local)) {
      const [top, leaf] = key.split(".") as [string, string | undefined];
      if (leaf) (out[top] as Record<string, unknown>)[leaf] = value;
      else out[top] = value;
    }
    return out;
  };
  client.handlers["config.show"] = (input) =>
    (input as { fields?: boolean }).fields
      ? {
          config: merged(),
          team: config,
          local: { ...local },
          defaults: defaultConfig(),
          fields: FIELDS,
        }
      : merged();
  client.handlers["config.set"] = (input) => {
    const { key, local: toLocal } = input as { key: string; value: unknown; local?: boolean };
    let { value } = input as { value: unknown };
    if (value === "bad")
      throw new ClientError({
        code: "VALIDATION_FAILED",
        message: `${key} の値が正しくない`,
        detail: "選択肢にない",
      });
    // --local は個人の設定に書き、重ねた値を返す。なしはチームの値に書き、チームの値を返す
    if (toLocal) {
      // core と同じく、空にすると既定に戻る項目（clears_to_default）に空文字を渡すと上書きを消す（resolveLeaf）
      const field = FIELDS.find((f) => f.key === key);
      const clears = field?.clears_to_default === true && value === "";
      if (clears) delete local[key];
      else local[key] = value;
      return merged();
    }
    const [top, leaf] = key.split(".") as [keyof typeof config, string | undefined];
    // core と同じく、空にすると既定に戻る項目に空文字を渡すと値を消し、返す値では既定で補われる
    const field = FIELDS.find((f) => f.key === key);
    if (field?.clears_to_default === true && value === "") value = field.default;
    if (leaf) (config[top] as Record<string, unknown>)[leaf] = value;
    else (config as Record<string, unknown>)[top] = value;
    return config;
  };
  client.handlers["config.unset"] = (input) => {
    const { key } = input as { key: string; local?: boolean };
    delete local[key];
    return merged();
  };
  return { client, config, local };
}

/**
 * 描き直しと、その後に続く非同期の処理（読み直し・応答の反映・書き込みの要求）が終わるまで act で流す。
 * 1 tick の待ち（setTimeout 0）では、描き直しや後から始まる要求を取りこぼすので、流しきってから確かめる
 */
async function settle() {
  for (let i = 0; i < 10; i++) await act(async () => {});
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

const fieldOf = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
const setCalls = (client: ReturnType<typeof mockClient>) =>
  client.calls.filter((c) => c.name === "config.set").map((c) => c.input);
const unsetCalls = (client: ReturnType<typeof mockClient>) =>
  client.calls.filter((c) => c.name === "config.unset").map((c) => c.input);
const tabOf = (name: "チーム" | "自分") =>
  screen.getByRole("tab", { name: new RegExp(`^${name}`) });
const ownOf = (key: string) =>
  within(fieldOf(key)).getByRole<HTMLInputElement>("checkbox", { name: "自分の値を使う" });

describe("設定画面", () => {
  it("まとまりごとに全項目を名前・キー・要約・型に合う入力欄と一緒に出し、チーム全員に効く帯を出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "コミットと push",
      "エージェント",
      "計測",
      "通知",
      "Git",
      "ブランチ戦略",
      "ガイドの差し込み",
    ]);
    // 「既定の Workflow」の項目はない
    expect(screen.queryByText("既定の Workflow")).toBeNull();
    expect(document.querySelectorAll(".config-field")).toHaveLength(FIELDS.length);
    const commit = fieldOf("commit.mode");
    expect(within(commit).getByText("commit.mode")).toBeTruthy();
    expect(within(commit).getByText("チケットの書き込みをいつコミットするか")).toBeTruthy();
    expect(within(commit).getByRole("combobox")).toBeTruthy();
    expect(within(fieldOf("merge.delete_branch")).getByRole("checkbox")).toBeTruthy();
    expect(within(fieldOf("git.remote")).getByRole("textbox")).toBeTruthy();
    expect(within(fieldOf("actions.test")).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("note").textContent).toContain("全員に効く");
    expect(client.calls).toContainEqual({ name: "config.show", input: { fields: true } });
  });

  it("個人の上書きがあってもチームのタブの欄にはチームの値を出し、保存の後もチームの値（config.set の戻り）を出す", async () => {
    // 個人は commit.mode を manual で上書きしている。config.show は重ねた値と、チームの値・個人の上書きを別に返す
    const { client } = configClient({ "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(tabOf("チーム").getAttribute("aria-selected")).toBe("true");
    const select = within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox");
    expect(select.value).toBe("each");
    expect(screen.getByRole("note").textContent).toContain("「自分」のタブ");
    // チームの値（each）を選び直しても変わっていないので保存しない
    fireEvent.change(select, { target: { value: "each" } });
    expect(setCalls(client)).toEqual([]);
    // batch に変えるとチームに保存し、欄と「保存した」はチームの値になる（個人の manual は出ない）
    fireEvent.change(select, { target: { value: "batch" } });
    await waitFor(() => expect(setCalls(client)).toEqual([{ key: "commit.mode", value: "batch" }]));
    expect(await screen.findByText("保存した: commit.mode を batch にした")).toBeTruthy();
    await waitFor(() =>
      expect(within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox").value).toBe(
        "batch",
      ),
    );
  });

  it("既定から変えた項目に印と「既定に戻す」を出し、押すと既定値を config.set で保存する", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const commit = fieldOf("commit.mode");
    expect(commit.classList.contains("modified")).toBe(true);
    expect(within(commit).getByText("変更あり")).toBeTruthy();
    expect(within(fieldOf("push.mode")).queryByText("変更あり")).toBeNull();
    expect(within(fieldOf("push.mode")).queryByText("既定に戻す")).toBeNull();
    fireEvent.click(within(commit).getByText("既定に戻す"));
    await waitFor(() => expect(setCalls(client)).toEqual([{ key: "commit.mode", value: "batch" }]));
    expect(await screen.findByText("保存した: commit.mode を batch にした")).toBeTruthy();
    await waitFor(() => expect(within(fieldOf("commit.mode")).queryByText("変更あり")).toBeNull());
  });

  it("確かめを待つ間に保存されている値へ戻すと、確かめを消して config.set を呼ばない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    // リスト：足して、枠を閉じずに外す
    const add = within(fieldOf("worktree.setup")).getByPlaceholderText("項目を足す");
    fireEvent.change(add, { target: { value: "pnpm" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(within(fieldOf("worktree.setup")).getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(within(fieldOf("worktree.setup")).getByLabelText("pnpm を外す"));
    expect(within(fieldOf("worktree.setup")).queryByRole("alertdialog")).toBeNull();

    // 待ちが解けたので、ほかの項目も触れる
    expect(within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox").disabled).toBe(
      false,
    );
    await settle();
    expect(setCalls(client)).toEqual([]);
  });

  it("確かめを待つ間は、待っている項目のほかの「既定に戻す」を押せず、待ちと下書きが残る", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const reset = (key: string) =>
      within(fieldOf(key)).getByRole<HTMLButtonElement>("button", { name: "既定に戻す" });
    // actions.test（既定から変えてある）に足して、確かめを待たせる
    const add = within(fieldOf("actions.test")).getByRole("textbox");
    fireEvent.change(add, { target: { value: "--fast" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(within(fieldOf("actions.test")).getByRole("alertdialog")).toBeTruthy();

    // ほかの項目の「既定に戻す」は押せず、押しても待ちは移らない
    expect(reset("commit.mode").disabled).toBe(true);
    fireEvent.click(reset("commit.mode"));
    expect(within(fieldOf("actions.test")).getByRole("alertdialog")).toBeTruthy();
    expect(within(fieldOf("actions.test")).getAllByRole("listitem")).toHaveLength(4);
    // 待っている項目の「既定に戻す」は押せる
    expect(reset("actions.test").disabled).toBe(false);

    // やめると、ほかの項目の「既定に戻す」も押せるようになる
    fireEvent.click(within(fieldOf("actions.test")).getByRole("button", { name: "やめる" }));
    expect(within(fieldOf("actions.test")).queryByRole("alertdialog")).toBeNull();
    expect(reset("commit.mode").disabled).toBe(false);
    await settle();
    expect(setCalls(client)).toEqual([]);
  });

  it("確かめない項目は変えたらすぐ保存し、保存した項目と値を出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(within(fieldOf("metrics.read_transcripts")).getByRole("checkbox"));
    expect(
      await screen.findByText("保存した: metrics.read_transcripts を true にした"),
    ).toBeTruthy();
    fireEvent.change(within(fieldOf("commit.mode")).getByRole("combobox"), {
      target: { value: "manual" },
    });
    expect(await screen.findByText("保存した: commit.mode を manual にした")).toBeTruthy();
    expect(setCalls(client)).toEqual([
      { key: "metrics.read_transcripts", value: true },
      { key: "commit.mode", value: "manual" },
    ]);
  });

  it("actions.test・worktree.setup も保存の前に確かめ、変わることを出し、やめると戻す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    // テストのコマンド：外した結果を確かめ、やめると元のリストに戻る
    fireEvent.click(within(fieldOf("actions.test")).getByLabelText("check を外す"));
    const test = within(fieldOf("actions.test")).getByRole("alertdialog");
    expect(test.textContent).toContain("[mise, run]");
    expect(test.textContent).toContain("確認なしで実行するコマンドが変わる");
    fireEvent.click(within(test).getByText("やめる"));
    expect(within(fieldOf("actions.test")).getByLabelText("check を外す")).toBeTruthy();
    expect(setCalls(client)).toEqual([]);

    // claim の準備のコマンド：足してから保存する
    const add = within(fieldOf("worktree.setup")).getByPlaceholderText("項目を足す");
    fireEvent.change(add, { target: { value: "pnpm" } });
    fireEvent.keyDown(add, { key: "Enter" });
    const setup = within(fieldOf("worktree.setup")).getByRole("alertdialog");
    expect(setup.textContent).toContain("claim のたびに確認なしで回すコマンドが変わる");
    fireEvent.click(within(setup).getByText("保存する"));
    expect(await screen.findByText("保存した: worktree.setup を [pnpm] にした")).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "worktree.setup", value: ["pnpm"] }]);
  });

  it("拒否されたら理由を項目の下にだけ出し、値を保存されている値に戻す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const input = within(fieldOf("models.light")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "bad" } });
    fireEvent.blur(input);
    expect((await within(fieldOf("models.light")).findByRole("alert")).textContent).toContain(
      "models.light の値が正しくない（選択肢にない）",
    );
    expect(input.value).toBe("");
    // 上の通知の帯には出さない（項目の下の 1 か所だけ）
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("自分のタブで保存が通って読み直しだけが失敗したら、保存できたことと読み直せないことを分けて出す", async () => {
    const { client, local } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    const show = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "IO_ERROR", message: "読めない" });
    };
    fireEvent.click(ownOf("push.mode"));
    expect(await screen.findByText("保存した: push.mode を自分だけ auto にした")).toBeTruthy();
    const alert = await within(fieldOf("push.mode")).findByRole("alert");
    expect(alert.textContent).toBe("保存したが、読み直せない: 読めない");
    expect(alert.textContent).not.toContain("保存できない");
    expect(local["push.mode"]).toBe("auto");
    // 欄は保存前の値に戻さず、保存した値（自分の値を使う）で出す
    expect(ownOf("push.mode").checked).toBe(true);
    expect(within(fieldOf("push.mode")).getByRole<HTMLSelectElement>("combobox").disabled).toBe(
      false,
    );

    // 外すほうも、読み直せなくても上書きなしで出す
    fireEvent.click(ownOf("push.mode"));
    expect(
      await screen.findByText("保存した: push.mode の自分の値を外した（チームの auto を使う）"),
    ).toBeTruthy();
    expect(local["push.mode"]).toBeUndefined();
    expect(ownOf("push.mode").checked).toBe(false);

    // 後で読み直せたら「読み直せない」を消す
    client.handlers["config.show"] = show;
    fireEvent.click(ownOf("commit.mode"));
    expect(await screen.findByText("保存した: commit.mode を自分だけ each にした")).toBeTruthy();
    await waitFor(() => expect(within(fieldOf("push.mode")).queryByRole("alert")).toBeNull());
  });

  it("自分のタブで保存そのものが失敗したら、今までどおり保存できない旨を出し、読み直さない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    client.handlers["config.set"] = () => {
      throw new ClientError({ code: "VALIDATION_FAILED", message: "push.mode の値が正しくない" });
    };
    const before = client.calls.filter((c) => c.name === "config.show").length;
    fireEvent.click(ownOf("push.mode"));
    expect((await within(fieldOf("push.mode")).findByRole("alert")).textContent).toBe(
      "保存できない: push.mode の値が正しくない",
    );
    expect(screen.queryByText(/^保存した:/)).toBeNull();
    expect(client.calls.filter((c) => c.name === "config.show")).toHaveLength(before);
  });

  it("2 つの保存の読み直しが逆の順に返っても、後に始めた保存の結果を画面に残す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    // 保存の後の読み直しを止め、返す順を決める
    const show = client.handlers["config.show"]!;
    const held: (() => void)[] = [];
    client.handlers["config.show"] = (input) => {
      const data = show(input);
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    fireEvent.click(ownOf("push.mode"));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(ownOf("commit.mode"));
    await waitFor(() => expect(held).toHaveLength(2));
    // 後に始めた保存（commit.mode）の読み直しが先に返り、先に始めた保存（push.mode）の古い応答が後で返る
    held[1]!();
    expect(await screen.findByText("保存した: commit.mode を自分だけ each にした")).toBeTruthy();
    held[0]!();
    client.handlers["config.show"] = show;
    // 古い応答（commit.mode の上書きがない）で置き換えない
    await waitFor(() => expect(ownOf("push.mode").checked).toBe(true));
    expect(ownOf("commit.mode").checked).toBe(true);
    expect(screen.getByText("保存した: commit.mode を自分だけ each にした")).toBeTruthy();
    expect(screen.queryByText("保存した: push.mode を自分だけ auto にした")).toBeNull();
  });

  it("チームのタブで保存した後に、保存の前に始まった読み込みの古い応答が返っても、画面は保存した値のまま", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const box = () =>
      within(fieldOf("metrics.read_transcripts")).getByRole<HTMLInputElement>("checkbox");
    // 読み込み（config.show）を止め、返すのを決める。止めた時点の値で応答を作る（呼ばれた順に held に並ぶ）
    const show = client.handlers["config.show"]!;
    const held: (() => void)[] = [];
    client.handlers["config.show"] = (input) => {
      // 呼ばれた時点の値を写す（モックの応答は config を参照するので、後の保存で変わらないように）
      const data = structuredClone(show(input));
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    // 1 回目の保存（true）。その後の読み直しの応答を返すと、画面の読み込み（held[1]）が始まる
    fireEvent.click(box());
    await waitFor(() => expect(held).toHaveLength(1));
    held[0]!();
    await waitFor(() => expect(held).toHaveLength(2));
    // held[1] は 1 回目の保存の後・2 回目の保存の前に始まった読み込み（true を読んだ）。返す前に 2 回目の保存（false）をする
    fireEvent.click(box());
    await waitFor(() => expect(box().checked).toBe(false));
    await waitFor(() => expect(held).toHaveLength(3));
    // 古い応答（true）が後から返っても、保存した値（false）のまま
    held[1]!();
    await settle();
    expect(box().checked).toBe(false);
    expect(screen.getByText("保存した: metrics.read_transcripts を false にした")).toBeTruthy();
    held[2]!();
    await waitFor(() => expect(held).toHaveLength(4));
    held[3]!();
    client.handlers["config.show"] = show;
  });

  it("保存の後に始まった読み込みの応答は、今までどおり画面に反映される", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const box = () =>
      within(fieldOf("metrics.read_transcripts")).getByRole<HTMLInputElement>("checkbox");
    // 読み込みの応答は、チームの値が外から false に変わった形で返す
    const show = client.handlers["config.show"]!;
    const held: (() => void)[] = [];
    client.handlers["config.show"] = (input) => {
      const data = structuredClone(show(input) as ConfigShowView);
      data.team.metrics = { ...data.team.metrics, read_transcripts: false };
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    fireEvent.click(box());
    await waitFor(() => expect(held).toHaveLength(1));
    held[0]!();
    // 1 回目の保存の後に始まった画面の読み込み（held[1]）は、保存の後なので反映される
    await waitFor(() => expect(held).toHaveLength(2));
    held[1]!();
    await waitFor(() => expect(box().checked).toBe(false));
    client.handlers["config.show"] = show;
  });

  it("2 つの項目の保存が重なり、後の保存が先に終わっても、先の保存が終わったときは後の項目の「保存中」の印と錠を消さず、自分の保存が終わったときだけ外す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    // 先に始めた保存（commit.mode）を止めておき、後に始めた保存（metrics.read_transcripts）が先に終わるようにする
    const set = client.handlers["config.set"]!;
    const held: (() => void)[] = [];
    client.handlers["config.set"] = (input) => {
      if ((input as { key: string }).key !== "commit.mode") return set(input);
      const data = set(input);
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    fireEvent.change(within(fieldOf("commit.mode")).getByRole("combobox"), {
      target: { value: "manual" },
    });
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(within(fieldOf("metrics.read_transcripts")).getByRole("checkbox"));
    expect(
      await screen.findByText("保存した: metrics.read_transcripts を true にした"),
    ).toBeTruthy();

    // 後の保存が終わっても、止めたままの commit.mode の「保存中」の印と錠は残る
    expect(within(fieldOf("commit.mode")).getByText("保存中…")).toBeTruthy();
    expect(within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox").disabled).toBe(
      true,
    );
    expect(within(fieldOf("metrics.read_transcripts")).queryByText("保存中…")).toBeNull();

    // 自分の保存が終わると、その項目の印と錠だけが消える
    held[0]!();
    await waitFor(() => expect(within(fieldOf("commit.mode")).queryByText("保存中…")).toBeNull());
    expect(within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox").disabled).toBe(
      false,
    );
    client.handlers["config.set"] = set;
  });

  it("git.remote・git.base_branch・worktree.root は保存の前に確かめ、やめると戻す。worktree.root は「保存する」を押すまで config.set を呼ばず、確かめの間はほかの項目を触れない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const input = within(fieldOf("git.base_branch")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "develop" } });
    fireEvent.blur(input);
    const confirm = within(fieldOf("git.base_branch")).getByRole("alertdialog");
    expect(setCalls(client)).toEqual([]);
    fireEvent.click(within(confirm).getByText("やめる"));
    expect(input.value).toBe("main");
    expect(setCalls(client)).toEqual([]);

    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(remote, { target: { value: "upstream" } });
    fireEvent.keyDown(remote, { key: "Enter" });
    fireEvent.blur(remote);
    fireEvent.click(within(fieldOf("git.remote")).getByText("保存する"));
    expect(await screen.findByText("保存した: git.remote を upstream にした")).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "upstream" }]);

    const root = within(fieldOf("worktree.root")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(root, { target: { value: "/tmp/worktrees" } });
    fireEvent.blur(root);
    const rootConfirm = within(fieldOf("worktree.root")).getByRole("alertdialog");
    expect(rootConfirm.textContent).toContain("/tmp/worktrees");
    // 確かめを待つ間はほかの項目を触れず、config.set もまだ呼ばない
    expect(within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox").disabled).toBe(
      true,
    );
    await settle();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "upstream" }]);
    fireEvent.click(within(rootConfirm).getByText("保存する"));
    expect(
      await screen.findByText("保存した: worktree.root を /tmp/worktrees にした"),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([
      { key: "git.remote", value: "upstream" },
      { key: "worktree.root", value: "/tmp/worktrees" },
    ]);
    expect(within(fieldOf("worktree.root")).queryByRole("alertdialog")).toBeNull();
  });

  it("チームのタブで既定が空でない文字列の項目を空にすると、確かめの文は既定の値に戻すことを示し、空でない値に変えるときの文は今のまま", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    // 空でない値に変える：今までどおり「を … にする」
    fireEvent.change(remote, { target: { value: "upstream" } });
    fireEvent.blur(remote);
    expect(
      within(fieldOf("git.remote")).getByRole("alertdialog").querySelector("p")?.textContent,
    ).toBe(
      "git.remote を upstream にする。作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）。チーム全員に効く。保存する？",
    );
    fireEvent.click(within(fieldOf("git.remote")).getByText("やめる"));

    // 空にする：空の値（「`` にする」）でなく、戻る既定の値を出す
    fireEvent.change(remote, { target: { value: "" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.querySelector("p")?.textContent).toBe(
      "git.remote を空にし、既定の origin に戻す。作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）。チーム全員に効く。保存する？",
    );
    fireEvent.click(within(confirm).getByText("保存する"));
    expect(await screen.findByText("保存した: git.remote を origin にした")).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "" }]);
  });

  it("英語の表示でも、チームのタブで既定に戻る項目を空にしたときの確かめの文が崩れない", async () => {
    setLanguage("en");
    try {
      const { client } = configClient();
      mount(client);
      await screen.findByText("Commit mode");
      const remote = within(fieldOf("worktree.root")).getByRole<HTMLInputElement>("textbox");
      fireEvent.change(remote, { target: { value: "" } });
      fireEvent.blur(remote);
      expect(
        within(fieldOf("worktree.root")).getByRole("alertdialog").querySelector("p")?.textContent,
      ).toBe(
        "Clear worktree.root and go back to the default ../<repo>.worktrees. This changes where work happens. It applies to the whole team. Save?",
      );
      fireEvent.click(within(fieldOf("worktree.root")).getByText("Cancel"));
      fireEvent.change(remote, { target: { value: "../wt" } });
      fireEvent.blur(remote);
      expect(
        within(fieldOf("worktree.root")).getByRole("alertdialog").querySelector("p")?.textContent,
      ).toBe(
        "Set worktree.root to ../wt. This changes where work happens. It applies to the whole team. Save?",
      );
    } finally {
      setLanguage("ja");
    }
  });

  describe("リモートの欄の下の URL（UI-14）", () => {
    const ORIGIN = { name: "origin", url: "https://github.com/owner/repo.git" };
    /** 同じリポジトリを、設定には https で、このクローンのリモートには scp 形式で書く */
    const KANBAN = { name: "kanban", url: "git@github.com:acme/kanban.git" };
    const KANBAN_HTTPS = "https://github.com/acme/kanban";
    /**
     * git.data_remote の項目と remotes・data_remotes を足した config.show を返す（ほかのテストの項目の並びは変えない）。
     * data_remotes は core の関数で作る（config.show と同じに、当たるリモートは decideDataRemote、出すものは dataRemoteViewOf が決める）：
     * 画面が core の決めたものを出すことを、core の比べ方と見分け方のまま確かめる
     */
    function remoteClient(
      dataRemote: string,
      remotes = [ORIGIN],
      initialLocal: Record<string, unknown> = {},
    ) {
      const { client, config } = configClient(initialLocal);
      (config.git as Record<string, unknown>).data_remote = dataRemote;
      const show = client.handlers["config.show"]!;
      const dataRemoteOf = (c: ConfigShowView["config"]): DataRemoteView | null => {
        const value = dataRemoteNameOf(c);
        const bound = value
          ? decideDataRemote(
              value,
              remotes.map((r) => ({ ...r, addedByDg: false })),
              "config",
            )
          : null;
        const found = bound?.kind === "use" ? remotes.find((r) => r.name === bound.name) : null;
        return dataRemoteViewOf(c, found ?? null);
      };
      client.handlers["config.show"] = (input) => {
        const view = show(input) as ConfigShowView;
        if (!(input as { fields?: boolean }).fields) return view;
        const dataField: ConfigField = {
          key: "git.data_remote",
          type: "string",
          summary: "データのリモート",
          description: "データのリモート",
          default: "",
          scope: "local",
          clears_to_default: false,
        };
        return {
          ...view,
          fields: [view.fields[0]!, dataField, ...view.fields.slice(1)],
          remotes,
          data_remotes: { team: dataRemoteOf(view.team), config: dataRemoteOf(view.config) },
        };
      };
      return client;
    }
    const hintOf = (key: string) =>
      fieldOf(key).querySelector(".config-remote-url")?.textContent ?? null;

    it("コードのリモートの欄に URL を、空のデータのリモートの欄に git.remote の URL を出し、値を変えると出し分ける", async () => {
      mount(remoteClient(""));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.remote")).toBe("origin の URL: https://github.com/owner/repo.git");
      expect(hintOf("git.data_remote")).toBe(
        "空なので git.remote の origin を使う: https://github.com/owner/repo.git",
      );
      const data = within(fieldOf("git.data_remote")).getByRole<HTMLInputElement>("textbox");
      fireEvent.change(data, { target: { value: "none" } });
      expect(hintOf("git.data_remote")).toBe("データを同期しない（このクローンにだけ置く）");
      fireEvent.change(data, { target: { value: "origin" } });
      expect(hintOf("git.data_remote")).toBe("origin の URL: https://github.com/owner/repo.git");
      // このクローンのリモートの名前でない値は、名前か URL かを画面で決めないので、保存すると出すことだけを知らせる
      fireEvent.change(data, { target: { value: "upstream" } });
      expect(hintOf("git.data_remote")).toBe("保存すると、この値が指すリモートを出す");
      fireEvent.change(data, { target: { value: KANBAN.url } });
      expect(hintOf("git.data_remote")).toBe("保存すると、この値が指すリモートを出す");
      // ほかの欄には出さない
      expect(hintOf("git.base_branch")).toBeNull();
    });

    it("保存済みのデータのリモートが URL なら、core の比べ方で当たったリモートの名前と URL を出す（設定は https、リモートは scp 形式。t1266）", async () => {
      mount(remoteClient(KANBAN_HTTPS, [KANBAN, ORIGIN]));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.data_remote")).toBe("kanban の URL: git@github.com:acme/kanban.git");
      // 入力中の値に変えると core の決めたものを出さず、保存済みの値に戻すとまた出す
      const data = within(fieldOf("git.data_remote")).getByRole<HTMLInputElement>("textbox");
      fireEvent.change(data, { target: { value: "https://github.com/acme/other" } });
      expect(hintOf("git.data_remote")).toBe("保存すると、この値が指すリモートを出す");
      fireEvent.change(data, { target: { value: KANBAN_HTTPS } });
      expect(hintOf("git.data_remote")).toBe("kanban の URL: git@github.com:acme/kanban.git");
    });

    it("チームのタブはチームの値に、自分のタブは個人を重ねた値に当たったリモートを出す", async () => {
      mount(remoteClient("", [KANBAN, ORIGIN], { "git.data_remote": KANBAN_HTTPS }));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.data_remote")).toBe(
        "空なので git.remote の origin を使う: https://github.com/owner/repo.git",
      );
      fireEvent.click(tabOf("自分"));
      expect(hintOf("git.data_remote")).toBe("kanban の URL: git@github.com:acme/kanban.git");
    });

    it("保存済みの値に当たるリモートがなければ、URL は dg が結ぶことを、名前はそのリモートがないことを出す", async () => {
      mount(remoteClient(KANBAN_HTTPS));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.data_remote")).toBe(
        "URL で、同じリポジトリを指すリモートはこのクローンにない（使うときに dg が足す。足せなければデータを同期しない）",
      );
      cleanup();
      mount(remoteClient("upstream"));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.data_remote")).toBe("このクローンに upstream というリモートはない");
    });

    it("英語の表示では足した文言を英語で出す（UI-11）", async () => {
      setLanguage("en");
      try {
        mount(remoteClient("none"));
        await screen.findByText("Commit mode");
        expect(hintOf("git.remote")).toBe("URL of origin: https://github.com/owner/repo.git");
        expect(hintOf("git.data_remote")).toBe("The data is not synced (kept in this clone only)");
        const data = within(fieldOf("git.data_remote")).getByRole<HTMLInputElement>("textbox");
        fireEvent.change(data, { target: { value: "" } });
        expect(hintOf("git.data_remote")).toBe(
          "Empty, so git.remote's origin is used: https://github.com/owner/repo.git",
        );
        fireEvent.change(data, { target: { value: "upstream" } });
        expect(hintOf("git.data_remote")).toBe("Save to see the remote this value points to");
        cleanup();
        mount(remoteClient("upstream"));
        await screen.findByText("Commit mode");
        expect(hintOf("git.data_remote")).toBe("This clone has no remote named upstream");
        cleanup();
        mount(remoteClient(KANBAN_HTTPS));
        await screen.findByText("Commit mode");
        expect(hintOf("git.data_remote")).toBe(
          "A URL, and this clone has no remote that points to the same repository (dg adds one when it uses this value; if it cannot, the data is not synced)",
        );
      } finally {
        setLanguage("ja");
      }
    });
  });

  it("チームのタブは自分で上書きしている項目に「自分：値」の印を出し、押すと自分のタブのその項目に移る", async () => {
    const { client } = configClient({ "commit.mode": "manual", "notify.approvals": false });
    mount(client);
    await screen.findByText("コミットの仕方");
    // チームのタブは全項目を出し、上書きしている 2 項目にだけ印を出す
    expect(document.querySelectorAll(".config-field")).toHaveLength(FIELDS.length);
    expect([...document.querySelectorAll(".config-override")].map((e) => e.textContent)).toEqual([
      "自分：manual",
      "自分：false",
    ]);
    expect(within(fieldOf("push.mode")).queryByText(/^自分：/)).toBeNull();
    // 自分のタブには上書きしている件数を添える
    expect(tabOf("自分").textContent).toBe("自分2");

    fireEvent.click(within(fieldOf("commit.mode")).getByRole("button", { name: "自分：manual" }));
    expect(tabOf("自分").getAttribute("aria-selected")).toBe("true");
    expect(tabOf("チーム").getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("note").textContent).toContain("deguboard-local/config.yaml");
    // 移った項目の「自分の値を使う」に焦点が移る
    await waitFor(() => expect(document.activeElement).toBe(ownOf("commit.mode")));
    expect(ownOf("commit.mode").checked).toBe(true);
    expect(within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox").value).toBe(
      "manual",
    );

    // タブで戻れる
    fireEvent.click(tabOf("チーム"));
    expect(within(fieldOf("commit.mode")).getByRole<HTMLSelectElement>("combobox").value).toBe(
      "each",
    );
  });

  it("自分のタブは上書きできる項目（scope が local）だけを出し、使わない項目はチームの値を触れない欄で出す", async () => {
    const { client } = configClient({ "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    expect(
      [...document.querySelectorAll(".config-field")].map((e) => e.getAttribute("data-key")),
    ).toEqual([
      // まとまりの順（コミットと push・エージェント・通知・Git）
      "commit.mode",
      "push.mode",
      "models.light",
      "models.sample",
      "notify.approvals",
      "git.remote",
      "worktree.root",
    ]);
    expect(document.querySelectorAll(".config-field")).toHaveLength(
      FIELDS.filter((f) => f.scope === "local").length,
    );
    // チーム専用の項目は出さない
    expect(document.querySelector('[data-key="merge.delete_branch"]')).toBeNull();
    // 上書きしている項目は自分の値で触れ、チームの値を添える
    const commit = fieldOf("commit.mode");
    expect(commit.classList.contains("modified")).toBe(true);
    expect(within(commit).getByText("チーム：each")).toBeTruthy();
    expect(within(commit).getByRole<HTMLSelectElement>("combobox").disabled).toBe(false);
    // 使わない項目はチームの値を出し、欄は触れない
    const push = fieldOf("push.mode");
    expect(ownOf("push.mode").checked).toBe(false);
    expect(within(push).getByRole<HTMLSelectElement>("combobox").value).toBe("auto");
    expect(within(push).getByRole<HTMLSelectElement>("combobox").disabled).toBe(true);
    expect(within(push).getByText("チームの値を使っている")).toBeTruthy();
  });

  it("「自分の値を使う」を入れるとチームの値を config.set --local で写し、外すと config.unset --local でチームの値に戻す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    // 入れる：チームの値（auto）を自分の値として写し、欄を触れるようにする
    fireEvent.click(ownOf("push.mode"));
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "push.mode", value: "auto", local: true }]),
    );
    expect(await screen.findByText("保存した: push.mode を自分だけ auto にした")).toBeTruthy();
    await waitFor(() => expect(ownOf("push.mode").checked).toBe(true));
    const select = within(fieldOf("push.mode")).getByRole<HTMLSelectElement>("combobox");
    expect(select.disabled).toBe(false);

    // 自分の値を変える：--local で保存し、チームの値は変えない
    fireEvent.change(select, { target: { value: "manual" } });
    await waitFor(() =>
      expect(setCalls(client)).toContainEqual({ key: "push.mode", value: "manual", local: true }),
    );
    expect(await within(fieldOf("push.mode")).findByText("チーム：auto")).toBeTruthy();
    fireEvent.click(tabOf("チーム"));
    expect(within(fieldOf("push.mode")).getByRole<HTMLSelectElement>("combobox").value).toBe(
      "auto",
    );
    expect(within(fieldOf("push.mode")).getByRole("button", { name: "自分：manual" })).toBeTruthy();

    // 外す：上書きを外し、チームの値を出す
    fireEvent.click(tabOf("自分"));
    fireEvent.click(ownOf("push.mode"));
    await waitFor(() => expect(unsetCalls(client)).toEqual([{ key: "push.mode", local: true }]));
    expect(
      await screen.findByText("保存した: push.mode の自分の値を外した（チームの auto を使う）"),
    ).toBeTruthy();
    await waitFor(() => expect(ownOf("push.mode").checked).toBe(false));
    expect(within(fieldOf("push.mode")).getByRole<HTMLSelectElement>("combobox").value).toBe(
      "auto",
    );
    fireEvent.click(tabOf("チーム"));
    expect(within(fieldOf("push.mode")).queryByText(/^自分：/)).toBeNull();
  });

  it("自分のタブでも確かめる項目（CONFIRM_KEYS）は保存の前に確かめ、効く値が変わる外し方も確かめる", async () => {
    const { client } = configClient({ "git.remote": "upstream" });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    // 自分の値を変える：確かめるまで書かず、文は自分だけに効くと伝える
    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    expect(remote.value).toBe("upstream");
    fireEvent.change(remote, { target: { value: "fork" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.textContent).toContain("作業ブランチと PR の先が変わる");
    expect(confirm.textContent).toContain("自分だけに効く");
    expect(confirm.textContent).not.toContain("チーム全員");
    await settle();
    expect(setCalls(client)).toEqual([]);
    fireEvent.click(within(confirm).getByText("保存する"));
    expect(await screen.findByText("保存した: git.remote を自分だけ fork にした")).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "fork", local: true }]);

    // 外す：チームの origin に戻るとリモートが変わるので確かめ、やめると上書きを残す
    fireEvent.click(ownOf("git.remote"));
    const unset = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(unset.textContent).toContain("チームの origin に戻す");
    fireEvent.click(within(unset).getByText("やめる"));
    expect(ownOf("git.remote").checked).toBe(true);
    expect(unsetCalls(client)).toEqual([]);
    fireEvent.click(ownOf("git.remote"));
    fireEvent.click(within(fieldOf("git.remote")).getByText("保存する"));
    await waitFor(() => expect(unsetCalls(client)).toEqual([{ key: "git.remote", local: true }]));

    // 入れるのは効く値が変わらないので確かめない
    fireEvent.click(ownOf("worktree.root"));
    await waitFor(() =>
      expect(setCalls(client)).toContainEqual({
        key: "worktree.root",
        value: "../<repo>.worktrees",
        local: true,
      }),
    );
  });

  it("自分のタブで既定が空でない文字列の項目を空にすると、外すのと同じに扱い、印と件数を core の値で読み直す", async () => {
    const { client } = configClient({ "git.remote": "upstream", "models.sample": "mine" });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(tabOf("自分").textContent).toBe("自分2");
    fireEvent.click(tabOf("自分"));

    // 確かめない項目：空にすると上書きが外れ、チームの値を出す
    const sample = within(fieldOf("models.sample")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(sample, { target: { value: "" } });
    fireEvent.blur(sample);
    expect(
      await screen.findByText(
        "保存した: models.sample の自分の値を外した（チームの inherit を使う）",
      ),
    ).toBeTruthy();
    expect(unsetCalls(client)).toEqual([{ key: "models.sample", local: true }]);
    await waitFor(() => expect(ownOf("models.sample").checked).toBe(false));
    expect(sample.value).toBe("inherit");
    expect(tabOf("自分").textContent).toBe("自分1");

    // 確かめる項目：確かめの文は外すときのもの（空の値を出さない）
    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(remote, { target: { value: "" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.textContent).toContain("自分の値を外し、チームの origin に戻す");
    fireEvent.click(within(confirm).getByText("保存する"));
    await waitFor(() => expect(ownOf("git.remote").checked).toBe(false));
    expect(tabOf("自分").textContent).toBe("自分");
    fireEvent.click(tabOf("チーム"));
    expect(document.querySelectorAll(".config-override")).toHaveLength(0);
  });

  it("自分のタブで空にしても既定に戻らない項目（clears_to_default が false）を空にすると、外さずに空の値を保存する", async () => {
    const { client } = configClient({ "models.light": "sonnet" });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    const light = within(fieldOf("models.light")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(light, { target: { value: "" } });
    fireEvent.blur(light);
    // 空の値は空のまま出す（文の中の空白は 2 つ並ぶ）
    expect(await screen.findByText(/^保存した: models\.light を自分だけ\s+にした$/)).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "models.light", value: "", local: true }]);
    expect(unsetCalls(client)).toEqual([]);
    // 自分の値（空）は残る
    expect(ownOf("models.light").checked).toBe(true);
    expect(tabOf("自分").textContent).toBe("自分1");
  });

  it("set --local で空文字を渡しても、core が上書きを消したなら画面も上書きなしで出す（config.show で読み直す）", async () => {
    const { client } = configClient({ "worktree.root": "/w" });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    // 画面の判断を通らない経路（core が上書きを消す）でも、読み直した値に従う
    client.handlers["config.set"]!({ key: "worktree.root", value: "", local: true });
    fireEvent.click(ownOf("push.mode"));
    await waitFor(() => expect(ownOf("push.mode").checked).toBe(true));
    expect(ownOf("worktree.root").checked).toBe(false);
  });

  it("タブを切り替えると、確かめの待ちと入力中の値を捨てる", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const add = within(fieldOf("worktree.setup")).getByPlaceholderText("項目を足す");
    fireEvent.change(add, { target: { value: "pnpm" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(within(fieldOf("worktree.setup")).getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(tabOf("自分"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(tabOf("チーム"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // 「保存した」も前のタブのものなので消す
    fireEvent.click(within(fieldOf("metrics.read_transcripts")).getByRole("checkbox"));
    expect(await screen.findByText(/^保存した: /)).toBeTruthy();
    fireEvent.click(tabOf("自分"));
    expect(screen.queryByText(/^保存した: /)).toBeNull();
    fireEvent.click(tabOf("チーム"));
    expect(within(fieldOf("worktree.setup")).queryByText("pnpm")).toBeNull();
    expect(setCalls(client)).toEqual([{ key: "metrics.read_transcripts", value: true }]);
  });

  it("要約 1 行をいつも出し、詳しい説明の全文は畳んだ「詳しく」で開ける。要約と同じ文の項目は「詳しく」を出さない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const commit = fieldOf("commit.mode");
    expect(commit.querySelector(".config-summary")?.textContent).toBe(
      "チケットの書き込みをいつコミットするか",
    );
    const more = commit.querySelector<HTMLDetailsElement>("details.config-more")!;
    expect(more.open).toBe(false);
    expect(within(more).getByText("詳しく")).toBeTruthy();
    expect(more.querySelector(".config-detail")?.textContent).toBe(
      "each: 書き込みのたびにコミット / batch: まとめてコミット / manual: 手で決める",
    );
    fireEvent.click(within(more).getByText("詳しく"));
    expect(more.open).toBe(true);
    // 要約を書いていない項目（要約が説明と同じ）は、説明を要約の行に出し、「詳しく」を出さない
    const remote = fieldOf("git.remote");
    expect(remote.querySelector(".config-summary")?.textContent).toBe(
      "コードのリモート（作業ブランチと PR）。git.data_remote を設定しなければ、カンバンのデータもここと同期する",
    );
    expect(remote.querySelector("details")).toBeNull();
  });

  it("例は入力欄のプレースホルダに、空のときの動きは欄の下の 1 行に出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const light = fieldOf("models.light");
    expect(within(light).getByRole<HTMLInputElement>("textbox").placeholder).toBe("例 haiku");
    expect(light.querySelector(".config-empty")?.textContent).toBe("空のとき: 親のモデル");
    // リストは足す欄のプレースホルダに、例のリストを出す
    const test = fieldOf("actions.test");
    expect(within(test).getByRole<HTMLInputElement>("textbox").placeholder).toBe(
      "例 [mise, run, check]",
    );
    expect(test.querySelector(".config-empty")?.textContent).toBe("空のとき: 検査を判定しない");
    // 例のない項目は今までのプレースホルダのまま、空にできない項目は空のときの行を出さない
    expect(
      within(fieldOf("worktree.setup")).getByRole<HTMLInputElement>("textbox").placeholder,
    ).toBe("項目を足す");
    expect(fieldOf("commit.mode").querySelector(".config-empty")).toBeNull();
  });

  it("選択肢のある項目は選んでいる値の説明だけを出し、値を変えると説明も替わる", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const hints = () =>
      [...fieldOf("commit.mode").querySelectorAll(".config-option-hints li")].map(
        (e) => e.textContent,
      );
    expect(hints()).toEqual(["each 書き込みのたびにコミットする"]);
    fireEvent.change(within(fieldOf("commit.mode")).getByRole("combobox"), {
      target: { value: "manual" },
    });
    expect(hints()).toEqual(["manual dg commit のときだけコミットする"]);
    await settle();
    expect(hints()).toEqual(["manual dg commit のときだけコミットする"]);
    // 選択肢のリストは入っている値ごとに説明を出し、外した値の説明は消える。入っていない選択肢は足す欄の候補に出す
    const decisions = fieldOf("review.sample_choices");
    expect(
      [...decisions.querySelectorAll(".config-option-hints code")].map((e) => e.textContent),
    ).toEqual(["assign", "check", "plan", "audit", "accept"]);
    fireEvent.click(within(decisions).getByLabelText("accept を外す"));
    expect(within(decisions).queryByText("受け入れ条件の確認")).toBeNull();
    expect(
      [...decisions.querySelectorAll("datalist option")].map((e) => e.getAttribute("value")),
    ).toEqual(["accept"]);
  });

  it("guide.notes.* は説明を 1 つだけ出し、差し込む先ごとの行の表で出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    expect(within(section).getAllByText("ガイドの見出しの直後に差し込む文書")).toHaveLength(1);
    expect(within(section).getAllByText("空のとき: 何も差し込まない")).toHaveLength(1);
    expect(section.querySelectorAll("details.config-more")).toHaveLength(1);
    const rows = within(section).getAllByRole("row");
    expect(
      rows.map((r) => within(r).getByRole("rowheader").querySelector("label")?.textContent),
    ).toEqual(["作業", "計画"]);
    // 行の名前は入力欄の名前になり、欄はチームの値と例のプレースホルダを出す
    const work = within(section).getByRole<HTMLInputElement>("textbox", { name: "作業" });
    expect(work.value).toBe("docs/work-notes.md");
    expect(
      within(section).getByRole<HTMLInputElement>("textbox", { name: "計画" }).placeholder,
    ).toBe("例 docs/notes.md");
  });

  it("guide.notes.* の表は、core のどのガイドの topic の行にも短い名前（NOTE_LABELS）を出す（topic を足したときの漏れを防ぐ）", async () => {
    const { client } = configClient();
    // 項目は core の configFields の guide.notes.*（GUIDE_TOPICS の全 topic）に差し替える
    const notes = configFields().filter((f) => f.key.startsWith("guide.notes."));
    const show = client.handlers["config.show"]!;
    client.handlers["config.show"] = (input) => {
      const out = show(input) as ConfigShowView | Record<string, unknown>;
      return "fields" in out
        ? { ...out, fields: [...FIELDS.filter((f) => !f.key.startsWith("guide.notes.")), ...notes] }
        : out;
    };
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    const labels = within(section)
      .getAllByRole("row")
      .map((r) => within(r).getByRole("rowheader").querySelector("label")?.textContent);
    expect(labels).toHaveLength(GUIDE_TOPICS.length);
    // 名前がない topic は topic のまま出る
    expect(labels.filter((l) => (GUIDE_TOPICS as readonly unknown[]).includes(l))).toEqual([]);
  });

  it("検索は要約と詳しい説明にも当たり、詳しい説明にだけ当たった項目は「詳しく」を開いて出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const search = screen.getByLabelText("設定を検索");
    const shown = () =>
      [...document.querySelectorAll(".config-field")].map((e) => e.getAttribute("data-key"));
    const open = (el: Element) => el.querySelector<HTMLDetailsElement>("details")!.open;
    // 要約に当たる：「詳しく」は畳んだまま
    fireEvent.change(search, { target: { value: "いつコミット" } });
    expect(shown()).toEqual(["commit.mode"]);
    expect(open(fieldOf("commit.mode"))).toBe(false);
    // 詳しい説明にだけ当たる：「詳しく」を開く
    fireEvent.change(search, { target: { value: "手で決める" } });
    expect(shown()).toEqual(["commit.mode"]);
    expect(open(fieldOf("commit.mode"))).toBe(true);
    // guide.notes.* は表の上の 1 つの「詳しく」を開く
    fireEvent.change(search, { target: { value: "リポジトリの外" } });
    expect(shown()).toEqual(["guide.notes.work", "guide.notes.plan"]);
    expect(open(document.querySelector(".config-notes")!)).toBe(true);
    // 検索を消すと畳む
    fireEvent.change(search, { target: { value: "" } });
    expect(open(fieldOf("commit.mode"))).toBe(false);
  });

  it("検索欄で名前・キー・説明から項目を絞り、空のまとまりは出さない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value: "push" } });
    expect(
      [...document.querySelectorAll(".config-field")].map((e) => e.getAttribute("data-key")),
    ).toEqual(["push.mode"]);
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "コミットと push",
    ]);
    fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value: "見つからない" } });
    expect(screen.getByText("該当する設定がない")).toBeTruthy();
  });

  // 歯車はビューのタイトル行にあり、拡張ホストの toggle の event が toggleRoute を呼ぶ（host.tsx の HostBridge）。
  // 設定画面から戻る手は歯車（とタブ）だけで、画面の中に戻るリンクは置かない
  it("項目の行ごとに頼む吹き出しを出し、押すと core が決めた候補（設定の説明と変更の 1 つ）から、その項目のキーを入れた /dgconfig の依頼文を開く", async () => {
    const { client } = configClient();
    mountWithHost(client);
    await screen.findByText("コミットの仕方");
    // 説明つきの行は名前の行に、guide.notes.* の表の行は見出しのセルに、どの項目も 1 つずつ
    for (const f of FIELDS)
      expect(
        within(fieldOf(f.key)).getAllByRole("button", {
          name: `エージェントに頼む（設定の項目 ${f.key}）`,
        }),
        f.key,
      ).toHaveLength(1);
    expect(
      fieldOf("guide.notes.work").querySelector("th[data-ask-spot] > .ask-bubble"),
    ).toBeTruthy();
    // 候補は画面で組まず、項目ごとの組（= を付けたキー）を ask-menu に渡して引く
    await waitFor(() =>
      expect(
        client.calls
          .filter((c) => c.name === "ask-menu")
          .flatMap((c) => (c.input as { sets: string[] }).sets),
      ).toEqual(expect.arrayContaining(FIELDS.map((f) => `=${f.key}`))),
    );
    fireEvent.click(
      within(fieldOf("commit.mode")).getByRole("button", { name: /エージェントに頼む/ }),
    );
    await waitFor(() => expect(screen.getAllByRole("menuitem")).toHaveLength(1));
    fireEvent.click(screen.getByRole("menuitem", { name: /設定を説明・変更する/ }));
    const composer = await screen.findByRole("region", { name: "エージェントに頼む" });
    // 項目のキーを見出しの行の札に、Skill を 1 文の頭の札に出し、依頼文は core の ask が返したまま
    await waitFor(() => {
      expect([...composer.querySelectorAll(".ask-target")].map((p) => p.textContent)).toEqual([
        "commit.mode",
      ]);
      expect(composer.querySelector(".ask-skill")?.textContent).toBe("/dgconfig");
    });
    // 候補は 1 つ（おすすめ）なので、行に残りを開く「ほか N ▾」を出さない
    expect(
      within(within(composer).getByRole("group", { name: "頼むこと" }))
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["設定を説明・変更する"]);
    fireEvent.click(within(composer).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer).getByLabelText("全文", { selector: "pre" }).textContent).toBe(
        "/dgconfig commit.mode",
      ),
    );
    const asks = client.calls.filter((c) => c.name === "ask").map((c) => c.input);
    expect(asks.length).toBeGreaterThan(0);
    expect(
      asks.every(
        (i) =>
          (i as { key?: string }).key === "commit.mode" &&
          (i as { targets: string[] }).targets.length === 0,
      ),
    ).toBe(true);
    // 頼むだけでは設定を書かない
    expect(setCalls(client)).toEqual([]);
  });

  it("自分のタブの行にも頼む吹き出しを出す", async () => {
    const { client } = configClient();
    mountWithHost(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    await settle();
    expect(
      within(fieldOf("commit.mode")).getByRole("button", {
        name: "エージェントに頼む（設定の項目 commit.mode）",
      }),
    ).toBeTruthy();
  });

  it("歯車で設定画面を開き、もう一度押すと来る前の画面に戻る", async () => {
    const { client } = configClient();
    window.location.hash = "#/backlog";
    render(
      <StoreProvider client={client}>
        <App />
      </StoreProvider>,
    );
    await screen.findByRole("heading", { level: 1, name: "バックログ" });
    act(() => toggleRoute("#/config"));
    expect(window.location.hash).toBe("#/config");
    expect(await screen.findByText("コミットの仕方")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "前の画面に戻る" })).toBeNull();
    act(() => toggleRoute("#/config"));
    expect(window.location.hash).toBe("#/backlog");
  });

  it("来る前の画面がない（#/config を直接開いた）ときは、歯車でカンバンに戻る", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    act(() => toggleRoute("#/config"));
    expect(window.location.hash).toBe("#/board");
  });
});

describe("設定画面の部品", () => {
  it("core の configFields の全キーに表示名があり、どれも「その他」に落ちない（スキーマに足した項目の漏れを防ぐ）", () => {
    for (const { key } of configFields()) {
      expect(nameOf(key), key).not.toBe(key);
      expect(groupOf(key), key).not.toBe("other");
    }
  });

  it("保存の前に確かめるのは、同期と照合・worktree・実行するコマンドを変える項目だけ", () => {
    expect([...CONFIRM_KEYS.keys()].sort()).toEqual([
      "actions.light_test",
      "actions.pre_review_test",
      "actions.test",
      "git.base_branch",
      "git.data_branch",
      "git.data_remote",
      "git.remote",
      "worktree.root",
      "worktree.setup",
    ]);
  });

  it("入れ子の値を引き、既定との差を中身で比べ、値を短く書く", () => {
    expect(valueAt({ commit: { mode: "each" } }, "commit.mode")).toBe("each");
    expect(valueAt({ top: "x" }, "top")).toBe("x");
    expect(valueAt({}, "commit.mode")).toBeUndefined();
    expect(isModified([], [])).toBe(false);
    expect(isModified(["a"], [])).toBe(true);
    expect(formatValue([])).toBe("空");
    expect(formatValue(["a", "b"])).toBe("[a, b]");
    expect(formatValue(false)).toBe("false");
  });

  it("空にすると既定に戻るかは core の項目の定義（clears_to_default）で決め、型や既定値から判断しない", () => {
    const base = { type: "string", summary: "", description: "", scope: "local" } as const;
    // 既定が空でない文字列の項目：core は true を出し、空の値（空文字・undefined・null）が外すのと同じになる
    const clears: ConfigField = { ...base, key: "a", default: "x", clears_to_default: true };
    expect(clearsToDefault(clears, "")).toBe(true);
    expect(clearsToDefault(clears, undefined)).toBe(true);
    expect(clearsToDefault(clears, null)).toBe(true);
    expect(clearsToDefault(clears, "y")).toBe(false);
    // 既定が空の文字列の項目：core は false を出し、空文字は値として保存する
    const keeps: ConfigField = { ...base, key: "b", default: "", clears_to_default: false };
    expect(clearsToDefault(keeps, "")).toBe(false);
    // 画面は型や既定値を見ない。core が条件を変えても値に従う
    expect(clearsToDefault({ ...clears, clears_to_default: false }, "")).toBe(false);
    expect(clearsToDefault({ ...keeps, clears_to_default: true }, "")).toBe(true);
  });

  it("キーの最上位でまとまりを決め、ブランチ戦略の項目は git.* でもその節に集め、知らない項目は「その他」", () => {
    expect(groupOf("push.mode")).toBe("commit");
    expect(groupOf("review.mode")).toBe("agent");
    expect(groupOf("priority.high")).toBe("ticket");
    // ブランチ戦略の節：config.branching が読む値（git の 4 つと merge.base_methods）と、マージの方法・後始末
    for (const key of [
      "git.base_branch",
      "git.label_bases",
      "git.label_prefixes",
      "git.promotions",
      "merge.method",
      "merge.base_methods",
      "merge.delete_branch",
      "merge.update_base",
    ])
      expect(groupOf(key), key).toBe("branching");
    // ほかの git.* と worktree.* は Git の節に残す
    expect(groupOf("git.remote")).toBe("git");
    expect(groupOf("git.data_branch")).toBe("git");
    expect(groupOf("worktree.root")).toBe("git");
    // やめた項目（default_workflow・actor.human_only・auto.merge・flow.skip）はどのまとまりにも入らない
    expect(groupOf("auto.merge")).toBe("other");
    expect(groupOf("flow.skip")).toBe("other");
    expect(groupOf("default_workflow")).toBe("other");
    expect(groupOf("actor.human_only")).toBe("other");
    expect(groupOf("new.item")).toBe("other");
    expect(fieldMatch(FIELDS[0]!, "リモート")).toBe("shown");
    expect(fieldMatch(FIELDS[0]!, "GIT.REMOTE")).toBe("shown");
    expect(fieldMatch(FIELDS[0]!, "push")).toBeNull();
  });

  it("リモートの欄は値が指すリモートの URL を出し、データのリモートは保存済みの値なら core が決めたものを、保存する前の値は空なら git.remote の、none なら同期しないことを出す", () => {
    const remotes = [
      { name: "origin", url: "https://github.com/owner/repo.git" },
      { name: "data", url: "/srv/data.git" },
    ];
    expect(remoteHintOf("git.remote", "origin", "origin", remotes)).toEqual({
      kind: "url",
      name: "origin",
      url: "https://github.com/owner/repo.git",
      from_code: false,
    });
    expect(remoteHintOf("git.remote", "upstream", "upstream", remotes)).toEqual({
      kind: "missing",
      name: "upstream",
    });
    expect(remoteHintOf("git.data_remote", "data", "origin", remotes)).toEqual({
      kind: "url",
      name: "data",
      url: "/srv/data.git",
      from_code: false,
    });
    // 空は git.remote のリモートを使う
    expect(remoteHintOf("git.data_remote", "", "origin", remotes)).toEqual({
      kind: "url",
      name: "origin",
      url: "https://github.com/owner/repo.git",
      from_code: true,
    });
    expect(remoteHintOf("git.data_remote", "none", "origin", remotes)).toEqual({ kind: "none" });
    // 保存する前のデータのリモートの値は、このクローンのリモートの名前でなければ、保存すると出すことだけを知らせる：
    // 名前か URL かを見分けるのも、URL をリモートと比べるのも画面ではしない（同じ URL のリモートがあっても、画面は当てない）
    const unsaved = { kind: "unsaved" };
    expect(remoteHintOf("git.data_remote", "", "upstream", remotes)).toEqual(unsaved);
    expect(remoteHintOf("git.data_remote", "gone", "origin", remotes)).toEqual(unsaved);
    expect(remoteHintOf("git.data_remote", "/srv/data.git", "origin", remotes)).toEqual(unsaved);
    expect(
      remoteHintOf("git.data_remote", "git@github.com:acme/kanban.git", "origin", remotes),
    ).toEqual(unsaved);
    expect(remoteHintOf("git.data_remote", "", "", remotes)).toBeNull();
    // 保存済みの値は、core が決めたものをそのまま出す（値とリモートは見ない）。入力中の値が保存済みの値と違えば core のものを出さない
    const byUrl = { kind: "by_url" } as const;
    const bound = { kind: "url", name: "data", url: "/srv/data.git", from_code: false } as const;
    const saved = (value: unknown, hint: DataRemoteView | null | undefined) => ({ value, hint });
    expect(remoteHintOf("git.data_remote", "x/y", "origin", remotes, saved("x/y", byUrl))).toBe(
      byUrl,
    );
    expect(remoteHintOf("git.data_remote", "x/y", "origin", remotes, saved("x/y", bound))).toBe(
      bound,
    );
    expect(remoteHintOf("git.data_remote", "", "origin", [], saved("", bound))).toBe(bound);
    expect(
      remoteHintOf("git.data_remote", "x/y", "origin", remotes, saved("x/y", null)),
    ).toBeNull();
    expect(
      remoteHintOf("git.data_remote", "x/y", "origin", remotes, saved("x/y", undefined)),
    ).toBeNull();
    expect(remoteHintOf("git.data_remote", "x/z", "origin", remotes, saved("x/y", bound))).toEqual(
      unsaved,
    );
    // コードのリモートは名前だけ（core の決めたものは使わない）
    expect(
      remoteHintOf(
        "git.remote",
        "git@github.com:acme/kanban.git",
        "origin",
        remotes,
        saved("", bound),
      ),
    ).toEqual({ kind: "missing", name: "git@github.com:acme/kanban.git" });
    // リモートの欄でない・remotes を返さない古い応答・名前が空なら出さない
    expect(remoteHintOf("git.base_branch", "origin", "origin", remotes)).toBeNull();
    expect(remoteHintOf("git.remote", "origin", "origin", undefined)).toBeNull();
    expect(remoteHintOf("git.remote", "", "", remotes)).toBeNull();
  });

  it("英語の表示では、検索が英語の説明にも当たる", () => {
    setLanguage("en");
    try {
      // 表示名（Code remote）には含まれず、英語の説明にだけある語
      expect(fieldMatch(FIELDS[0]!, "WORK BRANCHES")).toBe("shown");
      expect(fieldMatch(FIELDS[0]!, "pull requests")).toBe("shown");
      expect(fieldMatch(FIELDS[0]!, "worktree")).toBeNull();
    } finally {
      setLanguage("ja");
    }
  });
});

describe("優先度の判断基準の日本語の表示と保存（UI-11）", () => {
  const defaultOf = (key: string) => configFields().find((f) => f.key === key)!.default as string;
  /** core の既定（英語） */
  const DEFAULT_HIGH = defaultOf("priority.high");
  /** 既定の値の日本語の訳（DEFAULT_VALUES）。既定のままのときだけ日本語の表示で出る */
  const JA_HIGH = DEFAULT_VALUES[DEFAULT_HIGH]!.ja!;
  /** 判断基準の 3 つの値。medium・low は既定のまま */
  const priority = (high: string) => ({
    high,
    medium: defaultOf("priority.medium"),
    low: defaultOf("priority.low"),
  });
  /** 優先度の 3 項目を config.show の fields に足す（FIELDS は全体の数を数える別のテストが使う） */
  const withPriorityFields = (client: ReturnType<typeof mockClient>) => {
    const show = client.handlers["config.show"]!;
    const priorityFields = configFields().filter((f) => f.key.startsWith("priority."));
    client.handlers["config.show"] = (input) => {
      const view = show(input) as Record<string, unknown>;
      return (input as { fields?: boolean } | undefined)?.fields
        ? { ...view, fields: [...FIELDS, ...priorityFields] }
        : view;
    };
    return client;
  };
  const highInput = () => within(fieldOf("priority.high")).getByRole<HTMLInputElement>("textbox");

  it("日本語の既定（訳と同じ文）を config.yaml に書いたリポジトリでは、どちらの表示言語でも書いたまま出し、何もしないで離れても保存しない", async () => {
    for (const [language, name] of [
      ["ja", "コミットの仕方"],
      ["en", "Commit mode"],
    ] as const) {
      setLanguage(language);
      try {
        const { client, config } = configClient();
        withPriorityFields(client);
        Object.assign(config, { priority: priority(JA_HIGH) });
        mount(client);
        await screen.findByText(name);
        expect(highInput().value, language).toBe(JA_HIGH);
        fireEvent.blur(highInput());
        expect(setCalls(client), language).toEqual([]);
      } finally {
        setLanguage("ja");
        cleanup();
      }
    }
  });

  it("既定を書き換えた値は、どちらの表示言語でも書いたまま欄に出し、何もしないで離れても保存しない", async () => {
    for (const [language, name] of [
      ["ja", "コミットの仕方"],
      ["en", "Commit mode"],
    ] as const) {
      setLanguage(language);
      try {
        const { client, config } = configClient();
        withPriorityFields(client);
        Object.assign(config, { priority: priority("独自の基準") });
        mount(client);
        await screen.findByText(name);
        expect(highInput().value, language).toBe("独自の基準");
        fireEvent.blur(highInput());
        expect(setCalls(client), language).toEqual([]);
      } finally {
        setLanguage("ja");
        cleanup();
      }
    }
  });

  it("日本語の表示で既定のままなら日本語の訳を出し、何もしないで離れても保存しない。訳を打って離れても既定のままなら保存しない", async () => {
    const { client, config } = configClient();
    withPriorityFields(client);
    Object.assign(config, { priority: priority(DEFAULT_HIGH) });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(highInput().value).toBe(JA_HIGH);
    fireEvent.blur(highInput());
    fireEvent.change(highInput(), { target: { value: JA_HIGH } });
    fireEvent.blur(highInput());
    expect(setCalls(client)).toEqual([]);
    // 書き換えた文は、そのまま保存する
    fireEvent.change(highInput(), { target: { value: "独自の基準" } });
    fireEvent.blur(highInput());
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "priority.high", value: "独自の基準" }]),
    );
  });

  it("英語の表示で既定のままなら既定の英語の文のまま出す", async () => {
    setLanguage("en");
    try {
      const { client, config } = configClient();
      withPriorityFields(client);
      Object.assign(config, { priority: priority(DEFAULT_HIGH) });
      mount(client);
      await screen.findByText("Commit mode");
      expect(highInput().value).toBe(DEFAULT_HIGH);
      fireEvent.blur(highInput());
      expect(setCalls(client)).toEqual([]);
    } finally {
      setLanguage("ja");
    }
  });

  it("日本語の表示で訳の文を打って離れたら、既定の値（英語）で保存する", async () => {
    const { client, config } = configClient();
    withPriorityFields(client);
    Object.assign(config, { priority: priority("独自の基準") });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.change(highInput(), { target: { value: JA_HIGH } });
    fireEvent.blur(highInput());
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "priority.high", value: DEFAULT_HIGH }]),
    );
  });

  it("日本語の表示で既定に戻したときの「保存した」の文も日本語の訳で出す（英語の既定を出さない）", async () => {
    const { client, config } = configClient();
    withPriorityFields(client);
    Object.assign(config, { priority: priority("独自の基準") });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(within(fieldOf("priority.high")).getByRole("button", { name: "既定に戻す" }));
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "priority.high", value: DEFAULT_HIGH }]),
    );
    const saved = await waitFor(() => {
      const el = document.querySelector(".config-saved");
      expect(el?.textContent).toContain(JA_HIGH);
      return el!;
    });
    expect(saved.textContent).not.toContain(DEFAULT_HIGH);
  });
});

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
  const metricOf = (key: string) => document.querySelector<HTMLElement>(`[data-metric="${key}"]`)!;
  /** 指標の「詳しく」 */
  const moreOf = (key: string) => metricOf(key).querySelector<HTMLDetailsElement>(".config-more")!;
  const summaryOf = (el: Element) => el.querySelector(":scope > summary")!;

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
    // 観点は <details> で畳まない（畳むのは指標の「詳しく」だけ）
    expect(s.querySelectorAll("details:not(.config-more)")).toHaveLength(0);
    // ボタンは観点ごとの頼む吹き出しだけ
    expect(s.querySelectorAll("input, select, textarea, button:not(.ask-bubble)")).toHaveLength(0);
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

  it("指標は ID と数え方の最初の文の子の行で出し、全文・出どころ・測れないものは「詳しく」に畳む", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    expect(
      [...perspectiveOf("review").querySelectorAll("[data-metric] > .config-field-head")].map(
        (e) => e.textContent,
      ),
    ).toEqual([
      "first-pass-rate最初の見直しで通ったチケットの割合。",
      "fix-rounds手直しの回数の平均",
    ]);
    const more = moreOf("review.first-pass-rate");
    expect(more.open).toBe(false);
    expect(summaryOf(more).textContent).toBe("詳しく");
    fireEvent.click(summaryOf(more));
    expect(more.open).toBe(true);
    const dl = within(more.querySelector("dl")!);
    expect(dl.getByText("最初の見直しで通ったチケットの割合。手直しの Run を数える")).toBeTruthy();
    expect(dl.getByText("dg metrics show --iteration <S>")).toBeTruthy();
    expect(dl.getByText("見逃した不具合")).toBeTruthy();
    // 測れないものがない指標はその見出しを出さない
    expect(within(metricOf("review.fix-rounds")).queryByText("この指標で測れないもの")).toBeNull();
  });

  it("評価の基準のある指標は「詳しく」に良い向きと A・B の境目を出し、基準のない指標は見出しごと出さない", async () => {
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

  it("自分のタブには出さない", async () => {
    mount(retroClient());
    await screen.findByText("コミットの仕方");
    fireEvent.click(tabOf("自分"));
    expect(screen.queryByRole("region", { name: "振り返り" })).toBeNull();
  });

  it("検索は観点の名前・問いと指標の ID・数え方・出どころ・測れないもの・評価の基準に当たり、当たった指標の「詳しく」を開いて出す", async () => {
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
    // 観点の問いに当たる：指標をすべて出し、指標の「詳しく」は閉じたまま
    fireEvent.change(search, { target: { value: "マージの前" } });
    expect(shown()).toEqual({
      perspectives: ["review"],
      metrics: ["review.first-pass-rate", "review.fix-rounds"],
    });
    expect(moreOf("review.first-pass-rate").open).toBe(false);
    // 観点の名前（指標のない観点）
    fireEvent.change(search, { target: { value: "コスト" } });
    expect(shown()).toEqual({ perspectives: ["cost"], metrics: [] });
    // 指標の出どころ・ID・数え方の 2 文目・測れないもの・評価の基準（画面に出す文。基準のない指標には当たらない）に当たる：
    // 当たった指標だけを、「詳しく」を開いて出す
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
      expect(moreOf(key).open).toBe(true);
    }
    // どれにも当たらなければ節を出さない
    fireEvent.change(search, { target: { value: "見つからない" } });
    expect(screen.queryByRole("region", { name: "振り返り" })).toBeNull();
    expect(screen.getByText("該当する設定がない")).toBeTruthy();
    // 設定の項目に当たらず振り返りだけに当たるときは「該当する設定がない」を出さない
    fireEvent.change(search, { target: { value: "見逃した" } });
    expect(screen.queryByText("該当する設定がない")).toBeNull();
    // 検索を消すと畳む
    fireEvent.change(search, { target: { value: "" } });
    expect(moreOf("review.first-pass-rate").open).toBe(false);
  });

  it("要約は数え方の最初の文（「。」か英語の「. 」の先に来る方まで）、文の終わりがなければ全文", () => {
    expect(metricSummary("一文目。二文目。")).toBe("一文目。");
    expect(metricSummary("句点のない文")).toBe("句点のない文");
    expect(metricSummary("Share of tickets. Count the runs. More.")).toBe("Share of tickets.");
    expect(metricSummary("One sentence only.")).toBe("One sentence only.");
    // 文の中の「.」（版や小数）は文の終わりとみなさない
    expect(metricSummary("Runs of v1.2 per ticket")).toBe("Runs of v1.2 per ticket");
    expect(metricSummary("英語の文 like this. と混ざる。")).toBe("英語の文 like this.");
  });

  it("英語の表示では節の文字列を英語の訳で出す（観点の名前と問いは書いたまま）", async () => {
    setLanguage("en");
    try {
      mount(retroClient());
      await screen.findByText("Commit mode");
      const s = screen.getByRole("region", { name: "Retro" });
      expect(within(s).getByText("Metrics: 2")).toBeTruthy();
      expect(within(s).getByText("No metrics")).toBeTruthy();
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

    it("shownRetroPerspectives は既定を渡さなければ（古い応答）、どの観点も書いたまま返す", () => {
      const written = perspectives();
      expect(shownRetroPerspectives(written, {})).toEqual(written);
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

    it("retroChanges は既定を渡さなければ（古い応答）どの観点にも印を付けない", () => {
      expect(retroChanges(perspectives(), {})).toEqual({});
      expect(Object.keys(retroChanges(perspectives(), DEFAULTS))).toEqual(["spec", "cost", "flow"]);
    });
  });
});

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
   * （core の labelAxesState で決めて）、候補を label_axis_candidates で返す。state を渡すと、軸と食い違う状態を返す
   */
  const labelsClient = (axes?: LabelAxis[], state = labelAxesState(axes)) => {
    const { client, config } = configClient();
    Object.assign(config, { labels: axes === undefined ? {} : { axes: structuredClone(axes) } });
    const show = client.handlers["config.show"]!;
    client.handlers["config.show"] = (input) => {
      const out = show(input) as object;
      return (input as { fields?: boolean }).fields
        ? { ...out, label_axes_state: state, label_axis_candidates: LABEL_AXIS_CANDIDATES }
        : out;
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
    // 軸はチームだけが持つので、自分のタブには出さない
    fireEvent.click(tabOf("自分"));
    expect(section()).toBeNull();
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

  it("軸の状態と候補を返さない応答（軸を知らない版）では節を出さない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(section()).toBeNull();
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

describe("設定画面のブランチ戦略の節（config.branching を読むだけで描く。t1370）", () => {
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
  };
  /**
   * configClient に config.branching を足す。既定では core と同じく、チームの git.base_branch だけの config を
   * github-flow と読み、その base の作業ブランチを squash で戻すグラフを返す（保存した値で変わることを確かめるため）
   */
  const branchingClient = (view?: BranchingView | (() => BranchingView)) => {
    const out = configClient();
    const { client, config } = out;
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
      } satisfies BranchingView;
    };
    return out;
  };
  const section = () => screen.queryByRole("region", { name: "ブランチ戦略" });
  const modeText = () => section()!.querySelector(".config-branching-mode")!.textContent;
  const drawnLanes = () =>
    [...section()!.querySelectorAll("svg [data-lane]")].map(
      (e) => `${e.getAttribute("data-kind")}:${e.getAttribute("data-lane")}`,
    );
  const mergeItems = () =>
    [...section()!.querySelectorAll(".config-branching-merges li")].map((e) => e.textContent);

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
    // FIELDS のうちブランチ戦略の項目（git.base_branch・merge.delete_branch）はこの節にあり、Git とエージェントの節にはない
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
    // モードとグラフは読むだけ：先頭には入力欄もボタンも置かない
    expect(overview.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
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

  it("自分のタブではモードとグラフを出さない（作る値はどれもチームだけが持つ）", async () => {
    const { client } = branchingClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() => expect(section()!.querySelector(".config-branching-graph")).toBeTruthy());
    fireEvent.click(tabOf("自分"));
    expect(document.querySelector(".config-branching")).toBeNull();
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
