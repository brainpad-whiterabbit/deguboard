// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, INFO_NOTICE_MS } from "./app.js";
import { PICK_SETTLE_MS } from "./components/inline-edit.js";
import { ClientError, type SetupOptions } from "./client/http.js";
import { formatShortTime } from "./components/date-time.js";
import { formatTime } from "./components/timeline.js";
import type { WebviewClient } from "./client/webview.js";
import {
  NO_DATA_REMOTE as CORE_NO_DATA_REMOTE,
  type SetupBoardSource,
  type WebviewEvent,
} from "@deguboard/core";
import { HostBridge, HostProvider, showsSetupBand, type Host } from "./host.js";
import { parseRoute, type Route } from "./router.js";
import { localOnlyOf, NO_DATA_REMOTE, STATUS_POLL_MS, StoreProvider } from "./store.js";
import {
  boardFixture,
  fixture,
  iteration,
  iterationDetail,
  mockClient,
  plan,
  runSummary,
  setupView,
  ticket,
} from "./test-helpers.js";

/** カンバンのテストの client（チケットを active の Iteration に入れた fixture） */
const boardClient = () => mockClient(boardFixture());
import type { RunSummary, RunView, TicketRunsView, WorkflowView } from "./types.js";

/** run.recent の 1 件（runs は新しい順）。total を省けば runs の件数 */
function ticketRuns(
  ticketId: TicketRunsView["ticket"],
  runs: RunSummary[],
  total = runs.length,
): TicketRunsView {
  return { ticket: ticketId, total, running: runs.some((r) => r.running), runs };
}

/** 実行中の Run の要約（今の 12 分前に始めた implement） */
const runningSummary = (partial: Partial<RunSummary> = {}) =>
  runSummary({ running: true, started_at: "2026-11-04T11:48:00Z", ...partial });

/** 実行中の Run が 1 回だけあるチケットの run.recent の 1 件 */
const runningOf = (ticketId: TicketRunsView["ticket"]) => ticketRuns(ticketId, [runningSummary()]);
import {
  createUiState,
  memoryBackend,
  SETUP_BAND_DISMISSED_KEY,
  type UiState,
} from "./ui-state.js";

// 履歴の日付の書き方は今に依るので、今を固定する（Date だけ。個別に timer を使う試験は自分で入れ替える）
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-04T12:00:00Z") });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.location.hash = "";
  window.localStorage.clear();
});

/** surface を指定した Host。見た目の状態はテストごとのメモリ */
function hostOf(
  surface: Host["surface"],
  open: (route: Route) => void = () => {},
  show: (route: Route) => void = () => {},
): Host {
  return { surface, open, show, copy: async () => {}, state: createUiState(memoryBackend()) };
}

/** VS Code の拡張ホストの中の Host（推奨の項目の帯は、拡張ホストの中の左パネルにだけ出る） */
function extensionHost(surface: Host["surface"] = "sidebar"): Host {
  return { ...hostOf(surface), extension: true };
}

/** 左パネルのカンバンの Epic・担当の絞り込みの欄（漏斗）を開いた Host */
function boardFiltersOpen(): Host {
  const host = hostOf("sidebar");
  host.state.set("board.filters", true);
  return host;
}

/** cache は StoreProvider の置き場。本物の Webview と同じく見た目の状態（host.state）を渡すと、帯を出さないと決めたことを store も読む */
function mount(client = mockClient(), host?: Host, cache?: UiState) {
  const app = host ? (
    <HostProvider host={host}>
      <App />
    </HostProvider>
  ) : (
    <App />
  );
  render(
    <StoreProvider
      client={client}
      cache={cache}
      setupBand={host !== undefined && showsSetupBand(host)}
    >
      {app}
    </StoreProvider>,
  );
  return client;
}

/**
 * 拡張ホストとの接続の代わりを挟んで描く。HostBridge が購読した相手に event を送れるよう、返す関数で event の送り口を取る。
 * 既定は readRunning の左パネル
 */
function mountWithBridge(
  client: ReturnType<typeof mockClient>,
  {
    surface = "sidebar",
    readRunning = true,
    host = hostOf(surface),
    cache,
  }: { surface?: "sidebar" | "panel"; readRunning?: boolean; host?: Host; cache?: UiState } = {},
) {
  let send: ((event: WebviewEvent) => void) | undefined;
  const bridge: WebviewClient = {
    run: (name, input) => client.run(name, input),
    status: () => client.status(),
    open: async () => {},
    show: async () => {},
    copy: async () => {},
    terminals: async () => [],
    sendToTerminal: async () => null,
    setup: async () => ({ ready: true, items: [], cwd: null }),
    setupAct: async () => {},
    uninstallPreview: async (personal) => ({ personal, removes: [], keeps: [], blockers: [] }),
    onEvent: (listener) => {
      send = listener;
      return () => (send = undefined);
    },
  };
  render(
    <StoreProvider
      client={client}
      cache={cache}
      readRunning={readRunning}
      setupBand={showsSetupBand(host)}
    >
      <HostProvider host={host}>
        <HostBridge client={bridge} />
        <App />
      </HostProvider>
    </StoreProvider>,
  );
  return () => send!;
}

/**
 * 拡張ホストからの event を、画面が落ち着いてから送り、それで始まる読み直し・描画・effect・hashchange が終わるまで待つ。
 * reload・setup の event は、読み直しか確かめ直しを始め、その結果を前の描画の effect や hashchange で決まった状態に重ねるので、
 * 表示を待った直後でもどれも act(() => send()(event)) ではなくこれで送る。直後の reload の結果が hashchange に依る toggle（必須のチェックリストの間の toggle）もこれで送る。
 * ほかの toggle と navigate は、router の toggleRoute か代入でハッシュを同期に書き換えるだけで、受け手の版にも前の描画の effect にも依らないので、
 * 同期の act で送り、ハッシュはその場で確かめ、画面はその後の findBy・waitFor で待つ。
 * findBy・waitFor は DOM に出たことしか待たない。CPU を取り合って描画が 5ms を超えると、React はその描画の passive effect
 * を次の setImmediate に回すので、DOM を見てすぐ送った event はその effect より先に届く
 * （最新の reload・onSetupEvent と入力欄の開閉は HostBridge が layout effect で写すので、effect を待たなくても届く。host-bridge.test.tsx）。
 * jsdom の hashchange も setImmediate で届くので、toggle の直後に送った reload の結果が、ハッシュの変化より先に描かれることがある。
 * async の act は、先に積まれた setImmediate を済ませ、中で起きた更新と effect を残さず流してから返る
 */
async function deliver(send: () => (event: WebviewEvent) => void, event: WebviewEvent) {
  await act(async () => {});
  await act(async () => send()(event));
}

/** 左パネルのカンバンのチケットの行を題で引く（Plan の帯にも同じ題が出るので、行の題と一致するものだけ） */
function kanbanRowOf(title: string): Element {
  return [...document.querySelectorAll(".ticket-row")].find(
    (r) => r.querySelector(".row-title")!.textContent === title,
  )!;
}

/** frontend を web に統合した語彙（web を持つ行はまだない） */
const MERGED_FRONTEND_LABELS = {
  state: "on" as const,
  axes: [{ name: "area", description: "部分", labels: [] }],
  merged: [
    {
      name: "frontend",
      axis: "area",
      description: "前の名前",
      merged_into: "web",
      merged_at: "2026-01-02T00:00:00Z",
    },
  ],
};

describe("画面", () => {
  it("カンバンは Workflow の表示名の 4 列で、チケットを Status の列に出す。中止は 0 件なら出さない", async () => {
    mount(boardClient());
    await screen.findByText("ログイン");
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["Todo1", "In Progress1", "Code Review0", "Done1"]);
    expect(screen.queryByText("Abandoned")).toBeNull();
    expect(screen.queryByLabelText("abandoned を出す")).toBeNull();
  });

  describe("Status の表示名は、既定のまま（workflow.show の default_labels と同じ文）なら日本語で、書き換えたもの（review の Code Review）は書いたまま出す", () => {
    /** workflow.show に、labels を書き換えていなければ出る表示名（core の既定）を添える client */
    const withDefaultLabels = (client: ReturnType<typeof mockClient>) => {
      const show = client.handlers["workflow.show"]!;
      client.handlers["workflow.show"] = (input) => ({
        ...(show(input) as WorkflowView),
        default_labels: {
          todo: "Todo",
          in_progress: "In Progress",
          review: "Review",
          done: "Done",
          abandoned: "Abandoned",
        },
      });
      return client;
    };

    it("カンバンの節の見出し", async () => {
      mount(withDefaultLabels(boardClient()));
      await screen.findByText("ログイン");
      await waitFor(() =>
        expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
          "未着手1",
          "作業中1",
          "Code Review0",
          "完了1",
        ]),
      );
    });
    it("バックログの Status の絞り込み", async () => {
      window.location.hash = "#/backlog";
      mount(withDefaultLabels(mockClient()));
      await screen.findByText("API");
      fireEvent.click(screen.getByTitle("Status・優先度・ラベル・担当で絞り込む"));
      // 絞り込みの Status の欄（Status の選択肢を持つ select）
      const select = [...document.querySelectorAll(".backlog-filters select")].find((s) =>
        s.querySelector('option[value="in_progress"]'),
      ) as HTMLSelectElement;
      await waitFor(() =>
        expect([...select.options].map((o) => o.textContent)).toEqual([
          "すべて",
          "未着手",
          "作業中",
          "Code Review",
        ]),
      );
    });
    it("チケット詳細の Status と経過", async () => {
      window.location.hash = "#/tickets/t2";
      const client = withDefaultLabels(mockClient());
      client.handlers["history"] = () => ({
        events: [
          {
            kind: "ticket",
            id: "t2",
            commit: "c1",
            author: "eiki",
            subject: "s",
            type: "changed",
            at: "2026-11-01T01:00:00Z",
            changes: [{ field: "status", from: "todo", to: "in_progress" }],
          },
        ],
        shallow: false,
        incomplete: [],
      });
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "API" });
      await waitFor(() =>
        expect(
          [...document.querySelectorAll(".timeline-list .timeline-text")].map((e) => e.textContent),
        ).toEqual(["未着手 → 作業中"]),
      );
      expect(screen.getAllByRole("img", { name: "作業中" }).length).toBeGreaterThan(0);
      expect(screen.queryByText("In Progress")).toBeNull();
    });
  });

  it("開いた Iteration がなければ、列も帯も出さず、開いた Iteration がないこととバックログへの案内を出す。作るボタンは出さない。「すべて」は選べる", async () => {
    const client = mockClient(
      fixture({ iterations: [iteration({ id: "s1", name: "昔", status: "closed" })] }),
    );
    client.data.tickets[0]!.iteration = "s1";
    client.data.plans.push(plan({ id: "p1", tickets: ["t1"], status: "closed" }));
    mount(client, hostOf("sidebar"));
    await screen.findByText(/開いた Iteration（planned・active）はない/);
    expect(document.querySelector(".board")).toBeNull();
    expect(document.querySelector(".plan-band")).toBeNull();
    expect(screen.queryByText("ログイン")).toBeNull();
    const guide = document.querySelector(".board-empty")!;
    expect(guide.querySelector("a")!.getAttribute("href")).toBe("#/backlog");
    // Iteration を作るのはエージェントに頼む（UI-7）ので、作るボタンは出さない
    expect(screen.queryByRole("button", { name: "+ Iteration を作る" })).toBeNull();
    expect(guide.querySelector("button")).toBeNull();
    const chips = [...document.querySelectorAll(".iteration-chip")].map((c) => c.textContent);
    expect(chips).toEqual(["すべて0/0"]);
    expect(document.querySelector(".status-band")).toBeNull();
  });

  it("中止のチケットがあるときだけ、畳んだ「中止」の列を完了の右（最後）に出す", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t9", title: "やめた", status: "abandoned", iteration: "s0" }),
    );
    mount(client);
    await screen.findByText("ログイン");
    const columns = [...document.querySelectorAll<HTMLDetailsElement>(".board > details.column")];
    expect(columns.map((c) => c.dataset.status)).toEqual([
      "todo",
      "in_progress",
      "review",
      "done",
      "abandoned",
    ]);
    const section = columns.at(-1)!;
    expect(section.open).toBe(false);
    expect(section.querySelector("h2")!.textContent).toBe("Abandoned1");
  });

  it("カンバンの見出しの Epic の札は、選んでいる範囲のチケットがある開いた Epic だけ。閉じた Epic は選んでいるときだけ残す", async () => {
    const client = boardClient();
    client.data.epics = [
      ...client.data.epics,
      { ...client.data.epics[0]!, id: "e8", title: "空", status: "open" },
      { ...client.data.epics[0]!, id: "e9", title: "済んだ", status: "closed" },
    ];
    client.data.tickets[2]!.epic = "e9";
    mount(client);
    await screen.findByText("API");
    const chips = () =>
      [...document.querySelectorAll(".epic-chips .chip")].map((c) => c.textContent);
    // チケットのない開いた Epic（e8）と閉じた Epic（e9）は出さない。なしの件数は範囲の Epic のないチケット
    expect(chips()).toEqual(["e1", "なし 1"]);
    act(() => {
      window.location.hash = "#/board?epic=e9";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(chips()).toEqual(["e1", "e9", "なし 1"]));
    expect(screen.getByRole("button", { name: "e9 済んだ" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("Epic の札で絞れ、もう一度押すと外れる。担当者は漏斗の欄で絞り、旧 ID は @ の前だけを出し、担当者のないものは「なし」", async () => {
    const client = boardClient();
    client.data.tickets[1]!.assignee = "eiki@laptop";
    mount(client, boardFiltersOpen());
    await screen.findByText("API");
    const e1 = () => screen.getByRole("button", { name: "e1 最初の版" });
    fireEvent.click(e1());
    expect(window.location.hash).toBe("#/board?epic=e1");
    await waitFor(() => expect(screen.queryByText("ログイン")).toBeNull());
    expect(screen.getByText("API")).toBeTruthy();
    fireEvent.click(e1());
    await screen.findByText("ログイン");
    expect(window.location.hash).not.toContain("epic");
    const who = screen.getByLabelText("担当");
    expect([...who.querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "すべて",
      "eiki",
      "なし",
    ]);
    fireEvent.change(who, { target: { value: "-" } });
    expect(window.location.hash).toBe("#/board?assignee=-");
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    expect(screen.getByText("ログイン")).toBeTruthy();
  });

  it("バックログは done を除いて出し、検索で絞れる", async () => {
    window.location.hash = "#/backlog";
    mount();
    await screen.findByText("API");
    expect(screen.queryByText("ログイン")).toBeNull();
    fireEvent.change(screen.getByLabelText("検索"), { target: { value: "web" } });
    expect(screen.queryByText("API")).toBeNull();
    expect(screen.getByText("画面")).toBeTruthy();
  });

  it("バックログの Epic の札は番号だけを出し、題と進みはツールチップと読み上げの名前で読める。絞っている札のツールチップは外す文を添える", async () => {
    window.location.hash = "#/backlog";
    mount(mockClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const chip = () => screen.getByRole("button", { name: "e1 最初の版" });
    expect(chip().textContent).toBe("e1");
    expect(chip().getAttribute("title")).toBe("e1 最初の版・完了 0/1");
    fireEvent.click(chip());
    expect(chip().getAttribute("aria-pressed")).toBe("true");
    expect(chip().getAttribute("title")).toBe("e1 最初の版・完了 0/1。押すと絞り込みを外す");
    fireEvent.click(chip());
    expect(chip().getAttribute("aria-pressed")).toBe("false");
    expect(chip().getAttribute("title")).toBe("e1 最初の版・完了 0/1");
  });

  it("チケット詳細は本文と属性を出し、Status の変更は ticket.move を通り、拒否されたら理由を出す", async () => {
    window.location.hash = "#/tickets/t3";
    const client = mockClient();
    client.handlers["ticket.move"] = () => {
      throw new ClientError({ code: "REJECTED", message: "依存先が終わっていない" });
    };
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    expect(screen.getByText("本文")).toBeTruthy();
    expect(screen.getByText("a")).toBeTruthy();
    expect(screen.getByText("起票者").nextElementSibling?.textContent).toBe("eiki/agent");
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "in_progress" } });
    expect((await screen.findByRole("alert")).textContent).toContain("依存先が終わっていない");
    // タイトルの吹き出しの候補（ask-menu）は読み取りだけなので、書き込みの呼び出しの順からは除く
    expect(client.calls.filter((c) => c.name !== "ask-menu").at(-1)).toMatchObject({
      name: "ticket.move",
      input: { ticket: "t3", status: "in_progress" },
    });
  });

  const statusOptions = () =>
    [...(screen.getByLabelText("Status") as HTMLSelectElement).options].map((o) => o.value);

  it("エディタのパネルの Status の選択は、カンバンの 1 つの Workflow（workflow.yaml）の権限で絞り、人に --override の要る動きの先を出さない。表示名は states の label で出す", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({ tickets: [ticket({ id: "t9", title: "別の流れ" })] });
    data.workflow = {
      labels: { ...data.workflow.labels, todo: "Backlog" },
      moves: [
        {
          from: "todo",
          to: "done",
          policy: "boundaries todo → in_progress, in_progress → review, review → done",
          requires: [],
          human: "override",
          agent: "allow",
        },
      ],
    };
    const client = mockClient(data);
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "別の流れ" });
    await waitFor(() =>
      expect(statusOptions()).toEqual(["todo", "in_progress", "review", "abandoned"]),
    );
    expect(screen.getByLabelText("Status").textContent).toContain("Backlog");
    const head = document.querySelector(".detail-meta-status")!;
    expect(head.textContent).toBe("Backlog");
    expect(head.querySelector(".status-dot")!.getAttribute("aria-label")).toBe("Backlog");
  });

  it("チケットはカンバンの Workflow で出し、Workflow は一覧と一緒に ID なしで 1 度だけ読む（チケット詳細で引き直さない）", async () => {
    window.location.hash = "#/tickets/t3";
    const client = mockClient();
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    expect(statusOptions()).toEqual(["todo", "in_progress", "review", "done", "abandoned"]);
    const shows = client.calls.filter((c) => c.name === "workflow.show");
    expect(shows).toHaveLength(1);
    expect(shows[0]!.input ?? {}).toEqual({});
  });

  it("エディタのパネルのチケット詳細は、編集のボタンを出し、作成・更新を手元時刻で今年なら年を省いて出し、値のない属性を「なし」の 1 行にまとめる", async () => {
    // 作成（2026-01-01）が今年になるよう、今を 2026 年にする
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T00:00:00Z") });
    window.location.hash = "#/tickets/t3";
    mount(mockClient(), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    const edit = screen.getByRole("button", { name: "編集" });
    const meta = edit.closest(".detail-meta")!;
    // 値のない Iteration・担当・PR は帯に出さない（リンクになる Iteration と PR は、どちらもないのでリンクもない）
    expect(meta.querySelectorAll("a")).toHaveLength(0);
    // 「なし」の行には値のない属性の名前を並べ、値のあるラベルは入れない
    const none = document.querySelector(".props-empty")!.textContent!;
    for (const label of ["Epic", "Iteration", "依存先", "依存元", "担当", "ブランチ", "PR"]) {
      expect(none).toContain(label);
    }
    expect(none).not.toContain("ラベル");
    const created = screen.getByText("作成").nextElementSibling!.querySelector("time")!;
    expect(created.getAttribute("title")).toBe("2026-01-01T00:00:00Z");
    expect(created.textContent).toBe("01-01 00:00");
    expect(screen.queryByText("依存先")).toBeNull();
    expect(screen.queryByText("ブランチ")).toBeNull();
    // 編集のボタンで入力欄になるのはタイトルと本文だけ。属性は入力欄にならず、「なし」の行も残す
    fireEvent.click(edit);
    expect(screen.getByLabelText("タイトル")).toBeTruthy();
    expect(screen.getByLabelText("本文")).toBeTruthy();
    expect(screen.queryByLabelText("Epic")).toBeNull();
    expect(screen.queryByLabelText("優先度")).toBeNull();
    expect(screen.queryByLabelText("ラベル")).toBeNull();
    expect(screen.getByText("なし", { selector: "dt" })).toBeTruthy();
  });

  it("エディタのパネルのチケット詳細の右の列は、Status の選択を出し、属性を「計画・つながり・作業・記録」の見出しで分け、値のない属性を「なし」の 1 行に出す", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({
      tickets: [
        ticket({ id: "t9", title: "分け", iteration: "s1", assignee: "eiki", branch: "feat/x" }),
      ],
    });
    mount(mockClient(data), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "分け" });
    const aside = document.querySelector(".detail > aside")!;
    expect(aside.querySelector("dd select[aria-label='Status']")).toBeTruthy();
    const titles = [...aside.querySelectorAll("h2")].map((h) => h.textContent);
    // 依存先・依存元がともにないので「つながり」の見出しは出さない
    expect(titles).toEqual(["計画", "作業", "記録"]);
    const groupOf = (title: string) =>
      [
        ...within(aside as HTMLElement)
          .getByRole("region", { name: title })
          .querySelectorAll("dt"),
      ].map((d) => d.textContent);
    expect(groupOf("計画")).toEqual(["Iteration", "担当", "優先度"]);
    expect(groupOf("作業")).toEqual(["ブランチ"]);
    expect(groupOf("記録")).toEqual(["起票者", "作成", "更新"]);
    // 値のない属性は「なし」の 1 行にまとめる
    expect(aside.querySelector("dd.props-empty")).toBeTruthy();
    // 値のある Iteration・担当・ブランチは「なし」に入らず、値のない Epic・PR などは入る
    const none = aside.querySelector(".props-empty")!.textContent!;
    for (const label of ["Epic", "依存元", "PR", "ラベル"]) expect(none).toContain(label);
    for (const label of ["Iteration", "担当", "ブランチ"]) expect(none).not.toContain(label);
    // 「＋足す」で選んだ属性は、値を入れている間だけ見出しの下の行に出る
    fireEvent.click(screen.getByRole("button", { name: "＋足す" }));
    fireEvent.change(screen.getByLabelText("値を入れる属性"), { target: { value: "epic" } });
    expect(groupOf("計画")).toEqual(["Iteration", "Epic", "担当", "優先度"]);
  });

  it("エディタのパネルのチケット詳細は、記録した base と出どころ・統合の from と to・backport の元を読むだけで出し、記録がなければ行も「なし」も出さない（TK-15〜17）", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({
      tickets: [
        ticket({ id: "t1", title: "元" }),
        ticket({
          id: "t9",
          title: "記録あり",
          status: "in_progress",
          base: "release/1.x",
          base_from: "label",
          promote: { from: "develop", to: "main" },
          backport_of: "t1",
        }),
        ticket({ id: "t10", title: "記録なし" }),
      ],
    });
    mount(mockClient(data), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "記録あり" });
    const aside = document.querySelector(".detail > aside") as HTMLElement;
    const ddOf = (label: string) =>
      within(aside).getByText(label, { selector: "dt" }).nextElementSibling as HTMLElement;
    const work = within(aside).getByRole("region", { name: "作業" });
    expect([...work.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["base", "統合"]);
    expect(ddOf("base").querySelector("code")!.textContent).toBe("release/1.x");
    expect(ddOf("base").textContent).toContain("（ラベルの決まり）");
    expect([...ddOf("統合").querySelectorAll("code")].map((c) => c.textContent)).toEqual([
      "develop",
      "main",
    ]);
    const links = within(aside).getByRole("region", { name: "つながり" });
    expect(links.querySelector('a[href="#/tickets/t1"]')).toBeTruthy();
    expect(ddOf("backport の元").querySelector('a[href="#/tickets/t1"]')).toBeTruthy();
    // 読むだけなので、値を押して直すボタンにしない
    expect(ddOf("base").querySelector("button")).toBeNull();
    cleanup();

    window.location.hash = "#/tickets/t10";
    mount(mockClient(data), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "記録なし" });
    const empty = document.querySelector(".detail > aside") as HTMLElement;
    for (const label of ["base", "統合", "backport の元"]) {
      expect(within(empty).queryByText(label, { selector: "dt" })).toBeNull();
    }
    const none = empty.querySelector(".props-empty")!.textContent!;
    for (const label of ["base", "統合", "backport"]) expect(none).not.toContain(label);
  });

  it("エディタのパネルのチケット詳細は、依存先が終わっていなければ依存先の ID と Status の帯を出し、依存先・依存元に Status の丸印を付けて終わった依存先を薄くする", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({
      tickets: [
        ticket({ id: "t1", title: "済み", status: "done" }),
        ticket({ id: "t2", title: "途中", status: "in_progress" }),
        ticket({ id: "t9", title: "待ち", depends_on: ["t1", "t2"] }),
        ticket({ id: "t10", title: "後", status: "review", depends_on: ["t9"] }),
      ],
    });
    const client = mockClient(data);
    const show = client.handlers["ticket.show"]!;
    let depsDone = false;
    client.handlers["ticket.show"] = (input) => ({
      ...(show(input) as object),
      dependents: ["t10"],
      deps_done: depsDone,
      pending_deps: depsDone ? [] : [{ id: "t2", status: "in_progress" }],
    });
    mount(client, hostOf("panel"));
    const h1 = await screen.findByRole("heading", { level: 1, name: "待ち" });
    const main = h1.closest(".detail-main")!;
    const band = main.querySelector(".deps-band")!;
    expect(within(band as HTMLElement).getByText(/依存先が終わっていない/)).toBeTruthy();
    expect(band.querySelector(".status-dot.status-in_progress")).toBeTruthy();
    expect(band.querySelector('a[href="#/tickets/t2"]')).toBeTruthy();

    const aside = document.querySelector(".detail > aside") as HTMLElement;
    const deps = within(aside).getByRole("region", { name: "つながり" });
    const rowOf = (id: string) => deps.querySelector(`a[href="#/tickets/${id}"]`)!.parentElement!;
    expect(rowOf("t1").querySelector(".status-dot.status-done")).toBeTruthy();
    expect(rowOf("t1").classList.contains("dep-finished")).toBe(true);
    expect(rowOf("t2").querySelector(".status-dot.status-in_progress")).toBeTruthy();
    expect(rowOf("t2").classList.contains("dep-finished")).toBe(false);
    expect(rowOf("t10").querySelector(".status-dot.status-review")).toBeTruthy();
    // 帯があるので右の列には「依存先が終わっていない」を重ねて出さない
    expect(within(aside).queryByText(/依存先が終わっていない/)).toBeNull();
    cleanup();

    // 依存先が終わっていれば帯は出ない
    depsDone = true;
    window.location.hash = "#/tickets/t9";
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "待ち" });
    expect(document.querySelector(".deps-band")).toBeNull();
  });

  it("エディタのパネルの依存先の帯と右の列の依存先の丸印・薄くする判定は pending_deps に合わせ、一覧にない依存先も同じに扱う", async () => {
    window.location.hash = "#/tickets/t9";
    // t5 は done、t7 は review（どちらも一覧を読んだ後に増えて、読んである ticket.list には出ない）。t6 は見つからない依存先
    const data = fixture({
      tickets: [
        ticket({ id: "t1", title: "済み", status: "done" }),
        ticket({ id: "t2", title: "途中", status: "in_progress" }),
        ticket({ id: "t9", title: "待ち", depends_on: ["t1", "t5", "t2", "t6", "t7"] }),
      ],
    });
    const client = mockClient(data);
    const show = client.handlers["ticket.show"]!;
    client.handlers["ticket.show"] = (input) => ({
      ...(show(input) as object),
      deps_done: false,
      pending_deps: [
        { id: "t2", status: "in_progress" },
        { id: "t6", status: null },
        { id: "t7", status: "review" },
      ],
    });
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "待ち" });
    const aside = document.querySelector(".detail > aside") as HTMLElement;
    const deps = within(aside).getByRole("region", { name: "つながり" });
    const rowOf = (id: string) => deps.querySelector(`a[href="#/tickets/${id}"]`)!.parentElement!;
    const dim = (id: string) => rowOf(id).classList.contains("dep-finished");
    const dot = (id: string) => rowOf(id).querySelector(".status-dot")?.className ?? null;
    // 薄くするのは pending_deps にない依存先だけ（帯と同じ判定）
    expect(["t1", "t5", "t2", "t6", "t7"].filter(dim)).toEqual(["t1", "t5"]);
    // 丸印の Status は、終わっていない依存先は pending_deps、終わった依存先は一覧のもの。分からなければ付けない
    expect(dot("t1")).toContain("status-done");
    expect(dot("t5")).toBeNull();
    expect(dot("t2")).toContain("status-in_progress");
    expect(dot("t6")).toBeNull();
    expect(dot("t7")).toContain("status-review");
    // 帯は ticket.show の pending_deps だけを出し、一覧にない終わった依存先 t5 は出さない
    const band = document.querySelector(".deps-band")!;
    expect(band.querySelector('a[href="#/tickets/t5"]')).toBeNull();
    // 帯は pending_deps の順に、終わっていない依存先の ID だけを並べる（t6 は Status がなく丸印なし）
    expect([...band.querySelectorAll(".deps-band-item code")].map((e) => e.textContent)).toEqual([
      "t2",
      "t6",
      "t7",
    ]);
    expect(band.querySelectorAll(".status-dot")).toHaveLength(2);
  });

  it("エディタのパネルのチケット詳細は、見出しの帯に Status の丸印・優先度・Iteration・担当・PR を出す", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({
      tickets: [
        ticket({
          id: "t9",
          title: "帯",
          status: "in_progress",
          priority: "high",
          iteration: "s1",
          assignee: "eiki/agent",
          pr: 12,
        }),
      ],
      status: { ...fixture().status, web_url: "https://github.com/o/r" },
    });
    mount(mockClient(data), hostOf("panel"));
    const h1 = await screen.findByRole("heading", { level: 1, name: "帯" });
    const head = h1.closest(".detail-head")!;
    const meta = head.querySelector(".detail-meta")!;
    expect(meta.querySelector(".status-dot.status-in_progress")).toBeTruthy();
    expect(meta.querySelector('a[href="https://github.com/o/r/pull/12"]')).toBeTruthy();
    expect(meta.querySelector('a[href="#/iterations/s1"]')).toBeTruthy();
    // 優先度と担当は、それぞれの要素の文字として出る
    expect(within(meta as HTMLElement).getByText("high")).toBeTruthy();
    expect(within(meta as HTMLElement).getByText("eiki/agent")).toBeTruthy();
  });

  it("チケット詳細の PR は、リモートの Web の URL があれば PR のページへのリンクにし、なければ番号だけを出す", async () => {
    window.location.hash = "#/tickets/t9";
    const data = fixture({
      tickets: [ticket({ id: "t9", title: "PR あり", pr: 12 })],
      status: { ...fixture().status, web_url: "https://github.com/o/r" },
    });
    mount(mockClient(data), hostOf("panel"));
    const links = await screen.findAllByRole("link", { name: "#12" });
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/12");
      expect(link.getAttribute("target")).toBe("_blank");
    }
    cleanup();

    window.location.hash = "#/tickets/t9";
    mount(mockClient({ ...data, status: { ...data.status, web_url: null } }), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "PR あり" });
    expect(screen.queryByRole("link", { name: "#12" })).toBeNull();
    expect(screen.getByText("PR", { selector: "dt" }).nextElementSibling!.textContent).toContain(
      "#12",
    );
  });

  describe("詳細の本文の受け入れ条件のチェックボックスを押して付け外しする", () => {
    const BODY = [
      "## 概要",
      "",
      "- [ ] 概要の印",
      "",
      "## 受け入れ条件",
      "",
      "- [ ] a",
      "- [ ] ",
      "- [x] b",
      "",
      "## メモ",
      "",
      "- [ ] メモの印",
      "",
    ].join("\n");
    const checks = (client: ReturnType<typeof mockClient>) =>
      client.calls.filter((c) => c.name === "ticket.check").map((c) => c.input);
    const box = (n: number) =>
      screen.getByRole("checkbox", { name: `受け入れ条件 ${n}` }) as HTMLInputElement;

    it("押した項目だけを ticket.check に読んだ本文と渡し、その行だけが変わる", async () => {
      window.location.hash = "#/tickets/t3";
      const client = mockClient();
      const show = client.handlers["ticket.show"]!;
      client.handlers["ticket.show"] = (input) => ({ ...(show(input) as object), body: BODY });
      client.handlers["ticket.check"] = (input) => {
        const { items, undo } = input as { items: number[]; undo: boolean };
        const body = BODY.replace(
          items[0] === 1 ? "- [ ] a" : "- [x] b",
          items[0] === 1 ? `- [${undo ? " " : "x"}] a` : `- [${undo ? " " : "x"}] b`,
        );
        return { ...client.data.tickets.find((t) => t.id === "t3")!, body };
      };
      client.calls.length = 0;
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      // 番号は文のある項目だけに振る（雛形の空の行は数えない）
      expect(box(1).checked).toBe(false);
      expect(box(2).checked).toBe(true);
      expect(screen.queryByRole("checkbox", { name: "受け入れ条件 3" })).toBeNull();
      fireEvent.click(box(2));
      await waitFor(() => expect(checks(client)).toHaveLength(1));
      expect(checks(client)[0]).toEqual({
        ticket: "t3",
        items: [2],
        undo: true,
        expected_body: BODY,
      });
      await waitFor(() => expect(box(2).checked).toBe(false));
      expect(box(1).checked).toBe(false);
      expect(screen.getByText("概要の印")).toBeTruthy();
    });

    it("受け入れ条件の節の外のチェックボックスは押せない", async () => {
      window.location.hash = "#/tickets/t3";
      const client = mockClient();
      const show = client.handlers["ticket.show"]!;
      client.handlers["ticket.show"] = (input) => ({ ...(show(input) as object), body: BODY });
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      const all = [...document.querySelectorAll<HTMLInputElement>(".markdown input")];
      expect(all).toHaveLength(5);
      // 概要とメモの印と、受け入れ条件の文のない行
      const outside = all.filter((c) => !c.getAttribute("aria-label"));
      expect(outside).toHaveLength(3);
      for (const c of outside) expect(c.readOnly).toBe(true);
    });

    it("英語の名前の節（## Summary・## Acceptance criteria）も日本語の節と同じに出し、同じ番号で押せる", async () => {
      const english = BODY.replace("## 概要", "## Summary").replace(
        "## 受け入れ条件",
        "## Acceptance criteria",
      );
      window.location.hash = "#/tickets/t3";
      const client = mockClient();
      const show = client.handlers["ticket.show"]!;
      client.handlers["ticket.show"] = (input) => ({ ...(show(input) as object), body: english });
      client.calls.length = 0;
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      expect(screen.getByText("Summary")).toBeTruthy();
      expect(screen.getByText("Acceptance criteria")).toBeTruthy();
      expect(box(1).checked).toBe(false);
      expect(box(2).checked).toBe(true);
      expect(screen.queryByRole("checkbox", { name: "受け入れ条件 3" })).toBeNull();
      const all = [...document.querySelectorAll<HTMLInputElement>(".markdown input")];
      expect(all.filter((c) => !c.getAttribute("aria-label"))).toHaveLength(3);
      fireEvent.click(box(1));
      await waitFor(() => expect(checks(client)).toHaveLength(1));
      expect(checks(client)[0]).toEqual({
        ticket: "t3",
        items: [1],
        undo: false,
        expected_body: english,
      });
    });

    it("保存の間に別の書き込みがあって拒否されたら、理由を出して印を元に戻す", async () => {
      window.location.hash = "#/tickets/t3";
      const client = mockClient();
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      // 画面が読んだ後に、別の書き込み（CLI やエージェント）が本文を変えた
      await client.run("ticket.check", { ticket: "t3", items: [1] });
      client.calls.length = 0;
      fireEvent.click(box(1));
      // 待つ間は押した印を先に出し、どの項目も押せない
      expect(box(1).checked).toBe(true);
      expect(box(1).disabled).toBe(true);
      expect((await screen.findByRole("alert")).textContent).toContain("読んだ後に変わっている");
      expect(checks(client)).toEqual([
        {
          ticket: "t3",
          items: [1],
          undo: false,
          expected_body: "## 概要\n\n本文\n\n## 受け入れ条件\n\n- [ ] a\n",
        },
      ]);
      // 拒否の後は押す前の印に戻し、また押せる
      await waitFor(() => expect(box(1).disabled).toBe(false));
      expect(box(1).checked).toBe(false);
    });
  });

  describe("エディタのパネルのチケット詳細の属性をその場で直す", () => {
    /** ticket.update の入力を記録する client で t3 を開く */
    async function open(data = fixture()) {
      window.location.hash = "#/tickets/t3";
      const client = mockClient(data);
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      const updates = () =>
        client.calls.filter((c) => c.name === "ticket.update").map((c) => c.input);
      return { client, updates };
    }

    it("値を押すとその属性だけが選択になり、選ぶと ticket.update にその属性だけを渡す", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      const select = screen.getByLabelText("優先度") as HTMLSelectElement;
      expect(select.tagName).toBe("SELECT");
      expect(document.activeElement).toBe(select);
      // ほかの属性は入力欄にならない
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      expect(screen.queryByLabelText("タイトル")).toBeNull();
      fireEvent.change(select, { target: { value: "high" } });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", priority: "high" }]));
      expect(screen.queryByLabelText("優先度")).toBeNull();
    });

    it("優先度の判断基準が読めていないときは、選択の説明（hint）が空になる", async () => {
      window.location.hash = "#/tickets/t3";
      const client = mockClient();
      client.handlers["config.show"] = () => ({});
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1, name: "画面" });
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      expect(screen.getByLabelText("優先度")).toBeTruthy();
      expect(document.querySelector(".inline-hint")!.textContent).toBe("");
    });

    it("優先度の選択は選択肢を記号と値にし、選んでいる値の判断基準を下に出す（TK-8）", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      const select = screen.getByLabelText("優先度") as HTMLSelectElement;
      expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
        ["low", "↓ low"],
        ["medium", "= medium"],
        ["high", "↑ high"],
      ]);
      // t3 は medium。下に medium の判断基準（mockClient の config.show）が出る
      expect(document.querySelector(".inline-hint")!.textContent).toBe(
        "機能の追加と改善・テストの抜け",
      );
    });

    it("入力欄は Enter で確定してその属性だけを渡し、Esc で取り消すと保存しない", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const input = screen.getByLabelText("ラベル") as HTMLInputElement;
      expect(input.value).toBe("web");
      fireEvent.change(input, { target: { value: "web, ui" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      expect(updates()).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const again = screen.getByLabelText("ラベル") as HTMLInputElement;
      // 取り消した入力は残らない
      expect(again.value).toBe("web");
      fireEvent.change(again, { target: { value: "web, ui" } });
      fireEvent.keyDown(again, { key: "Enter" });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", labels: ["web", "ui"] }]));
    });

    it("ラベルの入力欄の下に語彙を軸ごとに説明つきで並べ、押すと入力に足し外しする。語彙にない名前も書けて、Enter で保存する", async () => {
      const usage = (name: string, description: string) => ({
        name,
        description,
        created_at: "2026-01-01T00:00:00Z",
        count: 0,
        last_used_at: null,
      });
      const { updates } = await open(
        fixture({
          labels: {
            state: "on",
            axes: [
              { name: "area", description: "部分", labels: [usage("web", "画面の部品")] },
              { name: "kind", description: "種類", labels: [usage("bug", "不具合を直す")] },
            ],
          },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const picker = screen.getByRole("group", { name: "語彙から選ぶ" });
      const area = within(picker).getByRole("group", { name: "area" });
      const web = within(area).getByRole("button", { name: "web — 画面の部品" });
      expect(web.getAttribute("aria-pressed")).toBe("true");
      const bug = within(picker).getByRole("button", { name: "bug — 不具合を直す" });
      expect(bug.getAttribute("aria-pressed")).toBe("false");
      const input = screen.getByLabelText("ラベル") as HTMLInputElement;
      fireEvent.click(bug);
      expect(input.value).toBe("web, bug");
      fireEvent.click(web);
      expect(input.value).toBe("bug");
      // 項目も、軸の名前のような押せない所も、押してフォーカスを入力欄から動かさない（動くと欄が閉じて選んだ途中を失う）
      expect(fireEvent.mouseDown(bug)).toBe(false);
      expect(fireEvent.mouseDown(within(area).getByText("area"))).toBe(false);
      expect(fireEvent.mouseDown(picker)).toBe(false);
      expect(fireEvent.mouseDown(input)).toBe(true);
      expect(input.value).toBe("bug");
      // 語彙の項目へフォーカスが移っても欄は閉じない
      fireEvent.blur(input, { relatedTarget: bug });
      expect(screen.getByLabelText("ラベル")).toBeTruthy();
      fireEvent.change(input, { target: { value: "bug, misc" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", labels: ["bug", "misc"] }]));
    });

    it("語彙のある欄も、欄の外へフォーカスが出たら取り消す。Esc は語彙の項目の上でも取り消す", async () => {
      const { updates } = await open(
        fixture({
          labels: {
            state: "on",
            axes: [
              {
                name: "area",
                description: "部分",
                labels: [
                  {
                    name: "ui",
                    description: "画面",
                    created_at: "2026-01-01T00:00:00Z",
                    count: 0,
                    last_used_at: null,
                  },
                ],
              },
            ],
          },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const ui = screen.getByRole("button", { name: "ui — 画面" });
      fireEvent.click(ui);
      fireEvent.keyDown(ui, { key: "Escape" });
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      fireEvent.blur(screen.getByLabelText("ラベル"), { relatedTarget: document.body });
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      expect(updates()).toEqual([]);
    });

    it("選択も Esc で取り消せ、値が変わらなければ保存しない", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      fireEvent.keyDown(screen.getByLabelText("優先度"), { key: "Escape" });
      expect(screen.queryByLabelText("優先度")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      fireEvent.keyDown(screen.getByLabelText("ラベル"), { key: "Enter" });
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      expect(updates()).toEqual([]);
    });

    it("編集のボタンで入力欄になるのはタイトルと本文だけで、保存はタイトルと本文だけを渡す", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "編集" }));
      const aside = document.querySelector(".detail > aside")!;
      // 右の列は Status の選択のほかに入力欄を出さない
      expect(
        [...aside.querySelectorAll("input, select, textarea")].map((e) =>
          e.getAttribute("aria-label"),
        ),
      ).toEqual(["Status"]);
      fireEvent.change(screen.getByLabelText("タイトル"), { target: { value: "新しい題" } });
      fireEvent.change(screen.getByLabelText("本文"), { target: { value: "新しい本文" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      // 編集を始めたときに読んだ本文を base に渡す
      await waitFor(() =>
        expect(updates()).toEqual([
          {
            ticket: "t3",
            title: "新しい題",
            body: "新しい本文",
            expected_body: "## 概要\n\n本文\n\n## 受け入れ条件\n\n- [ ] a\n",
          },
        ]),
      );
    });

    it("編集の途中に本文が書き換わったら保存は拒否し、入力を残して知らせ、書き換えた変更を消さない", async () => {
      const { client, updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "編集" }));
      fireEvent.change(screen.getByLabelText("タイトル"), { target: { value: "新しい題" } });
      fireEvent.change(screen.getByLabelText("本文"), { target: { value: "新しい本文" } });
      // 編集の途中に、ほかの書き込み（エージェントの印）が本文を変えた
      await client.run("ticket.check", { ticket: "t3", items: [1] });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      expect((await screen.findByRole("alert")).textContent).toContain("読んだ後に変わっている");
      // 拒否されたので、編集は続いたまま入力も残る
      expect((screen.getByLabelText("本文") as HTMLTextAreaElement).value).toBe("新しい本文");
      expect((screen.getByLabelText("タイトル") as HTMLInputElement).value).toBe("新しい題");
      // 渡したのは編集を始めたときの本文で、拒否されて書き込みは起きない
      expect(updates().at(-1)).toMatchObject({
        expected_body: "## 概要\n\n本文\n\n## 受け入れ条件\n\n- [ ] a\n",
      });
      const shown = (await client.run<{ body: string }>("ticket.show", { ticket: "t3" })).data;
      expect(shown.body).toContain("- [x] a");
      expect(shown.body).not.toContain("新しい本文");
    });

    it("「なし」の行の「＋足す」から値のない属性を選んで値を入れ、その属性だけを渡す", async () => {
      const { updates } = await open();
      const empty = () => document.querySelector("dd.props-empty")!;
      fireEvent.click(within(empty() as HTMLElement).getByRole("button", { name: "＋足す" }));
      const pick = screen.getByLabelText("値を入れる属性") as HTMLSelectElement;
      // 値を入れられるのは Epic・Iteration・担当（依存・ブランチ・PR は選べない）
      expect([...pick.options].filter((o) => !o.disabled).map((o) => o.text)).toEqual([
        "Epic",
        "Iteration",
        "担当",
      ]);
      fireEvent.change(pick, { target: { value: "epic" } });
      // 選んだ Epic は「なし」から外れて行になり、選択が開く
      expect(empty().textContent).not.toContain("Epic");
      const epic = screen.getByLabelText("Epic") as HTMLSelectElement;
      expect(document.activeElement).toBe(epic);
      fireEvent.change(epic, { target: { value: "e1" } });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", epic: "e1" }]));

      // 担当は入力欄。Esc で取り消すと「なし」に戻る
      fireEvent.click(within(empty() as HTMLElement).getByRole("button", { name: "＋足す" }));
      fireEvent.change(screen.getByLabelText("値を入れる属性"), { target: { value: "assignee" } });
      fireEvent.keyDown(screen.getByLabelText("担当"), { key: "Escape" });
      expect(empty().textContent).toContain("担当");
      fireEvent.click(within(empty() as HTMLElement).getByRole("button", { name: "＋足す" }));
      fireEvent.change(screen.getByLabelText("値を入れる属性"), { target: { value: "assignee" } });
      const assignee = screen.getByLabelText("担当");
      fireEvent.change(assignee, { target: { value: "eiki/agent" } });
      fireEvent.keyDown(assignee, { key: "Enter" });
      await waitFor(() =>
        expect(updates().at(-1)).toEqual({ ticket: "t3", assignee: "eiki/agent" }),
      );
    });

    it("前の版の任意フィールドの値がチケットに残っていても、属性の行にも「なし」の行にも出さない", async () => {
      const data = fixture({
        tickets: [ticket({ id: "t3", title: "画面", size: 3 } as Parameters<typeof ticket>[0])],
      });
      await open(data);
      const aside = document.querySelector(".detail > aside")!;
      expect(aside.textContent).not.toContain("size");
      expect(screen.queryByRole("button", { name: "sizeを変える" })).toBeNull();
    });

    it("閉じた選択で ↓ を押しても保存せず、Enter で確定する", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      const select = screen.getByLabelText("優先度") as HTMLSelectElement;
      // Chromium は閉じた選択の ↓ で keydown の中で change を出す
      fireEvent.keyDown(select, { key: "ArrowDown" });
      fireEvent.change(select, { target: { value: "high" } });
      fireEvent.keyUp(select, { key: "ArrowDown" });
      expect(screen.getByLabelText("優先度")).toBe(select);
      expect(select.value).toBe("high");
      expect(updates()).toEqual([]);
      fireEvent.keyDown(select, { key: "Enter" });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", priority: "high" }]));
    });

    it("Space か Alt+↓ で開いた一覧から選んだ change は、keyup がなくても確定する（Enter の keyup ならすぐ）", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      let select = screen.getByLabelText("優先度");
      // 一覧が開くと keyup はページに届かない。一覧の中の ↓ と Enter の keydown も届かず、change と Enter の keyup だけが来る
      fireEvent.keyDown(select, { key: " " });
      fireEvent.change(select, { target: { value: "high" } });
      fireEvent.keyUp(select, { key: "Enter" });
      await waitFor(() => expect(updates()).toEqual([{ ticket: "t3", priority: "high" }]));

      fireEvent.click(await screen.findByRole("button", { name: "優先度を変える" }));
      select = screen.getByLabelText("優先度");
      // keyup の来ない確定は PICK_SETTLE_MS を偽のタイマーで進めて確かめる
      vi.useFakeTimers();
      fireEvent.keyDown(select, { key: "ArrowDown", altKey: true });
      fireEvent.change(select, { target: { value: "low" } });
      act(() => vi.advanceTimersByTime(PICK_SETTLE_MS - 1));
      expect(updates().at(-1)).toEqual({ ticket: "t3", priority: "high" });
      act(() => vi.advanceTimersByTime(1));
      expect(updates().at(-1)).toEqual({ ticket: "t3", priority: "low" });
    });

    it("一覧から選んだ後の Esc の keyup では保存せずに取り消す", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      const select = screen.getByLabelText("優先度");
      vi.useFakeTimers();
      // Chromium は一覧で強調した値を Esc で閉じても change を出す
      fireEvent.mouseDown(select);
      fireEvent.change(select, { target: { value: "high" } });
      fireEvent.keyUp(select, { key: "Escape" });
      expect(screen.queryByLabelText("優先度")).toBeNull();
      act(() => vi.advanceTimersByTime(PICK_SETTLE_MS));
      expect(updates()).toEqual([]);
    });

    it("保存の間に Enter をもう一度押しても ticket.update は 1 回だけ", async () => {
      const { updates } = await open();
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const input = screen.getByLabelText("ラベル");
      fireEvent.change(input, { target: { value: "web, ui" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(screen.queryByLabelText("ラベル")).toBeNull());
      expect(updates()).toEqual([{ ticket: "t3", labels: ["web", "ui"] }]);
    });

    it("1 回の保存で ticket.show は 1 回だけ呼ぶ（一覧の読み直しで本文を読み直す分だけ）", async () => {
      const data = fixture();
      const { client } = await open(data);
      // 本物の client と同じく、一覧は読むたびに別の配列で返す（読み直すと store.tickets が変わる）
      client.handlers["ticket.list"] = () => [...data.tickets];
      const shows = () => client.calls.filter((c) => c.name === "ticket.show").length;
      // 開いたときの読み込みが落ち着いてから数える。mockClient の応答は Promise だけで返るので、
      // タイマーで待たずに act を何度か回して、残りの応答と effect を流し切る
      const settle = async () => {
        for (let i = 0; i < 5; i++) await act(async () => {});
      };
      await settle();
      const before = shows();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      fireEvent.change(screen.getByLabelText("優先度"), { target: { value: "high" } });
      await waitFor(() => expect(screen.queryByLabelText("優先度")).toBeNull());
      await waitFor(() => expect(shows()).toBe(before + 1));
      // 閉じた時点で直した値が出ている（ticket.update の結果で入れる）
      expect(screen.getByRole("button", { name: "優先度を変える" }).textContent).toContain("high");
      await settle();
      expect(shows()).toBe(before + 1);
    });

    it("「＋足す」の属性の選択も ↓ では選ばず、Enter でその属性の欄を開く", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "＋足す" }));
      const pick = screen.getByLabelText("値を入れる属性") as HTMLSelectElement;
      fireEvent.keyDown(pick, { key: "ArrowDown" });
      fireEvent.change(pick, { target: { value: "epic" } });
      fireEvent.keyUp(pick, { key: "ArrowDown" });
      expect(screen.queryByLabelText("Epic")).toBeNull();
      fireEvent.keyDown(pick, { key: "Enter" });
      expect(screen.getByLabelText("Epic")).toBeTruthy();
    });

    it("確定・取り消しの後はフォーカスを値のボタンに戻す", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      fireEvent.keyDown(screen.getByLabelText("ラベル"), { key: "Escape" });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "ラベルを変える" }));
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      fireEvent.change(screen.getByLabelText("優先度"), { target: { value: "low" } });
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "優先度を変える" })),
      );
    });

    it("保存が拒否されたら欄を開いたままにし、入力した文字を残す", async () => {
      const { client, updates } = await open();
      client.handlers["ticket.update"] = () => {
        throw new ClientError({ code: "REJECTED", message: "担当は直せない" });
      };
      fireEvent.click(screen.getByRole("button", { name: "＋足す" }));
      fireEvent.change(screen.getByLabelText("値を入れる属性"), { target: { value: "assignee" } });
      fireEvent.change(screen.getByLabelText("担当"), { target: { value: "someone" } });
      fireEvent.keyDown(screen.getByLabelText("担当"), { key: "Enter" });
      expect((await screen.findByRole("alert")).textContent).toContain("担当は直せない");
      expect((screen.getByLabelText("担当") as HTMLInputElement).value).toBe("someone");
      // 渡したのは担当だけ（拒否された）
      expect(updates()).toEqual([{ ticket: "t3", assignee: "someone" }]);
    });

    it("ラベルは区切りの空白だけが違えば保存しない", async () => {
      const data = fixture({
        tickets: [ticket({ id: "t3", title: "画面", labels: ["web", "ui"] })],
      });
      const { updates } = await open(data);
      fireEvent.click(screen.getByRole("button", { name: "ラベルを変える" }));
      const input = screen.getByLabelText("ラベル");
      fireEvent.change(input, { target: { value: "web,ui " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.queryByLabelText("ラベル")).toBeNull();
      expect(updates()).toEqual([]);
    });

    it("別のチケットに移ると、その場で直している欄を持ち越さない", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "優先度を変える" }));
      expect(screen.getByLabelText("優先度")).toBeTruthy();
      act(() => {
        window.location.hash = "#/tickets/t2";
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      await screen.findByRole("heading", { level: 1, name: "API" });
      expect(screen.queryByLabelText("優先度")).toBeNull();
    });

    it("Epic・Iteration の値のリンクと「変える」のボタンは入れ子にならず、どちらも名前が読める", async () => {
      const data = fixture({
        tickets: [ticket({ id: "t3", title: "画面", epic: "e1", iteration: "s1" })],
        iterations: [iteration({ id: "s1", name: "最初" })],
      });
      await open(data);
      for (const [label, linkName] of [
        ["Epic", "e1 最初の版"],
        ["Iteration", "s1"],
      ] as const) {
        const button = screen.getByRole("button", { name: `${label}を変える` });
        // 同じ属性の行の中で、リンクはボタンと並ぶ
        const link = within(button.closest("dd")!).getByRole("link", { name: linkName });
        expect(button.contains(link)).toBe(false);
        expect(link.contains(button)).toBe(false);
        expect(within(button).queryByRole("link")).toBeNull();
        // ボタンを押すと選択になり、Esc で閉じるとフォーカスはボタンに戻る
        fireEvent.click(button);
        const select = screen.getByLabelText(label);
        expect(select.tagName).toBe("SELECT");
        fireEvent.keyDown(select, { key: "Escape" });
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: `${label}を変える` }),
        );
      }
      // リンクを押してもその場では直さない
      fireEvent.click(screen.getByRole("link", { name: "e1 最初の版" }));
      expect(screen.queryByLabelText("Epic")).toBeNull();
    });
  });

  it("サイドバーではチケットのリンクがハッシュ遷移せず、ホストに開いてもらう", async () => {
    window.location.hash = "#/backlog";
    const opened: Route[] = [];
    mount(
      mockClient(),
      hostOf("sidebar", (route) => opened.push(route)),
    );
    fireEvent.click(await screen.findByText("API"));
    expect(opened).toEqual([{ page: "ticket", id: "t2" }]);
    expect(window.location.hash).toBe("#/backlog");
  });

  it("拡張ホストから reload の event が来ると読み直して表示が変わり、navigate の event でハッシュが変わる", async () => {
    const client = boardClient();
    const send = mountWithBridge(client, { readRunning: false });
    await screen.findByText("ログイン");
    // 別の経路（ターミナルの dg など）でチケットが増えた。本物の読み直しと同じく新しい配列を返す
    client.data.tickets = [
      ...client.data.tickets,
      ticket({ id: "t9", title: "外で起票した", iteration: "s0" }),
    ];
    expect(screen.queryByText("外で起票した")).toBeNull();
    await deliver(send, { kind: "event", name: "reload" });
    expect(await screen.findByText("外で起票した")).toBeTruthy();

    act(() => send()({ kind: "event", name: "navigate", hash: "#/backlog" }));
    expect(window.location.hash).toBe("#/backlog");
  });

  it("同期の状態を読んだとき、入口がリモートの更新を自動で取り込んでいたら（auto_pulls が変わったら）一覧を読み直す。変わらなければ読み直さない", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval"],
      now: new Date("2026-11-04T12:00:00Z"),
    });
    // データの見張りのない dg serve の画面
    const client = mount(boardClient());
    await screen.findByText("ログイン");
    client.data.tickets = [
      ...client.data.tickets,
      ticket({ id: "t9", title: "取り込んだ", iteration: "s0" }),
    ];
    const lists = () => client.calls.filter((c) => c.name === "ticket.list").length;
    const before = lists();
    await act(async () => {
      vi.advanceTimersByTime(STATUS_POLL_MS);
    });
    expect(lists()).toBe(before);
    client.data.status = { ...client.data.status, auto_pulls: 1 };
    act(() => {
      vi.advanceTimersByTime(STATUS_POLL_MS);
    });
    expect(await screen.findByText("取り込んだ")).toBeTruthy();
    // 見た回数を覚えたので、次の読みでは読み直さない
    const after = lists();
    await act(async () => {
      vi.advanceTimersByTime(STATUS_POLL_MS);
    });
    expect(lists()).toBe(after);
  });

  it("読み直しの一覧の読みと同期の状態の読みの間に入口が自動で取り込んでも、次に同期の状態を読んだときに一覧を読み直す", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval"],
      now: new Date("2026-11-04T12:00:00Z"),
    });
    const client = boardClient();
    const status = vi.spyOn(client, "status");
    const send = mountWithBridge(client, { readRunning: false });
    await screen.findByText("ログイン");
    // 次の一覧の読みが古いデータを返した直後に、入口が取り込む（データと回数が変わる）
    const list = client.handlers["ticket.list"]!;
    client.handlers["ticket.list"] = (input) => {
      const old = list(input);
      client.handlers["ticket.list"] = list;
      client.data.tickets = [
        ...client.data.tickets,
        ticket({ id: "t9", title: "取り込んだ", iteration: "s0" }),
      ];
      client.data.status = { ...client.data.status, auto_pulls: 1 };
      return old;
    };
    const before = status.mock.calls.length;
    await deliver(send, { kind: "event", name: "reload" });
    // 読み直しの中の状態の読みは、取り込んだ後の回数を読む
    await vi.waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(before));
    await act(async () => {});
    expect(client.data.status.auto_pulls).toBe(1);
    expect(screen.queryByText("取り込んだ")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(STATUS_POLL_MS);
    });
    expect(await screen.findByText("取り込んだ")).toBeTruthy();
  });

  it("dg init 前（NOT_INITIALIZED）は一覧の代わりに導入のチェックリストを出し、エラーの通知は出さない。init の後の reload の event でいつもの画面に変わる", async () => {
    const client = boardClient();
    const original = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "NOT_INITIALIZED", message: "初期化されていない" });
    };
    let view = setupView({ board: { status: "unmet", state: "no_remote", fix: ["dg init"] } });
    client.setup = async () => view;
    const send = mountWithBridge(client, { readRunning: false });
    expect(await screen.findByRole("heading", { name: "deguboard を始める" })).toBeTruthy();
    // 満たさない最初の項目（ボード）に dg init のコマンドが出る（データには何も書かない）
    expect(screen.getByText("dg init")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(client.calls.some((c) => c.name === "sync" || c.name.endsWith(".create"))).toBe(false);

    client.handlers["config.show"] = original;
    view = setupView();
    await deliver(send, { kind: "event", name: "reload" });
    expect(await screen.findByText("ログイン")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "deguboard を始める" })).toBeNull();
  });

  it("Git リポジトリの外（一覧がほかのエラーで読めず、必須を満たさない）もチェックリストを出し、エラーの通知を出さない。setup の event で確かめ直し、必須を満たすといつもの画面に変わる", async () => {
    const client = boardClient();
    const original = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "GIT_ERROR", message: "/work is not inside a Git repository" });
    };
    let view = setupView({ repository: { status: "unmet", fix: ["git init"] } });
    client.setup = async () => view;
    const send = mountWithBridge(client, { readRunning: false });
    expect(await screen.findByText("このフォルダは Git リポジトリではありません。")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // 人がターミナルで git init と dg init を済ませた：拡張ホストの見張りが setup の event を送る
    client.handlers["config.show"] = original;
    view = setupView();
    await deliver(send, { kind: "event", name: "setup" });
    expect(await screen.findByText("ログイン")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "deguboard を始める" })).toBeNull();
  });

  it("手の「確かめ直す」でも確かめ直し、必須を満たすといつもの画面に変わる", async () => {
    const client = boardClient();
    const original = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "GIT_ERROR", message: "git not found" });
    };
    let view = setupView({ git: { status: "unmet" } });
    client.setup = async () => view;
    mountWithBridge(client, { readRunning: false });
    await screen.findByText("使える git（2.30 以上）が PATH にありません。");
    client.handlers["config.show"] = original;
    view = setupView();
    fireEvent.click(screen.getByRole("button", { name: "確かめ直す" }));
    expect(await screen.findByText("ログイン")).toBeTruthy();
  });

  it("必須を満たしているのに一覧を読めないときは、チェックリストを出さずにエラーの通知を出す", async () => {
    const client = boardClient();
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "INVALID_DATA", message: "config.yaml を読めない" });
    };
    client.setup = async () => setupView();
    mountWithBridge(client, { readRunning: false });
    expect((await screen.findByRole("alert")).textContent).toContain("config.yaml を読めない");
    expect(screen.queryByRole("heading", { name: "deguboard を始める" })).toBeNull();
  });

  it("推奨の項目が欠けている間は、いつもの画面の上に帯を出す。開くと項目をその場で直せ、画面の中に戻るボタンはなく、タイトル行のアイコンでいつもの画面に戻る", async () => {
    const client = boardClient();
    let view = setupView({
      skills_hooks: { status: "unmet", fix: ["dg hooks install", "dg skill install"] },
      dg_command: { status: "unmet", state: "missing" },
    });
    client.setup = async () => view;
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost() });
    await screen.findByText("ログイン");
    const band = await screen.findByText(
      "推奨の 2 項目が未完了です（Skill と hooks・dg コマンド）。",
    );
    expect(band.closest("[role='status']")).toBeTruthy();

    // 開く・戻るはハッシュ（#/setup）の切り替えなので、画面が変わるのを待つ
    fireEvent.click(screen.getByRole("button", { name: "残りの項目を開く" }));
    expect(await screen.findByRole("heading", { name: "セットアップ" })).toBeTruthy();
    expect(screen.getByText("必須の 5 項目")).toBeTruthy();
    // 推奨の満たさない項目は、どちらも開いて直し方を出す
    expect(screen.getByText("このマシンに dg の Skill と hooks が入っていません。")).toBeTruthy();
    expect(
      screen.getByText("PATH に dg がなく、ターミナルとエージェントから dg を呼べません。"),
    ).toBeTruthy();
    expect(screen.queryByText("ログイン")).toBeNull();

    // 直した後の setup の event で、その場の項目が満たした印に変わる
    view = setupView({ dg_command: { status: "unmet", state: "missing" } });
    await deliver(send, { kind: "event", name: "setup" });
    await waitFor(() =>
      expect(screen.queryByText("このマシンに dg の Skill と hooks が入っていません。")).toBeNull(),
    );
    // 行き来はタイトル行のアイコンとタブでするので、画面の中に戻るボタンを置かない
    expect(screen.queryByRole("button", { name: "いつもの画面に戻る" })).toBeNull();
    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(await screen.findByText("ログイン")).toBeTruthy();
    expect(screen.getByText("推奨の 1 項目が未完了です（dg コマンド）。")).toBeTruthy();
  });

  it("帯は「このリポジトリでは出さない」で消え、見た目の状態に残って次に開いても出ない。出さないと決めたことを入口に伝え、次からは推奨の項目を確かめない。推奨をすべて満たしていれば初めから出ない", async () => {
    const client = boardClient();
    const setup = vi.fn(async (_options?: { bandDismissed?: boolean | undefined }) =>
      setupView({ skills_hooks: { status: "unmet", fix: [] } }),
    );
    client.setup = setup;
    /** 一覧を描き、導入の項目を確かめた結果が画面に届くまで待つ */
    const settled = async (calls: number) => {
      await screen.findByText("ログイン");
      await waitFor(() => expect(setup).toHaveBeenCalledTimes(calls));
      await act(async () => {});
    };
    const host = extensionHost();
    mount(client, host, host.state);
    await settled(1);
    expect(setup).toHaveBeenLastCalledWith({ bandDismissed: false });
    fireEvent.click(screen.getByRole("button", { name: "このリポジトリでは出さない" }));
    expect(screen.queryByText(/推奨の 1 項目が未完了です/)).toBeNull();
    // 出さないと決めたことを、確かめる要求に付けて入口に伝える（拡張ホストが自動の確かめ直しをやめる）
    await settled(2);
    expect(setup).toHaveBeenLastCalledWith({ bandDismissed: true });
    cleanup();
    const lists = () => client.calls.filter((c) => c.name === "ticket.list").length;
    const before = lists();
    mount(client, host, host.state);
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    await act(async () => {});
    expect(screen.queryByText(/推奨の 1 項目が未完了です/)).toBeNull();
    // 出さないと決めている間は、一覧を読めた後に推奨の項目を確かめない
    expect(setup).toHaveBeenCalledTimes(2);
    // 残したのはこのリポジトリの見た目の状態だけ。ほかのリポジトリ（別の見た目の状態）では出る
    cleanup();
    const other = extensionHost();
    mount(client, other, other.state);
    await settled(3);
    expect(screen.getByText(/推奨の 1 項目が未完了です/)).toBeTruthy();

    cleanup();
    setup.mockImplementation(async () => setupView());
    const met = extensionHost();
    mount(client, met, met.state);
    await settled(4);
    expect(screen.queryByText(/未完了です/)).toBeNull();
  });

  it("タイトル行のセットアップのアイコン（toggle の event）は、推奨をすべて満たしていても導入のチェックリストを開き、もう一度押すと来る前の画面に戻る。開いている間はタブを選んでいない見た目で、タブを押すとその画面に戻る", async () => {
    const client = boardClient();
    const setup = vi.fn(async (_options?: SetupOptions) => setupView());
    client.setup = setup;
    window.location.hash = "#/backlog";
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost() });
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    const tab = (name: string) => screen.getByRole("link", { name });
    expect(tab("バックログ").getAttribute("aria-current")).toBe("page");
    // 推奨をすべて満たしているので帯はなく、入口はタイトル行のアイコンだけ
    expect(screen.queryByText(/未完了です/)).toBeNull();

    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(window.location.hash).toBe("#/setup");
    expect(await screen.findByRole("heading", { name: "セットアップ" })).toBeTruthy();
    expect(screen.getByText("必須の 5 項目")).toBeTruthy();
    // 開くたびに確かめ直す（すべて満たした後は、入口が自動で確かめ直さないので）
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    // タブはどれも選んでいない見た目
    for (const name of ["カンバン", "バックログ", "履歴"]) {
      expect(tab(name).getAttribute("aria-current")).toBeNull();
      expect(tab(name).className).toBe("");
    }

    // もう一度アイコンを押すと、来る前の画面（バックログ）に戻る
    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(window.location.hash).toBe("#/backlog");
    await waitFor(() => expect(screen.queryByRole("heading", { name: "セットアップ" })).toBeNull());
    expect(tab("バックログ").getAttribute("aria-current")).toBe("page");

    // 開いている間にタブを押すと、その画面に戻る
    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(await screen.findByRole("heading", { name: "セットアップ" })).toBeTruthy();
    fireEvent.click(tab("カンバン"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "セットアップ" })).toBeNull());
    expect(parseRoute(window.location.hash).page).toBe("board");
    expect(tab("カンバン").getAttribute("aria-current")).toBe("page");
    expect(await screen.findByText("ログイン")).toBeTruthy();
  });

  it("必須を満たさない間にタイトル行のセットアップのアイコンを押していても、必須を満たすと推奨のチェックリストを残さず、来る前の画面の一覧に変わる", async () => {
    const client = boardClient();
    const original = client.handlers["config.show"]!;
    client.handlers["config.show"] = () => {
      throw new ClientError({ code: "NOT_INITIALIZED", message: "初期化されていない" });
    };
    let view = setupView({ board: { status: "unmet", state: "no_remote", fix: ["dg init"] } });
    client.setup = async () => view;
    window.location.hash = "#/backlog";
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost() });
    expect(await screen.findByRole("heading", { name: "deguboard を始める" })).toBeTruthy();

    // 必須のチェックリストを出している間にアイコンを押す：見た目は変わらず、ハッシュだけが変わる
    await deliver(send, { kind: "event", name: "toggle", hash: "#/setup" });
    expect(window.location.hash).toBe("#/setup");
    expect(screen.getByRole("heading", { name: "deguboard を始める" })).toBeTruthy();

    // dg init の後の reload の event で、来る前の画面（バックログ）の一覧に変わる
    client.handlers["config.show"] = original;
    view = setupView();
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() => expect(window.location.hash).toBe("#/backlog"));
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "バックログ" }).getAttribute("aria-current")).toBe(
        "page",
      ),
    );
    expect(screen.queryByRole("heading", { name: "deguboard を始める" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "セットアップ" })).toBeNull();
  });

  it("重なった読み直しのうち古い方が、新しい方の成功の後に NOT_INITIALIZED で終わっても、needsSetup に戻さず、いつもの画面を残す", async () => {
    const client = boardClient();
    const original = client.handlers["config.show"]!;
    // config.show の応答を、呼ばれた順に手で返す（古い読み直しを、新しい読み直しの後に終わらせる）
    const pending: { resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = [];
    client.handlers["config.show"] = () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    client.setup = async () => setupView();
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost() });
    await waitFor(() => expect(pending).toHaveLength(1));

    // 最初の読み直しが終わる前に、dg init の後の reload の event が来る
    await deliver(send, { kind: "event", name: "reload" });
    expect(pending).toHaveLength(2);

    // 新しい読み直しが先に成功して、いつもの画面を出す
    await act(async () => pending[1]!.resolve(original({ fields: true })));
    expect(await screen.findByText("ログイン")).toBeTruthy();

    // 古い読み直しが後から dg init 前の失敗で終わる
    await act(async () =>
      pending[0]!.reject(
        new ClientError({ code: "NOT_INITIALIZED", message: "初期化されていない" }),
      ),
    );
    await act(async () => {});
    expect(screen.queryByRole("heading", { name: "deguboard を始める" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("ログイン")).toBeTruthy();
  });

  it("帯を出さないと決めたリポジトリでは、チェックリストに「帯をまた出す」が出る。押すと決めたことを消して帯を出す状態で確かめ直し、アイコンで戻ると帯が出る。決めていなければ出ない", async () => {
    const client = boardClient();
    const setup = vi.fn(async (_options?: SetupOptions) =>
      setupView({ skills_hooks: { status: "unmet", fix: [] } }),
    );
    client.setup = setup;
    const host = extensionHost();
    host.state.set(SETUP_BAND_DISMISSED_KEY, true);
    const send = mountWithBridge(client, { readRunning: false, host, cache: host.state });
    await screen.findByText("ログイン");
    await act(async () => {});
    // 出さないと決めている間は、帯を出さず、一覧を読めた後に推奨の項目を確かめない
    expect(screen.queryByText(/未完了です/)).toBeNull();
    expect(setup).not.toHaveBeenCalled();

    // アイコンで開くと、そこで初めて確かめて（出さないと決めたままで）チェックリストを出す
    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(await screen.findByRole("heading", { name: "セットアップ" })).toBeTruthy();
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenLastCalledWith({ bandDismissed: true });

    fireEvent.click(screen.getByRole("button", { name: "帯をまた出す" }));
    expect(screen.queryByRole("button", { name: "帯をまた出す" })).toBeNull();
    expect(host.state.get(SETUP_BAND_DISMISSED_KEY)).toBeUndefined();
    // 帯を出す状態を入口に伝える（拡張ホストが、推奨だけ欠けている間の自動の確かめ直しを再開する）
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    expect(setup).toHaveBeenLastCalledWith({ bandDismissed: false });
    // 入口の見張りの setup の event でも、帯を出している状態と同じに確かめ直す
    await deliver(send, { kind: "event", name: "setup" });
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(3));
    expect(setup).toHaveBeenLastCalledWith({ bandDismissed: false });

    act(() => send()({ kind: "event", name: "toggle", hash: "#/setup" }));
    expect(await screen.findByText("推奨の 1 項目が未完了です（Skill と hooks）。")).toBeTruthy();

    // 出さないと決めていなければ、チェックリストに「帯をまた出す」は出ない
    fireEvent.click(screen.getByRole("button", { name: "残りの項目を開く" }));
    expect(await screen.findByRole("heading", { name: "セットアップ" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "帯をまた出す" })).toBeNull();
  });

  it("導入のチェックリストの画面（#/setup）は VS Code の左パネルにだけ出す。開発用の dg serve ではカンバンを出し、導入の項目を確かめない", async () => {
    const client = boardClient();
    const setup = vi.fn(async () => setupView());
    client.setup = setup;
    window.location.hash = "#/setup";
    mount(client, hostOf("sidebar"));
    expect(await screen.findByText("ログイン")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "セットアップ" })).toBeNull();
    expect(screen.getByRole("link", { name: "カンバン" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(setup).not.toHaveBeenCalled();
  });

  it("推奨の帯は VS Code の左パネルにだけ出す。エディタのパネルと、開発用の dg serve（拡張ホストがない）には出さず、一覧を読めた後に導入の項目を確かめない", async () => {
    for (const host of [extensionHost("panel"), hostOf("sidebar")]) {
      const client = boardClient();
      const setup = vi.fn(async () => setupView({ skills_hooks: { status: "unmet", fix: [] } }));
      client.setup = setup;
      window.location.hash = host.surface === "panel" ? "#/tickets/t1" : "#/board";
      mount(client, host);
      await waitFor(() => expect(client.calls.some((c) => c.name === "ticket.list")).toBe(true));
      await act(async () => {});
      expect(screen.queryByText(/推奨の 1 項目が未完了です/)).toBeNull();
      // 帯を出さない入口は、結果を出す場所がないので確かめない（Skill・hooks・.gitignore を無駄に確かめさせない）
      expect(setup).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("帯もチェックリストも出していないエディタのパネルは、setup の event が来ても確かめ直さない", async () => {
    const client = boardClient();
    const setup = vi.fn(async () => setupView({ skills_hooks: { status: "unmet", fix: [] } }));
    client.setup = setup;
    window.location.hash = "#/tickets/t1";
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost("panel") });
    await waitFor(() => expect(client.calls.some((c) => c.name === "ticket.list")).toBe(true));
    await act(async () => {});
    const lists = client.calls.filter((c) => c.name === "ticket.list").length;
    await deliver(send, { kind: "event", name: "setup" });
    await act(async () => {});
    expect(setup).not.toHaveBeenCalled();
    // 一覧も読み直さない（必須を満たさなくなったかを確かめるのは、帯かチェックリストを出している画面）
    expect(client.calls.filter((c) => c.name === "ticket.list").length).toBe(lists);
  });

  it("dg init の前でチェックリストを出しているエディタのパネルは、setup の event で、左パネルが指定した別のリポジトリのボードのまま確かめ直し、指定を上書きしない", async () => {
    const client = boardClient();
    const notInitialized = () => {
      throw new ClientError({ code: "NOT_INITIALIZED", message: "初期化されていない" });
    };
    client.handlers["config.show"] = notInitialized;
    client.handlers["ticket.list"] = notInitialized;
    const board = { dataRemote: "git@github.com:team/kanban.git", dataBranch: "deguboard" };
    // 拡張ホストを写す：ボードの指定をフォルダごとに持ち（extension.ts の setupBoards）、board を付けない要求にはその指定で確かめる。
    // 左パネルがボードを指定して確かめた後の状態から始める
    let held: SetupBoardSource | undefined = board;
    const checkedWith: (SetupBoardSource | undefined)[] = [];
    const setup = vi.fn(async (options?: SetupOptions) => {
      if (options?.board !== undefined) held = options.board ?? undefined;
      checkedWith.push(held);
      const fix = [`dg init --data-remote ${board.dataRemote} --data-branch deguboard`];
      return {
        ...setupView({ board: { status: "unmet", state: "remote_board", fix } }),
        board: held ?? null,
      };
    });
    client.setup = setup;
    window.location.hash = "#/tickets/t1";
    const send = mountWithBridge(client, { readRunning: false, host: extensionHost("panel") });
    expect(await screen.findByRole("heading", { name: "deguboard を始める" })).toBeTruthy();
    // 見張りが続けて setup の event を送る（ファイルの変化・ターミナルの実行の終わり）。チェックリストを出しているので確かめ直す
    await deliver(send, { kind: "event", name: "setup" });
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    await deliver(send, { kind: "event", name: "setup" });
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(3));
    await act(async () => {});
    // パネルはボードの指定を送らない（指定なしで消さない）ので、どの確かめも左パネルの指定で行い、指定は残る
    expect(setup.mock.calls.every(([options]) => options?.board === undefined)).toBe(true);
    expect(checkedWith).toEqual([board, board, board]);
    expect(held).toEqual(board);
    // パネルも同じ指定を見せ、ボタンの dg init にも渡す
    expect(screen.getByText("確かめたデータのリポジトリ")).toBeTruthy();
  });

  it("拡張ホストから toggle の event が来ると、設定画面と来る前の画面を切り替える（ビューのタイトル行の歯車）", async () => {
    const client = mockClient();
    client.handlers["config.show"] = () => {
      const config = {};
      return { config, team: config, local: {}, fields: [] };
    };
    window.location.hash = "#/backlog";
    const send = mountWithBridge(client, { readRunning: false });
    await waitFor(() => expect(client.calls.some((c) => c.name === "ticket.list")).toBe(true));
    // 左パネルではビューのタイトル行に歯車があるので、上のバーには出さない
    expect(screen.queryByRole("button", { name: "設定" })).toBeNull();
    act(() => send()({ kind: "event", name: "toggle", hash: "#/config" }));
    expect(window.location.hash).toBe("#/config");
    expect(await screen.findByRole("heading", { name: "設定" })).toBeTruthy();
    act(() => send()({ kind: "event", name: "toggle", hash: "#/config" }));
    expect(window.location.hash).toBe("#/backlog");
  });

  // Run の画面はない（UI-4）ので、Run を出すのはパネルのチケット詳細だけ
  it.each(["#/tickets/t3"])(
    "拡張ホストから reload の event が来ると、%s の Run を取り直す（ターミナルの dg run start はチケットを変えない）",
    async (hash) => {
      window.location.hash = hash;
      const client = mockClient();
      // 本物の読み直しと同じく、チケットが変わらなくても新しい配列を返す
      client.handlers["ticket.list"] = () => [...client.data.tickets];
      let runs: RunView[] = [];
      client.handlers["run.list"] = () => runs;
      const send = mountWithBridge(client, { surface: "panel", readRunning: false });
      await waitFor(() => expect(client.calls.some((c) => c.name === "run.list")).toBe(true));
      const before = client.calls.filter((c) => c.name === "run.list").length;
      runs = [
        {
          id: "r20261101-010000-aaaa",
          ticket: "t3",
          step: "外で始めた step",
          agent: "claude-code",
          model: null,
          started_at: "2026-11-01T01:00:00Z",
          finished_at: null,
          result: null,
          error: null,
          retries: 0,
          retry_reasons: [],
          usage: { input: null, output: null, cache_read: null, cache_write: null },
          tools: null,
          session: null,
          review: null,
          waited_seconds: null,
          check_seconds: null,
          waiting_since: null,
          settling_since: null,
          running: true,
          duration_seconds: null,
          active_seconds: null,
        } as RunView,
      ];
      expect(screen.queryByText("外で始めた step")).toBeNull();
      await deliver(send, { kind: "event", name: "reload" });
      expect((await screen.findAllByText("外で始めた step")).length).toBeGreaterThan(0);
      expect(client.calls.filter((c) => c.name === "run.list").length).toBeGreaterThan(before);
    },
  );

  it("サイドバーでも完了の節は既定で畳み、ほかの節は開く", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("ログイン");
    const columns = [...document.querySelectorAll<HTMLDetailsElement>("details.column")];
    expect(columns.map((c) => [c.dataset.status, c.open])).toEqual([
      ["todo", true],
      ["in_progress", true],
      ["review", true],
      ["done", false],
    ]);
  });

  it("サイドバーのバックログの行は担当者の列を出さず、自分か自分の agent の担当は出さず、別の人の担当だけ頭文字の丸（agent なら汎用のアイコンを添える）で出す（全名はツールチップ）", async () => {
    const client = mockClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "自分", assignee: "eiki" }),
      ticket({ id: "t5", title: "自分の AI", assignee: "eiki/agent", run_agent: "claude-code" }),
      ticket({ id: "t6", title: "別の人", assignee: "hana" }),
      ticket({ id: "t7", title: "別の人の AI", assignee: "hana/agent", run_agent: "codex" }),
      ticket({ id: "t8", title: "計画の中", assignee: "bob" }),
    );
    client.data.plans.push(plan({ id: "p7", tickets: ["t8"] }));
    window.location.hash = "#/backlog";
    mount(client, hostOf("sidebar"));
    await screen.findByText("別の人");
    expect(client.calls.some((c) => c.name === "whoami")).toBe(true);
    // 題が「自分」の行は、検索欄の下の「自分」のチップと文字が重なるので、行の題から引く
    const rowOf = (title: string) =>
      screen.getByText(title, { selector: ".row-title" }).closest(".row")!;
    const markOf = (title: string) => rowOf(title).querySelector(".assignee-mark");
    // 名前の列はどの行にも出さず、列がないぶんタイトルが広がる（backlog の行の格子）
    expect(document.querySelector(".row-assignee")).toBeNull();
    expect(rowOf("自分").classList.contains("backlog-row")).toBe(true);
    // 自分と自分の agent の担当は出さない。優先度 medium は印を出さないので右端は空
    expect(markOf("自分")).toBeNull();
    expect(markOf("自分の AI")).toBeNull();
    expect(rowOf("自分").querySelector(".row-end-top")!.innerHTML).toBe("");
    // 別の人は頭文字の丸（カンバンと同じ印）。全名はツールチップ
    expect(markOf("別の人")!.querySelector(".assignee-initial")!.textContent).toBe("H");
    expect(markOf("別の人")!.getAttribute("title")).toBe("hana");
    // 別の人の agent は持ち主の丸と汎用のアイコン（文字の札は出さない）。ホバーで主体 ID と Run の agent
    expect(markOf("別の人の AI")!.querySelector(".assignee-initial")!.textContent).toBe("H");
    expect(markOf("別の人の AI")!.textContent).toBe("H");
    expect(markOf("別の人の AI")!.querySelector(".agent-icon svg")).not.toBeNull();
    expect(markOf("別の人")!.querySelector(".agent-icon")).toBeNull();
    expect(markOf("別の人の AI")!.getAttribute("title")).toBe("hana/agent · codex");
    // Plan に入っていれば、上の段に担当の印と Plan の番号を出す（medium は優先度の印を出さない）
    expect(markOf("計画の中")).toBeTruthy();
    expect(rowOf("計画の中").querySelector(".row-plan")!.textContent).toBe("p7");
    // 担当なしは何も出さない
    expect(markOf("画面")).toBeNull();
  });

  it("操作している人が別のユーザなら、そのユーザの担当を出さず、eiki の担当を頭文字の丸で出す", async () => {
    const client = mockClient();
    client.handlers["whoami"] = () => ({
      id: "hana",
      user: "hana",
      kind: "human",
      own_ids: ["hana", "hana/agent"],
    });
    client.data.tickets.push(
      ticket({ id: "t4", title: "eiki の", assignee: "eiki" }),
      ticket({ id: "t5", title: "hana の AI", assignee: "hana/agent" }),
    );
    window.location.hash = "#/backlog";
    mount(client, hostOf("sidebar"));
    await screen.findByText("eiki の");
    const markOf = (title: string) =>
      screen.getByText(title).closest(".row")!.querySelector(".assignee-mark");
    await waitFor(() => expect(markOf("hana の AI")).toBeNull());
    expect(markOf("eiki の")!.getAttribute("title")).toBe("eiki");
  });

  it("サイドバーのカンバンの行は担当の名前の列を出さず、行の右端に担当の印を出す。人は頭文字の丸、agent は持ち主の丸と Run の agent によらない汎用のアイコン", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "人", assignee: "eiki", iteration: "s0" }),
      ticket({
        id: "t5",
        title: "Claude",
        assignee: "eiki/agent",
        run_agent: "claude-code",
        iteration: "s0",
      }),
      ticket({
        id: "t6",
        title: "Codex",
        assignee: "hana/agent",
        run_agent: "codex",
        iteration: "s0",
      }),
      ticket({
        id: "t7",
        title: "汎用",
        assignee: "eiki/agent",
        run_agent: "my-bot",
        iteration: "s0",
      }),
      ticket({ id: "t8", title: "Run なし", assignee: "eiki/agent", iteration: "s0" }),
    );
    client.data.plans.push(plan({ id: "p7", tickets: ["t5"] }));
    mount(client, hostOf("sidebar"));
    await screen.findByText("Run なし");
    expect(document.querySelector(".row-assignee")).toBeNull();
    const markOf = (title: string) => kanbanRowOf(title).querySelector(".assignee-mark");
    const iconOf = (title: string) =>
      markOf(title)!.querySelector(".agent-icon svg")?.outerHTML ?? null;
    // 人：頭文字の丸だけ。ホバーで主体 ID
    expect(markOf("人")!.querySelector(".assignee-initial")!.textContent).toBe("E");
    expect(iconOf("人")).toBeNull();
    expect(markOf("人")!.getAttribute("title")).toBe("eiki");
    // agent：持ち主の丸と汎用のアイコン（文字は出さない）。Run の agent によらず同じ形で、ホバーで主体 ID と Run の agent
    expect(markOf("Claude")!.textContent).toBe("E");
    expect(iconOf("Claude")).not.toBeNull();
    expect(markOf("Claude")!.getAttribute("title")).toBe("eiki/agent · claude-code");
    expect(markOf("Claude")!.getAttribute("aria-label")).toBe("eiki/agent · claude-code");
    expect(markOf("Codex")!.textContent).toBe("H");
    expect(["Codex", "汎用", "Run なし"].map(iconOf)).toEqual(Array(3).fill(iconOf("Claude")));
    expect(markOf("汎用")!.getAttribute("title")).toBe("eiki/agent · my-bot");
    expect(markOf("Run なし")!.getAttribute("title")).toBe("eiki/agent · Run なし");
    // Plan に入っていれば、担当の印は Plan の番号と同じ段に出る
    expect(kanbanRowOf("Claude").querySelector(".row-plan")!.textContent).toBe("p7");
    // 担当なし：担当の印を出さない（開いた Plan に入っていない行なので右端は優先度の印と空き枠）
    expect(markOf("画面")).toBeNull();
    expect(kanbanRowOf("画面").querySelector(".row-end .assignee-mark")).toBeNull();
  });

  it("サイドバーのカンバンは、前回の描画から Status が変わった行を点滅させる（開き直しても host.state で比べる）", async () => {
    const host = hostOf("sidebar");
    const client = boardClient();
    mount(client, host);
    await screen.findByText("画面");
    expect(document.querySelector(".row.changed")).toBeNull();
    cleanup();
    client.data.tickets[2]!.status = "in_progress";
    mount(client, host);
    await waitFor(() =>
      expect(screen.getByText("画面").closest(".row")!.classList.contains("changed")).toBe(true),
    );
    expect(screen.getByText("ログイン").closest(".row")!.classList.contains("changed")).toBe(false);
  });

  it("節の開閉は host.state に残り、開き直しても保たれる", async () => {
    const host = hostOf("sidebar");
    mount(boardClient(), host);
    await screen.findByText("ログイン");
    const done = document.querySelector<HTMLDetailsElement>('details[data-status="done"]')!;
    expect(done.open).toBe(false);
    done.open = true;
    fireEvent(done, new Event("toggle"));
    expect(host.state.get("board.section.done")).toBe(true);
    cleanup();
    mount(boardClient(), host);
    await screen.findByText("ログイン");
    expect(document.querySelector<HTMLDetailsElement>('details[data-status="done"]')!.open).toBe(
      true,
    );
  });

  it("サイドバーではカンバンの列が折りたためる節になり、チケットは 1 行で出る。空の節は見出しの 1 行だけで「なし」は出さない", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("ログイン");
    const app = document.querySelector(".app")!;
    expect(app.getAttribute("data-surface")).toBe("sidebar");
    const columns = [...document.querySelectorAll<HTMLDetailsElement>("details.column")];
    expect(columns).toHaveLength(4);
    expect(columns.map((c) => c.open)).toEqual([true, true, true, false]);
    expect(document.querySelectorAll(".row-item .row")).toHaveLength(3);
    const review = document.querySelector<HTMLDetailsElement>('details[data-status="review"]')!;
    expect(review.classList.contains("is-empty")).toBe(true);
    expect(review.querySelector(".rows")).toBeNull();
    expect(review.querySelector(".section-count")!.textContent).toBe("0");
    // 「なし」は見出しの Epic の札の行にだけ出し、空の節には出さない
    expect(review.textContent).not.toContain("なし");
    // 終わった状態（Done）の節の件数だけ塗らず、数字だけにする
    expect(
      columns.map((c) => c.querySelector(".section-count")!.classList.contains("is-plain")),
    ).toEqual([false, false, false, true]);
  });

  it("サイドバーのカンバンの行は、開いた Plan に入っていれば Plan の番号を Plan の色で出し、todo なら着手可・待ちの相手・承認待ちを出す。入っていない未完了の行には破線の空き枠を出す。カンバンに状態の丸印は出さず、medium の行は優先度の印を出さない", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "待つ", priority: "high", iteration: "s0" }),
      ticket({ id: "t5", title: "外", priority: "low", iteration: "s0" }),
      ticket({ id: "t6", title: "閉じた計画", iteration: "s0" }),
      ticket({ id: "t7", title: "承認前", iteration: "s0" }),
      ticket({ id: "t8", title: "終わり外", status: "done", iteration: "s0" }),
      ticket({ id: "t9", title: "やめた外", status: "abandoned", iteration: "s0" }),
      ticket({ id: "t10", title: "外の high", priority: "high", iteration: "s0" }),
    );
    client.data.plans.push(
      plan({
        id: "p7",
        tickets: ["t1", "t2", "t3", "t4"],
        after: { t3: ["t1"], t4: ["t2", "t3"] },
      }),
      plan({ id: "p8", tickets: ["t6"], status: "closed" }),
      plan({ id: "p9", tickets: ["t7"], status: "pending" }),
    );
    mount(client, hostOf("sidebar"));
    await screen.findByText("待つ");
    const endOf = (title: string) => kanbanRowOf(title).querySelector(".row-end");
    // カンバンの行に状態の丸印は出さない。medium（ログイン）は優先度の印を出さない
    expect(document.querySelectorAll(".board .row .status-dot")).toHaveLength(0);
    expect(kanbanRowOf("API").classList.contains("kanban-row")).toBe(true);
    expect(kanbanRowOf("ログイン").querySelector(".priority-mark")).toBeNull();

    // in_progress：上の段に優先度の印と Plan の番号（下の段は着手可・待ちの todo の行だけ）
    const api = endOf("API")!;
    expect(api.querySelector(".row-plan")!.textContent).toBe("p7");
    expect(api.querySelector(".row-plan")!.classList.contains("plan-color-2")).toBe(true);
    expect(api.querySelector(".priority-high")).toBeTruthy();
    expect(api.querySelector(".row-end-sub")).toBeNull();
    // todo で待ちが終わっている：着手可
    expect(endOf("画面")!.querySelector(".row-ready")!.textContent).toBe("着手可");
    // todo で待ちが残る：先頭の相手と残りの件数。優先度の印は上の段の Plan の番号の左
    const wait = endOf("待つ")!;
    expect(wait.querySelector(".row-wait")!.textContent).toBe("t2+1 待ち");
    expect(wait.querySelector(".row-wait")!.getAttribute("title")).toBe("t2・t3 を待っている");
    expect(wait.querySelector(".priority-high")).toBeTruthy();
    expect(wait.querySelector(".row-plan")!.textContent).toBe("p7");
    // 承認待ちの Plan の todo は、待ちがなくても「承認待ち」
    expect(endOf("承認前")!.querySelector(".row-wait")!.textContent).toBe("承認待ち");
    expect(endOf("承認前")!.querySelector(".row-ready")).toBeNull();
    // 開いた Plan に入っていない・閉じた Plan だけのチケットは、優先度の印の右に Plan の番号の代わりの破線の空き枠
    const slot = endOf("外")!.querySelector(".row-plan-slot")!;
    expect(slot.textContent).toBe("—");
    expect(slot.getAttribute("title")).toBe("開いた Plan に入っていない");
    expect(endOf("外")!.querySelector(".row-plan")).toBeNull();
    expect(endOf("外")!.querySelector(".priority-low")).toBeTruthy();
    // Plan の外の high は優先度の札だけを出し、下の段（着手可・待ち・実行中）は出さない
    expect(endOf("外の high")!.querySelector(".priority-high")).toBeTruthy();
    expect(endOf("外の high")!.querySelector(".row-end-sub")).toBeNull();
    expect(endOf("閉じた計画")!.querySelector(".row-plan-slot")).toBeTruthy();
    // 開いた Plan に入っている行・done と中止の行には出ない
    expect(endOf("API")!.querySelector(".row-plan-slot")).toBeNull();
    expect(endOf("待つ")!.querySelector(".row-plan-slot")).toBeNull();
    expect(kanbanRowOf("終わり外").querySelector(".row-plan-slot")).toBeNull();
    expect(kanbanRowOf("やめた外").querySelector(".row-plan-slot")).toBeNull();
  });

  it("サイドバーのバックログの行は、開いた Plan に入っていればカンバンと同じ Plan の番号と着手可・待ちの相手・承認待ちを出し、入っていない行には優先度の札だけを出す", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "今", status: "active" })];
    client.data.tickets = [
      ticket({ id: "t1", title: "前", status: "in_progress", iteration: "s1" }),
      ticket({ id: "t2", title: "着手できる", iteration: "s1" }),
      ticket({ id: "t3", title: "待つ", priority: "high", iteration: "s1" }),
      ticket({ id: "t4", title: "外", iteration: "s1" }),
      ticket({ id: "t5", title: "閉じた計画", iteration: "s1" }),
      ticket({ id: "t6", title: "承認前", iteration: "s1" }),
      // Iteration のないチケット（「Iteration なし」の区画の行）も、Plan の番号と着手可・待ちを出す
      ticket({ id: "t7", title: "区画なし待つ", priority: "high" }),
      ticket({ id: "t8", title: "区画なし着手" }),
    ];
    client.data.plans.push(
      plan({
        id: "p7",
        tickets: ["t1", "t2", "t3", "t7", "t8"],
        after: { t3: ["t1"], t7: ["t3"] },
      }),
      plan({ id: "p8", tickets: ["t5"], status: "closed" }),
      plan({ id: "p9", tickets: ["t6"], status: "pending" }),
    );
    mount(client, hostOf("sidebar"));
    await screen.findByText("待つ");
    const rowOf = (title: string) => screen.getByText(title).closest(".row")!;
    const endOf = (title: string) => rowOf(title).querySelector(".row-end");

    // in_progress：上の段は Plan の番号（medium は優先度の印を出さない）。着手可・待ちは todo の行だけで、下の段は出さない
    expect(endOf("前")!.querySelector(".row-plan")!.textContent).toBe("p7");
    expect(endOf("前")!.querySelector(".row-plan")!.classList.contains("plan-color-2")).toBe(true);
    expect(endOf("前")!.querySelector(".row-end-sub")).toBeNull();
    expect(endOf("前")!.querySelector(".priority-mark")).toBeNull();
    expect(endOf("着手できる")!.querySelector(".row-ready")!.textContent).toBe("着手可");
    const wait = endOf("待つ")!;
    expect(wait.querySelector(".row-wait")!.textContent).toBe("t1 待ち");
    expect(wait.querySelector(".row-wait")!.getAttribute("title")).toBe("t1 を待っている");
    // 優先度の印（high）は上の段の左端、Plan の番号の左。下の段は待ちだけ
    expect(wait.querySelector(".row-end-top .priority-high")).toBeTruthy();
    expect(wait.querySelector(".row-end-top .row-plan")!.textContent).toBe("p7");
    expect(wait.querySelector(".priority-high")).toBeTruthy();
    expect(endOf("承認前")!.querySelector(".row-wait")!.textContent).toBe("承認待ち");
    // Plan に入っていない・閉じた Plan の行は medium なので右端に何も出さない
    for (const title of ["外", "閉じた計画"]) {
      expect(endOf(title)!.querySelector(".row-end-sub")).toBeNull();
      expect(endOf(title)!.querySelector(".row-end-top")!.innerHTML).toBe("");
    }
    // Iteration のない行（「Iteration なし」の区画）も同じ。待ちは下の段、優先度の札と Plan の番号は上の段
    expect(endOf("区画なし待つ")!.querySelector(".row-wait")!.textContent).toBe("t3 待ち");
    expect(endOf("区画なし待つ")!.querySelector(".priority-high")).toBeTruthy();
    expect(endOf("区画なし待つ")!.querySelector(".row-plan")!.textContent).toBe("p7");
    expect(endOf("区画なし着手")!.querySelector(".row-ready")!.textContent).toBe("着手可");
  });

  it("サイドバーのバックログの行に右クリックのメニューの文脈（data-vscode-context）を付ける", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations.push(iteration({ id: "s1", name: "最初", status: "active" }));
    client.data.tickets.push(ticket({ id: "t4", title: "入った", iteration: "s1" }));
    mount(client, hostOf("sidebar"));
    await screen.findByText("入った");
    const contextOf = (title: string) =>
      JSON.parse(screen.getByText(title).closest("li")!.getAttribute("data-vscode-context")!);
    // 「詳細を開く」「ID をコピー」が使う文脈だけで、エージェントに頼む対象・候補・おすすめは載せない
    expect(contextOf("入った")).toEqual({
      webviewSection: "deguboardItem",
      id: "t4",
      preventDefaultContextMenuItems: true,
    });
    expect(contextOf("画面")).toMatchObject({ id: "t3" });
  });

  it("サイドバーのカンバンの右クリックの文脈は、行と Iteration の見出しが場所によらない 1 つの名前と ID だけを載せ、ID のない状態の節の見出しは既定のメニューを止めるだけで、頼む対象は載せない", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("ログイン");
    const contexts = [...document.querySelectorAll("[data-vscode-context]")].map(
      (el) => JSON.parse(el.getAttribute("data-vscode-context")!) as Record<string, unknown>,
    );
    const ids = contexts.flatMap((c) => (c["id"] ? [c["id"]] : []));
    expect(new Set(ids)).toEqual(new Set(["s0", "t1", "t2", "t3"]));
    for (const c of contexts) {
      if (c["id"])
        expect(c).toEqual({
          webviewSection: "deguboardItem",
          id: c["id"],
          preventDefaultContextMenuItems: true,
        });
      else expect(c).toEqual({ preventDefaultContextMenuItems: true });
    }
    expect(contexts.some((c) => !c["id"])).toBe(true);
  });

  it("エディタのパネルの詳細のタイトルと中の行は、右クリックの文脈に ID を載せない（「詳細を開く」「ID をコピー」は左パネルだけ）", async () => {
    window.location.hash = "#/iterations/s0";
    const client = boardClient();
    client.handlers["iteration.show"] = () =>
      iterationDetail(client.data.iterations[0]!, client.data.tickets);
    mount(client, hostOf("panel"));
    await screen.findByText("画面");
    const contexts = [...document.querySelectorAll("[data-vscode-context]")].map(
      (el) => JSON.parse(el.getAttribute("data-vscode-context")!) as Record<string, unknown>,
    );
    expect(contexts.length).toBeGreaterThan(0);
    for (const c of contexts) expect(c).toEqual({ preventDefaultContextMenuItems: true });
  });

  it("エディタのパネルのチケットと Epic の詳細も、右クリックの文脈に ID を載せない", async () => {
    const contextsOf = () =>
      [...document.querySelectorAll("[data-vscode-context]")].map(
        (el) => JSON.parse(el.getAttribute("data-vscode-context")!) as Record<string, unknown>,
      );
    // チケットの詳細（タイトル・中の要素）
    window.location.hash = "#/tickets/t3";
    mount(mockClient(), hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    expect(contextsOf().length, "文脈のある要素").toBeGreaterThan(0);
    for (const c of contextsOf()) expect(c).toEqual({ preventDefaultContextMenuItems: true });
    cleanup();

    // Epic の詳細（題・中の行）
    window.location.hash = "#/epics/e1";
    const client = mockClient();
    client.handlers["epic.show"] = () => ({
      ...client.data.epics[0],
      body: "",
      tickets: client.data.tickets.filter((t) => t.epic === "e1"),
    });
    mount(client, hostOf("panel"));
    await screen.findByText("API");
    expect(contextsOf().length, "文脈のある要素").toBeGreaterThan(0);
    for (const c of contextsOf()) expect(c).toEqual({ preventDefaultContextMenuItems: true });
  });

  it("サイドバーのカンバンの In Progress の行の右端の下の段に、Run を古い順に 3 個までの丸と「+n」と最後の丸の文字で並べ、行の頭には何も出さず、読み直しで変わる", async () => {
    const client = boardClient();
    client.data.plans.push(plan({ id: "p7", tickets: ["t2"] }));
    client.data.workflow.steps = [{ id: "implement", label: "Implement" }];
    let recent: TicketRunsView[] = [
      ticketRuns(
        "t2",
        [
          runningSummary({ id: "r3" }),
          runSummary({
            id: "r2",
            step: "fix",
            result: "success",
            retries: 2,
            waited_seconds: 120,
          }),
          runSummary({
            id: "r1",
            step: "review",
            result: "success",
            review: { heavy: 1, light: 0, passed: false },
          }),
        ],
        5,
      ),
      // todo の行は、閉じた Run だけなら並べない
      ticketRuns("t3", [runSummary({ result: "success" })]),
    ];
    client.handlers["ticket.list"] = () => [...client.data.tickets];
    client.handlers["run.recent"] = () => recent;
    const send = mountWithBridge(client);
    await waitFor(() => expect(kanbanRowOf("API").querySelector(".run-pips")).toBeTruthy());
    expect(client.calls.find((c) => c.name === "run.recent")!.input).toEqual({});
    const api = kanbanRowOf("API");
    // 行の頭には印を出さず、番号から始める。優先度の印と Plan の番号は上の段
    expect(api.firstElementChild!.tagName).toBe("CODE");
    expect(api.querySelector(".row-end-top .priority-high")).toBeTruthy();
    expect(api.querySelector(".row-end-top .row-plan")!.textContent).toBe("p7");
    // 古い順に r1（重い指摘）・r2（成功）・r3（実行中。最後の丸は大きい）、それより古い 2 回は「+2」
    const pips = [...api.querySelectorAll(".run-pip")];
    expect(pips.map((p) => p.className)).toEqual([
      "run-pip run-heavy",
      "run-pip run-success",
      "run-pip run-running is-last",
    ]);
    expect(api.querySelector(".run-pips-more")!.textContent).toBe("+2");
    expect(api.querySelector(".run-pips-caption")!.textContent).toBe("実装 · 12分");
    // 並び全体に読み上げ用の名前。丸ごとに Tab で止まり、説明（手・結果・時刻とかかった時間・直した指摘の数）を持つ
    expect(
      within(api as HTMLElement)
        .getByRole("group")
        .getAttribute("aria-label"),
    ).toBe("Run 5 回。最後は 実装 · 12分");
    expect(pips.every((p) => p.getAttribute("tabindex") === "0")).toBe(true);
    const fix = pips[1]!.closest(".run-pip-wrap")!.querySelector(".run-pip-tip")!;
    expect([...fix.children].map((c) => c.textContent)).toEqual([
      "fix · 成功",
      // 閉じた Run はチケット詳細の Run の行と同じく、待ちを除いた作業時間に待ちを添える
      `${formatTime("2026-11-14T01:00:00Z")} · 8分 0秒（待ち 2分 0秒）`,
      "直した指摘 2",
    ]);
    expect(pips[0]!.getAttribute("aria-label")).toContain("指摘 重い 1 / 軽い 0");
    expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeNull();

    // ターミナルで t3 の Run を始めた：todo でも実行中の Run があれば並べる。steps に label のない手は id のまま
    recent = [ticketRuns("t3", [runningSummary({ step: "fix" })])];
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() => expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeTruthy());
    expect(kanbanRowOf("画面").querySelector(".run-pips-caption")!.textContent).toBe("fix · 12分");
    expect(kanbanRowOf("API").querySelector(".run-pips")).toBeNull();
    expect(kanbanRowOf("API").querySelector(".row-end-sub")).toBeNull();
  });

  it("最後の Run が返事待ちか失敗・中断の行は地の色を変え、ほかの行は変えない", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "落ちた", status: "review", iteration: "s0" }),
      ticket({ id: "t5", title: "止めた", status: "in_progress", iteration: "s0" }),
    );
    client.handlers["run.recent"] = () => [
      ticketRuns("t2", [runningSummary({ waiting_since: "2026-11-04T11:55:00Z" })]),
      ticketRuns("t4", [runSummary({ result: "failure", error: "テストが落ちた" })]),
      ticketRuns("t5", [
        runSummary({ result: "interrupted", finished_at: "2026-11-04T09:00:00Z" }),
      ]),
    ];
    mountWithBridge(client);
    await waitFor(() => expect(kanbanRowOf("API").querySelector(".run-pips")).toBeTruthy());
    const item = (title: string) => kanbanRowOf(title).closest(".row-item")!;
    expect(item("API").classList.contains("run-tone-waiting")).toBe(true);
    expect(kanbanRowOf("API").querySelector(".run-pips-caption")!.textContent).toBe(
      "返事待ち · 5分",
    );
    expect(item("落ちた").classList.contains("run-tone-failed")).toBe(true);
    expect(item("止めた").classList.contains("run-tone-failed")).toBe(true);
    expect(kanbanRowOf("止めた").querySelector(".run-pips-caption")!.textContent).toBe(
      "中断 · 3時間前",
    );
    expect(item("画面").className).not.toMatch(/run-tone/);
  });

  it("サイドバーのカンバンでは、待ちと承認待ちの todo の行だけタイトルを薄くし、実行中の Run がある行は待ちでも薄くしない", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "待つ", iteration: "s0" }),
      ticket({ id: "t5", title: "外", iteration: "s0" }),
      ticket({ id: "t7", title: "承認前", iteration: "s0" }),
      ticket({ id: "t8", title: "待ちで実行中", iteration: "s0" }),
    );
    client.data.plans.push(
      plan({
        id: "p7",
        tickets: ["t2", "t3", "t4", "t8"],
        // in_progress の t2 にも待ちの相手を残し、todo でなければ薄くしないことを確かめる
        after: { t2: ["t3"], t4: ["t2"], t8: ["t2"] },
      }),
      plan({ id: "p9", tickets: ["t7"], status: "pending" }),
    );
    client.handlers["run.recent"] = () => [runningOf("t8")];
    mountWithBridge(client);
    await waitFor(() =>
      expect(kanbanRowOf("待ちで実行中").querySelector(".run-running")).toBeTruthy(),
    );
    const dimmed = (title: string) =>
      kanbanRowOf(title).closest(".row-item")!.classList.contains("is-waiting");
    // 待ちと承認待ちは薄くする
    expect(kanbanRowOf("待つ").querySelector(".row-wait")!.textContent).toBe("t2 待ち");
    expect(dimmed("待つ")).toBe(true);
    expect(dimmed("承認前")).toBe(true);
    // 着手可・Plan の外・待ちの相手が残る in_progress は薄くしない
    expect(kanbanRowOf("画面").querySelector(".row-ready")).toBeTruthy();
    expect(dimmed("画面")).toBe(false);
    expect(dimmed("外")).toBe(false);
    expect(dimmed("API")).toBe(false);
    // 実行中の Run がある todo は、Plan の待ちが残っていても薄くしない
    expect(dimmed("待ちで実行中")).toBe(false);
  });

  it("Run の要約を読み終えるまでは、行に Run の並びを出さず、待ちの行も薄くせず、ほかの一覧はそれを待たずに出す。読み終えると実行中でない待ちの行だけ薄くする", async () => {
    const client = boardClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "待つ", iteration: "s0" }),
      ticket({ id: "t8", title: "待ちで実行中", iteration: "s0" }),
    );
    client.data.plans.push(
      plan({ id: "p7", tickets: ["t2", "t4", "t8"], after: { t4: ["t2"], t8: ["t2"] } }),
    );
    let finish: (runs: TicketRunsView[]) => void = () => {};
    client.handlers["run.recent"] = () =>
      new Promise<TicketRunsView[]>((resolve) => (finish = resolve));
    render(
      <StoreProvider client={client} readRunning>
        <HostProvider host={hostOf("sidebar")}>
          <App />
        </HostProvider>
      </StoreProvider>,
    );
    await screen.findByText("待つ");
    await waitFor(() => expect(client.calls.some((c) => c.name === "run.recent")).toBe(true));
    const dimmed = (title: string) =>
      kanbanRowOf(title).closest(".row-item")!.classList.contains("is-waiting");
    // 読み終える前：Run の並びを出さず、待ちの印は出すが、どの行も薄くしない
    expect(document.querySelector(".run-pips")).toBeNull();
    await waitFor(() =>
      expect(kanbanRowOf("待つ").querySelector(".row-wait")!.textContent).toBe("t2 待ち"),
    );
    expect(dimmed("待つ")).toBe(false);
    expect(dimmed("待ちで実行中")).toBe(false);
    // 読み終えた後：実行中でない待ちの行だけ薄くする
    act(() => finish([runningOf("t8")]));
    await waitFor(() => expect(dimmed("待つ")).toBe(true));
    expect(kanbanRowOf("待ちで実行中").querySelector(".run-running")).toBeTruthy();
    expect(dimmed("待ちで実行中")).toBe(false);
  });

  it("readRunning でなければ（左パネルでなければ）Run の要約を読まず、行に Run の並びを出さない", async () => {
    const client = boardClient();
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(client.calls.some((c) => c.name === "run.recent")).toBe(false);
    expect(document.querySelector(".run-pips")).toBeNull();
  });

  it("Run の要約の読み直しが重なり、後から古い結果が返っても、新しい結果の並びを残す", async () => {
    const client = boardClient();
    /** run.recent の応答を、呼ばれた順に後から返す */
    const pending: ((runs: TicketRunsView[]) => void)[] = [];
    client.handlers["run.recent"] = () =>
      new Promise<TicketRunsView[]>((resolve) => pending.push(resolve));
    const send = mountWithBridge(client);
    await waitFor(() => expect(pending.length).toBe(1));
    act(() => pending[0]!([runningOf("t3")]));
    await waitFor(() => expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeTruthy());

    // 読み直しを 2 回起こす。1 回目（古い）は t3、2 回目（新しい）は t2 が実行中と返す。
    // 重なった読み直しの古い方は run.recent まで進まないので、1 回目が run.recent を頼んでから 2 回目を起こす
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() => expect(pending.length).toBe(2));
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() => expect(pending.length).toBe(3));
    await act(async () => pending[2]!([runningOf("t2")]));
    await waitFor(() => expect(kanbanRowOf("API").querySelector(".run-pips")).toBeTruthy());
    expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeNull();
    // 古い 1 回目が後から返っても、新しい結果を上書きしない
    await act(async () => pending[1]!([runningOf("t3")]));
    expect(kanbanRowOf("API").querySelector(".run-pips")).toBeTruthy();
    expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeNull();
  });

  it("Run の要約が読み直しで読めなくても、前の並びを残し、エラーの通知を出さない", async () => {
    const client = boardClient();
    let fail = false;
    client.handlers["run.recent"] = () => {
      if (fail) throw new Error("runs を読めない");
      return [runningOf("t3")];
    };
    const send = mountWithBridge(client);
    await waitFor(() => expect(kanbanRowOf("画面").querySelector(".run-pips")).toBeTruthy());
    const before = client.calls.filter((c) => c.name === "run.recent").length;

    fail = true;
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() =>
      expect(client.calls.filter((c) => c.name === "run.recent").length).toBe(before + 1),
    );
    // 失敗した run.recent の後始末を待つ
    await act(async () => {});
    expect(kanbanRowOf("画面").querySelector(".run-pips-caption")!.textContent).toBe(
      "implement · 12分",
    );
    expect(document.querySelector(".notice")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("サイドバーではチケット詳細のルートでもバックログを出す（詳細はエディタのパネル）", async () => {
    window.location.hash = "#/tickets/t3";
    mount(mockClient(), hostOf("sidebar"));
    await screen.findByText("API");
    expect(screen.queryByRole("heading", { level: 1, name: "画面" })).toBeNull();
    expect(document.querySelectorAll(".backlog-main ul.rows > li")).toHaveLength(2);
  });

  it("Webview がリンクのクリックを横取りしても（document で preventDefault）、タブを押すとハッシュが変わり aria-current が移る", async () => {
    const intercept = (e: Event) => e.preventDefault();
    document.addEventListener("click", intercept);
    try {
      mount(boardClient(), hostOf("sidebar"));
      await screen.findByText("ログイン");
      const board = screen.getByRole("link", { name: "カンバン" });
      expect(board.getAttribute("aria-current")).toBe("page");
      fireEvent.click(screen.getByRole("link", { name: "バックログ" }));
      expect(window.location.hash).toBe("#/backlog");
      await screen.findByRole("heading", { level: 1, name: "バックログ" });
      expect(screen.getByRole("link", { name: "バックログ" }).getAttribute("aria-current")).toBe(
        "page",
      );
      expect(board.getAttribute("aria-current")).toBeNull();
    } finally {
      document.removeEventListener("click", intercept);
    }
  });

  it("エディタのパネルのチケットリンクはホストに開いてもらい（同じパネルで遷移して題が変わる）、一覧の画面へのリンクはサイドバーに出してもらう", async () => {
    window.location.hash = "#/epics/e1";
    const client = mockClient();
    client.handlers["epic.show"] = () => ({
      ...client.data.epics[0],
      body: "",
      tickets: client.data.tickets.filter((t) => t.epic === "e1"),
    });
    const opened: Route[] = [];
    const shown: Route[] = [];
    mount(
      client,
      hostOf(
        "panel",
        (route) => opened.push(route),
        (route) => shown.push(route),
      ),
    );
    fireEvent.click(await screen.findByText("API"));
    expect(opened).toEqual([{ page: "ticket", id: "t2" }]);
    fireEvent.click(screen.getByRole("link", { name: "この Epic でカンバンを見る" }));
    expect(shown).toEqual([{ page: "board", epic: "e1" }]);
    expect(window.location.hash).toBe("#/epics/e1");
  });

  it("エディタのパネルはチケット・Epic・Iteration の詳細にタブのヘッダーを出さない", async () => {
    window.location.hash = "#/tickets/t3";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "最初", status: "closed" })];
    client.handlers["epic.show"] = () => ({ ...client.data.epics[0], body: "", tickets: [] });
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!);
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    expect(screen.queryByRole("navigation", { name: "画面" })).toBeNull();
    for (const hash of ["#/epics/e1", "#/iterations/s1"]) {
      cleanup();
      window.location.hash = hash;
      mount(client, hostOf("panel"));
      await screen.findByRole("heading", { level: 1 });
      expect(screen.queryByRole("navigation", { name: "画面" })).toBeNull();
    }
  });

  it("チケット詳細に経過の節があり、変化を時刻の順に出す。エディタのパネルでも出る", async () => {
    window.location.hash = "#/tickets/t2";
    const client = mockClient();
    const base = { kind: "ticket", id: "t2", commit: "c", author: "eiki", subject: "s" };
    client.handlers["history"] = (input) => {
      expect(input).toEqual({ ticket: "t2" });
      return {
        events: [
          {
            ...base,
            commit: "c1",
            type: "created",
            at: "2026-11-01T00:00:00Z",
            changes: [{ field: "status", from: null, to: "todo" }],
          },
          {
            ...base,
            commit: "c2",
            type: "changed",
            at: "2026-11-01T01:00:00Z",
            changes: [
              { field: "status", from: "todo", to: "in_progress" },
              { field: "assignee", from: null, to: "eiki/agent" },
            ],
          },
          {
            ...base,
            commit: "c3",
            type: "changed",
            at: "2026-11-01T02:00:00Z",
            changes: [
              { field: "iteration", from: "s1", to: null },
              { field: "pr", from: null, to: "5" },
            ],
          },
        ],
        shallow: true,
        incomplete: ["t2"],
      };
    };
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 2, name: "経過" });
    // 行の文は describeEvent が 1 つの文字列にしたもの（連結ではない）ので、行ごとに読んで並びを確かめる
    const items = await waitFor(() => {
      const list = [...document.querySelectorAll(".timeline-list .timeline-text")];
      expect(list).toHaveLength(3);
      return list.map((e) => e.textContent);
    });
    expect(items).toEqual([
      "起票 ・ Todo",
      "Todo → In Progress ・ 担当: eiki/agent",
      "Iteration s1 から外した ・ PR #5",
    ]);
    expect(screen.getByText(/これより前の経過は欠けている/)).toBeTruthy();
    // 同じ日付なので日付の行は 1 つ。各行は時刻だけと作者を出し、Status の変わらない行は中の空いた丸
    const days = [...document.querySelectorAll(".timeline-day")].map((e) => e.textContent);
    expect(days).toEqual(["2026-11-01"]);
    const times = [...document.querySelectorAll(".timeline-list li:not(.timeline-day) > time")];
    expect(times.map((e) => e.textContent)).toEqual(["00:00", "01:00", "02:00"]);
    const authors = [...document.querySelectorAll(".timeline-author")].map((e) => e.textContent);
    expect(authors).toEqual(["eiki", "eiki", "eiki"]);
    expect(document.querySelectorAll(".timeline-list .status-dot-empty")).toHaveLength(1);
  });

  it("サイドバーのバックログは検索欄の漏斗で絞り込みの欄を開閉し、漏斗は条件が効いている間だけ色付き。件数は絞っているときだけ「n / m 件」を出し、消すボタンは条件があるときだけ", async () => {
    window.location.hash = "#/backlog";
    const host = hostOf("sidebar");
    mount(mockClient(), host);
    await screen.findByText("API");
    expect(screen.getByLabelText("検索")).toBeTruthy();
    const funnel = () => screen.getByRole("button", { name: /^絞り込み(（絞っている）)?$/ });
    const fields = () => document.getElementById("backlog-filters");
    const count = () => document.querySelector(".quick-filters .count")?.textContent ?? null;
    expect(count()).toBeNull();
    expect(document.querySelector(".toolbar > .muted")).toBeNull();
    expect(fields()).toBeNull();
    expect(funnel().getAttribute("aria-expanded")).toBe("false");
    expect(funnel().classList.contains("active")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /最初の版/ }));
    expect(count()).toBe("1 / 2 件");
    expect(funnel().classList.contains("active")).toBe(true);
    expect(funnel().getAttribute("aria-label")).toBe("絞り込み（絞っている）");
    // Epic の条件は Epic のチップで見えているので、札にはしない
    expect(document.querySelector(".quick-filters .filter-chip")).toBeNull();
    fireEvent.click(funnel());
    expect(host.state.get("backlog.filters")).toBe(true);
    expect(funnel().getAttribute("aria-expanded")).toBe("true");
    expect(funnel().getAttribute("aria-controls")).toBe("backlog-filters");
    expect(within(fields()!).getByRole("button", { name: "絞り込みを消す" })).toBeTruthy();
    fireEvent.click(funnel());
    expect(host.state.get("backlog.filters")).toBe(false);
    expect(fields()).toBeNull();
  });

  it("サイドバーのバックログの区画は、見出しを状態の帯と 2 段（番号・名前・件数／状態・月日の期間・目標）にし、「…」と開始・閉じるを出さない", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations = [
      iteration({
        id: "s1",
        name: "今",
        status: "active",
        // 実績の started_at から出す（active は開始だけ）
        started_at: "2026-11-01T12:00:00Z",
        goal: "左パネルを整える（t2、feat/t3 は ID にしない）",
      }),
      iteration({ id: "s2", name: "次", status: "planned" }),
    ];
    client.data.tickets[1]!.iteration = "s1";
    client.data.tickets[2]!.iteration = "s1";
    const opened: Route[] = [];
    mount(
      client,
      hostOf("sidebar", (route) => opened.push(route)),
    );
    await screen.findByText("API");
    const [s1] = [...document.querySelectorAll<HTMLDetailsElement>("details.backlog-section")];
    expect(s1!.classList.contains("iteration-active")).toBe(true);
    const lines = [...s1!.querySelectorAll("summary > .head-line")];
    expect(lines.map((l) => l.textContent)).toEqual([
      "s1 今2 件",
      "進行中11/01–左パネルを整える（t2、feat/t3 は ID にしない）",
    ]);
    // 2 段目は 1 行で目標から省略し、目標の全文はツールチップで読む（カンバンの見出しと同じ部品）
    const goal = lines[1]!.querySelector(".goal")!;
    expect(goal.getAttribute("title")).toBe("左パネルを整える（t2、feat/t3 は ID にしない）");
    // 目標の中の ID はカンバンの見出しと同じく詳細へのリンクにし、ふつうのクリックで開く
    const links = [...goal.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["t2"]);
    fireEvent.click(links[0]!);
    expect(opened).toEqual([{ page: "ticket", id: "t2" }]);
    expect(s1!.open).toBe(true);
    expect(s1!.querySelector(".actions")).toBeNull();
    expect(screen.queryByRole("button", { name: "s1 の操作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "閉じる" })).toBeNull();
    expect(screen.queryByRole("button", { name: "開始する" })).toBeNull();
  });

  it("サイドバーのバックログの 0 件の区画（planned・Iteration なし）は 2 段目のない 1 行に畳み、「Iteration なし」は 1 つの名前で、作るボタンは出さない", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s1", name: "今", status: "active" }),
      iteration({ id: "s2", name: "次", status: "planned", goal: "次の目標" }),
    ];
    for (const t of client.data.tickets) t.iteration = "s1";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const [, s2, none] = [
      ...document.querySelectorAll<HTMLDetailsElement>("details.backlog-section"),
    ];
    for (const s of [s2!, none!]) {
      expect(s.open).toBe(false);
      expect(s.classList.contains("empty-section")).toBe(true);
      expect(s.querySelectorAll("summary > .head-line")).toHaveLength(1);
    }
    expect(s2!.querySelector("summary .name")!.textContent).toBe("s2 次");
    // 0 件の区画は件数の「0 件」を出す
    expect(s2!.querySelector("summary .count")!.textContent).toBe("0 件");
    expect(none!.querySelector("summary .name")!.textContent).toBe("Iteration なし");
    expect(none!.querySelector("summary .count")!.textContent).toBe("0 件");
    expect(none!.querySelector("summary .name")!.children).toHaveLength(0);
    // Iteration を作るのはエージェントに頼む（UI-7）
    expect(screen.queryByRole("button", { name: "Iteration を作る" })).toBeNull();
  });

  it("サイドバーのバックログの行は区画の中も区画なしの一覧も high・low の印（矢印と文字）を出し medium は出さず、low の区切りの行を入れず、状態の丸印は todo だけ白抜きにする", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "今", status: "active" })];
    client.data.tickets = [
      ticket({ id: "t1", title: "高い", status: "review", priority: "high", iteration: "s1" }),
      ticket({ id: "t2", title: "中くらい", status: "in_progress", iteration: "s1" }),
      ticket({
        id: "t3",
        title: "低い作業中",
        status: "in_progress",
        priority: "low",
        iteration: "s1",
      }),
      ticket({ id: "t4", title: "低い", priority: "low", iteration: "s1" }),
      ticket({ id: "t5", title: "区画の外", priority: "low" }),
    ];
    mount(client, hostOf("sidebar"));
    await screen.findByText("高い");
    const [s1, none] = [
      ...document.querySelectorAll<HTMLDetailsElement>("details.backlog-section"),
    ];
    const list = s1!.querySelector("ul.rows")!;
    expect(list.classList.contains("backlog-rows")).toBe(true);
    // 行だけが並ぶ
    expect([...list.children].map((li) => li.querySelector("code")!.textContent)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
    ]);
    // 右端の 1 段目の左端に high・low の印（矢印と文字）。medium（中くらい）は出さない
    const marks = [...list.querySelectorAll(".row")].map((r) =>
      r.querySelector(".row-end-top > .priority-mark"),
    );
    expect(marks.map((m) => m?.querySelector(".priority-text")?.textContent ?? null)).toEqual([
      "high",
      null,
      "low",
      "low",
    ]);
    // 「Iteration なし」の区画の行（区画の外 t5 low）も同じ印を出す
    expect(none!.querySelector(".row .priority-mark .priority-text")!.textContent).toBe("low");
    // 状態の丸印は状態ごとに出す（review 1・in_progress 2・todo 1）。カンバンの Run の並び（run-pips）は出さない
    expect(list.querySelectorAll(".status-dot")).toHaveLength(4);
    expect(list.querySelectorAll(".status-dot.status-review")).toHaveLength(1);
    expect(list.querySelectorAll(".status-dot.status-in_progress")).toHaveLength(2);
    expect(list.querySelectorAll(".status-dot.status-todo")).toHaveLength(1);
    expect(list.querySelector(".run-pips")).toBeNull();
    // Iteration が 1 つもなければ区画を出さず、行は一覧だけで出て、右端の札は同じ
    cleanup();
    client.data.iterations = [];
    client.data.tickets = [
      ticket({ id: "t1", title: "高い", priority: "high" }),
      ticket({ id: "t2", title: "低い", priority: "low" }),
    ];
    mount(client, hostOf("sidebar"));
    await screen.findByText("低い");
    expect(document.querySelector("details.backlog-section")).toBeNull();
    expect(document.querySelector("ul.rows")!.classList.contains("backlog-rows")).toBe(true);
    expect(
      [...document.querySelectorAll("ul.rows .row .priority-text")].map((m) => m.textContent),
    ).toEqual(["high", "low"]);
  });

  it("サイドバーのバックログは open の Epic が 0 本なら Epic の欄を出さない", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.epics = client.data.epics.map((e) => ({ ...e, status: "closed" as const }));
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(document.querySelector(".epic-chips")).toBeNull();
    expect(screen.queryByRole("group", { name: "Epic で絞る" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Epic なし/ })).toBeNull();
  });

  it("サイドバーのバックログは「自分」「作業中」「high」のチップを 1 行で出し、押すと絞り、効いているチップは塗る。もう一度押すと外れる。「自分」は操作している人か、その人の agent が担当のチケットに絞る", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "設定", status: "review", priority: "high" }),
    );
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const group = screen.getByRole("group", { name: "絞り込み" });
    const chip = (name: string) => within(group).getByRole("button", { name });
    expect(
      [...group.querySelectorAll(".chip")].map((c) => [
        c.textContent,
        c.getAttribute("aria-pressed"),
      ]),
    ).toEqual([
      ["自分", "false"],
      ["作業中", "false"],
      ["high", "false"],
    ]);
    const count = () => document.querySelector(".quick-filters .count")?.textContent ?? null;
    fireEvent.click(chip("作業中"));
    expect(chip("作業中").getAttribute("aria-pressed")).toBe("true");
    expect(count()).toBe("1 / 3 件");
    expect(screen.queryByText("画面")).toBeNull();
    expect(screen.queryByText("設定")).toBeNull();
    fireEvent.click(chip("作業中"));
    expect(chip("作業中").getAttribute("aria-pressed")).toBe("false");
    expect(count()).toBeNull();
    fireEvent.click(chip("high"));
    expect(chip("high").getAttribute("aria-pressed")).toBe("true");
    expect(count()).toBe("2 / 3 件");
    expect(screen.getByText("設定")).toBeTruthy();
    expect(screen.queryByText("画面")).toBeNull();
    // 「作業中」と「high」の条件はチップで見えているので、× の札にはしない
    expect(group.querySelector(".filter-chip")).toBeNull();

    // 「自分」のチップは、操作している人（whoami）か、その人の agent が担当のチケットに絞る
    cleanup();
    const mineClient = mockClient();
    mineClient.data.tickets.push(
      ticket({ id: "t4", title: "本人の", assignee: "eiki" }),
      ticket({ id: "t5", title: "本人の AI の", assignee: "eiki/agent" }),
      ticket({ id: "t6", title: "別の人の", assignee: "hana" }),
    );
    mount(mineClient, hostOf("sidebar"));
    await screen.findByText("本人の");
    const mineGroup = screen.getByRole("group", { name: "絞り込み" });
    const mine = within(mineGroup).getByRole("button", { name: "自分" });
    expect(mine.getAttribute("title")).toBe("自分か自分の agent の担当 で絞る");
    fireEvent.click(mine);
    expect(mine.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("本人の")).toBeTruthy();
    expect(screen.getByText("本人の AI の")).toBeTruthy();
    expect(screen.queryByText("別の人の")).toBeNull();
    expect(screen.queryByText("API")).toBeNull();
    expect(document.querySelector(".quick-filters .count")!.textContent).toBe("2 / 5 件");
    // 「自分」はチップで見えているので札にしない。「絞り込みを消す」で外れる
    expect(mineGroup.querySelector(".filter-chip")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^絞り込み(（絞っている）)?$/ }));
    fireEvent.click(screen.getByRole("button", { name: "絞り込みを消す" }));
    expect(mine.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("別の人の")).toBeTruthy();
  });

  it("サイドバーのバックログの行はタイトルの下にラベルを出し（PR があれば PR の右）、押すとそのラベルで絞って × の札を出し、もう一度押すと外れる。「表示」ボタンは漏斗の隣", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.tickets.push(
      ticket({ id: "t4", title: "設定", labels: ["web", "cli", "docs", "ux"], pr: 31 }),
    );
    const open = vi.fn();
    mount(client, hostOf("sidebar", open));
    await screen.findByText("設定");
    const search = document.querySelector(".backlog-search")!;
    expect(search.querySelector(".filter-toggle + .view-menu .view-toggle")).toBeTruthy();
    const row = screen.getByText("設定").closest<HTMLElement>("li")!;
    expect(row.className).toBe("sub-row backlog has-pr has-labels");
    // PR の欄の次にラベルの欄を置き、3 つまで出して残りは「+1」にまとめる
    expect(row.querySelector(".row-pr + .row-labels")).toBeTruthy();
    const labels = row.querySelector(".row-labels")!;
    expect([...labels.children].map((c) => c.textContent)).toEqual(["web", "cli", "docs", "+1"]);
    expect(labels.querySelector(".more")!.getAttribute("title")).toBe("web, cli, docs, ux");

    const count = () => document.querySelector(".quick-filters .count")?.textContent ?? null;
    fireEvent.click(within(row).getByRole("button", { name: "cli" }));
    expect(count()).toBe("1 / 3 件");
    expect(screen.queryByText("画面")).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector("[data-selected]")).toBeNull();
    expect(
      document.querySelector(".quick-filters .filter-chip .filter-chip-text")!.textContent,
    ).toBe("ラベル cli");
    const pressed = within(screen.getByText("設定").closest("li")!).getByRole("button", {
      name: "cli",
    });
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pressed);
    expect(count()).toBeNull();
    expect(screen.getByText("画面")).toBeTruthy();
  });

  it("サイドバーのバックログは、Epic の条件を × の札にせず、選んだ Epic が閉じて Epic の欄から消えても、選んでいる Epic の見出しの × で外せる", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    const send = mountWithBridge(client, { readRunning: false });
    await screen.findByText("API");
    const group = screen.getByRole("group", { name: "絞り込み" });
    fireEvent.click(screen.getByRole("button", { name: /最初の版/ }));
    // Epic は選んでいる Epic の見出し（components/epic-head.tsx）が × を持つので、札にしない
    expect(group.querySelector(".filter-chip")).toBeNull();
    expect(document.querySelector(".epic-head")).toBeTruthy();
    // Epic が閉じて欄から消えても、見出しは残る
    client.data.epics = client.data.epics.map((e) => ({ ...e, status: "closed" as const }));
    await deliver(send, { kind: "event", name: "reload" });
    await waitFor(() => expect(document.querySelector(".epic-chips")).toBeNull());
    expect(group.querySelector(".filter-chip")).toBeNull();
    expect(document.querySelector(".epic-head .name")!.textContent).toBe("e1 最初の版");
    fireEvent.click(screen.getByRole("button", { name: "Epic e1 の絞り込みを外す" }));
    expect(document.querySelector(".epic-head")).toBeNull();
    expect(screen.getByText("画面")).toBeTruthy();
  });

  it("サイドバーのバックログは漏斗で開いた欄で効いている条件を札で出し、× で外せる。× の読み上げは何を外すかを言う", async () => {
    window.location.hash = "#/backlog";
    mount(mockClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const group = screen.getByRole("group", { name: "絞り込み" });
    fireEvent.click(screen.getByRole("button", { name: /^絞り込み(（絞っている）)?$/ }));
    const fields = document.getElementById("backlog-filters")!;
    const select = (name: string) => within(fields).getByLabelText<HTMLSelectElement>(name);
    fireEvent.change(select("Status"), { target: { value: "todo" } });
    fireEvent.change(select("ラベル"), { target: { value: "web" } });
    const texts = () => [...group.querySelectorAll(".filter-chip-text")].map((c) => c.textContent);
    expect(texts()).toEqual(["Status Todo", "ラベル web"]);
    expect(document.querySelector(".quick-filters .count")!.textContent).toBe("1 / 2 件");
    fireEvent.click(screen.getByRole("button", { name: "ラベル web の絞り込みを外す" }));
    expect(select("ラベル").value).toBe("");
    expect(texts()).toEqual(["Status Todo"]);
    fireEvent.click(screen.getByRole("button", { name: "Status Todo の絞り込みを外す" }));
    expect(select("Status").value).toBe("");
    expect(group.querySelector(".filter-chip")).toBeNull();
    expect(document.querySelector(".quick-filters .count")).toBeNull();
    // 「作業中」以外の Status と「high」以外の優先度は札になる。「作業中」を押すと Status の札は消える
    fireEvent.change(select("優先度"), { target: { value: "low" } });
    expect(texts()).toEqual(["優先度 low"]);
    fireEvent.change(select("Status"), { target: { value: "review" } });
    fireEvent.click(within(group).getByRole("button", { name: "作業中" }));
    expect(texts()).toEqual(["優先度 low"]);
    expect(select("Status").value).toBe("in_progress");
  });

  it("サイドバーのバックログの Epic の札に触れるとその Epic の行を光らせてほかを薄くし、離れると戻る。「なし」は Epic のない行を光らせ、行に触れても絞っていても光らせない", async () => {
    window.location.hash = "#/backlog";
    mount(mockClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const marks = () =>
      ["API", "画面"].map((title) => {
        const row = screen.getByText(title).closest(".ticket-row")!;
        return row.classList.contains("epic-hit")
          ? "hit"
          : row.classList.contains("epic-dim")
            ? "dim"
            : "";
      });
    const group = screen.getByRole("group", { name: "Epic で絞る" });
    const [e1, none] = [...group.querySelectorAll<HTMLButtonElement>(".chip")];
    fireEvent.mouseEnter(screen.getByText("API").closest(".ticket-row")!);
    expect(marks()).toEqual(["", ""]);
    fireEvent.mouseEnter(e1!);
    expect(marks()).toEqual(["hit", "dim"]);
    fireEvent.mouseLeave(e1!);
    expect(marks()).toEqual(["", ""]);
    fireEvent.focus(none!);
    expect(marks()).toEqual(["dim", "hit"]);
    fireEvent.blur(none!);
    expect(marks()).toEqual(["", ""]);
    // 札を押して絞ると、触れたままでも光らせない。外すとまた光る
    fireEvent.mouseEnter(e1!);
    fireEvent.click(e1!);
    expect(e1!.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelectorAll(".epic-hit, .epic-dim").length).toBe(0);
    fireEvent.click(e1!);
    expect(marks()).toEqual(["hit", "dim"]);
  });

  it("サイドバーのバックログの Epic の札は番号だけを出し、押すと絞り、もう一度押すと外れる。「Epic なし」は「なし」と件数で絞れる", async () => {
    window.location.hash = "#/backlog";
    mount(mockClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const group = screen.getByRole("group", { name: "Epic で絞る" });
    const chips = [...group.querySelectorAll<HTMLButtonElement>(".chip")];
    expect(chips.map((c) => c.textContent)).toEqual(["e1", "なし 1"]);
    expect(chips.map((c) => c.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
    const count = () => document.querySelector(".quick-filters .count")?.textContent ?? null;
    fireEvent.click(chips[0]!);
    expect(chips[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(count()).toBe("1 / 2 件");
    expect(screen.queryByText("画面")).toBeNull();
    fireEvent.click(chips[0]!);
    expect(chips[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(count()).toBeNull();
    fireEvent.click(chips[1]!);
    expect(chips[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("画面")).toBeTruthy();
    expect(screen.queryByText("API")).toBeNull();
  });

  it("サイドバーのバックログの Epic の札が 2 行を超えるときは「ほか N」にまとめ、読み上げは Epic の言葉で出し、開くと「なし」を残して並ぶ", async () => {
    window.location.hash = "#/backlog";
    // jsdom は配置をしないので、1 行に 3 つ並ぶとして位置を返す（chips.test.tsx と同じ）
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        const row = this.parentElement;
        if (!row?.classList.contains("chip-row")) return 0;
        return Math.floor([...row.children].indexOf(this) / 3) * 20;
      },
    });
    try {
      const client = mockClient();
      const base = client.data.epics[0]!;
      client.data.epics = [1, 2, 3, 4, 5, 6].map((n) => ({ ...base, id: `e${n}`, title: `E${n}` }));
      mount(client, hostOf("sidebar"));
      await screen.findByText("API");
      const group = screen.getByRole("group", { name: "Epic で絞る" });
      const labels = () =>
        [...group.querySelectorAll(".chip")].map(
          (c) => c.querySelector("code")?.textContent ?? c.textContent,
        );
      await waitFor(() => expect(labels()).toEqual(["e1", "e2", "e3", "e4", "e5", "ほか 2"]));
      const more = screen.getByRole("button", { name: "Epic をあと 2 本出す" });
      expect(more.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(more);
      expect(labels()).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "なし 1", "畳む"]);
      expect(
        screen.getByRole("button", { name: "Epic を畳む" }).getAttribute("aria-expanded"),
      ).toBe("true");
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetTop", original);
    }
  });

  it("エディタのパネルの Iteration 詳細は「この Iteration でカンバンを見る」でその Iteration で絞ったカンバンをサイドバーに出してもらい、閉じた Iteration では出さない", async () => {
    window.location.hash = "#/iterations/s1";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "最初", status: "active" })];
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!);
    const shown: Route[] = [];
    mount(
      client,
      hostOf(
        "panel",
        () => {},
        (route) => shown.push(route),
      ),
    );
    await screen.findByRole("heading", { level: 1 });
    fireEvent.click(screen.getByRole("link", { name: "この Iteration でカンバンを見る" }));
    expect(shown).toEqual([{ page: "board", iteration: "s1" }]);
    expect(window.location.hash).toBe("#/iterations/s1");
    // 閉じた Iteration はカンバンで選べないので、リンクを出さない
    cleanup();
    client.data.iterations = [iteration({ id: "s1", name: "最初", status: "closed" })];
    mount(
      client,
      hostOf(
        "panel",
        () => {},
        (route) => shown.push(route),
      ),
    );
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("link", { name: "この Iteration でカンバンを見る" })).toBeNull();
  });

  it("エディタのパネルの Iteration と Epic の詳細は、記録した base を読むだけで出し、記録がなければ行を出さない（IT-5・EP-6）", async () => {
    const baseOf = () =>
      screen.queryByText("base", { selector: "dt" })?.nextElementSibling?.textContent ?? null;
    window.location.hash = "#/iterations/s1";
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s1", name: "最初", status: "active", base: "release/2.0" }),
    ];
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!);
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1 });
    expect(baseOf()).toBe("release/2.0");
    cleanup();
    client.data.iterations = [iteration({ id: "s1", name: "最初", status: "active" })];
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1 });
    expect(baseOf()).toBeNull();
    cleanup();

    window.location.hash = "#/epics/e1";
    let base: string | undefined = "feature/big";
    client.handlers["epic.show"] = () => ({
      ...client.data.epics[0],
      ...(base ? { base } : {}),
      body: "",
      tickets: [],
    });
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1 });
    expect(baseOf()).toBe("feature/big");
    cleanup();
    base = undefined;
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1 });
    expect(baseOf()).toBeNull();
  });

  it("エディタのパネルの Iteration 詳細はチケットを未完了・完了・中止の段に分け、完了と中止は畳み、Iteration の列を出さない（UI-5）", async () => {
    window.location.hash = "#/iterations/s1";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "最初", status: "active" })];
    const items = [
      ticket({ id: "t2", title: "API", status: "in_progress", iteration: "s1" }),
      ticket({ id: "t4", title: "設計", status: "todo", priority: "high", iteration: "s1" }),
      ticket({ id: "t5", title: "調査", status: "done", iteration: "s1" }),
      ticket({ id: "t6", title: "古い案", status: "abandoned", iteration: "s1" }),
    ];
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!, items);
    mount(client, hostOf("panel"));
    await screen.findByText("設計");
    const sections = [
      ...document.querySelectorAll<HTMLDetailsElement>(".ticket-sections > details"),
    ];
    expect(sections.map((d) => d.querySelector("summary")!.textContent)).toEqual([
      "未完了 2",
      "完了 1",
      "中止 1",
    ]);
    expect(sections.map((d) => d.open)).toEqual([true, false, false]);
    expect([...sections[0]!.querySelectorAll(".row code")].map((c) => c.textContent)).toEqual([
      "t4",
      "t2",
    ]);
  });

  it("Iteration 詳細は期間（実績の開始の日時）・目標・進捗を別の行に出し、残り・超過の日数は出さない（UI-5）", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 2, 9) });
    const client = mockClient();
    client.data.iterations = [
      iteration({
        id: "s1",
        name: "今",
        status: "active",
        started_at: "2026-11-17T03:04:00Z",
        goal: "見出しを分ける",
      }),
    ];
    client.data.tickets[0]!.iteration = "s1";
    client.data.tickets[1]!.iteration = "s1";
    client.data.tickets[0]!.status = "done";
    client.data.tickets[1]!.status = "todo";
    const items = () => client.data.tickets.filter((t) => t.iteration === "s1");
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!, items());
    window.location.hash = "#/iterations/s1";
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: /s1 今/ });
    const summary = document.querySelector(".iteration-summary")!;
    const rows = () =>
      [...summary.querySelectorAll("dt")].map((dt) => [
        dt.textContent,
        dt.nextElementSibling!.textContent,
      ]);
    expect(rows()).toEqual([
      ["期間", "11-17 03:04 〜"],
      ["目標", "見出しを分ける"],
      ["進捗", "完了 1/2"],
    ]);
    expect(summary.querySelector(".progress")).toBeTruthy();
    expect(summary.textContent).not.toMatch(/残り|超過|今日まで/);

    // started_at のない（記録する前に始めた）active は開始を「不明」と出す
    cleanup();
    client.data.iterations[0] = iteration({ id: "s1", name: "今", status: "active" });
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: /s1 今/ });
    expect(document.querySelector(".iteration-summary dd")!.textContent).toBe("不明 〜");

    // planned は期間の行を出さない
    cleanup();
    client.data.iterations[0] = iteration({
      id: "s1",
      name: "今",
      status: "planned",
    });
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: /s1 今/ });
    expect(
      [...document.querySelectorAll(".iteration-summary dt")].map((dt) => dt.textContent),
    ).toEqual(["進捗"]);
  });

  it("閉じた Iteration の詳細は、期間を started_at 〜 closed_at の日時で出し、進捗の位置に完了・持ち越しの件数を出す", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 2, 9) });
    const client = mockClient();
    client.data.iterations = [
      iteration({
        id: "s0",
        name: "前",
        status: "closed",
        started_at: "2026-10-01T09:30:00Z",
        closed_at: "2026-10-14T18:05:00Z",
        completed: 3,
        carried_over: 1,
      }),
    ];
    client.handlers["iteration.show"] = () => iterationDetail(client.data.iterations[0]!);
    window.location.hash = "#/iterations/s0";
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: /s0 前/ });
    const summary = document.querySelector(".iteration-summary")!;
    expect(
      [...summary.querySelectorAll("dt")].map((dt) => [
        dt.textContent,
        dt.nextElementSibling!.textContent,
      ]),
    ).toEqual([
      ["期間", "10-01 09:30 〜 10-14 18:05"],
      ["進捗", "完了 3 ・ 持ち越し 1"],
    ]);
    expect(summary.querySelector(".progress")).toBeNull();

    // started_at のないもの（記録する前に始めた s1〜s24 など）は開始を「不明」と出す
    cleanup();
    client.data.iterations[0] = iteration({
      id: "s0",
      name: "前",
      status: "closed",
      closed_at: "2026-10-14T18:05:00Z",
    });
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: /s0 前/ });
    expect(document.querySelector(".iteration-summary dd")!.textContent).toBe(
      "不明 〜 10-14 18:05",
    );
  });

  it("dg serve の画面は、上のバーに未 push と未取り込みの印を出し、15 秒ごとの読み直しで数を替える。0 なら出さない", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = mockClient();
    client.data.status = { ...client.data.status, ahead: 2, behind: 1 };
    mount(client, hostOf("sidebar"));
    await screen.findByText("未 push 2");
    expect(screen.getByText("未取り込み 1").getAttribute("title")).toBe(
      "取り込んでいないリモートの更新",
    );
    client.data.status = { ...client.data.status, ahead: 0, behind: 3 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByText("未取り込み 3")).toBeTruthy();
    expect(screen.queryByText(/未 push/)).toBeNull();
    client.data.status = { ...client.data.status, ahead: 0, behind: 0 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(document.querySelector(".sync-mark")).toBeNull();
  });

  it("拡張の中（Webview）では、同期の印は画面に出さない（ビューのタイトル行のバッジが出す）", async () => {
    const client = boardClient();
    client.data.status = { ...client.data.status, ahead: 2, behind: 1 };
    mount(client, { ...hostOf("sidebar"), extension: true });
    await screen.findByText("ログイン");
    expect(document.querySelector(".sync-mark")).toBeNull();
  });

  describe("カンバンの上の「このマシンだけ」の印", () => {
    /** config.show が git.data_remote（使う値とチームの値）と個人の上書きを返す client */
    const clientOf = (
      dataRemote: string,
      local: Record<string, unknown> = {},
      teamRemote = dataRemote,
    ) => {
      const client = boardClient();
      const config = { git: { remote: "origin", data_remote: dataRemote } };
      client.handlers["config.show"] = () => ({
        config,
        team: { git: { remote: "origin", data_remote: teamRemote } },
        local,
        defaults: config,
        fields: [],
      });
      return client;
    };

    it("web の none の写しが core の NO_DATA_REMOTE と同じ", () => {
      expect(NO_DATA_REMOTE).toBe(CORE_NO_DATA_REMOTE);
    });

    it("none を書いてある場所は、個人の上書きだけなら local、チームの値だけなら team、両方なら both。none でなければ null", () => {
      const view = (
        dataRemote: string | undefined,
        local: Record<string, unknown> = {},
        teamRemote = dataRemote,
      ) => ({
        config: { git: { data_remote: dataRemote } },
        team: { git: { data_remote: teamRemote } },
        local,
      });
      expect(localOnlyOf(view("none"))).toBe("team");
      expect(localOnlyOf(view("none", { "git.data_remote": "none" }, ""))).toBe("local");
      expect(localOnlyOf(view("none", { "git.data_remote": "none" }, "kanban"))).toBe("local");
      // 個人の上書きを消すだけではチームの none が残るので、local にしない
      expect(localOnlyOf(view("none", { "git.data_remote": "none" }, "none"))).toBe("both");
      // チームの値のない応答（前の版の core）は、個人の上書きだけとして扱う
      expect(
        localOnlyOf({
          config: { git: { data_remote: "none" } },
          local: { "git.data_remote": "none" },
        }),
      ).toBe("local");
      expect(localOnlyOf(view(""))).toBeNull();
      expect(localOnlyOf(view("kanban", { "git.data_remote": "kanban" }))).toBeNull();
      expect(localOnlyOf(view(undefined))).toBeNull();
      expect(localOnlyOf({})).toBeNull();
    });

    it("git.data_remote が none のときだけ出し、開くと共有に戻すコマンドを示す", async () => {
      mount(clientOf("none"), hostOf("sidebar"));
      await screen.findByText("ログイン");
      const mark = await screen.findByText("このマシンだけ");
      const details = mark.closest("details")!;
      // 印だけを出しておき、切り替え方は開いたときに読む
      expect(details.open).toBe(false);
      expect(
        within(details).getByText(
          "このクローンは、ボードをリモートへ push しません（config の git.data_remote が none）。",
        ),
      ).toBeTruthy();
      expect(
        [...details.querySelectorAll(".copyable code")].map((code) => code.textContent),
      ).toEqual(['dg config set git.data_remote ""', "dg sync"]);
    });

    it("none がこのクローンの個人の設定にあるときは、上書きを消すコマンドを示す", async () => {
      mount(clientOf("none", { "git.data_remote": "none" }, ""), hostOf("sidebar"));
      const mark = await screen.findByText("このマシンだけ");
      expect(
        [...mark.closest("details")!.querySelectorAll(".copyable code")].map(
          (code) => code.textContent,
        ),
      ).toEqual(["dg config unset git.data_remote --local", "dg sync"]);
    });

    it("none が個人の設定とチームの値の両方にあるときは、上書きを消してチームの値も空にするコマンドを示す", async () => {
      mount(clientOf("none", { "git.data_remote": "none" }), hostOf("sidebar"));
      const mark = await screen.findByText("このマシンだけ");
      expect(
        [...mark.closest("details")!.querySelectorAll(".copyable code")].map(
          (code) => code.textContent,
        ),
      ).toEqual([
        "dg config unset git.data_remote --local",
        'dg config set git.data_remote ""',
        "dg sync",
      ]);
    });

    it.each([
      ["空（コードのリモート）", ""],
      ["リモートの名前", "kanban"],
    ])("git.data_remote が%sのときは出さない", async (_name, dataRemote) => {
      mount(clientOf(dataRemote), hostOf("sidebar"));
      await screen.findByText("ログイン");
      await act(async () => {});
      expect(screen.queryByText("このマシンだけ")).toBeNull();
    });

    it("カンバンのほかの画面（バックログ）には出さない", async () => {
      window.location.hash = "#/backlog";
      mount(clientOf("none"), hostOf("sidebar"));
      await screen.findByLabelText("検索");
      await act(async () => {});
      expect(screen.queryByText("このマシンだけ")).toBeNull();
    });
  });

  it("info の通知（コマンドの警告）は数秒で消える", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.location.hash = "#/tickets/t3";
    const client = mockClient();
    mount(client, hostOf("panel"));
    await screen.findByRole("heading", { level: 1, name: "画面" });
    // 警告つきの応答。mockClient の handlers は data しか返せないので run を差し替える
    const original = client.run.bind(client);
    client.run = (async (name: string, input?: unknown) =>
      name === "ticket.move"
        ? { data: {}, warnings: ["push できない: offline"] }
        : original(name, input)) as typeof client.run;
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "in_progress" } });
    const notice = (await screen.findByText(/push できない/)).closest(".notice")!;
    expect(notice.classList.contains("info")).toBe(true);
    expect(notice.classList.contains("error")).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INFO_NOTICE_MS + 100);
    });
    expect(document.querySelector(".notice")).toBeNull();
  });

  it("Epic の詳細ではタブのバックログを選ぶ（タブは カンバン・バックログ・履歴 の 3 つ）", async () => {
    window.location.hash = "#/epics/e1";
    const client = mockClient();
    client.handlers["epic.show"] = () => ({ ...client.data.epics[0], body: "", tickets: [] });
    mount(client);
    await screen.findByRole("heading", { level: 1, name: /e1 最初の版/ });
    const tabs = screen.getByRole("navigation", { name: "画面" });
    expect([...tabs.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "カンバン",
      "バックログ",
      "履歴",
    ]);
    expect(tabs.querySelector("[aria-current=page]")!.textContent).toBe("バックログ");
  });

  it("サイドバーのカンバンの見出しは Iteration の札の列・漏斗、名前・期間、目標、状態の帯と「n/m done」、状態ごとの件数で、詳細・…・開始・閉じるは出さない", async () => {
    const client = mockClient();
    client.data.iterations = [
      iteration({
        id: "s1",
        name: "今",
        status: "planned",
        goal: "左パネルを整える",
      }),
    ];
    for (const t of client.data.tickets) t.iteration = "s1";
    // 担当がいるので漏斗を出す
    client.data.tickets[1]!.assignee = "eiki/agent";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const head = document.querySelector(".sidebar-head")!;
    // 札の列・帯の段と、名前・期間の段と目標の行をまとめた頼む場所（.head-title）
    expect(head.querySelectorAll(":scope > .head-line")).toHaveLength(2);
    expect(head.querySelectorAll(":scope > .head-title > .head-line.sub")).toHaveLength(1);
    // 目標は名前・期間の次の行に出し、全文はツールチップで読む。planned は何日目かを出さない
    expect(head.querySelector(".head-goal")!.getAttribute("title")).toBe("左パネルを整える");
    expect(head.querySelector(".head-line.sub")!.textContent).toBe("今");
    expect(head.querySelectorAll(".status-band .bar > span")).toHaveLength(3);
    // 帯の下に、帯と同じ並び（done・review・in progress・todo）で 1 件以上の状態の件数を出す（review は 0 件なので出さない）
    expect(
      [...head.querySelectorAll(".status-counts .status-count")].map((c) => [
        c.querySelector(".status-dot")!.className,
        c.textContent,
        c.getAttribute("title"),
      ]),
    ).toEqual([
      // 状態の名前は一覧の Workflow の表示名
      ["status-dot status-done", "1", "Done 1"],
      ["status-dot status-in_progress", "1", "In Progress 1"],
      ["status-dot status-todo", "1", "Todo 1"],
    ]);
    expect(screen.queryByText("詳細")).toBeNull();
    expect(screen.queryByRole("button", { name: "s1 の操作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "開始する" })).toBeNull();
    expect(screen.queryByRole("button", { name: "閉じる" })).toBeNull();
    expect(screen.queryByRole("button", { name: "+ Iteration を作る" })).toBeNull();
    expect(screen.queryByLabelText("Iteration", { selector: "select" })).toBeNull();
    expect(screen.queryByText(/\d+ 件$/)).toBeNull();
    // 絞り込みの欄は漏斗を押すまで出さない
    expect(head.querySelector(".head-line .filter-toggle")).toBeTruthy();
    expect(document.querySelector(".board-filters.compact")).toBeNull();
  });

  it("サイドバーのカンバンの見出しは、active の Iteration なら期間の横に何日目かを出し、目標の中の ID を詳細へのリンクにする", async () => {
    const client = mockClient();
    client.data.iterations = [
      iteration({
        id: "s1",
        name: "今",
        status: "active",
        // 今は 2026-11-04T12:00:00Z（beforeEach）なので 3 日目
        started_at: "2026-11-02T12:00:00Z",
        goal: "e1 を仕上げ、t2・p3 と s1 を見る。step1 は ID にしない",
      }),
    ];
    for (const t of client.data.tickets) t.iteration = "s1";
    const opened: Route[] = [];
    mount(
      client,
      hostOf("sidebar", (route) => opened.push(route)),
    );
    await screen.findByText("API");
    const head = document.querySelector(".sidebar-head")!;
    expect(head.querySelector(".head-line.sub")!.textContent).toBe("今11/02–3 日目");
    const goal = head.querySelector(".head-goal")!;
    expect(goal.textContent).toBe("e1 を仕上げ、t2・p3 と s1 を見る。step1 は ID にしない");
    const links = [...goal.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["e1", "t2", "p3", "s1"]);
    // 目標の行も Iteration を頼む場所の中にあり、ID のリンクはふつうのクリックで詳細を開く（頼む一覧は出さない）
    expect(goal.closest("[data-ask-spot]")).toBe(head.querySelector(".head-title"));
    for (const a of links) fireEvent.click(a);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(opened).toEqual([
      { page: "epics", id: "e1" },
      { page: "ticket", id: "t2" },
      { page: "plans", id: "p3" },
      { page: "iterations", id: "s1" },
    ]);
  });

  it("サイドバーのカンバンの見出しは、目標のない Iteration と「すべて」では目標の行と何日目かを出さず、件数は Epic・担当の絞り込みの後で数える", async () => {
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s1", name: "今", status: "active", started_at: "2026-11-02T12:00:00Z" }),
      iteration({ id: "s2", name: "次", status: "planned", goal: "次の目標" }),
    ];
    for (const t of client.data.tickets) t.iteration = "s1";
    window.location.hash = "#/board?epic=e1";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(document.querySelector(".sidebar-head .head-goal")).toBeNull();
    // Epic e1 のチケットは t2（in_progress）だけ
    expect(
      [...document.querySelectorAll(".sidebar-head .status-count")].map((c) =>
        c.getAttribute("title"),
      ),
    ).toEqual(["In Progress 1"]);
    cleanup();
    window.location.hash = "#/board?iteration=*";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(document.querySelector(".sidebar-head .head-goal")).toBeNull();
    expect(document.querySelector(".sidebar-head .head-line.sub")!.textContent).toBe(
      "planned・active のすべて",
    );
  });

  it("サイドバーのカンバンは「すべて」と planned と active の Iteration を番号順の札で並べ、進み・枠・ツールチップで見分け、押すと切り替わる", async () => {
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s3", name: "次の次", status: "planned" }),
      iteration({ id: "s0", name: "前", status: "closed" }),
      iteration({
        id: "s1",
        name: "今",
        status: "active",
        started_at: "2026-11-02T08:15:00Z",
        goal: "札で切り替える",
      }),
      iteration({ id: "s2", name: "次", status: "planned" }),
    ];
    client.data.tickets[0]!.iteration = "s1";
    client.data.tickets[1]!.iteration = "s1";
    client.data.tickets[2]!.iteration = "s2";
    const opened: Route[] = [];
    mount(
      client,
      hostOf("sidebar", (route) => opened.push(route)),
    );
    await screen.findByText("ログイン");
    const group = screen.getByRole("group", { name: "Iteration" });
    const chips = [...group.querySelectorAll<HTMLButtonElement>(".iteration-chip")];
    // 先頭に すべて、閉じた Iteration は出さず番号順に並べる（作る「+」は置かない。UI-7）
    expect(chips).toHaveLength(4);
    expect(chips[0]!.classList.contains("all")).toBe(true);
    expect(chips[1]!.classList.contains("active")).toBe(true);
    // 既定は active の札を選び、選んでいる札だけが押された状態
    expect(chips.map((c) => c.getAttribute("aria-pressed"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(chips[1]!.querySelector("svg.ring")).toBeTruthy();
    expect(chips[1]!.title).toBe(
      // 期間は実績の開始の日時だけ
      `s1 今（進行中）\n開始 ${formatShortTime("2026-11-02T08:15:00Z")}\n目標 札で切り替える`,
    );
    expect(chips[2]!.title).toBe("s2 次（予定）");

    fireEvent.click(chips[2]!);
    await waitFor(() => expect(window.location.hash).toContain("iteration=s2"));
    await screen.findByText("画面");
    expect(screen.queryByText("API")).toBeNull();
    expect(
      [...document.querySelectorAll(".iteration-chip")].map((c) => c.getAttribute("aria-pressed")),
    ).toEqual(["false", "false", "true", "false"]);
    expect(document.querySelector(".sidebar-head .head-line.sub .name")!.textContent).toBe("次");
    // 名前を押すと、ハッシュを変えずにホストにエディタのパネルで Iteration 詳細を開いてもらう
    fireEvent.click(document.querySelector(".sidebar-head .head-line.sub .name a")!);
    expect(opened).toEqual([{ page: "iterations", id: "s2" }]);
    expect(window.location.hash).toContain("iteration=s2");
  });

  it("サイドバーのカンバンの「すべて」は planned と active の Iteration のチケットを数えて出し、Iteration に入っていないチケットと閉じた Iteration のチケットは出さない。「なし」の札はない", async () => {
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s1", name: "今", status: "active" }),
      iteration({ id: "s2", name: "次", status: "planned" }),
      iteration({ id: "s0", name: "前", status: "closed" }),
    ];
    client.data.tickets[0]!.iteration = "s0";
    client.data.tickets[1]!.iteration = "s1";
    client.data.tickets[2]!.iteration = "s2";
    client.data.tickets.push(ticket({ id: "t4", title: "入っていない" }));
    client.data.plans.push(
      plan({ id: "p1", tickets: ["t1"], status: "closed" }),
      plan({ id: "p2", tickets: ["t2", "t4"], status: "closed" }),
      plan({ id: "p3", tickets: ["t4"] }),
    );
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const all = document.querySelector<HTMLButtonElement>(".iteration-chip.all")!;
    expect(all.textContent).toBe("すべて0/2");
    fireEvent.click(all);
    await waitFor(() => expect(window.location.hash).toContain("iteration=*"));
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".sidebar-head .head-line.sub .name")!.textContent).toBe(
      "planned・active のすべて",
    );
    expect(document.querySelector(".sidebar-head .head-line.sub .name a")).toBeNull();
    await screen.findByText("画面");
    expect(kanbanRowOf("API")).toBeTruthy();
    expect(kanbanRowOf("画面")).toBeTruthy();
    expect(kanbanRowOf("入っていない")).toBeUndefined();
    expect(kanbanRowOf("ログイン")).toBeUndefined();
    // 帯は範囲のチケットを含む Plan だけ。範囲の閉じた Plan は「閉じた計画」に畳む
    const band = document.querySelector(".plan-band")!;
    expect(band.querySelector(".plan-closed summary")!.textContent).toBe("閉じた計画 1");
    expect(band.textContent).toContain("p2");
    expect(band.textContent).not.toContain("p1");
    expect(band.textContent).not.toContain("p3");
  });

  it("サイドバーのカンバンの札の done/全体は、すぐ下の進みの帯と同じく閉じた Epic の終わったチケットを数えず、閉じた Epic で絞っても変わらない", async () => {
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "今", status: "active" })];
    client.data.epics.push({
      ...client.data.epics[0]!,
      id: "e2",
      title: "閉じた",
      status: "closed",
    });
    client.data.tickets[0]!.iteration = "s1";
    client.data.tickets[0]!.epic = "e2";
    client.data.tickets[1]!.iteration = "s1";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const chip = document.querySelector(".iteration-chip.active")!;
    expect(chip.textContent).toBe("s10/1");
    expect(document.querySelector(".sidebar-head .status-band")!.textContent).toBe("0/1 done");
    // 閉じた Epic で絞っても、札の数は変わらない（閉じた Epic で絞ると、その Epic の終わったチケットはカンバンに出る）
    cleanup();
    window.location.hash = "#/board?epic=e2";
    mount(client, hostOf("sidebar"));
    await screen.findByText("ログイン");
    expect(document.querySelector(".iteration-chip.active")!.textContent).toBe("s10/1");
  });

  it("上のバーに Project の切り替えを出さず、一覧は Project で絞らずに読む", async () => {
    const client = boardClient();
    mount(client, hostOf("sidebar"));
    await screen.findByText("ログイン");
    expect(document.querySelector(".topbar select")).toBeNull();
    expect(screen.queryByLabelText("Project")).toBeNull();
    expect(client.calls.some((c) => c.name === "project.list")).toBe(false);
    for (const c of client.calls) expect(c.input ?? {}, c.name).not.toHaveProperty("project");
  });

  it("サイドバーのカンバンの Epic・担当の欄は漏斗で開き（開閉は host.state）、絞っている間は値の札を出して漏斗を色付きにし、× で外せる", async () => {
    const client = boardClient();
    client.data.tickets[1]!.assignee = "eiki/agent";
    const host = hostOf("sidebar");
    mount(client, host);
    await screen.findByText("ログイン");
    const funnel = screen.getByRole("button", { name: "絞り込み" });
    expect(funnel.getAttribute("aria-expanded")).toBe("false");
    // 閉じている間は存在しない欄を指さない
    expect(funnel.hasAttribute("aria-controls")).toBe(false);
    expect(screen.queryByLabelText("担当")).toBeNull();
    expect(document.querySelector(".filter-chips")).toBeNull();

    fireEvent.click(funnel);
    expect(funnel.getAttribute("aria-expanded")).toBe("true");
    expect(host.state.get("board.filters")).toBe(true);
    expect(document.getElementById(funnel.getAttribute("aria-controls")!)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("担当"), { target: { value: "eiki/agent" } });
    await waitFor(() => expect(screen.queryByText("ログイン")).toBeNull());
    const chip = document.querySelector(".filter-chip")!;
    // 長い値で × が隠れないよう、文字は省略できる span に入れる
    expect(chip.querySelector(".filter-chip-text")!.textContent).toBe("担当 eiki/agent");
    expect(funnel.classList.contains("active")).toBe(true);
    // 帯の数は絞り込みの後のチケットで数える
    expect(document.querySelector(".sidebar-head .status-band")!.textContent).toBe("0/1 done");

    // 欄を畳んでも札は残り、× で外せる
    fireEvent.click(funnel);
    expect(screen.queryByLabelText("担当")).toBeNull();
    expect(host.state.get("board.filters")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "担当 eiki/agent の絞り込みを外す" }));
    await screen.findByText("ログイン");
    expect(window.location.hash).not.toContain("assignee");
    expect(document.querySelector(".filter-chips")).toBeNull();
    expect(funnel.classList.contains("active")).toBe(false);

    // Epic は見出しの札の列で選び、漏斗の欄には出さない。値の札にも Epic を出さない（選んでいる Epic の見出しが × を持つ）
    fireEvent.click(funnel);
    expect(screen.queryByLabelText("Epic")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "e1 最初の版" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "e1 最初の版" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(document.querySelector(".filter-chips")).toBeNull();
    expect(document.querySelector(".epic-head")).toBeTruthy();
  });

  it("ラベルの語彙（label.list）を読み、カンバンとバックログの行の札を軸の色で出して語彙にない名前に印を付け、絞り込みの候補の横に説明を出す", async () => {
    const usage = (name: string, description: string) => ({
      name,
      description,
      created_at: "2026-01-01T00:00:00Z",
      count: 1,
      last_used_at: null,
    });
    const client = mockClient(
      boardFixture({
        labels: {
          state: "on",
          axes: [
            { name: "kind", description: "種類", labels: [usage("bug", "不具合を直す")] },
            { name: "area", description: "部分", labels: [usage("web", "画面の部品")] },
          ],
        },
      }),
    );
    client.data.tickets.find((t) => t.id === "t2")!.labels = ["misc"];
    mount(client, hostOf("sidebar"));
    await screen.findByText("画面");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "web" }).className).toBe("row-label label-color-1"),
    );
    const misc = screen.getByRole("button", { name: "misc" });
    expect(misc.className).toBe("row-label label-unknown");
    fireEvent.click(screen.getByRole("button", { name: "絞り込み" }));
    const select = screen.getByLabelText("ラベル") as HTMLSelectElement;
    expect([...select.querySelectorAll("optgroup")].map((g) => g.label)).toEqual([
      "area",
      "語彙にない",
    ]);
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "すべて",
      "web — 画面の部品",
      "misc",
    ]);

    act(() => {
      window.location.hash = "#/backlog";
    });
    await screen.findByLabelText("検索");
    expect(screen.getByRole("button", { name: "web" }).className).toBe("row-label label-color-1");
  });

  it("統合済みの名前（統合の前に付いた行の札・前の URL）で絞ると、カンバンとバックログは統合先で絞り、札に読み替えたことを添える", async () => {
    const client = mockClient(
      boardFixture({
        labels: {
          state: "on",
          axes: [
            {
              name: "area",
              description: "部分",
              labels: [
                {
                  name: "web",
                  description: "画面の部品",
                  created_at: "2026-01-01T00:00:00Z",
                  count: 1,
                  last_used_at: null,
                },
              ],
            },
          ],
          merged: [
            {
              name: "frontend",
              axis: "area",
              description: "前の名前",
              merged_into: "web",
              merged_at: "2026-01-02T00:00:00Z",
            },
          ],
        },
      }),
    );
    // 統合の記録も読むよう、label.list に merged を渡す
    const calls: unknown[] = [];
    const listLabels = client.handlers["label.list"]!;
    client.handlers["label.list"] = (input) => {
      calls.push(input);
      return listLabels(input);
    };
    client.data.tickets.find((t) => t.id === "t2")!.labels = ["frontend"];
    mount(client, hostOf("sidebar"));
    await screen.findByText("画面");
    await waitFor(() => expect(calls[0]).toEqual({ merged: true }));

    fireEvent.click(screen.getByRole("button", { name: "frontend" }));
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    expect(screen.getByText("画面")).toBeTruthy();
    expect(window.location.hash).toContain("label=frontend");
    const chip = document.querySelector<HTMLElement>(".filter-chips .filter-chip")!;
    expect(chip.querySelector(".filter-chip-text")!.textContent).toBe(
      "ラベル web（frontend は統合済み）",
    );
    expect(chip.title).toBe(
      "ラベル frontend は web に統合されたので、web で絞っています。これからは web を使ってください",
    );

    act(() => {
      window.location.hash = "#/backlog";
    });
    await screen.findByLabelText("検索");
    fireEvent.click(screen.getByRole("button", { name: "frontend" }));
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    expect(screen.getByText("画面")).toBeTruthy();
    expect(screen.getByText("ラベル web（frontend は統合済み）")).toBeTruthy();
  });

  it("統合済みの名前の札は、統合先で絞っている間は選んだ札として出し、もう一度押すと外す", async () => {
    const client = mockClient(boardFixture({ labels: MERGED_FRONTEND_LABELS }));
    // 統合先と統合の前の名前を両方持つ行（lint が指摘する）
    client.data.tickets.find((t) => t.id === "t3")!.labels = ["web", "frontend"];
    mount(client, hostOf("sidebar"));
    await screen.findByText("画面");

    fireEvent.click(screen.getByRole("button", { name: "frontend" }));
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    expect(window.location.hash).toContain("label=frontend");
    const badge = screen.getByRole("button", { name: "frontend" });
    expect(badge.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(badge);
    await waitFor(() => expect(screen.getByText("API")).toBeTruthy());
    expect(window.location.hash).not.toContain("label=");
  });

  it("統合先を持つ行がなくても、バックログのラベルの選択肢に統合先を残して選んだ値に出す", async () => {
    const client = mockClient(boardFixture({ labels: MERGED_FRONTEND_LABELS }));
    client.data.tickets.find((t) => t.id === "t3")!.labels = ["frontend"];
    mount(client, hostOf("sidebar"));
    await screen.findByText("画面");
    act(() => {
      window.location.hash = "#/backlog";
    });
    await screen.findByLabelText("検索");
    fireEvent.click(screen.getByRole("button", { name: "frontend" }));
    await waitFor(() => expect(screen.getByText("ラベル web（frontend は統合済み）")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "絞り込み（絞っている）" }));
    const selects = [...document.querySelectorAll<HTMLSelectElement>("#backlog-filters select")];
    expect(selects.some((s) => s.value === "web")).toBe(true);
  });

  it("担当もラベルもなければ、カンバンの見出しに漏斗を出さない（「表示」ボタンは出す）", async () => {
    const client = boardClient();
    for (const t of client.data.tickets) t.labels = [];
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(screen.queryByRole("button", { name: "絞り込み" })).toBeNull();
    expect(screen.getByRole("button", { name: "表示" })).toBeTruthy();
    expect(document.querySelector(".epic-chips")).toBeTruthy();
  });

  it("サイドバーのカンバンの行はタイトルの下にラベルを出し、押すとそのラベルで絞り（ハッシュに持ち、× の札を出す）、もう一度押すと外れる。押しても行は選ばず詳細も開かない", async () => {
    const open = vi.fn();
    mount(boardClient(), hostOf("sidebar", open));
    await screen.findByText("画面");
    const rowOf = (title: string) => kanbanRowOf(title).closest<HTMLElement>(".row-item")!;
    expect(rowOf("画面").classList.contains("has-labels")).toBe(true);
    const chip = within(rowOf("画面")).getByRole("button", { name: "web" });
    // ラベルの札は行のリンクの外に置き、Tab では止めない
    expect(chip.closest("a")).toBeNull();
    expect(chip.tabIndex).toBe(-1);
    // ラベルのない行は 2 段にしない
    expect(rowOf("API").classList.contains("sub-row")).toBe(false);

    fireEvent.click(chip);
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    expect(window.location.hash).toContain("label=web");
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector("[data-selected]")).toBeNull();
    expect(screen.getByRole("button", { name: "絞り込み（絞っている）" })).toBeTruthy();
    expect(document.querySelector(".filter-chips .filter-chip-text")!.textContent).toBe(
      "ラベル web",
    );

    // もう一度押すと外れる
    fireEvent.click(within(rowOf("画面")).getByRole("button", { name: "web" }));
    await screen.findByText("API");
    expect(window.location.hash).not.toContain("label");

    // 漏斗の欄のラベルで絞り、札の × で外す
    fireEvent.click(screen.getByRole("button", { name: "絞り込み" }));
    fireEvent.change(screen.getByLabelText("ラベル"), { target: { value: "web" } });
    await waitFor(() => expect(screen.queryByText("API")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "ラベル web の絞り込みを外す" }));
    await screen.findByText("API");
    expect(document.querySelector(".filter-chips")).toBeNull();
  });

  it("「表示」の「ラベルを出す」を切ると、カンバンとバックログの行にラベルを出さず、「表示」ボタンを色付きにする。値は host.state に残り、2 つのタブで同じ", async () => {
    const host = hostOf("sidebar");
    mount(boardClient(), host);
    await screen.findByText("画面");
    expect(document.querySelectorAll(".row-labels").length).toBe(1);
    const view = screen.getByRole("button", { name: "表示" });
    expect(view.classList.contains("active")).toBe(false);
    fireEvent.click(view);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "ラベルを出す" }));
    expect(document.querySelector(".row-labels")).toBeNull();
    expect(document.querySelector(".sub-row")).toBeNull();
    expect(
      screen.getByRole("button", { name: "表示（既定と違う）" }).classList.contains("active"),
    ).toBe(true);
    expect(host.state.get("rows.view")).toEqual({ labels: false, procedureLabels: true });

    act(() => {
      window.location.hash = "#/backlog";
    });
    await screen.findByLabelText("検索");
    expect(screen.getByText("画面")).toBeTruthy();
    expect(document.querySelector(".row-labels")).toBeNull();
    const backlogView = screen.getByRole("button", { name: "表示（既定と違う）" });
    fireEvent.click(backlogView);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "ラベルを出す" }));
    expect(document.querySelectorAll(".row-labels").length).toBe(1);
    expect(host.state.get("rows.view")).toEqual({ labels: true, procedureLabels: true });
    expect(screen.getByRole("button", { name: "表示" }).classList.contains("active")).toBe(false);
  });

  it("「表示」の並び順で、カンバンは状態の節の中だけを選んだ基準と向きで並べ、札（× で戻す）と更新日の相対の時刻を出す。並び順はタブごとに残る", async () => {
    const host = hostOf("sidebar");
    const client = boardClient();
    client.data.tickets.push(
      ticket({
        id: "t4",
        title: "設計",
        priority: "high",
        iteration: "s0",
        updated_at: "2026-11-01T00:00:00Z",
      }),
      ticket({
        id: "t5",
        title: "文書",
        priority: "low",
        iteration: "s0",
        updated_at: "2026-11-04T10:00:00Z",
      }),
    );
    mount(client, host);
    await screen.findByText("文書");
    const titlesOf = (status: string) =>
      [...document.querySelectorAll(`details[data-status="${status}"] .row-title`)].map(
        (e) => e.textContent,
      );
    const sections = () =>
      [...document.querySelectorAll("details[data-status]")].map((d) =>
        d.getAttribute("data-status"),
      );
    const before = sections();
    // 既定は優先度（high → low）、同じなら番号の順
    expect(titlesOf("todo")).toEqual(["設計", "画面", "文書"]);
    expect(document.querySelector(".sort-chip")).toBeNull();

    const view = screen.getByRole("button", { name: "表示" });
    fireEvent.click(view);
    // カンバンは節が Status なので、Status の基準はない
    expect(screen.getAllByRole("menuitemradio").map((e) => e.getAttribute("aria-label"))).toEqual([
      "優先度 ↓",
      "番号",
      "更新日",
    ]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "更新日" }));
    expect(titlesOf("todo")).toEqual(["文書", "設計", "画面"]);
    expect(sections()).toEqual(before);
    expect(host.state.get("board.sort")).toEqual({ key: "updated", dir: "desc" });
    expect(document.querySelector(".sort-chip")!.textContent).toBe("並び 更新日 ↓×");
    expect(
      screen.getByRole("button", { name: "表示（既定と違う）" }).classList.contains("active"),
    ).toBe(true);
    // 更新日で並べている間は、行の 2 段目に相対の更新時刻を出す（今は 2026-11-04 12:00 UTC）
    const row = kanbanRowOf("文書").closest<HTMLElement>(".row-item")!;
    expect(row.classList.contains("has-updated")).toBe(true);
    expect(row.querySelector(".row-sub .row-updated")!.textContent).toBe("2時間前");
    // ラベルのある行は時刻の右にラベルを並べる
    expect(
      kanbanRowOf("画面")
        .closest(".row-item")!
        .querySelector(".row-sub .row-updated + .row-labels"),
    ).toBeTruthy();

    // 選んでいる基準をもう一度押すと向きが入れ替わる
    fireEvent.click(screen.getByRole("menuitemradio", { name: "更新日 ↓" }));
    expect(titlesOf("todo")).toEqual(["画面", "設計", "文書"]);
    expect(document.querySelector(".sort-chip")!.textContent).toBe("並び 更新日 ↑×");

    // 「既定に戻す」で既定に戻り、時刻と札は消える
    fireEvent.click(screen.getByRole("menuitem", { name: "既定に戻す" }));
    expect(titlesOf("todo")).toEqual(["設計", "画面", "文書"]);
    expect(document.querySelector(".row-updated")).toBeNull();
    expect(document.querySelector(".sort-chip")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "既定に戻す" })).toBeNull();

    // 番号 ↑ にして札の × で戻す
    fireEvent.click(screen.getByRole("menuitemradio", { name: "番号" }));
    expect(titlesOf("todo")).toEqual(["画面", "設計", "文書"]);
    fireEvent.click(screen.getByRole("button", { name: "並び 番号 ↑ を既定に戻す" }));
    expect(titlesOf("todo")).toEqual(["設計", "画面", "文書"]);

    // バックログの並び順はカンバンと別に残る
    fireEvent.click(screen.getByRole("menuitemradio", { name: "番号" }));
    act(() => {
      window.location.hash = "#/backlog";
    });
    await screen.findByLabelText("検索");
    expect(document.querySelector(".sort-chip")).toBeNull();
    expect(host.state.get("board.sort")).toEqual({ key: "number", dir: "asc" });
  });

  it("「表示」の並び順で、バックログは Iteration の区画の中だけを並べ、Status（review → in_progress → todo）でも並べられる。区画の順は変えない", async () => {
    const host = hostOf("sidebar");
    window.location.hash = "#/backlog";
    const client = boardClient();
    client.data.iterations.push(iteration({ id: "s1", name: "次", status: "planned" }));
    client.data.tickets.push(
      ticket({ id: "t4", title: "設計", status: "review", priority: "low", iteration: "s0" }),
      ticket({ id: "t5", title: "文書", iteration: "s1" }),
      ticket({ id: "t6", title: "試験", status: "review", iteration: "s1" }),
    );
    mount(client, host);
    await screen.findByText("文書");
    const sectionTitles = () =>
      [...document.querySelectorAll(".backlog-section")].map((s) =>
        [...s.querySelectorAll(".row-title")].map((e) => e.textContent),
      );
    expect(sectionTitles()).toEqual([["API", "画面", "設計"], ["文書", "試験"], []]);

    fireEvent.click(screen.getByRole("button", { name: "表示" }));
    expect(screen.getAllByRole("menuitemradio").map((e) => e.getAttribute("aria-label"))).toEqual([
      "優先度 ↓",
      "番号",
      "更新日",
      "Status",
    ]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Status" }));
    expect(sectionTitles()).toEqual([["設計", "API", "画面"], ["試験", "文書"], []]);
    expect(host.state.get("backlog.sort")).toEqual({ key: "status", dir: "desc" });
    // 札はよく使う絞り込みの行に出す
    expect(document.querySelector(".quick-filters .sort-chip")!.textContent).toBe("並び Status ↓×");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Status ↓" }));
    expect(sectionTitles()).toEqual([["画面", "API", "設計"], ["文書", "試験"], []]);
  });

  it("カンバンの Epic の札は、選んでいる範囲のチケットがある開いた Epic だけ。「なし」の件数は範囲の Epic のないチケット", async () => {
    const client = boardClient();
    client.data.iterations = [
      iteration({ id: "s0", name: "既定", status: "active" }),
      iteration({ id: "s2", name: "次", status: "planned" }),
    ];
    client.data.epics.push({ ...client.data.epics[0]!, id: "e3", title: "次の版" });
    client.data.tickets.push(ticket({ id: "t4", title: "次の仕事", iteration: "s2", epic: "e3" }));
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    const labels = () =>
      [...document.querySelectorAll(".epic-chips .chip")].map(
        (c) => c.querySelector("code")?.textContent ?? c.textContent,
      );
    // 既定は active の s0。e3 は s2 にしかないので出さない
    expect(labels()).toEqual(["e1", "なし 2"]);
    fireEvent.click(document.querySelector(".iteration-chip.all")!);
    await waitFor(() => expect(labels()).toEqual(["e1", "e3", "なし 2"]));
  });

  it("カンバンの Epic の札に触れる・Tab で止まるとその Epic の行を光らせてほかを薄くし、離れると戻る。「なし」は Epic のない行を光らせ、畳んだ節は開かない", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const marks = () =>
      ["ログイン", "API", "画面"].map((title) => {
        const row = screen.getByText(title).closest(".ticket-row")!;
        return row.classList.contains("epic-hit")
          ? "hit"
          : row.classList.contains("epic-dim")
            ? "dim"
            : "";
      });
    const e1 = screen.getByRole("button", { name: "e1 最初の版" });
    const none = document.querySelector<HTMLElement>(".epic-chips .epic-chip.loose")!;
    const done = document.querySelector<HTMLDetailsElement>(
      '.board > details[data-status="done"]',
    )!;
    expect(done.open).toBe(false);
    expect(marks()).toEqual(["", "", ""]);
    fireEvent.mouseEnter(e1);
    expect(marks()).toEqual(["dim", "hit", "dim"]);
    fireEvent.mouseLeave(e1);
    expect(marks()).toEqual(["", "", ""]);
    // 「なし」は Epic のない行（畳んだ完了の節の行も）を光らせる。節は開かず、ハッシュも変えない
    fireEvent.focus(none);
    expect(marks()).toEqual(["hit", "dim", "hit"]);
    expect(done.open).toBe(false);
    expect(window.location.hash).not.toContain("epic");
    fireEvent.blur(none);
    expect(marks()).toEqual(["", "", ""]);
  });

  it("カンバンの行に触れても光らせず、Epic で絞っている間は札に触れても光らせない", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const lit = () => document.querySelectorAll(".epic-hit, .epic-dim").length;
    fireEvent.mouseEnter(screen.getByText("API").closest(".ticket-row")!);
    expect(lit()).toBe(0);
    const e1 = () => screen.getByRole("button", { name: "e1 最初の版" });
    fireEvent.mouseEnter(e1());
    fireEvent.click(e1());
    await waitFor(() => expect(window.location.hash).toBe("#/board?epic=e1"));
    await waitFor(() => expect(screen.queryByText("画面")).toBeNull());
    expect(lit()).toBe(0);
    fireEvent.mouseEnter(document.querySelector<HTMLElement>(".epic-chips .epic-chip.loose")!);
    expect(lit()).toBe(0);
  });

  it("カンバンの Epic の「なし」の札で Epic のないチケットに絞り、もう一度押すと外れる", async () => {
    mount(boardClient(), hostOf("sidebar"));
    await screen.findByText("API");
    const chips = () =>
      [...document.querySelectorAll(".epic-chips .chip")].map((c) => c.textContent);
    const none = () => document.querySelector<HTMLElement>(".epic-chips .epic-chip.loose")!;
    expect(chips()).toEqual(["e1", "なし 2"]);
    expect(none().getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(none());
    await waitFor(() => expect(window.location.hash).toBe("#/board?epic=-"));
    expect(none().getAttribute("aria-pressed")).toBe("true");
    expect(none().getAttribute("title")).toBe("絞り込みを外す");
    fireEvent.click(none());
    await waitFor(() => expect(window.location.hash).not.toContain("epic"));
    expect(none().getAttribute("aria-pressed")).toBe("false");
  });

  it("範囲の外にしかない開いた Epic で絞ると、その札は範囲の外でも残り、押した状態で出る", async () => {
    const client = boardClient();
    client.data.iterations = [
      iteration({ id: "s0", name: "既定", status: "active" }),
      iteration({ id: "s2", name: "次", status: "planned" }),
    ];
    client.data.epics.push({ ...client.data.epics[0]!, id: "e3", title: "次の版" });
    client.data.tickets.push(ticket({ id: "t4", title: "次の仕事", iteration: "s2", epic: "e3" }));
    window.location.hash = "#/board?epic=e3";
    mount(client, hostOf("sidebar"));
    const labels = () =>
      [...document.querySelectorAll(".epic-chips .chip")].map(
        (c) => c.querySelector("code")?.textContent ?? c.textContent,
      );
    // e3 は s0 の範囲にチケットがないが、選んでいる Epic なので札を残す。「なし」は範囲の Epic のないチケットの数
    await waitFor(() => expect(labels()).toEqual(["e1", "e3", "なし 2"]));
    expect(screen.getByRole("button", { name: "e3 次の版" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "e1 最初の版" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("カンバンの見出しの Epic の札が 2 行を超えるときは「ほか N」にまとめ、開くと「なし」を残して並ぶ", async () => {
    // jsdom は配置をしないので、1 行に 3 つ並ぶとして位置を返す（バックログの同じ試験と同じ）
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        const row = this.parentElement;
        if (!row?.classList.contains("chip-row")) return 0;
        return Math.floor([...row.children].indexOf(this) / 3) * 20;
      },
    });
    try {
      const client = boardClient();
      const base = client.data.epics[0]!;
      client.data.epics = [1, 2, 3, 4, 5, 6].map((n) => ({ ...base, id: `e${n}`, title: `E${n}` }));
      client.data.tickets.push(
        ...[2, 3, 4, 5, 6].map((n) =>
          ticket({ id: `t${n + 10}`, title: `追加${n}`, iteration: "s0", epic: `e${n}` }),
        ),
      );
      mount(client, hostOf("sidebar"));
      await screen.findByText("API");
      const labels = () =>
        [...document.querySelectorAll(".epic-chips .chip")].map(
          (c) => c.querySelector("code")?.textContent ?? c.textContent,
        );
      await waitFor(() => expect(labels()).toEqual(["e1", "e2", "e3", "e4", "e5", "ほか 2"]));
      fireEvent.click(screen.getByRole("button", { name: "Epic をあと 2 本出す" }));
      expect(labels()).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "なし 2", "畳む"]);
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetTop", original);
    }
  });

  it("開いた Epic がなければ、カンバンの見出しに Epic の札の列を出さず、閉じた Epic で絞っていれば選んでいる Epic の見出しを出して外せる", async () => {
    const client = boardClient();
    client.data.epics = client.data.epics.map((e) => ({ ...e, status: "closed" as const }));
    window.location.hash = "#/board?epic=e1";
    mount(client, hostOf("sidebar"));
    await screen.findByText("API");
    expect(document.querySelector(".epic-chips")).toBeNull();
    expect(document.querySelector(".filter-chips")).toBeNull();
    expect(document.querySelector(".epic-head .name")!.textContent).toBe("e1 最初の版");
    fireEvent.click(screen.getByRole("button", { name: "Epic e1 の絞り込みを外す" }));
    await waitFor(() => expect(window.location.hash).not.toContain("epic"));
    expect(document.querySelector(".epic-head")).toBeNull();
  });

  it("開いた Iteration がなければ、開いた Epic があってもカンバンの見出しに Epic の札の列を出さず、案内を出す", async () => {
    const client = boardClient();
    client.data.iterations = [iteration({ id: "s0", name: "既定", status: "closed" })];
    mount(client, hostOf("sidebar"));
    await screen.findByText("開いた Iteration（planned・active）はない");
    expect(client.data.epics.some((e) => e.status === "open")).toBe(true);
    expect(document.querySelector(".epic-chips")).toBeNull();
  });

  it("サイドバーのバックログの区画は折りたたみの節で、開閉が host.state に残る", async () => {
    window.location.hash = "#/backlog";
    const client = mockClient();
    client.data.iterations = [iteration({ id: "s1", name: "今", status: "active" })];
    client.data.tickets[1]!.iteration = "s1";
    const host = hostOf("sidebar");
    mount(client, host);
    await screen.findByText("API");
    const fold = document.querySelector<HTMLDetailsElement>("details.backlog-section")!;
    expect(fold.open).toBe(true);
    fold.open = false;
    fireEvent(fold, new Event("toggle"));
    expect(host.state.get("backlog.section.s1")).toBe(false);
  });
});

describe("上のタブの行き先", () => {
  const tab = (name: string) => screen.getByRole("link", { name });
  /** Iteration と Epic のある Project。s1 は active、s2 は planned、s4 は closed。e9 は閉じた Epic */
  function navClient() {
    const client = mockClient();
    client.data.iterations = [
      iteration({ id: "s1", name: "sprint1", status: "active" }),
      iteration({ id: "s2", name: "sprint2" }),
      iteration({ id: "s4", name: "sprint4", status: "closed" }),
    ];
    client.data.epics.push({
      ...client.data.epics[0]!,
      id: "e9",
      title: "済んだ",
      status: "closed",
    });
    for (const t of client.data.tickets) t.iteration = "s2";
    client.data.tickets[1]!.assignee = "eiki/agent";
    client.handlers["metrics.show"] = () => null;
    return client;
  }
  /** 見た目の状態に残したハッシュを置いた Host */
  function hostWith(saved: Record<string, unknown>): Host {
    const host = hostOf("sidebar");
    for (const [key, value] of Object.entries(saved)) host.state.set(key, value);
    return host;
  }

  it("カンバンで Iteration・Epic・担当者を絞ってから他のタブへ移り、カンバンのタブで戻ると同じ絞り込みで出る", async () => {
    const host = hostOf("sidebar");
    host.state.set("board.filters", true);
    mount(navClient(), host);
    await screen.findByRole("button", { name: /^s2/ });
    fireEvent.click(screen.getByRole("button", { name: /^s2/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/board?iteration=s2"));
    fireEvent.click(screen.getByRole("button", { name: "e1 最初の版" }));
    await waitFor(() => expect(window.location.hash).toBe("#/board?iteration=s2&epic=e1"));
    fireEvent.change(screen.getByLabelText("担当"), { target: { value: "eiki/agent" } });
    const filtered = "#/board?iteration=s2&epic=e1&assignee=eiki%2Fagent";
    await waitFor(() => expect(window.location.hash).toBe(filtered));
    fireEvent.click(tab("バックログ"));
    await waitFor(() => expect(window.location.hash).toBe("#/backlog"));
    expect(tab("カンバン").getAttribute("href")).toBe(filtered);
    fireEvent.click(tab("カンバン"));
    await waitFor(() => expect(window.location.hash).toBe(filtered));
    expect(screen.getByRole("button", { name: /^s2/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "e1 最初の版" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByLabelText<HTMLSelectElement>("担当").value).toBe("eiki/agent");
  });

  it.each([
    ["閉じた Iteration を指すカンバン", "nav.board", "#/board?iteration=s4", "#/board"],
    ["閉じた Epic を指すカンバン", "nav.board", "#/board?epic=e9", "#/board"],
  ])("残したハッシュが%sなら、タブは既定の行き先を指す", async (_, key, href, fallback) => {
    window.location.hash = "#/backlog";
    mount(navClient(), hostWith({ [key]: { href } }));
    await screen.findByText("API");
    expect(tab("カンバン").getAttribute("href")).toBe(fallback);
  });

  it("前の版が Project と一緒に残したハッシュはそのまま使い、前の版の文字列なら、タブは既定の行き先を指す", async () => {
    window.location.hash = "#/backlog";
    mount(
      navClient(),
      hostWith({
        "nav.board": { project: "other", href: "#/board?iteration=s2" },
        "nav.history": "#/history?view=ticket",
      }),
    );
    await screen.findByText("API");
    expect(tab("カンバン").getAttribute("href")).toBe("#/board?iteration=s2");
    expect(tab("履歴").getAttribute("href")).toBe("#/history");
  });
});
