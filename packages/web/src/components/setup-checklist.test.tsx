// @vitest-environment jsdom
import {
  DEFAULT_DATA_BRANCH as CORE_DEFAULT_DATA_BRANCH,
  initCommandLine as coreInitCommandLine,
  type SetupAction,
  type SetupBoardSource,
  type SetupView,
  type SetupViewItem,
} from "@deguboard/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SetupOptions } from "../client/http.js";
import { HostProvider, type Host } from "../host.js";
import { StoreProvider, useStore } from "../store.js";
import { mockClient, setupView } from "../test-helpers.js";
import { createUiState, memoryBackend } from "../ui-state.js";
import {
  boardGuide,
  DEFAULT_DATA_BRANCH,
  guideOf,
  initCommandLine,
  INSTRUCTIONS_DOC_URL,
  SetupChecklist,
} from "./setup-checklist.js";

afterEach(cleanup);

describe("core の写し（web は core の実行時のコードを取り込めない）", () => {
  it("データのブランチの既定と dg init の 1 行が core と同じ", () => {
    expect(DEFAULT_DATA_BRANCH).toBe(CORE_DEFAULT_DATA_BRANCH);
    for (const options of [
      {},
      { dataRemote: "git@github.com:team/kanban.git", dataBranch: "kanban" },
      { dataRemote: "kanban", newBoard: true },
      { dataRemote: "/srv/my repo; rm -rf ~", dataBranch: "a'b", newBoard: true },
      { dataRemote: "kanban", dataBranch: "=foo" },
      { dataRemote: "kanban", dataBranch: "a=b" },
      // 引用の処理は core の shellQuote の写し。= で始まる値・空の値・改行を含む値も照らす
      { remote: "=up", dataRemote: "=kanban", dataBranch: "=" },
      // 空の値は、どちらも引数ごと省く（空の値を囲む '' までは届かない）
      { remote: "", dataRemote: "", dataBranch: "" },
      { remote: "", noDataRemote: true },
      { dataRemote: "line1\nline2", dataBranch: "a\nb" },
      { remote: "up\nstream", noDataRemote: true },
      { dataRemote: "it's\n=x", dataBranch: "\n" },
      { noDataRemote: true },
      { noDataRemote: true, dataRemote: "kanban", dataBranch: "kanban", newBoard: true },
      { remote: "upstream" },
      { remote: "upstream", dataRemote: "kanban", dataBranch: "kanban", newBoard: true },
      { remote: "my remote", newBoard: true },
      { remote: "upstream", noDataRemote: true },
      { remote: "it's", noDataRemote: true, dataRemote: "kanban", newBoard: true },
    ])
      expect(initCommandLine(options)).toBe(coreInitCommandLine(options));
  });
});

/** VS Code の中（ボタンの操作を拡張ホストに頼める）の Host。acts に頼んだ操作が入る */
function vscodeHost(acts: SetupAction[] = []): Host {
  return {
    surface: "sidebar",
    open: () => {},
    show: () => {},
    copy: async () => {},
    state: createUiState(memoryBackend()),
    setupAct: async (act) => void acts.push(act),
  };
}

/** dg serve のブラウザ（拡張ホストがなく、ボタンの操作を頼めない）の Host */
function browserHost(copy: Host["copy"] = async () => {}): Host {
  return {
    surface: "sidebar",
    open: () => {},
    show: () => {},
    copy,
    state: createUiState(memoryBackend()),
  };
}

function mount(view: SetupView, host: Host = vscodeHost()) {
  const client = mockClient();
  const setup = vi.fn(async () => view);
  client.setup = setup;
  render(
    <StoreProvider client={client}>
      <HostProvider host={host}>
        <SetupChecklist view={view} />
      </HostProvider>
    </StoreProvider>,
  );
  return { client, setup };
}

/** 見出しの右の確かめ直すボタン（↻）が、題と読み上げの名前が「確かめ直す」のアイコンで、押すと確かめている間は回って押せず、終わると止まる */
async function expectRecheckIcon(setup: ReturnType<typeof mount>["setup"], view: SetupView) {
  const head = document.querySelector<HTMLElement>(".setup-head")!;
  const button = within(head).getByRole("button", { name: "確かめ直す" });
  expect(button.getAttribute("title")).toBe("確かめ直す");
  expect(button.textContent).toBe("↻");
  const icon = button.querySelector(".setup-recheck-icon")!;
  expect(icon.classList.contains("spinning")).toBe(false);
  let finish: (v: SetupView) => void = () => {};
  setup.mockImplementationOnce(() => new Promise<SetupView>((resolve) => (finish = resolve)));
  fireEvent.click(button);
  await waitFor(() => expect(icon.classList.contains("spinning")).toBe(true));
  expect((button as HTMLButtonElement).disabled).toBe(true);
  await act(async () => finish(view));
  await waitFor(() => expect(icon.classList.contains("spinning")).toBe(false));
  expect((button as HTMLButtonElement).disabled).toBe(false);
}

/** 項目の行（<li>）を名前で引く */
function row(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(".setup-item")].find((li) =>
    li.querySelector(".setup-name")!.textContent!.startsWith(name),
  );
  if (!found) throw new Error(`項目がない: ${name}`);
  return found;
}

/** 項目の中身の要素の並びを、文言の決まりの 4 つの段（状態・すること・ターミナルで行うなら・別の道）と断り書きの番号にする */
function guideOrder(guide: Element): number[] {
  let stage = 0;
  return [...guide.children].map((el) => {
    if (el.classList.contains("setup-status")) stage = 1;
    else if (el.classList.contains("setup-alt")) stage = 4;
    else if (el.classList.contains("setup-note")) stage = 5;
    else if (
      el.classList.contains("setup-slot") &&
      /^ターミナルで(行うなら|実行する)$/.test(el.textContent ?? "")
    )
      stage = 3;
    else if (stage < 2) stage = 2;
    return stage;
  });
}

describe("導入のチェックリスト（必須を満たさない間）", () => {
  it("フォルダ・OS・git・Git リポジトリ・ボードと推奨の項目を上から並べ、満たさない最初の項目にだけ状態・ボタン・コマンドを出す", () => {
    mount(setupView({ repository: { status: "unmet", fix: ["git init"] } }));
    expect(screen.getByRole("heading", { name: "deguboard を始める" })).toBeTruthy();
    expect(
      [...document.querySelectorAll(".setup-item")].map((li) => [
        li.querySelector(".setup-name")!.firstChild!.textContent,
        li.className.replace("setup-item ", ""),
      ]),
    ).toEqual([
      ["フォルダ", "ok"],
      ["OS", "ok"],
      ["git", "ok"],
      ["Git リポジトリ", "unmet"],
      ["ボード", "pending"],
      ["Skill と hooks", "pending"],
      ["dg コマンド", "pending"],
      [".claude/.gitignore", "pending"],
    ]);
    // 開くのは満たさない最初の項目だけ
    expect(document.querySelectorAll(".setup-guide")).toHaveLength(1);
    const repo = within(row("Git リポジトリ"));
    expect(repo.getByText("このフォルダは Git リポジトリではありません。")).toBeTruthy();
    // 作る場所を見せる
    expect(repo.getByText("/work/repo")).toBeTruthy();
    expect(repo.getByRole("button", { name: "このフォルダに git init する" })).toBeTruthy();
    expect(repo.getByText("git init")).toBeTruthy();
    expect(repo.getByRole("button", { name: "git init をコピー" })).toBeTruthy();
    // 印は読み上げでも分かる
    expect(repo.getByRole("img", { name: "満たしていない" })).toBeTruthy();
    expect(within(row("ボード")).getByRole("img", { name: "まだ確かめていない" })).toBeTruthy();
  });

  it("ボタンを押すと拡張ホストに操作を頼む。別の道のボタンも同じ", () => {
    const acts: SetupAction[] = [];
    mount(setupView({ repository: { status: "unmet", fix: ["git init"] } }), vscodeHost(acts));
    fireEvent.click(screen.getByRole("button", { name: "このフォルダに git init する" }));
    fireEvent.click(screen.getByRole("button", { name: "フォルダを開き直す" }));
    expect(acts).toEqual(["gitInit", "openFolder"]);
  });

  it("確かめるフォルダがないときは、git init を勧めずに、フォルダがないことと確かめたパスを出す（t1564）", () => {
    const acts: SetupAction[] = [];
    mount(setupView({ repository: { status: "unmet", state: "no_directory" } }), vscodeHost(acts));
    const repo = within(row("Git リポジトリ"));
    expect(repo.getByText("このフォルダがないか、フォルダではありません。")).toBeTruthy();
    expect(repo.getByText("/work/repo")).toBeTruthy();
    expect(repo.getByRole("button", { name: "もう一度確かめる" })).toBeTruthy();
    expect(repo.queryByText("git init")).toBeNull();
    expect(repo.queryByRole("button", { name: "このフォルダに git init する" })).toBeNull();
    fireEvent.click(repo.getByRole("button", { name: "フォルダを開き直す" }));
    expect(acts).toEqual(["openFolder"]);
  });

  it("手で確かめ直すボタンは、見出しの横と、直すのが人の手だけの項目の中にあり、押すと確かめ直す", async () => {
    const { setup } = mount(setupView({ git: { status: "unmet" } }));
    const before = setup.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "確かめ直す" }));
    await waitFor(() => expect(setup.mock.calls.length).toBeGreaterThan(before));
    const again = setup.mock.calls.length;
    fireEvent.click(within(row("git")).getByRole("button", { name: "もう一度確かめる" }));
    await waitFor(() => expect(setup.mock.calls.length).toBeGreaterThan(again));
  });

  it("見出しの右の確かめ直すは ↻ のアイコンのボタンで、題と読み上げの名前は「確かめ直す」、確かめている間は回る", async () => {
    const view = setupView({ repository: { status: "unmet", fix: ["git init"] } });
    const { setup } = mount(view);
    await expectRecheckIcon(setup, view);
  });

  it("dg serve のブラウザには拡張に頼むボタンがなく、コマンドをコピーするだけ。ボタンしかない別の道は出さない", async () => {
    const copy = vi.fn(async () => {});
    mount(setupView({ repository: { status: "unmet", fix: ["git init"] } }), browserHost(copy));
    expect(screen.queryByRole("button", { name: "このフォルダに git init する" })).toBeNull();
    expect(screen.queryByText("別のフォルダで使うつもりなら")).toBeNull();
    // コマンドが唯一の道なので「なら」を付けない
    expect(screen.getByText("ターミナルで実行する")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "git init をコピー" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("git init"));
  });

  it("フォルダを開いていないときは、フォルダの項目に「フォルダを開く」を出す", () => {
    const acts: SetupAction[] = [];
    mount({ ...setupView({ folder: { status: "unmet" } }), cwd: null }, vscodeHost(acts));
    expect(within(row("フォルダ")).getByText("フォルダを開いていません。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "フォルダを開く" }));
    expect(acts).toEqual(["openFolder"]);
  });
});

describe("ボードの項目（dg init がすることを先に確かめた結果）", () => {
  const board = (state: string, extra: Partial<SetupViewItem> = {}) =>
    setupView({ board: { status: "unmet", state, fix: ["dg init"], ...extra } });

  it("remote にチームのボードがあれば、取り込むボタンと dg init を出す", () => {
    const acts: SetupAction[] = [];
    mount(board("remote_board"), vscodeHost(acts));
    expect(
      screen.getByText("リモートにチームのボードがあり、このクローンにはまだ取り込んでいません。"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "チームのボードを取り込む" }));
    expect(acts).toEqual(["init"]);
    expect(screen.getByText("dg init")).toBeTruthy();
  });

  it("remote に届かないときは、ボードを作るボタンを主にせず、git の出力と確かめ直すボタンを出す。新しく作るのは条件を書いた別の道だけで、届いたら push する道と、このマシンだけに置く道を分ける", () => {
    const acts: SetupAction[] = [];
    mount(
      board("remote_unreachable", {
        fix: [],
        detail: "fatal: Could not read from remote repository.",
      }),
      vscodeHost(acts),
    );
    const item = within(row("ボード"));
    expect(item.getByText("fatal: Could not read from remote repository.")).toBeTruthy();
    expect(item.getByRole("button", { name: "もう一度確かめる" }).className).toBe("primary");
    const alts = [...row("ボード").querySelectorAll<HTMLElement>(".setup-alt")].map((el) =>
      within(el),
    );
    expect(alts).toHaveLength(2);
    const [first, local] = alts as [(typeof alts)[number], (typeof alts)[number]];
    expect(first.getByText("チームのボードがないと分かっているなら")).toBeTruthy();
    expect(first.getByText("dg init --new-board")).toBeTruthy();
    // --new-board のボードは届いたら push するので、「手元だけ」と言わない
    const now = first.getByRole("button", { name: "新しいボードを先に作る（届いたら push）" });
    expect(now.className).toBe("");
    expect(item.queryByRole("button", { name: "手元だけで新しいボードを作る" })).toBeNull();
    expect(local.getByText("ボードを push するつもりがないなら")).toBeTruthy();
    expect(local.getByText("dg init --no-data-remote")).toBeTruthy();
    fireEvent.click(now);
    fireEvent.click(local.getByRole("button", { name: "このマシンだけのボードを作る" }));
    expect(acts).toEqual(["newBoard", "localBoard"]);
  });

  it("remote にボードがないときは、共有する（既定）・このマシンだけに置く・別のリポジトリにある、から選ばせ、それぞれの下に影響を 1 行で書く。共有の道には誰でも読めることを書く", () => {
    mount(board("remote_no_board"));
    const item = within(row("ボード"));
    expect(item.getByText("ボードの置き場所を選ぶ")).toBeTruthy();
    const radios = item.getAllByRole("radio");
    expect(radios.map((r) => r.closest("label")!.textContent)).toEqual([
      "チームで共有する（リモートへ push）",
      "このマシンだけに置く（push しない）",
      "チームのボードは別のリポジトリにある",
    ]);
    expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual([true, false, false]);
    // 影響の 1 行は、道の読み上げの名前に混ぜず、説明として結ぶ
    const hints = radios.map(
      (r) => document.getElementById(r.getAttribute("aria-describedby")!)!.textContent,
    );
    expect(hints).toEqual([
      "チケットと Run の記録がリモートに載り、リポジトリを読める人は誰でも読めます。",
      "公開のリポジトリに記録を出したくないときや、チームで使う前に試すときに選びます。あとで共有に切り替えられます。",
      "そのリポジトリとブランチを入れて、ボードがあるかを確かめます。",
    ]);
  });

  it.each([
    [
      "remote_no_board",
      "このマシンだけに置く（push しない）",
      "このマシンだけのボードを作ります。リモートには push しません。",
    ],
    [
      "no_remote",
      "ボードはこのマシンだけに置く",
      "このマシンだけのボードを作ります。あとでリモートを足しても push しません。",
    ],
  ])(
    "%s で「このマシンだけ」を選ぶと、ボタンとターミナルの 1 行が dg init --no-data-remote に変わり、共有に戻すと dg init に戻る",
    (state, radio, todo) => {
      const acts: SetupAction[] = [];
      mount(board(state), vscodeHost(acts));
      const item = within(row("ボード"));
      expect(item.getByText("dg init")).toBeTruthy();
      fireEvent.click(item.getByRole("radio", { name: radio }));
      expect(item.getByText(todo)).toBeTruthy();
      expect(item.getByText("dg init --no-data-remote")).toBeTruthy();
      expect(item.queryByText("dg init")).toBeNull();
      expect(item.queryByRole("button", { name: "新しいボードを作る" })).toBeNull();
      const button = item.getByRole("button", { name: "このマシンだけのボードを作る" });
      expect(button.className).toBe("primary");
      fireEvent.click(button);
      expect(acts).toEqual(["localBoard"]);
      fireEvent.click(item.getAllByRole("radio")[0]!);
      expect(item.getByText("dg init")).toBeTruthy();
      expect(item.queryByText("dg init --no-data-remote")).toBeNull();
    },
  );

  it("コードのリモートがないときは、あとでリモートを足したらボードも push するか（既定）、このマシンだけに置くかを選ばせる", () => {
    mount(board("no_remote"));
    const item = within(row("ボード"));
    const radios = item.getAllByRole("radio");
    expect(radios.map((r) => r.closest("label")!.textContent)).toEqual([
      "あとでリモートを足したら、ボードも push する",
      "ボードはこのマシンだけに置く",
      "チームのボードは別のリポジトリにある",
    ]);
    expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual([true, false, false]);
    expect(document.getElementById(radios[0]!.getAttribute("aria-describedby")!)!.textContent).toBe(
      "コードのリモートを足すと、次の操作からボードもそのリモートに載り、リポジトリを読める人は誰でも読めます。",
    );
    // 既定の道は、あとで push することを書く（「このマシンだけ」と言わない）
    expect(
      item.getByText(
        "新しいボードを作ります。あとでコードのリモートを足すと、ボードもそのリモートへ push します。",
      ),
    ).toBeTruthy();
  });

  it("dg serve のブラウザでは、このマシンだけに置く道もコマンドだけを出す", () => {
    mount(board("remote_no_board"), browserHost());
    const item = within(row("ボード"));
    fireEvent.click(item.getByRole("radio", { name: "このマシンだけに置く（push しない）" }));
    expect(item.queryByRole("button", { name: "このマシンだけのボードを作る" })).toBeNull();
    expect(item.getByText("ターミナルで実行する")).toBeTruthy();
    expect(item.getByText("dg init --no-data-remote")).toBeTruthy();
  });

  it.each([
    ["remote_no_board", "リモートにボードはありません。", "新しいボードを作る"],
    [
      "no_remote",
      "このリポジトリにはコードのリモートがなく、取り込むチームのボードがありません。",
      "新しいボードを作る",
    ],
    [
      "local_branch",
      "このクローンにはボードのブランチがあり、その worktree がありません。",
      "ボードの worktree を作り直す",
    ],
  ])("%s は状態の文と、dg init を実行するボタンを出す", (state, status, button) => {
    const acts: SetupAction[] = [];
    mount(board(state), vscodeHost(acts));
    expect(screen.getByText(status)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(acts).toEqual(["init"]);
  });

  it.each([
    ["data_remote_missing", "データのリモートに渡した名前のリモートが、このクローンにありません。"],
    ["data_branch_invalid", "データのブランチに渡した名前を、dg init が受け付けません。"],
  ])("%s は直すコマンドがないので、状態の文と確かめ直すボタンだけを出す", (state, status) => {
    mount(board(state, { fix: [] }));
    expect(screen.getByText(status)).toBeTruthy();
    expect(within(row("ボード")).getByRole("button", { name: "もう一度確かめる" })).toBeTruthy();
    expect(screen.queryByText("ターミナルで行うなら")).toBeNull();
  });
});

describe("ボードの項目で別のリポジトリのボードを指定する", () => {
  const SOURCE = { dataRemote: "git@github.com:team/kanban.git", dataBranch: "deguboard" };

  /**
   * 確かめ直した結果を描き直すチェックリスト（store.setup を描く）。setup は board を付けて頼まれると next を返し、
   * 拡張ホストに頼んだ操作は acts に [操作, データの置き場所] で入る
   */
  function mountLive(first: SetupView, next: SetupView) {
    const acts: [SetupAction, unknown][] = [];
    const host: Host = {
      ...vscodeHost(),
      setupAct: async (act, board) => void acts.push([act, board]),
    };
    const client = mockClient();
    const setup = vi.fn(async (options?: { board?: unknown }) => (options?.board ? next : first));
    client.setup = setup;
    function Live() {
      const store = useStore();
      return <SetupChecklist view={store.setup ?? first} />;
    }
    render(
      <StoreProvider client={client}>
        <HostProvider host={host}>
          <Live />
        </HostProvider>
      </StoreProvider>,
    );
    return { acts, setup };
  }

  const board = (state: string, extra: Partial<SetupViewItem> = {}) =>
    setupView({ board: { status: "unmet", state, fix: ["dg init"], ...extra } });

  it("remote にボードがないときは、新しく作るか別のリポジトリかを選ばせ、別のリポジトリを選ぶと入れた値で確かめ直し、--data-remote・--data-branch 付きで dg init する", async () => {
    const fix = [`dg init --data-remote ${SOURCE.dataRemote} --data-branch deguboard`];
    const { acts, setup } = mountLive(board("remote_no_board"), board("remote_board", { fix }));
    const item = within(row("ボード"));
    // 既定は共有する道で、新しく作るボタンを出す
    expect(item.getByRole("radio", { name: "チームで共有する（リモートへ push）" })).toHaveProperty(
      "checked",
      true,
    );
    expect(item.getByRole("button", { name: "新しいボードを作る" })).toBeTruthy();
    fireEvent.click(item.getByRole("radio", { name: "チームのボードは別のリポジトリにある" }));
    // 別のリポジトリを選んだ間は、新しく作るボタンを出さない
    expect(item.queryByRole("button", { name: "新しいボードを作る" })).toBeNull();
    const check = item.getByRole("button", { name: "このリポジトリを確かめる" });
    expect(check).toHaveProperty("disabled", true);
    fireEvent.change(
      item.getByRole("textbox", { name: "データのリポジトリ（URL か remote 名）" }),
      {
        target: { value: ` ${SOURCE.dataRemote} ` },
      },
    );
    expect(item.getByRole("textbox", { name: "ブランチ" })).toHaveProperty("value", "deguboard");
    // 確かめる前でも、ターミナルで打つ 1 行を見せる
    expect(item.getByText(fix[0]!)).toBeTruthy();
    fireEvent.click(check);
    await waitFor(() => expect(setup).toHaveBeenCalledWith({ board: SOURCE }));
    const after = within(row("ボード"));
    await waitFor(() =>
      expect(
        after.getByText(
          "データのリポジトリにチームのボードがあり、このクローンにはまだ取り込んでいません。",
        ),
      ).toBeTruthy(),
    );
    fireEvent.click(after.getByRole("button", { name: "チームのボードを取り込む" }));
    expect(acts).toEqual([["init", SOURCE]]);
    expect(after.getByText(fix[0]!)).toBeTruthy();
  });

  it("入れた値を確かめた結果が dg init の受け付けない値なら、その状態を出し、値を直すかコードのリモートに戻れる", async () => {
    const { setup } = mountLive(board("no_remote"), board("data_remote_missing", { fix: [] }));
    const item = within(row("ボード"));
    fireEvent.click(item.getByRole("radio", { name: "チームのボードは別のリポジトリにある" }));
    fireEvent.change(
      item.getByRole("textbox", { name: "データのリポジトリ（URL か remote 名）" }),
      {
        target: { value: "kanban" },
      },
    );
    fireEvent.change(item.getByRole("textbox", { name: "ブランチ" }), { target: { value: "" } });
    fireEvent.click(item.getByRole("button", { name: "このリポジトリを確かめる" }));
    // ブランチを空にすれば --data-branch を付けない（dg init の既定）
    await waitFor(() => expect(setup).toHaveBeenCalledWith({ board: { dataRemote: "kanban" } }));
    const after = within(row("ボード"));
    await waitFor(() =>
      expect(
        after.getByText("データのリモートに渡した名前のリモートが、このクローンにありません。"),
      ).toBeTruthy(),
    );
    expect(
      after.getByRole("textbox", { name: "データのリポジトリ（URL か remote 名）" }),
    ).toHaveProperty("value", "kanban");
    const calls = setup.mock.calls.length;
    fireEvent.click(after.getByRole("button", { name: "コードのリモートのボードを使う" }));
    await waitFor(() => expect(setup.mock.calls.length).toBeGreaterThan(calls));
    expect(setup.mock.calls.at(-1)).toEqual([undefined]);
  });

  it("remote にボードがあるときも、条件を書いた別の道としてデータのリポジトリを指定できる", async () => {
    const { acts, setup } = mountLive(
      board("remote_board"),
      board("remote_board", { fix: [`dg init --data-remote ${SOURCE.dataRemote}`] }),
    );
    const alt = within(row("ボード").querySelector<HTMLElement>(".setup-alt")!);
    expect(alt.getByText("使うボードが別のリポジトリにあるなら")).toBeTruthy();
    // 主の道は取り込むボタンで、別の道は開くまで入力を出さない
    expect(
      within(row("ボード")).getByRole("button", { name: "チームのボードを取り込む" }).className,
    ).toBe("primary");
    expect(alt.queryByRole("textbox")).toBeNull();
    fireEvent.click(alt.getByRole("button", { name: "データのリポジトリを指定する" }));
    fireEvent.change(alt.getByRole("textbox", { name: "データのリポジトリ（URL か remote 名）" }), {
      target: { value: SOURCE.dataRemote },
    });
    fireEvent.click(alt.getByRole("button", { name: "このリポジトリを確かめる" }));
    await waitFor(() => expect(setup).toHaveBeenCalledWith({ board: SOURCE }));
    await waitFor(() => expect(screen.getByText("確かめたデータのリポジトリ")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "チームのボードを取り込む" }));
    expect(acts).toEqual([["init", SOURCE]]);
  });

  it("指定をフォルダごとに持つ入口（VS Code 拡張）には、指定し直したときだけ指定を送り（コードのリモートに戻すと null）、確かめ直しでは送らない", async () => {
    // 拡張ホストを写す：指定を持ち、board を付けない要求にはその指定で確かめ、結果に確かめた指定を付ける
    let held: SetupBoardSource | undefined;
    const client = mockClient();
    const setup = vi.fn(async (options?: SetupOptions) => {
      if (options?.board !== undefined) held = options.board ?? undefined;
      return { ...board(held ? "remote_board" : "remote_no_board"), board: held ?? null };
    });
    client.setup = setup;
    let recheck: () => Promise<void> = async () => {};
    function Live() {
      const store = useStore();
      recheck = store.recheckSetup;
      return <SetupChecklist view={store.setup ?? { ...board("remote_no_board"), board: null }} />;
    }
    render(
      <StoreProvider client={client}>
        <HostProvider host={vscodeHost()}>
          <Live />
        </HostProvider>
      </StoreProvider>,
    );
    const item = within(row("ボード"));
    fireEvent.click(item.getByRole("radio", { name: "チームのボードは別のリポジトリにある" }));
    fireEvent.change(
      item.getByRole("textbox", { name: "データのリポジトリ（URL か remote 名）" }),
      {
        target: { value: SOURCE.dataRemote },
      },
    );
    fireEvent.click(item.getByRole("button", { name: "このリポジトリを確かめる" }));
    await waitFor(() => expect(setup).toHaveBeenLastCalledWith({ board: SOURCE }));
    await waitFor(() => expect(screen.getByText("確かめたデータのリポジトリ")).toBeTruthy());
    await act(async () => void (await recheck()));
    expect(setup.mock.calls.at(-1)).toEqual([undefined]);
    expect(held).toEqual(SOURCE);
    fireEvent.click(screen.getByRole("button", { name: "コードのリモートのボードを使う" }));
    await waitFor(() => expect(setup).toHaveBeenLastCalledWith({ board: null }));
    expect(held).toBeUndefined();
  });
});

describe("推奨の項目（帯から開いたとき）", () => {
  it("必須を 1 行にまとめ、推奨の満たさない項目をすべて開く。画面の中に戻るボタンはない", () => {
    mount(
      setupView({
        skills_hooks: { status: "unmet", fix: ["dg hooks install", "dg skill install"] },
        dg_command: {
          status: "unmet",
          state: "missing",
          params: { link: "/home/u/.local/bin/dg" },
        },
      }),
    );
    expect(screen.getByRole("heading", { name: "セットアップ" })).toBeTruthy();
    expect(screen.getByText("必須の 5 項目")).toBeTruthy();
    expect(screen.getByText("推奨")).toBeTruthy();
    expect(document.querySelectorAll(".setup-guide")).toHaveLength(2);
    expect(
      within(row("Skill と hooks")).getByRole("img", { name: "推奨の項目が未完了" }),
    ).toBeTruthy();
    expect(
      within(row(".claude/.gitignore")).getByRole("img", { name: "満たしている" }),
    ).toBeTruthy();
    // 行き来はタイトル行のアイコンとタブでする（app.tsx）
    expect(screen.queryByRole("button", { name: "いつもの画面に戻る" })).toBeNull();
  });

  it("満たした推奨の項目も ✓ と値付きで並べ、開かない", () => {
    mount(
      setupView({
        skills_hooks: { status: "unmet", fix: ["dg hooks install", "dg skill install"] },
        dg_command: { status: "ok", value: "1.4.0" },
      }),
    );
    const dg = row("dg コマンド");
    expect(within(dg).getByRole("img", { name: "満たしている" }).textContent).toBe("✓");
    expect(dg.querySelector(".setup-value")!.textContent).toBe("1.4.0");
    expect(dg.querySelector(".setup-guide")).toBeNull();
    expect(
      within(row(".claude/.gitignore")).getByRole("img", { name: "満たしている" }).textContent,
    ).toBe("✓");
    expect(
      [...document.querySelectorAll(".setup-items")[1]!.querySelectorAll(".setup-item")].map((li) =>
        li.className.replace("setup-item ", ""),
      ),
    ).toEqual(["recommended", "ok", "ok"]);
  });

  it("見出しの確かめ直すは、必須を満たした後の画面でも ↻ のアイコンで、確かめている間は回る", async () => {
    const view = setupView({ skills_hooks: { status: "unmet", fix: ["dg hooks install"] } });
    const { setup } = mount(view);
    await expectRecheckIcon(setup, view);
  });

  it("Skill と hooks は、入れるボタンと core が返したコマンドを出す。上書き（--force）しかないときはボタンを出さず、コマンドだけにする", () => {
    const acts: SetupAction[] = [];
    mount(
      setupView({
        skills_hooks: { status: "unmet", fix: ["dg hooks install", "dg skill install"] },
      }),
      vscodeHost(acts),
    );
    expect(screen.getByText("このマシンに dg の Skill と hooks が入っていません。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skill と hooks を入れる" }));
    expect(acts).toEqual(["installSkillsHooks"]);
    expect(screen.getByText("dg hooks install")).toBeTruthy();
    expect(screen.getByText("dg skill install")).toBeTruthy();

    cleanup();
    mount(
      setupView({
        skills_hooks: { status: "unmet", fix: ["dg skill install --personal --force"] },
      }),
    );
    expect(
      screen.getByText(
        "このマシンの dg の Skill と hooks に、入っていないものか古いものがあります。",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Skill と hooks を入れる" })).toBeNull();
    expect(screen.getByText("dg skill install --personal --force")).toBeTruthy();
  });

  it("Skill と hooks を満たした行にだけ、エージェントの指示を書く案内を 1 行添え、VS Code の中では Walkthrough のステップを開く", () => {
    const acts: SetupAction[] = [];
    mount(setupView({ dg_command: { status: "ok", value: "1.8.0" } }), vscodeHost(acts));
    const skills = row("Skill と hooks");
    const hints = skills.querySelectorAll(".setup-instructions");
    expect(hints).toHaveLength(1);
    expect(hints[0]!.textContent).toContain(
      "エージェントの指示（CLAUDE.md・AGENTS.md）に数行を書くと、Skill を通らない依頼もチケットで進みます。",
    );
    fireEvent.click(within(skills).getByRole("button", { name: "書き方を開く" }));
    expect(acts).toEqual(["openInstructions"]);
    // ほかの項目の行には出さない
    expect(document.querySelectorAll(".setup-instructions")).toHaveLength(1);
    // 案内は状態ではない：項目は満たしたまま（✓）で、中身（setup-guide）を開かない
    expect(within(skills).getByRole("img", { name: "満たしている" })).toBeTruthy();
    expect(skills.querySelector(".setup-guide")).toBeNull();
  });

  it("dg serve のブラウザでは、エージェントの指示の案内は usage.md の節へのリンクになる", () => {
    mount(setupView(), browserHost());
    const link = within(row("Skill と hooks")).getByRole("link", { name: "書き方を開く" });
    expect(link.getAttribute("href")).toBe(INSTRUCTIONS_DOC_URL);
    expect(INSTRUCTIONS_DOC_URL).toMatch(/docs\/usage\.md#write-the-agent-instructions$/);
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("Skill と hooks を満たさない間は、エージェントの指示の案内を出さない", () => {
    mount(setupView({ skills_hooks: { status: "unmet", fix: ["dg skill install"] } }));
    expect(document.querySelector(".setup-instructions")).toBeNull();
    cleanup();
    // 必須を満たさない間は Skill と hooks を確かめない（待ち）ので出さない
    mount(setupView({ board: { status: "unmet", state: "", fix: ["dg init"] } }));
    expect(document.querySelector(".setup-instructions")).toBeNull();
  });

  it("dg コマンドは、PATH にないときは入れるボタンを、張ったが PATH にないときは足す 1 行を、メジャー版が違うときは両方の版を出す", () => {
    const acts: SetupAction[] = [];
    const dg = (item: Partial<SetupViewItem>) =>
      setupView({ dg_command: { status: "unmet", ...item } });
    mount(dg({ state: "missing", params: { link: "/home/u/.local/bin/dg" } }), vscodeHost(acts));
    expect(
      screen.getByText("PATH に dg がなく、ターミナルとエージェントから dg を呼べません。"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "dg コマンドを入れる" }));
    expect(acts).toEqual(["installDg"]);

    cleanup();
    mount(
      dg({
        state: "not_on_path",
        fix: ["export PATH=$HOME/.local/bin:$PATH"],
        params: { link: "/home/u/.local/bin/dg", dir: "/home/u/.local/bin" },
      }),
    );
    expect(
      screen.getByText(
        "/home/u/.local/bin/dg は張ってありますが、/home/u/.local/bin が PATH にないため、ターミナルとエージェントから dg を呼べません。",
      ),
    ).toBeTruthy();
    expect(screen.getByText("export PATH=$HOME/.local/bin:$PATH")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "dg コマンドを入れる" })).toBeNull();

    cleanup();
    mount(dg({ state: "major_mismatch", params: { version: "2.0.1", core: "1.4.0" } }));
    expect(
      screen.getByText("PATH の dg（2.0.1）のメジャー版が、拡張の dg（1.4.0）と違います。"),
    ).toBeTruthy();

    cleanup();
    mount(
      dg({
        state: "occupied",
        params: { link: "/home/u/.local/bin/dg", target: "/src/deguboard/packages/cli/bin/dg.js" },
      }),
    );
    expect(
      screen.getByText(
        "/home/u/.local/bin/dg はすでにあり、deguboard の起動ファイルではなく /src/deguboard/packages/cli/bin/dg.js を指しているため、dg コマンドを入れられません。",
      ),
    ).toBeTruthy();
  });

  it(".claude/.gitignore は、コミットするコマンドを出すだけで、ボタンを出さない（作業ブランチに勝手にコミットしない）", () => {
    const fix = [
      "git add .claude/.gitignore",
      'git commit -m "Ignore the files dg installs on each machine" .claude/.gitignore',
    ];
    mount(setupView({ gitignore: { status: "unmet", fix } }));
    const item = within(row(".claude/.gitignore"));
    expect(item.getByText(".claude/.gitignore にコミットしていない変更があります。")).toBeTruthy();
    for (const command of fix) expect(item.getByText(command)).toBeTruthy();
    expect(
      item.queryAllByRole("button").filter((b) => !b.classList.contains("copy-button")),
    ).toEqual([]);
  });
});

describe("満たさない項目の文言の決まり", () => {
  /** 満たさない項目のすべての形（項目と state の組） */
  const UNMET: Partial<Record<SetupViewItem["id"], Partial<SetupViewItem>>>[] = [
    { folder: { status: "unmet" } },
    { os: { status: "unmet", params: { platform: "win32" } } },
    { git: { status: "unmet", detail: "git --version failed" } },
    { repository: { status: "unmet", fix: ["git init"] } },
    ...[
      "remote_board",
      "remote_no_board",
      "no_remote",
      "local_branch",
      "data_remote_missing",
      "data_branch_invalid",
      "",
    ].map((state) => ({ board: { status: "unmet" as const, state, fix: ["dg init"] } })),
    { board: { status: "unmet", state: "remote_unreachable", detail: "fatal: unreachable" } },
    { skills_hooks: { status: "unmet", fix: ["dg hooks install", "dg skill install"] } },
    { skills_hooks: { status: "unmet", fix: ["dg skill install --force"] } },
    ...["missing", "occupied", "major_mismatch", "error"].map((state) => ({
      dg_command: { status: "unmet" as const, state, detail: "x" },
    })),
    {
      dg_command: {
        status: "unmet",
        state: "not_on_path",
        fix: ["export PATH=$HOME/.local/bin:$PATH"],
      },
    },
    { gitignore: { status: "unmet", fix: ["git add .claude/.gitignore"] } },
  ];

  it("どの項目も、状態 → すること → ターミナルで行うなら → 条件を書いた別の道、の順に並べる（VS Code と dg serve の両方）", () => {
    for (const host of [vscodeHost, browserHost]) {
      for (const changes of UNMET) {
        mount(setupView(changes), host());
        const guides = [...document.querySelectorAll(".setup-guide")];
        expect(guides.length).toBeGreaterThan(0);
        for (const guide of guides) {
          const order = guideOrder(guide);
          // 先頭は状態で、段は後ろへしか進まない
          expect(order[0]).toBe(1);
          expect(order).toEqual([...order].sort((a, b) => a - b));
          expect(order.filter((stage) => stage === 1)).toHaveLength(1);
        }
        cleanup();
      }
    }
  });

  it("状態は事実の 1 文で、質問にしない。別の道は「〜なら」の条件を書く", () => {
    for (const changes of UNMET) {
      const view = setupView(changes);
      for (const item of view.items.filter((i) => i.status === "unmet")) {
        const guide = guideOf(item, view);
        // 文の終わり（。）は末尾の 1 つだけで、問いかけ（？・か。）で終わらない
        expect(guide.status.match(/。/g)).toHaveLength(1);
        expect(guide.status).toMatch(/[^か？?]。$/);
        for (const alt of guide.alts ?? []) expect(alt.when).toMatch(/なら$/);
      }
    }
  });

  it("新しく作る状態でこのマシンだけに置く道を選んだときも、状態は同じ事実の 1 文", () => {
    for (const state of ["remote_no_board", "no_remote"]) {
      const view = setupView({ board: { status: "unmet", state, fix: ["dg init"] } });
      const item = view.items.find((i) => i.id === "board")!;
      expect(boardGuide(item, null, "local").status).toBe(boardGuide(item).status);
    }
  });

  it("OS の項目は、Windows（win32）のときだけ WSL 拡張で WSL 側のフォルダを開き直す文にし、ほかの OS の文は変えない", () => {
    const osGuide = (platform: string) => {
      const view = setupView({ os: { status: "unmet", params: { platform } } });
      return guideOf(
        view.items.find((i) => i.id === "os")!,
        view,
      );
    };
    expect(osGuide("win32").todo).toBe(
      "WSL 拡張で、WSL 側のフォルダ（例: ~ の下）を開き直します。",
    );
    expect(osGuide("freebsd").todo).toBe(
      "WSL か Remote（SSH・Dev Containers）で、Linux か macOS のフォルダを開き直します。",
    );
    expect(osGuide("win32").status).toBe(osGuide("freebsd").status.replace("freebsd", "win32"));
  });
});
