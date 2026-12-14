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
import { BRANCHING_KEYS, mockClient } from "../test-helpers.js";
import { CONFIG_SECTIONS_KEY, createUiState, memoryBackend } from "../ui-state.js";
import type {
  ConfigField,
  ConfigShowView,
  DataRemoteView,
  LabelAxis,
  RetroPerspective,
} from "../types.js";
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
  DEFAULT_OPEN_GROUP,
  RETRO_ITEM_PREFIX,
  sectionOpen,
  clearsToDefault,
  formatValue,
  groupOf,
  isModified,
  fieldMatch,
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
 * 上書き中に空にしたときの動きを試すため（core の local の項目にはこの組み合わせがない）。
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

/** 一覧に行で出る項目。値のない guide.notes.*（configClient の guide.notes.plan）は行に出さず「差し込み先を足す」の候補にする */
const ROW_FIELDS = FIELDS.filter((f) => f.key !== "guide.notes.plan");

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
    // core と同じく、空にすると既定に戻る項目に空文字を渡すと値を消し、返す値では既定で補われる
    const field = FIELDS.find((f) => f.key === key);
    if (field?.clears_to_default === true && value === "") value = field.default;
    // guide.notes.<topic> のような 3 段のキーもたどって書く
    const path = key.split(".");
    const leaf = path.pop()!;
    let at = config as Record<string, unknown>;
    for (const p of path) at = at[p] as Record<string, unknown>;
    at[leaf] = value;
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

/** guide.notes.* の表の行の名前 */
const noteRows = (section: HTMLElement) =>
  within(section)
    .queryAllByRole("row")
    .map((r) => within(r).getByRole("rowheader").querySelector("label")?.textContent);
/** 「差し込み先を足す」の候補の名前（先頭の「選ぶ」を除く。出していなければ空） */
const noteCandidates = (section: HTMLElement) => {
  const select = within(section).queryByLabelText<HTMLSelectElement>("差し込み先を足す");
  return select ? [...select.options].filter((o) => o.value !== "").map((o) => o.textContent) : [];
};
/** 「差し込み先を足す」で key を選び、「足す」で確定する（選んだだけでは足さない。t1402） */
const addNote = (section: HTMLElement, key: string) => {
  fireEvent.change(within(section).getByLabelText("差し込み先を足す"), { target: { value: key } });
  fireEvent.click(within(section).getByRole("button", { name: "足す" }));
};
const fieldOf = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
const setCalls = (client: ReturnType<typeof mockClient>) =>
  client.calls.filter((c) => c.name === "config.set").map((c) => c.input);
const unsetCalls = (client: ReturnType<typeof mockClient>) =>
  client.calls.filter((c) => c.name === "config.unset").map((c) => c.input);
const tabOf = (name: "設定" | "Workflow") => screen.getByRole("tab", { name });
/** models の表の欄の下に出すもの（確かめ・開いた欄・保存のメッセージ）。段階の行の下の表の幅の行にあり、なければ null */
const belowOf = (key: string) => document.querySelector<HTMLElement>(`[data-below="${key}"]`);
/** 上書き中の行の 2 段目の先頭（「自分」の印・チームの値・「外す」）。上書きしていない行にはない */
const ownOf = (key: string) => fieldOf(key).querySelector<HTMLElement>(".config-own");
/** 上書き中の行の「外す」 */
const unsetOf = (key: string) =>
  within(fieldOf(key)).getByRole<HTMLButtonElement>("button", { name: /の自分の値を外す$/ });
/** 行の 1 段目の選択欄（行の下に開いた欄の選択欄は含めない） */
const selectOf = (key: string) =>
  within(
    fieldOf(key).querySelector<HTMLElement>(".config-field-line")!,
  ).getByRole<HTMLSelectElement>("combobox");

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
    expect(document.querySelectorAll(".config-field")).toHaveLength(ROW_FIELDS.length);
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

  it("タブは「設定」と Workflow の 2 つで、「チーム」と「自分」のタブはない。設定の項目は 1 つの一覧に出る", async () => {
    const { client } = configClient({ "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["設定", "Workflow"]);
    expect(tabOf("設定").getAttribute("aria-selected")).toBe("true");
    // 個人で上書きできない項目（scope が team）も、上書きしている項目も、同じ一覧に 1 行ずつ出る
    expect(document.querySelectorAll(".config-field")).toHaveLength(ROW_FIELDS.length);
    const note = screen.getByRole("note").textContent;
    expect(note).toContain("config.yaml");
    expect(note).toContain("deguboard-local/config.yaml");
  });

  it("上書きしていない項目の欄はチームの値を出し、直すとチームの config.yaml に書く（config.set。--local なし）", async () => {
    // 個人は push.mode だけを上書きしている。commit.mode は上書きしていない
    const { client, config, local } = configClient({ "push.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    const select = selectOf("commit.mode");
    expect(select.value).toBe("each");
    expect(ownOf("commit.mode")).toBeNull();
    // チームの値（each）を選び直しても変わっていないので保存しない
    fireEvent.change(select, { target: { value: "each" } });
    expect(setCalls(client)).toEqual([]);
    fireEvent.change(select, { target: { value: "manual" } });
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "commit.mode", value: "manual" }]),
    );
    expect(
      await screen.findByText("チームに保存した（全員に届く）: commit.mode を manual にした"),
    ).toBeTruthy();
    await waitFor(() => expect(selectOf("commit.mode").value).toBe("manual"));
    expect(config.commit.mode).toBe("manual");
    expect(local["commit.mode"]).toBeUndefined();
    // 書いていない項目は既定を出す（チームの値は core が既定で補う）
    expect(selectOf("push.mode").value).toBe("manual");
    expect(
      within(fieldOf("merge.delete_branch")).getByRole<HTMLInputElement>("checkbox").checked,
    ).toBe(false);
  });

  it("既定から変えた項目に印と、名前の横の小さな「既定に戻す」を出し、押すと既定値を config.set で保存する", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const commit = fieldOf("commit.mode");
    expect(commit.classList.contains("modified")).toBe(true);
    expect(within(commit).getByText("変更あり")).toBeTruthy();
    expect(within(fieldOf("push.mode")).queryByText("変更あり")).toBeNull();
    expect(within(fieldOf("push.mode")).queryByRole("button", { name: "既定に戻す" })).toBeNull();
    // 名前と同じ見出しの中の小さなボタン（欄の後ろには置かない）。ツールチップに戻す先の既定の値を出す
    const reset = within(commit).getByRole("button", { name: "既定に戻す" });
    expect(reset.closest(".config-field-head")).toBe(commit.querySelector(".config-field-head"));
    expect(reset.title).toBe("既定の batch に戻す");
    expect(commit.querySelector(".config-control")!.contains(reset)).toBe(false);
    fireEvent.click(reset);
    await waitFor(() => expect(setCalls(client)).toEqual([{ key: "commit.mode", value: "batch" }]));
    expect(
      await screen.findByText("チームに保存した（全員に届く）: commit.mode を batch にした"),
    ).toBeTruthy();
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
      await screen.findByText(
        "チームに保存した（全員に届く）: metrics.read_transcripts を true にした",
      ),
    ).toBeTruthy();
    fireEvent.change(within(fieldOf("commit.mode")).getByRole("combobox"), {
      target: { value: "manual" },
    });
    expect(
      await screen.findByText("チームに保存した（全員に届く）: commit.mode を manual にした"),
    ).toBeTruthy();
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
    expect(
      await screen.findByText("チームに保存した（全員に届く）: worktree.setup を [pnpm] にした"),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "worktree.setup", value: ["pnpm"] }]);
  });

  it("拒否されたら理由を項目の下にだけ出し、値を保存されている値に戻す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const input = within(fieldOf("models.light")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "bad" } });
    fireEvent.blur(input);
    // models の表の欄は、理由を段階の行の下に出す
    await waitFor(() => expect(belowOf("models.light")).toBeTruthy());
    expect(within(belowOf("models.light")!).getByRole("alert").textContent).toContain(
      "models.light の値が正しくない（選択肢にない）",
    );
    expect(input.value).toBe("");
    // 上の通知の帯には出さない（項目の下の 1 か所だけ）
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("自分の設定への保存が通って読み直しだけが失敗したら、保存できたことと読み直せないことを分けて出す", async () => {
    const { client, local } = configClient({ "push.mode": "auto", "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    const show = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "IO_ERROR", message: "読めない" });
    };
    fireEvent.change(selectOf("push.mode"), { target: { value: "manual" } });
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: push.mode を manual にした",
      ),
    ).toBeTruthy();
    const alert = await within(fieldOf("push.mode")).findByRole("alert");
    expect(alert.textContent).toBe("保存したが、読み直せない: 読めない");
    expect(alert.textContent).not.toContain("保存できない");
    expect(local["push.mode"]).toBe("manual");
    // 欄は保存前の値に戻さず、保存した値（上書きしたまま）で出す
    expect(selectOf("push.mode").value).toBe("manual");
    expect(ownOf("push.mode")?.textContent).toContain("チーム：auto");

    // 外すほうも、読み直せなくても上書きなしで出す
    fireEvent.click(unsetOf("push.mode"));
    fireEvent.click(
      within(within(fieldOf("push.mode")).getByRole("alertdialog")).getByRole("button", {
        name: "外す",
      }),
    );
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: push.mode の自分の値を外した（チームの auto を使う）",
      ),
    ).toBeTruthy();
    expect(local["push.mode"]).toBeUndefined();
    expect(ownOf("push.mode")).toBeNull();
    expect(selectOf("push.mode").value).toBe("auto");

    // 後で読み直せたら「読み直せない」を消す
    client.handlers["config.show"] = show;
    fireEvent.change(selectOf("commit.mode"), { target: { value: "batch" } });
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: commit.mode を batch にした",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(within(fieldOf("push.mode")).queryByRole("alert")).toBeNull());
  });

  it("自分の設定への保存そのものが失敗したら、保存できない旨を出し、読み直さない", async () => {
    const { client } = configClient({ "push.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    client.handlers["config.set"] = () => {
      throw new ClientError({ code: "VALIDATION_FAILED", message: "push.mode の値が正しくない" });
    };
    const before = client.calls.filter((c) => c.name === "config.show").length;
    fireEvent.change(selectOf("push.mode"), { target: { value: "auto" } });
    expect((await within(fieldOf("push.mode")).findByRole("alert")).textContent).toBe(
      "保存できない: push.mode の値が正しくない",
    );
    expect(screen.queryByText(/^保存した:/)).toBeNull();
    expect(client.calls.filter((c) => c.name === "config.show")).toHaveLength(before);
    // 欄は保存されている自分の値に戻す
    await waitFor(() => expect(selectOf("push.mode").value).toBe("manual"));
  });

  it("2 つの保存の読み直しが逆の順に返っても、後に始めた保存の結果を画面に残す", async () => {
    const { client } = configClient({ "push.mode": "manual", "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    // 保存の後の読み直しを止め、返す順を決める
    const show = client.handlers["config.show"]!;
    const held: (() => void)[] = [];
    client.handlers["config.show"] = (input) => {
      const data = show(input);
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    fireEvent.change(selectOf("push.mode"), { target: { value: "auto" } });
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.change(selectOf("commit.mode"), { target: { value: "batch" } });
    await waitFor(() => expect(held).toHaveLength(2));
    // 後に始めた保存（commit.mode）の読み直しが先に返り、先に始めた保存（push.mode）の古い応答が後で返る
    held[1]!();
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: commit.mode を batch にした",
      ),
    ).toBeTruthy();
    held[0]!();
    client.handlers["config.show"] = show;
    await settle();
    // 古い応答（commit.mode が manual のまま）で置き換えない
    expect(selectOf("push.mode").value).toBe("auto");
    expect(selectOf("commit.mode").value).toBe("batch");
    expect(
      screen.getByText("自分の設定に保存した（この clone だけ）: commit.mode を batch にした"),
    ).toBeTruthy();
    expect(
      screen.queryByText("自分の設定に保存した（この clone だけ）: push.mode を auto にした"),
    ).toBeNull();
  });

  it("チームの値を保存した後に、保存の前に始まった読み込みの古い応答が返っても、画面は保存した値のまま", async () => {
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
    expect(
      screen.getByText("チームに保存した（全員に届く）: metrics.read_transcripts を false にした"),
    ).toBeTruthy();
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
      await screen.findByText(
        "チームに保存した（全員に届く）: metrics.read_transcripts を true にした",
      ),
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
    expect(
      await screen.findByText("チームに保存した（全員に届く）: git.remote を upstream にした"),
    ).toBeTruthy();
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
      await screen.findByText(
        "チームに保存した（全員に届く）: worktree.root を /tmp/worktrees にした",
      ),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([
      { key: "git.remote", value: "upstream" },
      { key: "worktree.root", value: "/tmp/worktrees" },
    ]);
    expect(within(fieldOf("worktree.root")).queryByRole("alertdialog")).toBeNull();
  });

  it("上書きしていない、既定が空でない文字列の項目を空にすると、確かめの文は既定の値に戻すことを示し、空でない値に変えるときの文は今のまま", async () => {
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
      "チームの設定に書き、全員に効く。git.remote を upstream にする。作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）。保存する？",
    );
    fireEvent.click(within(fieldOf("git.remote")).getByText("やめる"));

    // 空にする：空の値（「`` にする」）でなく、戻る既定の値を出す
    fireEvent.change(remote, { target: { value: "" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.querySelector("p")?.textContent).toBe(
      "チームの設定に書き、全員に効く。git.remote を空にし、既定の origin に戻す。作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）。保存する？",
    );
    fireEvent.click(within(confirm).getByText("保存する"));
    expect(
      await screen.findByText("チームに保存した（全員に届く）: git.remote を origin にした"),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "" }]);
  });

  it("英語の表示でも、上書きしていない既定に戻る項目を空にしたときの確かめの文が崩れない", async () => {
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
        "Writes to the team's settings and applies to everyone. Clear worktree.root and go back to the default ../<repo>.worktrees. This changes where work happens. Save?",
      );
      fireEvent.click(within(fieldOf("worktree.root")).getByText("Cancel"));
      fireEvent.change(remote, { target: { value: "../wt" } });
      fireEvent.blur(remote);
      expect(
        within(fieldOf("worktree.root")).getByRole("alertdialog").querySelector("p")?.textContent,
      ).toBe(
        "Writes to the team's settings and applies to everyone. Set worktree.root to ../wt. This changes where work happens. Save?",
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

    it("上書きしているリモートの欄は、個人を重ねた値（効いている値）に当たったリモートを出す", async () => {
      // チームのデータのリモートは空（git.remote の origin を使う）。個人が URL で上書きしている
      mount(remoteClient("", [KANBAN, ORIGIN], { "git.data_remote": KANBAN_HTTPS }));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.data_remote")).toBe("kanban の URL: git@github.com:acme/kanban.git");
      cleanup();
      // git.remote だけを上書きしていれば、空のデータのリモートは自分の git.remote のリモートを使う
      mount(remoteClient("", [KANBAN, ORIGIN], { "git.remote": "kanban" }));
      await screen.findByText("コミットの仕方");
      expect(hintOf("git.remote")).toBe("kanban の URL: git@github.com:acme/kanban.git");
      expect(hintOf("git.data_remote")).toBe(
        "空なので git.remote の kanban を使う: git@github.com:acme/kanban.git",
      );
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

  it("上書きしている項目の行は、欄に自分の値を、2 段目に「自分」の印・チームの値・「外す」を出し、左の線の色をチームで変えた項目と分ける", async () => {
    const { client } = configClient({ "commit.mode": "manual", "notify.approvals": false });
    mount(client);
    await screen.findByText("コミットの仕方");
    // 上書きしている 2 項目にだけ出す
    expect(
      [...document.querySelectorAll(".config-field.own")].map((e) => e.getAttribute("data-key")),
    ).toEqual(["commit.mode", "notify.approvals"]);
    const commit = fieldOf("commit.mode");
    // 欄は自分の値で、触れる
    expect(selectOf("commit.mode").value).toBe("manual");
    expect(selectOf("commit.mode").disabled).toBe(false);
    // 2 段目（要約の段）の先頭に「自分」の印とチームの値と「外す」を出し、その後ろに要約を出す
    const second = commit.querySelector(".config-field-second")!;
    expect([...second.children].map((e) => e.className)).toEqual([
      "config-own",
      "config-more config-field-more",
    ]);
    expect(ownOf("commit.mode")!.querySelector(".config-own-mark")!.textContent).toBe("自分");
    expect(within(ownOf("commit.mode")!).getByText("チーム：each")).toBeTruthy();
    expect(unsetOf("commit.mode").textContent).toBe("外す");
    expect(
      within(fieldOf("notify.approvals")).getByRole<HTMLInputElement>("checkbox").checked,
    ).toBe(false);
    expect(within(ownOf("notify.approvals")!).getByText("チーム：true")).toBeTruthy();
    // 左の線：上書き中は own、チームが既定から変えた項目は modified（色が違う）。チームの commit.mode は既定と違うが、
    // 欄は自分の値なので「変更あり」と「既定に戻す」は出さない
    expect(commit.classList.contains("own")).toBe(true);
    expect(commit.classList.contains("modified")).toBe(false);
    expect(within(commit).queryByText("変更あり")).toBeNull();
    expect(within(commit).queryByRole("button", { name: "既定に戻す" })).toBeNull();
    const test = fieldOf("actions.test");
    expect(test.classList.contains("modified")).toBe(true);
    expect(test.classList.contains("own")).toBe(false);
    // 上書きしていない項目には出さない（上書きできる項目の 2 段目は「自分だけ変える」だけ）
    expect(ownOf("push.mode")).toBeNull();
    expect(fieldOf("push.mode").classList.contains("own")).toBe(false);
    // 個人で上書きできない項目（scope が team）は 2 段目が要約だけ
    expect(fieldOf("metrics.read_transcripts").querySelector(".config-field-second")).toBeNull();
  });

  it("「自分だけ変える」は上書きできて上書きしていない行にだけ出し、上書き中の行には「チームの値を変える」を出す", async () => {
    const { client } = configClient({ "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    const startKeys = [...document.querySelectorAll(".config-own-start")].map((e) =>
      e.closest("[data-key]")!.getAttribute("data-key"),
    );
    // scope が local で上書きしていない項目だけ（上書き中の commit.mode と scope が team の項目には出さない）
    expect(startKeys.sort()).toEqual(
      FIELDS.filter((f) => f.scope === "local" && f.key !== "commit.mode")
        .map((f) => f.key)
        .sort(),
    );
    expect(
      within(fieldOf("commit.mode")).queryByRole("button", { name: "自分だけ変える" }),
    ).toBeNull();
    expect(
      within(fieldOf("actions.test")).queryByRole("button", { name: "自分だけ変える" }),
    ).toBeNull();
    // 2 段目の先頭に置き、その後ろに要約を出す
    expect(
      [...fieldOf("push.mode").querySelector(".config-field-second")!.children].map(
        (e) => e.className,
      ),
    ).toEqual(["config-own-action config-own-start", "config-more config-field-more"]);
    // 「チームの値を変える」は上書き中の行にだけ
    expect(
      within(ownOf("commit.mode")!).getByRole("button", { name: "チームの値を変える" }),
    ).toBeTruthy();
    expect(document.querySelectorAll(".config-team-edit")).toHaveLength(1);
  });

  it("「自分だけ変える」はチームの値を入れた欄を書き先の 1 行と一緒に開き、値を変えて確定するまで自分の設定に書かない", async () => {
    const { client, config, local } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(within(fieldOf("push.mode")).getByRole("button", { name: "自分だけ変える" }));
    const opened = within(fieldOf("push.mode")).getByRole("group", { name: "自分だけ変える" });
    // 書き先（この clone だけ）の 1 行
    expect(opened.querySelector(".config-opened-target")!.textContent).toBe(
      "書き先：自分の設定（deguboard-local/config.yaml）。この clone だけに効く。値を変えると書く",
    );
    // 欄はチームの値から始まり、行の欄は開いている間触れない
    const own = within(opened).getByRole<HTMLSelectElement>("combobox", {
      name: "push の仕方 の自分の値",
    });
    expect(own.value).toBe("auto");
    expect(selectOf("push.mode").disabled).toBe(true);
    // 開いただけ・チームの値を選び直しただけでは書かない（同じ値の上書きを作らない）
    await settle();
    fireEvent.change(own, { target: { value: "auto" } });
    await settle();
    expect(setCalls(client)).toEqual([]);
    expect(ownOf("push.mode")).toBeNull();
    // 値を変えたら自分の設定に書き、行は上書き中になって欄を閉じる
    fireEvent.change(own, { target: { value: "manual" } });
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "push.mode", value: "manual", local: true }]),
    );
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: push.mode を manual にした",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(ownOf("push.mode")).toBeTruthy());
    expect(fieldOf("push.mode").querySelector(".config-opened")).toBeNull();
    expect(selectOf("push.mode").value).toBe("manual");
    expect(local["push.mode"]).toBe("manual");
    expect(config.push.mode).toBe("auto");
  });

  it("「自分だけ変える」で開いた欄は「閉じる」で書かずに閉じ、テキストの欄は打った値を Enter で確定したときだけ書く", async () => {
    const { client, local } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const start = () =>
      within(fieldOf("models.light")).getByRole("button", { name: "自分だけ変える" });
    fireEvent.click(start());
    expect(start().getAttribute("aria-expanded")).toBe("true");
    // models の表の欄は、開いた欄を段階の行の下（表の幅の行）に出す
    fireEvent.click(within(belowOf("models.light")!).getByRole("button", { name: "閉じる" }));
    expect(belowOf("models.light")).toBeNull();
    expect(start().getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(start());
    const text = within(
      within(belowOf("models.light")!).getByRole("group", { name: "自分だけ変える" }),
    ).getByRole<HTMLInputElement>("textbox");
    // 打っている間は書かない
    fireEvent.change(text, { target: { value: "haiku" } });
    await settle();
    expect(setCalls(client)).toEqual([]);
    fireEvent.keyDown(text, { key: "Enter" });
    fireEvent.blur(text);
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "models.light", value: "haiku", local: true }]),
    );
    expect(local["models.light"]).toBe("haiku");
  });

  it("確かめる項目の「自分だけ変える」は書く前に確かめ、やめると欄を開いたままチームの値に戻す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(within(fieldOf("git.remote")).getByRole("button", { name: "自分だけ変える" }));
    const opened = within(fieldOf("git.remote")).getByRole("group", { name: "自分だけ変える" });
    const text = within(opened).getByRole<HTMLInputElement>("textbox");
    expect(text.value).toBe("origin");
    fireEvent.change(text, { target: { value: "fork" } });
    fireEvent.blur(text);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.querySelector("p")?.textContent).toMatch(
      /^自分の設定に書き、この clone だけに効く。git\.remote を fork にする。/,
    );
    // 確かめの間は欄を閉じられない（確かめの枠だけが残らないように）
    expect(
      within(fieldOf("git.remote")).getByRole<HTMLButtonElement>("button", { name: "閉じる" })
        .disabled,
    ).toBe(true);
    fireEvent.click(within(confirm).getByText("やめる"));
    await settle();
    expect(setCalls(client)).toEqual([]);
    expect(within(opened).getByRole<HTMLInputElement>("textbox").value).toBe("origin");
    expect(ownOf("git.remote")).toBeNull();
  });

  it("「自分だけ変える」で空にすると既定に戻る項目を空にして確定すると、書かずに欄をチームの値に戻し、理由を欄の下に出す。閉じると消す（t1389）", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(
      within(fieldOf("models.sample")).getByRole("button", { name: "自分だけ変える" }),
    );
    const opened = within(fieldOf("models.sample")).getByRole("group", { name: "自分だけ変える" });
    const text = within(opened).getByRole<HTMLInputElement>("textbox");
    expect(text.value).toBe("inherit");
    fireEvent.change(text, { target: { value: "" } });
    fireEvent.blur(text);
    await settle();
    expect(setCalls(client)).toEqual([]);
    expect(text.value).toBe("inherit");
    const notice = within(fieldOf("models.sample")).getByRole("status");
    expect(notice.textContent).toBe(
      "空にするとチームの値に戻る項目なので、空の自分の値は書かない。欄をチームの値に戻した",
    );
    // 理由は開いた欄の下に出す
    expect(opened.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(opened).getByRole("button", { name: "閉じる" }));
    expect(within(fieldOf("models.sample")).queryByRole("status")).toBeNull();
  });

  it("上書きしている行の「チームの値を変える」はチームの値を入れた欄を開いてチームに書き、自分の値は効いたまま残る", async () => {
    const { client, config, local } = configClient({ "push.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.click(
      within(ownOf("push.mode")!).getByRole("button", { name: "チームの値を変える" }),
    );
    const opened = within(fieldOf("push.mode")).getByRole("group", { name: "チームの値を変える" });
    expect(opened.querySelector(".config-opened-target")!.textContent).toBe(
      "書き先：チームの設定（config.yaml）。全員に効く。自分の値は効いたまま残る",
    );
    const team = within(opened).getByRole<HTMLSelectElement>("combobox", {
      name: "push の仕方 のチームの値",
    });
    expect(team.value).toBe("auto");
    // 開いている間は行の欄と「外す」を触れない
    expect(selectOf("push.mode").disabled).toBe(true);
    expect(unsetOf("push.mode").disabled).toBe(true);
    // チームの値のままなら書かない。自分の値と同じ値にするのはチームの値を変えることなので書く
    fireEvent.change(team, { target: { value: "auto" } });
    await settle();
    expect(setCalls(client)).toEqual([]);
    fireEvent.change(team, { target: { value: "manual" } });
    await waitFor(() => expect(setCalls(client)).toEqual([{ key: "push.mode", value: "manual" }]));
    expect(
      await screen.findByText("チームに保存した（全員に届く）: push.mode を manual にした"),
    ).toBeTruthy();
    expect(config.push.mode).toBe("manual");
    expect(local["push.mode"]).toBe("manual");
    // 上書きは残り、欄は閉じる。2 段目はチームの値が自分の値と同じになったことを出す
    await waitFor(() => expect(fieldOf("push.mode").querySelector(".config-opened")).toBeNull());
    expect(ownOf("push.mode")!.textContent).toContain("チームの値と同じ");
    expect(selectOf("push.mode").value).toBe("manual");
    expect(unsetCalls(client)).toEqual([]);
  });

  it("「チームの値を変える」でチームの値を直すと、2 段目のチームの値が新しい値になり、自分の値は変わらない", async () => {
    const { client, local } = configClient({ "notify.approvals": false });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(within(ownOf("notify.approvals")!).getByText("チーム：true")).toBeTruthy();
    fireEvent.click(
      within(ownOf("notify.approvals")!).getByRole("button", { name: "チームの値を変える" }),
    );
    const opened = within(fieldOf("notify.approvals")).getByRole("group", {
      name: "チームの値を変える",
    });
    const check = within(opened).getByRole<HTMLInputElement>("checkbox");
    expect(check.checked).toBe(true);
    fireEvent.click(check);
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "notify.approvals", value: false }]),
    );
    // チームも false になり、自分の値（false）と同じ
    await waitFor(() =>
      expect(ownOf("notify.approvals")!.textContent).toContain("チームの値と同じ"),
    );
    expect(local["notify.approvals"]).toBe(false);
  });

  it("上書きしている項目を直すと自分の設定に書き（config.set --local）、チームの値は変えない", async () => {
    const { client, config, local } = configClient({ "push.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(within(ownOf("push.mode")!).getByText("チーム：auto")).toBeTruthy();
    // 自分の値（manual）を選び直しても変わっていないので保存しない
    fireEvent.change(selectOf("push.mode"), { target: { value: "manual" } });
    expect(setCalls(client)).toEqual([]);
    fireEvent.change(selectOf("push.mode"), { target: { value: "auto" } });
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "push.mode", value: "auto", local: true }]),
    );
    expect(
      await screen.findByText("自分の設定に保存した（この clone だけ）: push.mode を auto にした"),
    ).toBeTruthy();
    expect(local["push.mode"]).toBe("auto");
    expect(config.push.mode).toBe("auto");
    // 自分の値がチームの値と同じになった：その旨と、チームの値が変わっても追わないことを出す（上書きは残る）
    expect(
      await within(fieldOf("push.mode")).findByText(
        "チームの値と同じ。チームの値が変わっても追わない",
      ),
    ).toBeTruthy();
    expect(within(fieldOf("push.mode")).queryByText(/^チーム：/)).toBeNull();
    expect(fieldOf("push.mode").classList.contains("own")).toBe(true);
    expect(unsetOf("push.mode")).toBeTruthy();
  });

  it("「外す」は config.unset --local で上書きを外す。効く値が変わるときは戻るチームの値を出して確かめ、変わらないときは確かめない", async () => {
    // push.mode は自分の値がチームの値（auto）と同じ。notify.approvals は違う（チームは true）
    const { client } = configClient({ "push.mode": "auto", "notify.approvals": false });
    mount(client);
    await screen.findByText("コミットの仕方");
    // 同じ値：外しても効く値は変わらないので確かめない
    fireEvent.click(unsetOf("push.mode"));
    await waitFor(() => expect(unsetCalls(client)).toEqual([{ key: "push.mode", local: true }]));
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: push.mode の自分の値を外した（チームの auto を使う）",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(ownOf("push.mode")).toBeNull());

    // 違う値：確かめる項目（CONFIRM_KEYS）でなくても、戻る値を出して確かめる。やめると上書きを残す
    fireEvent.click(unsetOf("notify.approvals"));
    const confirm = within(fieldOf("notify.approvals")).getByRole("alertdialog");
    expect(confirm.textContent).toContain(
      "自分の設定に書き、この clone だけに効く。notify.approvals の自分の値を外し、チームの true に戻す。外す？",
    );
    await settle();
    expect(unsetCalls(client)).toHaveLength(1);
    fireEvent.click(within(confirm).getByText("やめる"));
    expect(within(fieldOf("notify.approvals")).queryByRole("alertdialog")).toBeNull();
    expect(ownOf("notify.approvals")).toBeTruthy();
    fireEvent.click(unsetOf("notify.approvals"));
    fireEvent.click(
      within(within(fieldOf("notify.approvals")).getByRole("alertdialog")).getByRole("button", {
        name: "外す",
      }),
    );
    await waitFor(() =>
      expect(unsetCalls(client)).toContainEqual({ key: "notify.approvals", local: true }),
    );
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: notify.approvals の自分の値を外した（チームの true を使う）",
      ),
    ).toBeTruthy();
    // 欄はチームの値に戻り、直すとチームに書く行になる
    await waitFor(() => expect(ownOf("notify.approvals")).toBeNull());
    expect(
      within(fieldOf("notify.approvals")).getByRole<HTMLInputElement>("checkbox").checked,
    ).toBe(true);
    expect(setCalls(client)).toEqual([]);
  });

  it("書き先が自分の設定でも確かめる項目（CONFIRM_KEYS）は保存の前に確かめ、外すときの確かめには変わることも出す", async () => {
    const { client } = configClient({ "git.remote": "upstream" });
    mount(client);
    await screen.findByText("コミットの仕方");
    // 自分の値を変える：確かめるまで書かず、文の頭で自分の設定に書いてこの clone だけに効くと伝える
    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    expect(remote.value).toBe("upstream");
    fireEvent.change(remote, { target: { value: "fork" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.querySelector("p")?.textContent).toBe(
      "自分の設定に書き、この clone だけに効く。git.remote を fork にする。作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）。保存する？",
    );
    expect(confirm.textContent).not.toContain("全員");
    await settle();
    expect(setCalls(client)).toEqual([]);
    fireEvent.click(within(confirm).getByText("保存する"));
    expect(
      await screen.findByText("自分の設定に保存した（この clone だけ）: git.remote を fork にした"),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "git.remote", value: "fork", local: true }]);

    // 外す：チームの origin に戻るとリモートが変わるので確かめ、やめると上書きを残す
    await waitFor(() => expect(unsetOf("git.remote").disabled).toBe(false));
    fireEvent.click(unsetOf("git.remote"));
    const unset = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(unset.textContent).toContain("チームの origin に戻す");
    expect(unset.textContent).toContain("作業ブランチと PR の先が変わる");
    fireEvent.click(within(unset).getByText("やめる"));
    expect(ownOf("git.remote")).toBeTruthy();
    expect(unsetCalls(client)).toEqual([]);
    fireEvent.click(unsetOf("git.remote"));
    fireEvent.click(
      within(within(fieldOf("git.remote")).getByRole("alertdialog")).getByRole("button", {
        name: "外す",
      }),
    );
    await waitFor(() => expect(unsetCalls(client)).toEqual([{ key: "git.remote", local: true }]));
  });

  it("上書きしている、既定が空でない文字列の項目を空にすると、外すのと同じに扱い、印と数を core の値で読み直す", async () => {
    const { client } = configClient({ "git.remote": "upstream", "models.sample": "mine" });
    mount(client);
    await screen.findByText("コミットの仕方");
    const owns = () => document.querySelectorAll(".config-field.own").length;
    expect(owns()).toBe(2);

    // 空にすると上書きが外れる。効く値が変わるので、戻るチームの値を出して確かめる（空の値を出さない）
    const sample = within(fieldOf("models.sample")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(sample, { target: { value: "" } });
    fireEvent.blur(sample);
    const sampleConfirm = within(fieldOf("models.sample")).getByRole("alertdialog");
    expect(sampleConfirm.textContent).toContain("自分の値を外し、チームの inherit に戻す");
    fireEvent.click(within(sampleConfirm).getByRole("button", { name: "外す" }));
    expect(
      await screen.findByText(
        "自分の設定に保存した（この clone だけ）: models.sample の自分の値を外した（チームの inherit を使う）",
      ),
    ).toBeTruthy();
    expect(unsetCalls(client)).toEqual([{ key: "models.sample", local: true }]);
    await waitFor(() => expect(ownOf("models.sample")).toBeNull());
    expect(sample.value).toBe("inherit");
    expect(owns()).toBe(1);

    // 確かめる項目：確かめの文は外すときのもの（空の値を出さない）
    const remote = within(fieldOf("git.remote")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(remote, { target: { value: "" } });
    fireEvent.blur(remote);
    const confirm = within(fieldOf("git.remote")).getByRole("alertdialog");
    expect(confirm.textContent).toContain("自分の値を外し、チームの origin に戻す");
    fireEvent.click(within(confirm).getByRole("button", { name: "外す" }));
    await waitFor(() => expect(ownOf("git.remote")).toBeNull());
    expect(owns()).toBe(0);
  });

  it("上書きしている、空にしても既定に戻らない項目（clears_to_default が false）を空にすると、外さずに空の値を保存する", async () => {
    const { client } = configClient({ "models.light": "sonnet" });
    mount(client);
    await screen.findByText("コミットの仕方");
    const light = within(fieldOf("models.light")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(light, { target: { value: "" } });
    fireEvent.blur(light);
    // 空の値は空のまま出す（文の中の空白は 2 つ並ぶ）
    expect(
      await screen.findByText(
        /^自分の設定に保存した（この clone だけ）: models\.light を\s+にした$/,
      ),
    ).toBeTruthy();
    expect(setCalls(client)).toEqual([{ key: "models.light", value: "", local: true }]);
    expect(unsetCalls(client)).toEqual([]);
    // 自分の値（空）は残る（チームの値も空なので、同じ値の上書きとして出す）
    await waitFor(() => expect(ownOf("models.light")?.textContent).toContain("チームの値と同じ"));
    expect(document.querySelectorAll(".config-field.own")).toHaveLength(1);
  });

  it("set --local で空文字を渡しても、core が上書きを消したなら画面も上書きなしで出す（config.show で読み直す）", async () => {
    const { client } = configClient({ "worktree.root": "/w", "push.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    expect(ownOf("worktree.root")).toBeTruthy();
    // 画面の判断を通らない経路（core が上書きを消す）でも、読み直した値に従う
    client.handlers["config.set"]!({ key: "worktree.root", value: "", local: true });
    fireEvent.change(selectOf("push.mode"), { target: { value: "auto" } });
    await waitFor(() => expect(ownOf("push.mode")?.textContent).toContain("チームの値と同じ"));
    expect(ownOf("worktree.root")).toBeNull();
  });

  it("タブを切り替えると、確かめの待ちと入力中の値を捨てる", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const add = within(fieldOf("worktree.setup")).getByPlaceholderText("項目を足す");
    fireEvent.change(add, { target: { value: "pnpm" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(within(fieldOf("worktree.setup")).getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(tabOf("Workflow"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(tabOf("設定"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // 「保存した」も前のタブのものなので消す
    fireEvent.click(within(fieldOf("metrics.read_transcripts")).getByRole("checkbox"));
    expect(await screen.findByText(/^チームに保存した（全員に届く）: /)).toBeTruthy();
    fireEvent.click(tabOf("Workflow"));
    expect(screen.queryByText(/^チームに保存した（全員に届く）: /)).toBeNull();
    fireEvent.click(tabOf("設定"));
    expect(within(fieldOf("worktree.setup")).queryByText("pnpm")).toBeNull();
    expect(setCalls(client)).toEqual([{ key: "metrics.read_transcripts", value: true }]);
  });

  it("行は名前と欄の 1 段目と要約の 1 段目の 2 段で、要約が「詳しく」を兼ね、開くとキー・選んでいる値の説明・説明の全文を出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const commit = fieldOf("commit.mode");
    // 1 段目：名前と欄が同じ行（.config-field-line）に並ぶ
    const line = commit.querySelector(":scope > .config-field-line")!;
    expect(line.querySelector(".config-name")?.textContent).toBe("コミットの仕方");
    expect(line.querySelector("select")).toBeTruthy();
    // 2 段目：要約の 1 行が「詳しく」の開け閉めを兼ねる。キーと選んでいる値の説明は閉じた「詳しく」の中にだけある
    // （commit.mode は上書きできる項目なので、2 段目は「自分だけ変える」の後ろに要約を並べる）
    const more = commit.querySelector<HTMLDetailsElement>(
      ":scope > .config-field-second > details.config-more",
    )!;
    expect(more.querySelector("summary .config-summary")?.textContent).toBe(
      "チケットの書き込みをいつコミットするか",
    );
    expect(within(more).getByText("詳しく")).toBeTruthy();
    expect(more.open).toBe(false);
    expect(line.querySelector(".config-key")).toBeNull();
    expect(more.querySelector(".config-detail .config-key")?.textContent).toBe("commit.mode");
    expect(more.querySelector(".config-detail .config-option-hints")).toBeTruthy();
    expect(more.querySelector(".config-detail-text")?.textContent).toBe(
      "each: 書き込みのたびにコミット / batch: まとめてコミット / manual: 手で決める",
    );
    fireEvent.click(within(more).getByText("詳しく"));
    expect(more.open).toBe(true);
    // 要約を書いていない項目（要約が説明と同じ）は、説明を要約の行に出し、要約は幅で切れうるので「詳しく」に全文を出す
    const remote = fieldOf("git.remote");
    const text =
      "コードのリモート（作業ブランチと PR）。git.data_remote を設定しなければ、カンバンのデータもここと同期する";
    expect(remote.querySelector("summary .config-summary")?.textContent).toBe(text);
    expect(remote.querySelector(".config-detail-text")?.textContent).toBe(text);
  });

  it("例は入力欄のプレースホルダに出し、空のときの動きは「詳しく」の中と、値が空のときだけ欄の下に出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    /** 欄の下（「詳しく」の外）の空のときの 1 行 */
    const emptyNow = (key: string) =>
      fieldOf(key).querySelector(":scope > .config-empty-now")?.textContent ?? null;
    // models の表の欄は、例をプレースホルダに出し、空のときの動きは表の上の「詳しく」にだけ出す（欄の下には出さない）
    const light = fieldOf("models.light");
    expect(within(light).getByRole<HTMLInputElement>("textbox").placeholder).toBe("例 haiku");
    expect(document.querySelector(".config-models > details .config-empty")?.textContent).toBe(
      "空のとき: 親のモデル",
    );
    expect(light.querySelector(".config-empty-now")).toBeNull();
    // リストは足す欄のプレースホルダに、例のリストを出す。値があるので欄の下には出さない
    const test = fieldOf("actions.test");
    expect(within(test).getByRole<HTMLInputElement>("textbox").placeholder).toBe(
      "例 [mise, run, check]",
    );
    expect(test.querySelector("details .config-empty")?.textContent).toBe(
      "空のとき: 検査を判定しない",
    );
    expect(emptyNow("actions.test")).toBeNull();
    // リストは中身を外しきると欄の下にも出る
    for (const item of ["mise", "run", "check"])
      fireEvent.click(within(test).getByLabelText(`${item} を外す`));
    expect(emptyNow("actions.test")).toBe("空のとき: 検査を判定しない");
    // 例のない項目は今までのプレースホルダのまま、空にできない項目は空のときの行を出さない
    expect(
      within(fieldOf("worktree.setup")).getByRole<HTMLInputElement>("textbox").placeholder,
    ).toBe("項目を足す");
    expect(fieldOf("commit.mode").querySelector(".config-empty")).toBeNull();
    expect(emptyNow("commit.mode")).toBeNull();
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
    // 行に出すのは値のある差し込み先だけ。値のない「計画」は「差し込み先を足す」の候補にする
    expect(noteRows(section)).toEqual(["作業"]);
    expect(noteCandidates(section)).toEqual(["計画"]);
    // 行の名前は入力欄の名前になり、欄はチームの値を出す
    const work = within(section).getByRole<HTMLInputElement>("textbox", { name: "作業" });
    expect(work.value).toBe("docs/work-notes.md");
  });

  it("「差し込み先を足す」で選んだだけ（閉じた選択欄での矢印キー）では足さず、「足す」を押すと足す（t1402）", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    const select = within(section).getByLabelText<HTMLSelectElement>("差し込み先を足す");
    const addButton = within(section).getByRole<HTMLButtonElement>("button", { name: "足す" });
    // 選ぶ前は確定できない
    expect(addButton.disabled).toBe(true);
    // 閉じた select で矢印キーを押すと、ブラウザは選択を移して change を起こす。それだけでは足さず、フォーカスも動かさない
    select.focus();
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.change(select, { target: { value: "guide.notes.plan" } });
    await settle();
    expect(noteRows(section)).toEqual(["作業"]);
    expect(select.value).toBe("guide.notes.plan");
    expect(document.activeElement).toBe(select);
    expect(addButton.disabled).toBe(false);
    fireEvent.click(addButton);
    await settle();
    expect(noteRows(section)).toEqual(["作業", "計画"]);
    expect(setCalls(client)).toEqual([]);
  });

  it("「差し込み先を足す」で選んだ後に選択欄で Enter を押すと足す。選ぶ前の Enter では足さない（t1402）", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    const select = within(section).getByLabelText<HTMLSelectElement>("差し込み先を足す");
    fireEvent.keyDown(select, { key: "Enter" });
    await settle();
    expect(noteRows(section)).toEqual(["作業"]);
    fireEvent.change(select, { target: { value: "guide.notes.plan" } });
    fireEvent.keyDown(select, { key: "Enter" });
    await settle();
    expect(noteRows(section)).toEqual(["作業", "計画"]);
    expect(document.activeElement).toBe(
      within(section).getByRole<HTMLInputElement>("textbox", { name: "計画" }),
    );
    expect(setCalls(client)).toEqual([]);
  });

  it("「差し込み先を足す」で値のない差し込み先を選んで足すと、その行の欄を開いてフォーカスを移し、足しただけでは書かない", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    addNote(section, "guide.notes.plan");
    await settle();
    expect(noteRows(section)).toEqual(["作業", "計画"]);
    const plan = within(section).getByRole<HTMLInputElement>("textbox", { name: "計画" });
    expect(plan.placeholder).toBe("例 docs/notes.md");
    expect(document.activeElement).toBe(plan);
    // 候補がなくなったら「差し込み先を足す」は出さない。説明は節の頭に 1 つのまま
    expect(within(section).queryByLabelText("差し込み先を足す")).toBeNull();
    expect(within(section).getAllByText("ガイドの見出しの直後に差し込む文書")).toHaveLength(1);
    expect(setCalls(client)).toEqual([]);
  });

  it("足した行は値を入れて保存すると行に残り、行の値を空にして保存すると「足す」の候補に戻る", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    addNote(section, "guide.notes.plan");
    await settle();
    const plan = within(section).getByRole<HTMLInputElement>("textbox", { name: "計画" });
    fireEvent.change(plan, { target: { value: "docs/plan-notes.md" } });
    fireEvent.blur(plan);
    await settle();
    expect(setCalls(client)).toEqual([{ key: "guide.notes.plan", value: "docs/plan-notes.md" }]);
    expect(noteRows(section)).toEqual(["作業", "計画"]);
    // 前から値のある行も、空にして保存すると候補に回る
    const work = within(section).getByRole<HTMLInputElement>("textbox", { name: "作業" });
    fireEvent.change(work, { target: { value: "" } });
    fireEvent.blur(work);
    await settle();
    expect(noteRows(section)).toEqual(["計画"]);
    expect(noteCandidates(section)).toEqual(["作業"]);
    const again = within(section).getByRole<HTMLInputElement>("textbox", { name: "計画" });
    fireEvent.change(again, { target: { value: "" } });
    fireEvent.blur(again);
    await settle();
    expect(noteRows(section)).toEqual([]);
    expect(noteCandidates(section)).toEqual(["作業", "計画"]);
  });

  it("検索が値のない差し込み先に当たったときは、その行を出す", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    fireEvent.change(screen.getByLabelText("設定を検索"), { target: { value: "（計画）" } });
    const section = screen.getByRole("region", { name: "ガイドの差し込み" });
    expect(noteRows(section)).toEqual(["計画"]);
    expect(within(section).queryByLabelText("差し込み先を足す")).toBeNull();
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
    // 値のない topic は「差し込み先を足す」の候補に、値のある topic は行に出る
    const labels = [...noteRows(section), ...noteCandidates(section)];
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
    // キーにだけ当たる：キーは「詳しく」の中にあるので開く
    fireEvent.change(search, { target: { value: "push.mode" } });
    expect(shown()).toEqual(["push.mode"]);
    expect(open(fieldOf("push.mode"))).toBe(true);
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
    for (const f of ROW_FIELDS)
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
      ).toEqual(expect.arrayContaining(ROW_FIELDS.map((f) => `=${f.key}`))),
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

  it("上書きしている行にも頼む吹き出しを出す", async () => {
    const { client } = configClient({ "commit.mode": "manual" });
    mountWithHost(client);
    await screen.findByText("コミットの仕方");
    await settle();
    expect(ownOf("commit.mode")).toBeTruthy();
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

describe("設定画面の節の開け閉め（t1387）", () => {
  /** 見た目の状態の置き場を渡して載せる。同じ置き場で載せ直すと、設定画面を開き直したことになる */
  function mountWithState(
    client: ReturnType<typeof mockClient>,
    state = createUiState(memoryBackend()),
  ) {
    window.location.hash = "#/config";
    render(
      <StoreProvider client={client}>
        <HostProvider host={{ ...createHost("sidebar", null), state }}>
          <App />
        </HostProvider>
      </StoreProvider>,
    );
    return state;
  }
  const foldOf = (id: string) =>
    document.querySelector<HTMLDetailsElement>(`[data-group="${id}"] > details`)!;
  const headOf = (id: string) => foldOf(id).querySelector("summary")!;
  const openOf = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, foldOf(id).open]));
  /** 見出しを押す（jsdom は summary を押しても details を開け閉めしないので、ブラウザと同じく open を替えて toggle を起こす） */
  const press = (id: string) =>
    act(() => {
      const d = foldOf(id);
      d.open = !d.open;
      d.dispatchEvent(new Event("toggle"));
    });

  it("見出しに項目の数とチームで既定から変えた数を出し、初めは変えた項目のある節と「コミットと push」の節だけを開く", async () => {
    const { client } = configClient();
    mountWithState(client);
    await screen.findByText("コミットの仕方");
    // commit.mode・actions.test・guide.notes.work を既定から変えている。計測・通知・Git・ブランチ戦略は既定のまま
    expect(openOf(["commit", "agent", "metrics", "notify", "git", "branching", "guide"])).toEqual({
      commit: true,
      agent: true,
      metrics: false,
      notify: false,
      git: false,
      branching: false,
      guide: true,
    });
    expect(headOf("commit").textContent).toBe("コミットと push2 項目変更 1");
    expect(headOf("metrics").textContent).toBe("計測1 項目");
    expect(headOf("guide").textContent).toBe("ガイドの差し込み2 項目変更 1");
  });

  it("見出しに自分で上書きしている数も出し、上書きのある節を開く。上書き中の項目はチームで変えた数に数えない", async () => {
    // commit.mode はチームが既定から変えていて、個人も上書きしている。通知はチームは既定のままで、個人が上書きしている
    const { client } = configClient({ "notify.approvals": false, "commit.mode": "manual" });
    mountWithState(client);
    await screen.findByText("コミットの仕方");
    await settle();
    expect(openOf(["commit", "notify", "metrics"])).toEqual({
      commit: true,
      notify: true,
      metrics: false,
    });
    expect(headOf("notify").textContent).toBe("通知1 項目自分の値 1");
    expect(headOf("commit").textContent).toBe("コミットと push2 項目自分の値 1");
    expect(headOf("agent").textContent).toBe("エージェント4 項目変更 1");
  });

  it("前の版が残した見た目の状態（節の ID のほかの鍵や、真偽でない値）があっても読めて、節の開け閉めは既定で出す", async () => {
    const { client } = configClient();
    const state = createUiState(
      memoryBackend({
        [CONFIG_SECTIONS_KEY]: { team: { metrics: true }, local: { notify: true }, git: true },
      }),
    );
    mountWithState(client, state);
    await screen.findByText("コミットの仕方");
    // 真偽の値だけを人の開け閉めとして読む（git）。ほかは既定（計測と通知は変えた項目がないので閉じる）
    expect(openOf(["commit", "metrics", "notify", "git"])).toEqual({
      commit: true,
      metrics: false,
      notify: false,
      git: true,
    });
  });

  it("変えた項目があって開いた節は、その項目を既定に戻して保存しても閉じない（上書きを外しても）", async () => {
    const { client } = configClient({ "notify.approvals": false });
    const state = mountWithState(client);
    await screen.findByText("コミットの仕方");
    // エージェントの節は、変えた項目が actions.test だけなので開いている
    expect(foldOf("agent").open).toBe(true);
    expect(headOf("agent").textContent).toMatch(/変更 1$/);
    const test = fieldOf("actions.test");
    fireEvent.click(within(test).getByRole("button", { name: "既定に戻す" }));
    fireEvent.click(within(test).getByRole("button", { name: "保存する" }));
    await waitFor(() => expect(headOf("agent").textContent).not.toMatch(/変更/));
    // 節は開いたままで、保存した行と保存の知らせが見える
    expect(foldOf("agent").open).toBe(true);
    expect(foldOf("agent").contains(fieldOf("actions.test"))).toBe(true);
    expect(
      await screen.findByText(/^チームに保存した（全員に届く）: actions\.test を/),
    ).toBeTruthy();
    // 通知の節は notify.approvals の上書きだけで開いている。外しても閉じない
    expect(foldOf("notify").open).toBe(true);
    fireEvent.click(unsetOf("notify.approvals"));
    fireEvent.click(
      within(within(fieldOf("notify.approvals")).getByRole("alertdialog")).getByRole("button", {
        name: "外す",
      }),
    );
    await waitFor(() => expect(headOf("notify").textContent).toBe("通知1 項目"));
    expect(foldOf("notify").open).toBe(true);
    // 人が開け閉めしたものではないので、見た目の状態には残さない
    expect(state.get(CONFIG_SECTIONS_KEY) ?? {}).toEqual({});
  });

  it("見出しを押すと開け閉めし、設定画面を開き直しても残る", async () => {
    const { client } = configClient();
    const state = mountWithState(client);
    await screen.findByText("コミットの仕方");
    press("commit");
    press("metrics");
    expect(openOf(["commit", "metrics"])).toEqual({ commit: false, metrics: true });
    // 人が押した節だけを残す（既定で開いた節は残さず、既定の決まりのまま）
    expect(state.get(CONFIG_SECTIONS_KEY)).toEqual({ commit: false, metrics: true });
    cleanup();
    mountWithState(configClient().client, state);
    await screen.findByText("コミットの仕方");
    expect(openOf(["commit", "metrics", "agent", "notify"])).toEqual({
      commit: false,
      metrics: true,
      agent: true,
      notify: false,
    });
  });

  it("検索で当たった項目のある節は、閉じていても開いて出し、検索をやめると人が決めた開け閉めに戻る", async () => {
    const { client } = configClient();
    const state = mountWithState(client);
    await screen.findByText("コミットの仕方");
    press("commit");
    fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
      target: { value: "mode" },
    });
    await settle();
    // commit.mode と push.mode（コミットと push の節）に当たる。閉じていた節も開く
    expect(foldOf("commit").open).toBe(true);
    // 検索の間に閉じても、その検索の間だけで残さない
    press("commit");
    expect(foldOf("commit").open).toBe(false);
    expect(state.get(CONFIG_SECTIONS_KEY)).toEqual({ commit: false });
    fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
      target: { value: "通知" },
    });
    await settle();
    expect(foldOf("notify").open).toBe(true);
    fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
      target: { value: "" },
    });
    await settle();
    expect(openOf(["commit", "notify"])).toEqual({ commit: false, notify: false });
    expect(state.get(CONFIG_SECTIONS_KEY)).toEqual({ commit: false });
  });

  it("ブランチ戦略の閉じた見出しに読み取ったモードを出し、開くと見出しからは消す（節の先頭に出す）", async () => {
    const { client } = configClient();
    mountWithState(client);
    await screen.findByText("コミットの仕方");
    await waitFor(() =>
      expect(headOf("branching").querySelector(".config-group-mode")?.textContent).toBe(
        "モード github-flow",
      ),
    );
    press("branching");
    expect(headOf("branching").querySelector(".config-group-mode")).toBeNull();
    expect(foldOf("branching").querySelector(".config-branching-mode-name")!.textContent).toBe(
      "github-flow",
    );
  });

  it("開くかは、検索の間は当たった節すべて（その検索で閉じた節を除く）、ほかは人の開け閉め、なければ変えた項目のある節と DEFAULT_OPEN_GROUP", () => {
    const none = new Set<string>();
    expect(sectionOpen("metrics", 0, {}, false, none)).toBe(false);
    expect(sectionOpen("metrics", 1, {}, false, none)).toBe(true);
    expect(sectionOpen(DEFAULT_OPEN_GROUP, 0, {}, false, none)).toBe(true);
    expect(sectionOpen(DEFAULT_OPEN_GROUP, 0, { commit: false }, false, none)).toBe(false);
    expect(sectionOpen("metrics", 3, { metrics: false }, false, none)).toBe(false);
    expect(sectionOpen("metrics", 0, { metrics: true }, false, none)).toBe(true);
    // 壊れた値は持たないものと同じに扱う
    expect(sectionOpen("metrics", 0, { metrics: "yes" as unknown as boolean }, false, none)).toBe(
      false,
    );
    expect(sectionOpen("metrics", 0, { metrics: false }, true, none)).toBe(true);
    expect(sectionOpen("metrics", 0, {}, true, new Set(["metrics"]))).toBe(false);
    // 変えた項目があって開いた節は、変えた数が 0 になっても開いたまま。人が閉じたらそれに従う
    expect(sectionOpen("metrics", 0, {}, false, none, new Set(["metrics"]))).toBe(true);
    expect(sectionOpen("metrics", 0, { metrics: false }, false, none, new Set(["metrics"]))).toBe(
      false,
    );
  });
});

describe("設定画面の絞り込みと範囲の説明の行（t1390）", () => {
  const foldOf = (id: string) =>
    document.querySelector<HTMLDetailsElement>(`[data-group="${id}"] > details`);
  const filterOf = (name: string) =>
    within(screen.getByRole("group", { name: "設定を絞り込む" })).getByRole("button", {
      name: new RegExp(`^${name}`),
    });
  /** 絞り込みの名前と数 */
  const filters = () =>
    within(screen.getByRole("group", { name: "設定を絞り込む" }))
      .getAllByRole("button")
      .map((b) => b.textContent);
  const shownKeys = () =>
    [...document.querySelectorAll<HTMLElement>(".config-field[data-key]")].map(
      (e) => e.dataset.key,
    );
  const search = (value: string) =>
    fireEvent.change(screen.getByRole("searchbox", { name: "設定を検索" }), {
      target: { value },
    });

  it("検索欄の横に 4 つの絞り込みと件数を出す。チームで変えた・自分で変えているは行の印と同じ分け方で数える", async () => {
    // commit.mode はチームが既定から変えていて、自分も上書きしている（チームで変えたには数えない）。notify.approvals は自分だけが変えた
    const { client } = configClient({ "notify.approvals": false, "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    await settle();
    const scopeLocal = FIELDS.filter((f) => f.scope === "local").length;
    // 「すべて」は行に出る項目を数え、行に出ない差し込み先（「差し込み先を足す」の候補の guide.notes.plan）は数えない（t1393）
    expect(filters()).toEqual([
      `すべて${ROW_FIELDS.length}`,
      "チームで変えた2",
      "自分で変えている2",
      `自分で変えられる${scopeLocal}`,
    ]);
    expect(shownKeys()).toHaveLength(ROW_FIELDS.length);
    expect(filterOf("すべて").getAttribute("aria-pressed")).toBe("true");
  });

  it("検索が行に出ない差し込み先に当たると、行に出すのでその数も数える（t1393）", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    search("guide.notes");
    await settle();
    expect(filters()[0]).toBe("すべて2");
    expect(shownKeys().sort()).toEqual(["guide.notes.plan", "guide.notes.work"]);
  });

  it("絞り込むと当たった項目のある節だけを、閉じていた節も開いて出し、「すべて」に戻すと人の開け閉めに戻る", async () => {
    const { client } = configClient({ "notify.approvals": false, "commit.mode": "manual" });
    mount(client);
    await screen.findByText("コミットの仕方");
    await settle();
    // Git の節は変えた項目がないので閉じている
    expect(foldOf("git")!.open).toBe(false);
    fireEvent.click(filterOf("自分で変えられる"));
    await settle();
    expect(filterOf("自分で変えられる").getAttribute("aria-pressed")).toBe("true");
    expect(shownKeys().sort()).toEqual(
      FIELDS.filter((f) => f.scope === "local")
        .map((f) => f.key)
        .sort(),
    );
    // 当たった項目のない節（計測）は出さず、当たった節は閉じていても開く
    expect(foldOf("metrics")).toBeNull();
    expect(foldOf("git")!.open).toBe(true);
    fireEvent.click(filterOf("自分で変えている"));
    await settle();
    expect(shownKeys().sort()).toEqual(["commit.mode", "notify.approvals"]);
    fireEvent.click(filterOf("チームで変えた"));
    await settle();
    expect(shownKeys().sort()).toEqual(["actions.test", "guide.notes.work"]);
    fireEvent.click(filterOf("すべて"));
    await settle();
    expect(shownKeys()).toHaveLength(ROW_FIELDS.length);
    expect(foldOf("git")!.open).toBe(false);
  });

  it("検索と絞り込みを重ねて当て、件数は検索に当たった項目を数える。当たらなければ該当なしを出す", async () => {
    const { client } = configClient({ "notify.approvals": false });
    mount(client);
    await screen.findByText("コミットの仕方");
    await settle();
    fireEvent.click(filterOf("自分で変えている"));
    search("コミット");
    await settle();
    // 「コミット」に当たるのは commit.mode（要約）と push.mode（説明）。どちらも自分では上書きしていない
    expect(filters()).toEqual([
      "すべて2",
      "チームで変えた1",
      "自分で変えている0",
      "自分で変えられる2",
    ]);
    expect(shownKeys()).toEqual([]);
    expect(screen.getByText("該当する設定がない")).toBeTruthy();
    fireEvent.click(filterOf("チームで変えた"));
    await settle();
    expect(shownKeys()).toEqual(["commit.mode"]);
    // 検索をやめても絞り込みは残る
    search("");
    await settle();
    expect(shownKeys().sort()).toEqual(["actions.test", "commit.mode", "guide.notes.work"]);
  });

  it("範囲の説明は検索欄と絞り込みの下、一覧の先頭の 1 行（見出しだけで、説明は畳む）に出す（Workflow のタブも同じ）", async () => {
    const { client } = configClient();
    mount(client);
    await screen.findByText("コミットの仕方");
    const note = screen.getByRole("note");
    const details = note.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("チームの設定と自分の上書き");
    const searchbox = screen.getByRole("searchbox", { name: "設定を検索" });
    const follows = (a: Node, b: Node) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(searchbox, note)).toBe(true);
    expect(follows(screen.getByRole("group", { name: "設定を絞り込む" }), note)).toBe(true);
    expect(follows(note, document.querySelector(".config-group")!)).toBe(true);
    fireEvent.click(tabOf("Workflow"));
    // Workflow のタブには書き先の層がないので絞り込みを出さない
    expect(screen.queryByRole("group", { name: "設定を絞り込む" })).toBeNull();
    expect(follows(screen.getByRole("searchbox"), screen.getByRole("note"))).toBe(true);
  });
});

describe("設定画面の models の表（t1392）", () => {
  /** config（入れ子）のキー（models.codex.light）に値を書く */
  const setAt = (config: Record<string, unknown>, key: string, value: unknown) => {
    const parts = key.split(".");
    let cursor = config;
    for (const k of parts.slice(0, -1)) cursor = cursor[k] as Record<string, unknown>;
    cursor[parts[parts.length - 1]!] = value;
  };
  /** core の models.* の 9 項目だけを返す設定。team はチームの config.yaml に書いた値、local は個人の上書き */
  function modelsClient(team: Record<string, unknown>, local: Record<string, unknown> = {}) {
    const client = mockClient();
    const config = defaultConfig() as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(team)) setAt(config, k, v);
    const fields = configFields().filter((f) => f.key.startsWith("models."));
    const view = () => ({
      config,
      team: config,
      local: { ...local },
      defaults: defaultConfig(),
      fields,
    });
    client.handlers["config.show"] = view;
    client.handlers["config.set"] = (input) => {
      const {
        key,
        value,
        local: toLocal,
      } = input as { key: string; value: unknown; local?: boolean };
      if (toLocal) local[key] = value;
      else setAt(config, key, value);
      return config;
    };
    client.handlers["config.unset"] = (input) => {
      delete local[(input as { key: string }).key];
      return config;
    };
    return { client, config, local };
  }
  const table = () => document.querySelector<HTMLTableElement>(".config-models-table")!;
  const columns = () => [...table().querySelectorAll("thead th")].map((th) => th.textContent);
  /** 段階の行ごとの、欄の項目のキー（当たらなかった欄は null） */
  const grid = () =>
    [...table().querySelectorAll("tbody tr[data-tier]")].map((tr) => [
      tr.querySelector("th")!.textContent,
      ...[...tr.querySelectorAll("td")].map((td) => td.getAttribute("data-key")),
    ]);
  const inputOf = (key: string) => within(fieldOf(key)).getByRole<HTMLInputElement>("textbox");

  it("9 項目を、行が light・standard・heavy、列が共通・Claude Code・Codex の 1 つの表に出し、ほかの行には出さない", async () => {
    const { client } = modelsClient({ "models.standard": "sonnet" });
    mount(client);
    await waitFor(() => expect(document.querySelector(".config-models-table")).toBeTruthy());
    expect(columns()).toEqual(["共通", "Claude Code", "Codex"]);
    expect(grid()).toEqual(
      ["light", "standard", "heavy"].map((t) => [
        t,
        `models.${t}`,
        `models.claude-code.${t}`,
        `models.codex.${t}`,
      ]),
    );
    // 表の外に項目の行はない。欄は項目の名前を入力欄の名前にする
    expect(document.querySelectorAll("[data-key]:not(td)")).toHaveLength(0);
    expect(
      screen.getByRole("textbox", { name: "段階 heavy のモデル（Codex）" }).closest("td"),
    ).toBe(fieldOf("models.codex.heavy"));
  });

  it("欄ごとに値を書け、既定から変えた欄は印と「既定に戻す」で既定に戻せる", async () => {
    const { client, config } = modelsClient({ "models.claude-code.light": "haiku" });
    mount(client);
    await waitFor(() => expect(fieldOf("models.codex.light")).toBeTruthy());
    const codex = inputOf("models.codex.light");
    fireEvent.change(codex, { target: { value: "gpt-5-mini" } });
    fireEvent.blur(codex);
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "models.codex.light", value: "gpt-5-mini" }]),
    );
    expect(valueAt(config, "models.codex.light")).toBe("gpt-5-mini");
    // 既定から変えた欄はほかの行と同じ左の線と、欄の上の「既定に戻す」を持つ（狭いので「変更あり」の札は置かない）
    const claude = fieldOf("models.claude-code.light");
    expect(claude.classList.contains("modified")).toBe(true);
    expect(within(claude).queryByText("変更あり")).toBeNull();
    fireEvent.click(within(claude).getByRole("button", { name: "既定に戻す" }));
    await waitFor(() =>
      expect(setCalls(client)).toContainEqual({ key: "models.claude-code.light", value: "" }),
    );
    await waitFor(() =>
      expect(fieldOf("models.claude-code.light").classList.contains("modified")).toBe(false),
    );
  });

  it("agent の列の空の欄は、従う共通の値（自分の上書きがあれば自分の値）を薄く出す", async () => {
    const { client } = modelsClient(
      { "models.light": "haiku", "models.codex.light": "gpt-5-mini" },
      { "models.standard": "sonnet" },
    );
    mount(client);
    await waitFor(() => expect(fieldOf("models.codex.light")).toBeTruthy());
    const claude = fieldOf("models.claude-code.light");
    expect(claude.classList.contains("config-model-inherit")).toBe(true);
    expect(inputOf("models.claude-code.light").placeholder).toBe("haiku（共通に従う）");
    // 値のある欄は従わない
    expect(fieldOf("models.codex.light").classList.contains("config-model-inherit")).toBe(false);
    // 共通の欄を自分で上書きしていれば、効いている自分の値に従う
    expect(inputOf("models.codex.standard").placeholder).toBe("sonnet（共通に従う）");
    // 共通の値も空なら、共通が空のときの動きを出す
    expect(inputOf("models.codex.heavy").placeholder).toBe("親のモデル（共通に従う）");
    // 共通の列は従う先がないので、例を出す
    expect(fieldOf("models.heavy").classList.contains("config-model-inherit")).toBe(false);
    expect(inputOf("models.heavy").placeholder).toBe("例 opus");
    // 打って空でなくなれば、薄い印を外す
    fireEvent.change(inputOf("models.claude-code.light"), { target: { value: "x" } });
    expect(fieldOf("models.claude-code.light").classList.contains("config-model-inherit")).toBe(
      false,
    );
  });

  it("自分で上書きしている欄はほかの行と同じ印（左の線と「自分」）を持ち、「自分だけ変える」「外す」も欄ごとに効く", async () => {
    const { client, local } = modelsClient(
      { "models.heavy": "opus" },
      { "models.claude-code.heavy": "claude-opus" },
    );
    mount(client);
    await waitFor(() => expect(fieldOf("models.claude-code.heavy")).toBeTruthy());
    const own = fieldOf("models.claude-code.heavy");
    expect(own.classList.contains("own")).toBe(true);
    expect(within(own).getByText("自分")).toBeTruthy();
    expect(inputOf("models.claude-code.heavy").value).toBe("claude-opus");
    fireEvent.click(within(own).getByRole("button", { name: /の自分の値を外す$/ }));
    // 外すと効く値が変わるので、段階の行の下で確かめる
    await waitFor(() => expect(belowOf("models.claude-code.heavy")).toBeTruthy());
    fireEvent.click(
      within(within(belowOf("models.claude-code.heavy")!).getByRole("alertdialog")).getByText(
        "外す",
      ),
    );
    await waitFor(() =>
      expect(unsetCalls(client)).toEqual([{ key: "models.claude-code.heavy", local: true }]),
    );
    expect(local["models.claude-code.heavy"]).toBeUndefined();
    // 上書きしていない欄の「自分だけ変える」は、段階の行の下に欄を開き、自分の設定に書く
    fireEvent.click(
      within(fieldOf("models.codex.heavy")).getByRole("button", { name: "自分だけ変える" }),
    );
    const text = within(
      within(belowOf("models.codex.heavy")!).getByRole("group", { name: "自分だけ変える" }),
    ).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(text, { target: { value: "o3" } });
    fireEvent.blur(text);
    await waitFor(() =>
      expect(setCalls(client)).toEqual([{ key: "models.codex.heavy", value: "o3", local: true }]),
    );
  });

  it("検索で項目の名前やキーに当たると、当たった欄の行と列だけを出し、表の「詳しく」を開いて当たった名前と文を見せる", async () => {
    const { client } = modelsClient({ "models.light": "haiku" });
    mount(client);
    await waitFor(() => expect(fieldOf("models.light")).toBeTruthy());
    const search = screen.getByLabelText("設定を検索");
    const more = () => document.querySelector<HTMLDetailsElement>(".config-models > details")!;
    // 検索していなければ畳む
    expect(more().open).toBe(false);
    // 名前に当たる：Codex の列だけ。表は名前を出さないので、「詳しく」を開いて当たった名前を見せる（t1392）
    fireEvent.change(search, { target: { value: "（Codex）" } });
    expect(columns()).toEqual(["Codex"]);
    expect(grid()).toEqual(["light", "standard", "heavy"].map((t) => [t, `models.codex.${t}`]));
    expect(more().open).toBe(true);
    expect([...more().querySelectorAll(".config-models-name")].map((e) => e.textContent)).toEqual(
      ["light", "standard", "heavy"].map((t) => nameOf(`models.codex.${t}`)),
    );
    // 要約に当たる：当たった要約の文を「詳しく」に出す
    const summary = "が dg next を呼んだときに、Plan の段階 light";
    fireEvent.change(search, { target: { value: summary } });
    expect(grid()).toEqual([["light", "models.claude-code.light", "models.codex.light"]]);
    expect(more().open).toBe(true);
    expect(more().querySelector(".config-models-detail")!.textContent).toContain(summary);
    // キーに当たる：その欄だけ。キーは表の「詳しく」にあるので開く
    fireEvent.change(search, { target: { value: "models.claude-code.standard" } });
    expect(columns()).toEqual(["Claude Code"]);
    expect(grid()).toEqual([["standard", "models.claude-code.standard"]]);
    expect(document.querySelector<HTMLDetailsElement>(".config-models > details")!.open).toBe(true);
    // 名前が段階に当たる：その段階の行だけ（当たらない欄は空）
    fireEvent.change(search, { target: { value: "段階 heavy" } });
    expect(grid()).toEqual([
      ["heavy", "models.heavy", "models.claude-code.heavy", "models.codex.heavy"],
    ]);
  });

  it("絞り込みは欄ごとに当て、当たらない欄は空にする", async () => {
    const { client } = modelsClient({ "models.light": "haiku" }, { "models.codex.heavy": "o3" });
    mount(client);
    await waitFor(() => expect(fieldOf("models.light")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^自分で変えている/ }));
    expect(grid()).toEqual([["heavy", "models.codex.heavy"]]);
    fireEvent.click(screen.getByRole("button", { name: /^チームで変えた/ }));
    expect(grid()).toEqual([["light", "models.light"]]);
  });
});

describe("設定画面の部品", () => {
  it("core の configFields の全キーに表示名があり、どれも「その他」に落ちない（スキーマに足した項目の漏れを防ぐ）", () => {
    for (const { key } of configFields()) {
      expect(nameOf(key), key).not.toBe(key);
      expect(groupOf(key, BRANCHING_KEYS), key).not.toBe("other");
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
    expect(groupOf("push.mode", BRANCHING_KEYS)).toBe("commit");
    expect(groupOf("review.mode", BRANCHING_KEYS)).toBe("agent");
    expect(groupOf("priority.high", BRANCHING_KEYS)).toBe("ticket");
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
      expect(groupOf(key, BRANCHING_KEYS), key).toBe("branching");
    // ほかの git.* と worktree.* は Git の節に残す
    expect(groupOf("git.remote", BRANCHING_KEYS)).toBe("git");
    expect(groupOf("git.data_branch", BRANCHING_KEYS)).toBe("git");
    expect(groupOf("worktree.root", BRANCHING_KEYS)).toBe("git");
    // config.branching を読めるまでと読めなかったときは keys がないので、git.* は Git の節に出す
    expect(groupOf("git.base_branch", [])).toBe("git");
    expect(groupOf("merge.base_methods", [])).toBe("branching");
    // やめた項目（default_workflow・actor.human_only・auto.merge・flow.skip）はどのまとまりにも入らない
    expect(groupOf("auto.merge", BRANCHING_KEYS)).toBe("other");
    expect(groupOf("flow.skip", BRANCHING_KEYS)).toBe("other");
    expect(groupOf("default_workflow", BRANCHING_KEYS)).toBe("other");
    expect(groupOf("actor.human_only", BRANCHING_KEYS)).toBe("other");
    expect(groupOf("new.item", BRANCHING_KEYS)).toBe("other");
    expect(fieldMatch(FIELDS[0]!, "リモート")).toBe("shown");
    // キーは「詳しく」に畳んでいるので、キーにだけ当たった項目は「詳しく」を開いて出す
    expect(fieldMatch(FIELDS[0]!, "GIT.REMOTE")).toBe("detail");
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
