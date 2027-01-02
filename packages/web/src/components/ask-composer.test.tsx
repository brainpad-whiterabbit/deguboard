// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { skillSummary, type TerminalChoice, type WebviewEvent } from "@deguboard/core";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../app.js";
import type { WebviewClient } from "../client/webview.js";
import { ASK_NOTE_KEY, ASK_OPEN_KEY, HostBridge, HostProvider, type Host } from "../host.js";
import type { Route } from "../router.js";
import { StoreProvider } from "../store.js";
import {
  fixture,
  iteration,
  markedText,
  mockClient,
  ticket,
  type MockClient,
} from "../test-helpers.js";
import { setLanguage } from "../l10n.js";
import { createUiState, memoryBackend, type UiState } from "../ui-state.js";
import { ASK_DONE_MS, ASK_FORMAT_KEY } from "./ask-composer.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
  setLanguage("ja");
});

/** 読むだけのコマンド。入力欄はこれ以外を呼ばない（データに書き込まない） */
const READS = new Set([
  "config.show",
  "whoami",
  "ticket.list",
  "epic.list",
  "iteration.list",
  "plan.list",
  "workflow.show",
  "label.list",
  "run.list",
  "ask",
  "ask-menu",
]);

function askClient(): MockClient {
  return mockClient(
    fixture({
      iterations: [iteration({ id: "s1", name: "一", status: "active" })],
      tickets: [ticket({ id: "t5", title: "見直す", status: "review", iteration: "s1" })],
    }),
  );
}

/** 行の吹き出しを押して、頼むことの一覧から選ぶ（選んで開くと同時に依頼文をコピーする） */
async function pickFromBubble(place: string, label: string) {
  fireEvent.click(screen.getByRole("button", { name: `エージェントに頼む（${place}）` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(label) }));
}

/** 拡張ホストとの接続の代わりを挟んで描く。返す send で ask の event を送る */
function mountWebview(
  client: MockClient,
  {
    surface = "sidebar",
    state = createUiState(memoryBackend()),
    terminals,
  }: {
    surface?: Host["surface"];
    state?: UiState;
    terminals?: TerminalChoice[];
  } = {},
) {
  const listeners = new Set<(event: WebviewEvent) => void>();
  const send = (event: WebviewEvent) => listeners.forEach((l) => l(event));
  const copied: string[] = [];
  const sent: [number, string][] = [];
  const opened: Route[] = [];
  const bridge: WebviewClient = {
    run: (name, input) => client.run(name, input),
    status: () => client.status(),
    open: async () => {},
    show: async () => {},
    copy: async (text) => void copied.push(text),
    terminals: async () => terminals ?? [],
    sendToTerminal: async (terminal, text) => {
      if (!(terminals ?? []).some((t) => t.id === terminal)) throw new Error("閉じている");
      void sent.push([terminal, text]);
      return null;
    },
    setup: async () => ({ ready: true, items: [], cwd: null }),
    setupAct: async () => {},
    uninstallPreview: async (personal) => ({ personal, removes: [], keeps: [], blockers: [] }),
    onEvent: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  // Webview の host と同じく、コピーは拡張ホスト（bridge.copy）に頼む
  const host: Host = {
    surface,
    open: (route) => void opened.push(route),
    show: () => {},
    copy: (text) => bridge.copy(text),
    state,
    terminals: {
      list: () => bridge.terminals(),
      send: (terminal, text) => bridge.sendToTerminal(terminal, text),
      onChange: (listener) =>
        bridge.onEvent((e) => {
          if (e.name === "terminals") listener(e.terminals);
        }),
    },
  };
  render(
    <StoreProvider client={client}>
      <HostProvider host={host}>
        <HostBridge client={bridge} />
        <App />
      </HostProvider>
    </StoreProvider>,
  );
  /**
   * 前の描画の副作用が済んでから event を送り、それで起きた更新と effect を流し切る（app.test.tsx の deliver と同じ待ち方）。
   * 画面の今の対象（useAskCurrent）と開閉（HostBridge）は layout effect で写すので、コミットの済んだ描画の分は待たなくても最新になる（host-bridge.test.tsx）。
   * findBy・waitFor は DOM に出たことしか待たない。CPU を取り合って React がその描画の passive effect を次の setImmediate に回すと、
   * DOM を見てすぐ送った event は、その effect が起こす更新（次の描画）より先に届く。
   * async の act は、先に積まれた setImmediate を済ませ、中で起きた更新と effect を残さず流してから返る
   */
  const deliver = async (event: WebviewEvent) => {
    await act(async () => {});
    await act(async () => send(event));
  };
  return {
    copied,
    sent,
    /** 拡張ホストの open に渡った行き先（行のリンクが押されたかを見る） */
    opened,
    state,
    /** 拡張ホストからの、開いているターミナルが変わった通知 */
    terminalsChanged: (next: TerminalChoice[]) =>
      act(() => send({ kind: "event", name: "terminals", terminals: next })),
    /**
     * 対象を渡して開く。対象は event が持ち、画面の今の対象にも開閉にも依らないので、同期の act で送る
     */
    ask: (targets: string[]) => act(() => send({ kind: "event", name: "ask", targets })),
    /** タイトル行の吹き出し：画面の今の対象で開く */
    askCurrent: () => deliver({ kind: "event", name: "ask", targets: [], current: true }),
    /** 左パネルのタイトル行の Ask ボタン：開いていれば閉じ、閉じていれば画面の今の対象で開く */
    askToggle: () =>
      deliver({ kind: "event", name: "ask", targets: [], current: true, toggle: true }),
  };
}

/**
 * ask の応答を、こちらが解決するまで止められるようにする（固定の待ち時間でなく順序で確かめるため）。
 * hold() のあとの ask は溜まり、release が溜まった分を指定の順で解決して、後続の処理まで流しきる
 */
function gateAsk(client: MockClient) {
  const original = client.run.bind(client);
  const pending: (() => void)[] = [];
  let holding = false;
  client.run = ((name: string, input?: unknown) => {
    const result = original<unknown>(name, input);
    if (name !== "ask" || !holding) return result;
    return new Promise<unknown>((resolve, reject) => {
      pending.push(() => void result.then(resolve, reject));
    });
  }) as unknown as typeof client.run;
  const flush = () => act(async () => {});
  return {
    hold: () => {
      holding = true;
    },
    /** 溜まった応答を、後から出した順（reverse）か出した順で全部解決し、新しく溜まる分がなくなるまで流す */
    release: async (order: "reverse" | "forward" = "forward") => {
      // 解決した後に出る ask も溜めて解決するため、溜まらなくなるまで holding を保つ
      while (pending.length > 0) {
        const batch = pending.splice(0);
        if (order === "reverse") batch.reverse();
        await act(async () => {
          for (const resolve of batch) resolve();
        });
        await flush();
        await flush();
      }
      holding = false;
    },
    count: () => pending.length,
  };
}

const composer = () => screen.getByRole("region", { name: "エージェントに頼む" });
const suggestions = () =>
  within(within(composer()).getByRole("group", { name: "頼むこと" })).getAllByRole("button");
const noteBox = () => within(composer()).getByRole("textbox", { name: "指示" });
/** 行の「ほか N ▾」のボタン。表示言語によらず引けるよう、名前でなく class で探す */
const otherButton = () => {
  const button = document.querySelector<HTMLElement>(".ask-composer .ask-more");
  if (!button) throw new Error("「ほか N」のボタンがない");
  return button;
};
const otherMenu = () =>
  within(document.querySelector<HTMLElement>(".ask-composer")!).getByRole("menu");
const otherItems = () =>
  within(otherMenu())
    .getAllByRole("menuitem")
    .map((b) => markedText(b));
/** 「ほか N ▾」の一覧を開いて、名前の候補を選ぶ（選ぶとその依頼文をコピーする） */
async function pickOther(name: string | RegExp) {
  fireEvent.click(await waitFor(() => otherButton()));
  fireEvent.click(within(otherMenu()).getByRole("menuitem", { name }));
}

describe("エージェントに頼む入力欄（UI-15）", () => {
  it("タイトル行・コマンドパレットの ask の event で、対象なしの入力欄を開き、行におすすめ（起票）と「ほか N」を出し、一覧に残りを流れの順に出す", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
    view.ask([]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    // 行はおすすめ（青い点）と、残りを開く「ほか N ▾」だけ
    expect(suggestions().map((b) => markedText(b))).toEqual(["おすすめ起票する", "ほか 18 ▾"]);
    // おすすめ（先頭）を選んだ状態で始まり、欄の頭に Skill の札を出す。対象の札はない
    expect(suggestions()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(within(composer()).getByText("/dgimport")).toBeTruthy();
    expect(within(composer()).queryByRole("button", { name: /を外す$/ })).toBeNull();
    expect(document.activeElement).toBe(noteBox());
    fireEvent.click(otherButton());
    expect(otherItems()).toEqual([
      "Iteration を作る",
      "Epic を作る",
      "割り当てる",
      "点検する",
      "計画を立てる",
      "進める",
      "様子を聞く",
      "説明する",
      "最後まで進める",
      "確かめて片付ける",
      "リリースする",
      "変える",
      "検討する",
      "閉じる",
      "再開する",
      "やめる",
      "設定を説明・変更する",
      "自由に",
    ]);
  });

  it("「ほか N ▾」の一覧はキーで選べ、Esc は一覧だけを閉じてボタンに戻り、選ぶとその候補が行に出て依頼文をコピーする", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    const more = otherButton();
    const restCount = Number(/\d+/.exec(more.textContent!)![0]);
    expect(more.getAttribute("aria-expanded")).toBe("false");

    // 開くと先頭の項目にフォーカスを置き、↑↓・End で動く
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = within(otherMenu()).getAllByRole("menuitem");
    expect(items).toHaveLength(restCount);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items.at(-1));

    // Esc は一覧だけを閉じ、小窓は開いたまま「ほか N」に戻る
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(within(composer()).queryByRole("menu")).toBeNull();
    expect(composer()).toBeTruthy();
    expect(document.activeElement).toBe(otherButton());
    expect(otherButton().getAttribute("aria-expanded")).toBe("false");

    // 一覧の中を押しても小窓は閉じない。選ぶと行のおすすめの次に出て押された状態になり、その依頼文をコピーする
    fireEvent.click(otherButton());
    const target = within(otherMenu()).getByRole("menuitem", { name: "変える" });
    fireEvent.pointerDown(target);
    fireEvent.click(target);
    await waitFor(() => expect(view.copied.at(-1)).toMatch(/^\/dgchange t5/));
    expect(within(composer()).queryByRole("menu")).toBeNull();
    expect(suggestions().map((b) => markedText(b))).toEqual([
      "おすすめ確かめて片付ける",
      "変える",
      `ほか ${restCount - 1} ▾`,
    ]);
    expect(suggestions()[1]!.getAttribute("aria-pressed")).toBe("true");
    // 一覧には行に出ている候補を出さない
    fireEvent.click(otherButton());
    expect(otherItems()).not.toContain("変える");
    expect(otherItems()).not.toContain("おすすめ確かめて片付ける");
  });

  it.each([
    ["ja", "設定を説明・変更する", "全文を見る", "全文"],
    ["en", "Explain or change settings", "Show full text", "Full text"],
  ] as const)(
    "対象なしの入力欄の設定の候補は表示言語（%s）の名前で出て、選ぶと /dgconfig を呼ぶ依頼文になる",
    async (language, label, showFull, fullText) => {
      setLanguage(language);
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask([]);
      // 候補の名前は core が英語で返し、画面が表示言語に訳す（CORE_LABELS）
      await pickOther(label);
      fireEvent.click(screen.getByRole("button", { name: showFull }));
      await waitFor(() => expect(screen.getByLabelText(fullText).textContent).toBe("/dgconfig"));
    },
  );

  it("候補・札・指示・全文・形式の切り替え・コピーがあり、対象を × で外すと札と 1 行目から消える", async () => {
    const client = askClient();
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5", "s1"]);
    // 種類の混ざった対象は点検するがおすすめ
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ点検する"));
    const box = within(composer());
    expect(box.getByText("/dginspect")).toBeTruthy();
    expect(box.getByRole("button", { name: "t5 を外す" })).toBeTruthy();
    expect(box.getByRole("button", { name: "s1 を外す" })).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: "全文を見る" }));
    await waitFor(() => expect(box.getByLabelText("全文").textContent).toBe("/dginspect t5 s1"));

    fireEvent.click(box.getByRole("button", { name: "s1 を外す" }));
    // review のチケット 1 件になり、おすすめは片付けるに替わる。1 行目からも s1 が消える
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    expect(box.queryByRole("button", { name: "s1 を外す" })).toBeNull();
    await waitFor(() => expect(box.getByLabelText("全文").textContent).toBe("/dgdone t5"));
    expect(box.getByLabelText("全文").textContent).not.toContain("対象:");

    // 形式を文章にすると Skill の札と呼び出しが消え、頼む 1 文と dg の呼び方になる
    fireEvent.click(box.getByRole("button", { name: "形式：Skill" }));
    await waitFor(() =>
      expect(box.getByLabelText("全文").textContent).toMatch(/^t5 の PR のマージを照合し/),
    );
    expect(box.queryByText("/dgdone")).toBeNull();
    expect(box.getByRole("button", { name: "形式：文章" })).toBeTruthy();

    // 指示は複数行で書け、全文の終わりにそのまま入る
    fireEvent.change(box.getByRole("textbox", { name: "指示" }), {
      target: { value: "1 行目\n2 行目" },
    });
    await waitFor(() =>
      expect(box.getByLabelText("全文").textContent).toMatch(/\n1 行目\n2 行目$/),
    );
    expect(box.getByRole("button", { name: "コピー" })).toBeTruthy();
  });

  it.each([
    ["ja", "点検する"],
    ["en", "Inspect"],
  ] as const)(
    "Skill の札と候補のボタンのツールチップに、Skill の 1 文が出る（表示言語 %s で変わる）",
    async (language, label) => {
      setLanguage(language);
      const client = askClient();
      const view = mountWebview(client);
      await screen.findByText("見直す");
      view.ask(["t5", "s1"]);
      const first = await waitFor(() => {
        const button = document.querySelector<HTMLElement>(".ask-suggestion");
        expect(button?.textContent).toContain(label);
        return button!;
      });
      const summary = skillSummary("dginspect", language);
      expect(first.getAttribute("title")).toBe(`/dginspect: ${summary}`);
      expect(document.querySelector(".ask-skill")?.getAttribute("title")).toBe(summary);
    },
  );

  it("欄の頭に選んだ候補の 1 文を出し、候補を選び直すと文が変わる（依頼文には入らない・UI-15）", async () => {
    const client = askClient();
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5", "s1"]);
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ点検する"));
    const box = within(composer());
    const meaning = () => composer().querySelector(".ask-meaning-text")?.textContent;
    expect(meaning()).toBe("t5・s1 を点検し、直す案を表で示します。");
    // 候補の下・指示欄の上に出る（DOM の順）
    const cards = within(composer()).getByRole("group", { name: "頼むこと" });
    const line = composer().querySelector(".ask-meaning")!;
    const note = box.getByRole("textbox", { name: "指示" });
    expect(cards.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(box.getByRole("button", { name: "s1 を外す" }));
    await waitFor(() =>
      expect(meaning()).toBe(
        "t5 の PR のマージを照合し、残った受け入れ条件を確かめて、Status を done にします。",
      ),
    );
    await pickOther("自由に");
    await waitFor(() => expect(meaning()).toContain("Skill は使わず"));
  });

  it("形式の既定は core の ask が Skill の有無から決め（ask に形式を渡さない）、人が切り替えた形式は残してそのまま渡す", async () => {
    const client = askClient();
    // dg の Skill が入っていないリポジトリの代わり：形式を省けば文章の形（core の ask と同じ）
    const original = client.handlers["ask"]!;
    client.handlers["ask"] = (input) => {
      const i = input as { format?: string };
      return original({ ...i, format: i.format ?? "text" });
    };
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    await waitFor(() => expect(box.getByRole("button", { name: "形式：文章" })).toBeTruthy());
    expect(box.queryByText("/dgdone")).toBeNull();
    fireEvent.click(box.getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(box.getByLabelText("全文").textContent).toMatch(/^t5 の PR のマージを照合し/),
    );
    const asks = () =>
      client.calls
        .filter((c) => c.name === "ask")
        .map((c) => (c.input as { format?: string }).format);
    expect(asks().every((f) => f === undefined)).toBe(true);
    expect(view.state.get(ASK_FORMAT_KEY)).toBeUndefined();

    // 人が Skill に切り替えたら、Skill がなくても Skill の形で引き、閉じて開き直しても保つ
    fireEvent.click(box.getByRole("button", { name: "形式：文章" }));
    await waitFor(() => expect(box.getByLabelText("全文").textContent).toBe("/dgdone t5"));
    expect(box.getByText("/dgdone")).toBeTruthy();
    expect(view.state.get(ASK_FORMAT_KEY)).toBe("skill");
    fireEvent.click(box.getByRole("button", { name: "閉じる" }));
    view.ask(["t5"]);
    await waitFor(() =>
      expect(within(composer()).getByRole("button", { name: "形式：Skill" })).toBeTruthy(),
    );
    fireEvent.click(within(composer()).getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(within(composer()).getByLabelText("全文").textContent).toBe("/dgdone t5"),
    );
    // 候補を引く 1 回目は形式を渡さず、全文は選んだ形式で引く
    expect(asks().at(-1)).toBe("skill");
  });

  it("ask の結果が届く前は形式のボタンが押せず、届いたら core が決めた既定の形式が出る", async () => {
    const client = askClient();
    // dg の Skill が入っていないリポジトリの代わり：形式を省けば文章の形
    const original = client.handlers["ask"]!;
    client.handlers["ask"] = (input) => {
      const i = input as { format?: string };
      return original({ ...i, format: i.format ?? "text" });
    };
    const gate = gateAsk(client);
    const view = mountWebview(client);
    await screen.findByText("見直す");
    gate.hold();
    view.ask(["t5"]);
    const box = within(composer());
    // 結果が届くまで（ask の返りを止めている間）は、形式のボタンは押せず、押しても何も起きない
    await waitFor(() => expect(gate.count()).toBeGreaterThan(0));
    const before = box.getByRole("button", { name: /^形式：/ }) as HTMLButtonElement;
    expect(before.disabled).toBe(true);
    fireEvent.click(before);
    expect(view.state.get(ASK_FORMAT_KEY)).toBeUndefined();
    await gate.release();
    // 届いたら押せて、既定（この場合は文章）の形式が出る
    const after = await waitFor(() => {
      const b = box.getByRole("button", { name: "形式：文章" }) as HTMLButtonElement;
      expect(b.disabled).toBe(false);
      return b;
    });
    expect(after).toBeTruthy();
    expect(view.state.get(ASK_FORMAT_KEY)).toBeUndefined();
  });

  it("コピーのボタンと ⌘↵（Ctrl+↵）で、core の ask が作った全文を拡張ホストにコピーさせ、欄の下に「コピーしました」と出す", async () => {
    const client = askClient();
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    const box = within(composer());
    fireEvent.click(box.getByRole("button", { name: "コピー" }));
    await waitFor(() => expect(view.copied).toHaveLength(1));
    expect(view.copied[0]).toBe("/dgdone t5");
    // 知らせはコピーが済んでから入るので、描き直されるのを待つ
    await waitFor(() => expect(box.getByRole("status").textContent).toContain("コピーしました"));

    // 頼むことを選び直すと知らせを消し、⌘↵ でも（待たずに）今の指示まで入れてコピーする
    await pickOther("変える");
    expect(box.getByRole("status").textContent).toBe("");
    // 選び直しでもコピーする（t340）
    await waitFor(() => expect(view.copied).toHaveLength(2));
    expect(view.copied[1]).toBe("/dgchange t5\nt5 を直して");
    const note = box.getByRole("textbox", { name: "指示" });
    fireEvent.change(note, { target: { value: "題を短く" } });
    fireEvent.keyDown(note, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.copied).toHaveLength(3));
    expect(view.copied[2]).toBe("/dgchange t5\nt5 を直して\n題を短く");
    fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(view.copied).toHaveLength(4));
    await waitFor(() => expect(box.getByRole("status").textContent).toContain("コピーしました"));
  });

  it.each([
    [
      "行の吹き出しから頼むことを選んで開いたとき（開くと同時にコピーする）",
      async () => {
        await pickFromBubble("行 t5", "変える");
      },
    ],
    [
      "欄のコピーのボタンを押したとき",
      async (send: (event: WebviewEvent) => void) => {
        act(() => send({ kind: "event", name: "ask", targets: [] }));
        await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
        fireEvent.click(within(composer()).getByRole("button", { name: "コピー" }));
      },
    ],
  ])(
    "コピーできなければ、小窓は開いたまま欄の下に理由を出す（t340・%s）",
    async (_name, trigger) => {
      const client = askClient();
      const state = createUiState(memoryBackend());
      let send: ((event: WebviewEvent) => void) | undefined;
      render(
        <StoreProvider client={client}>
          <HostProvider
            host={{
              surface: "sidebar",
              open: () => {},
              show: () => {},
              copy: () => Promise.reject(new Error("拒まれた")),
              state,
            }}
          >
            <HostBridge
              client={{
                run: (n, i) => client.run(n, i),
                status: () => client.status(),
                open: async () => {},
                show: async () => {},
                copy: async () => {},
                terminals: async () => [],
                sendToTerminal: async () => null,
                setup: async () => ({ ready: true, items: [], cwd: null }),
                setupAct: async () => {},
                uninstallPreview: async (personal) => ({
                  personal,
                  removes: [],
                  keeps: [],
                  blockers: [],
                }),
                onEvent: (l) => ((send = l), () => {}),
              }}
            />
            <App />
          </HostProvider>
        </StoreProvider>,
      );
      await screen.findByText("見直す");
      await trigger(send!);
      await waitFor(() =>
        expect(within(composer()).getByRole("status").textContent).toContain(
          "コピーできない: 拒まれた",
        ),
      );
      expect(composer()).toBeTruthy();
      // 失敗は文で見せ、ボタンは ✓ にしない（t1160）
      const status = within(composer()).getByRole("status");
      expect(status.classList.contains("ask-result-quiet")).toBe(false);
      expect(within(composer()).getByRole("button", { name: "コピー" }).textContent).toBe("コピー");
    },
  );

  it("Esc で閉じると指示の下書きは見た目の状態に残るが、開き直すと指示は空で始まり、× でも閉じる", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask([]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
      target: { value: "下書き" },
    });
    fireEvent.keyDown(within(composer()).getByRole("textbox", { name: "指示" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
    expect(view.state.get(ASK_NOTE_KEY)).toBe("下書き");
    expect(view.state.get(ASK_OPEN_KEY)).toBeNull();

    view.ask([]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    expect(
      (within(composer()).getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement).value,
    ).toBe("");
    expect(view.state.get(ASK_NOTE_KEY)).toBe("");
    // 対象なしでは「閉じる」の頼むことの札と名前が同じなので、札の group の外の閉じるボタンを押す
    const closeButton = within(composer())
      .getAllByRole("button", { name: "閉じる" })
      .find((b) => !b.closest('[role="group"]'))!;
    fireEvent.click(closeButton);
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
  });

  it("空にするは指示の欄が空のとき押せず、文があると押せて、欄と下書きを空にし、依頼文は指示なしで引き直す（t684）", async () => {
    const client = askClient();
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    const box = within(composer());
    // 形式の隣に、全文・形式と同じアイコンのボタンで出る
    const foot = box.getByRole("button", { name: "形式：Skill" }).parentElement!;
    expect(box.getByRole("button", { name: "空にする" }).parentElement).toBe(foot);
    expect(box.getByRole("button", { name: "空にする" }).className).toBe("ask-icon");
    expect((box.getByRole("button", { name: "空にする" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    const note = box.getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "題を短く" } });
    expect((box.getByRole("button", { name: "空にする" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(box.getByRole("button", { name: "全文を見る" }));
    await waitFor(() =>
      expect(box.getByLabelText("全文").textContent).toBe("/dgdone t5\n題を短く"),
    );

    fireEvent.click(box.getByRole("button", { name: "空にする" }));
    expect(note.value).toBe("");
    expect(view.state.get(ASK_NOTE_KEY)).toBe("");
    expect(document.activeElement).toBe(note);
    // 指示なしで引き直され、全文から指示が消える
    await waitFor(() => expect(box.getByLabelText("全文").textContent).toBe("/dgdone t5"));
    expect((box.getByRole("button", { name: "空にする" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // 閉じて開き直しても下書きは戻らない
    fireEvent.keyDown(note, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
    view.ask(["t5"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    expect(
      (within(composer()).getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement).value,
    ).toBe("");
  });

  it("空にするの読み上げの名前とツールチップは表示言語に合わせて出る（英語では Clear）", async () => {
    setLanguage("en");
    // 再読み込みで開いていた小窓を戻した形（指示の下書きが残っている）
    const state = createUiState(
      memoryBackend({ [ASK_OPEN_KEY]: { targets: ["t5"] }, [ASK_NOTE_KEY]: "draft" }),
    );
    mountWebview(askClient(), { state });
    await screen.findByText("見直す");
    await screen.findByRole("textbox", { name: "Instructions" });
    const box = within(document.querySelector<HTMLElement>(".ask-composer")!);
    const clear = box.getByRole("button", { name: "Clear" });
    expect(clear.getAttribute("title")).toBe("Clear (empties the instructions and the draft)");
    expect((clear as HTMLButtonElement).disabled).toBe(false);
  });

  describe("小窓の外を押し始めたら閉じる（t683）", () => {
    const isOpen = () => screen.queryByRole("region", { name: "エージェントに頼む" }) !== null;
    /** 押す：押し始め（pointerdown）と、離したあとの click */
    const press = (el: Element) => {
      fireEvent.pointerDown(el);
      fireEvent.click(el);
    };

    it("外の行を押すと閉じ、押した行の詳細を開く操作もそのまま効く", async () => {
      const view = mountWebview(askClient());
      const title = await screen.findByText("見直す");
      view.ask(["s1"]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      press(title.closest("a.ticket-row")!);
      expect(isOpen()).toBe(false);
      expect(view.opened).toEqual([{ page: "ticket", id: "t5" }]);
    });

    it("小窓の中（候補・札・指示・全文・形式・送り先）を押しても閉じない", async () => {
      const view = mountWebview(askClient(), { terminals: [{ id: 4, label: "zsh" }] });
      await screen.findByText("見直す");
      view.ask(["t5"]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      const box = within(composer());
      const inside = [
        box.getByRole("textbox", { name: "指示" }),
        suggestions()[1]!,
        box.getByText("/dgdone"),
        box.getByRole("button", { name: "全文を見る" }),
        box.getByRole("button", { name: "形式：Skill" }),
        box.getByRole("combobox", { name: "送り先のターミナル" }),
      ];
      for (const el of inside) {
        press(el);
        expect(isOpen()).toBe(true);
      }
    });

    it("押し始めが中なら、外で離しても閉じず、次に外で押し始めたら閉じる", async () => {
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask(["t5"]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      fireEvent.pointerDown(within(composer()).getByRole("textbox", { name: "指示" }));
      fireEvent.click(document.body);
      expect(isOpen()).toBe(true);
      fireEvent.pointerDown(document.body);
      expect(isOpen()).toBe(false);
    });

    it("外のクリックで閉じても、指示の下書きは残るが、開き直すと指示は空で始まる", async () => {
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask([]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
        target: { value: "下書き" },
      });
      fireEvent.pointerDown(document.body);
      expect(isOpen()).toBe(false);
      expect(view.state.get(ASK_NOTE_KEY)).toBe("下書き");

      view.ask([]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      expect(
        (within(composer()).getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement).value,
      ).toBe("");
    });

    it("吹き出しや頼むことの一覧から開き直すと、閉じたままにならず新しい対象で開く", async () => {
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask([]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));

      // 開いたまま、ほかの行（t5）の吹き出しを押す：閉じて、一覧から選ぶと t5 で開く
      const rowBubble = () => screen.getByRole("button", { name: "エージェントに頼む（行 t5）" });
      fireEvent.pointerDown(rowBubble());
      expect(isOpen()).toBe(false);
      fireEvent.click(rowBubble());
      fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
      expect(isOpen()).toBe(true);
      await waitFor(() =>
        expect(within(composer()).getByRole("button", { name: "t5 を外す" })).toBeTruthy(),
      );

      // 外を押して閉じ、Iteration の見出しから開き直すと s1 で開く（t5 は残らない）
      fireEvent.pointerDown(document.body);
      expect(isOpen()).toBe(false);
      const iterationBubble = screen.getByRole("button", {
        name: "エージェントに頼む（Iteration の見出し s1）",
      });
      fireEvent.pointerDown(iterationBubble);
      fireEvent.click(iterationBubble);
      fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
      expect(isOpen()).toBe(true);
      await waitFor(() =>
        expect(within(composer()).getByRole("button", { name: "s1 を外す" })).toBeTruthy(),
      );
      expect(within(composer()).queryByRole("button", { name: "t5 を外す" })).toBeNull();

      // 同じ行で閉じてから開き直しても閉じたままにならない
      fireEvent.pointerDown(document.body);
      expect(isOpen()).toBe(false);
      fireEvent.pointerDown(rowBubble());
      fireEvent.click(rowBubble());
      fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
      expect(isOpen()).toBe(true);
      await waitFor(() =>
        expect(within(composer()).getByRole("button", { name: "t5 を外す" })).toBeTruthy(),
      );
    });

    it("Webview の外（ターミナル・エディタ）へ移っても閉じない", async () => {
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask(["t5"]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      const note = within(composer()).getByRole("textbox", { name: "指示" });
      // フォーカスが Webview の外へ移る・窓の外へ出る。押すことは起きないので閉じない
      act(() => note.blur());
      act(() => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(isOpen()).toBe(true);
    });
  });

  it("開いていることと対象は見た目の状態に残り、描き直しても（拡張が data-ask で渡したときも）その入力欄を出す", async () => {
    const state = createUiState(memoryBackend({ [ASK_OPEN_KEY]: { targets: ["t5"] } }));
    mountWebview(askClient(), { state });
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    expect(within(composer()).getByRole("button", { name: "t5 を外す" })).toBeTruthy();
  });

  it("左パネルのタイトル行の Ask ボタン（toggle）は、開いていれば閉じ、閉じていれば今の対象で開く。閉じるときの下書きは残る", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
      target: { value: "下書き" },
    });

    await view.askToggle();
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
    expect(view.state.get(ASK_NOTE_KEY)).toBe("下書き");

    await view.askToggle();
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    expect(
      (within(composer()).getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement).value,
    ).toBe("");
  });

  it("開くたびに指示は空で始まる（開いたまま ask で開く・行の吹き出しで対象を替える）。再読み込みで開いていた小窓を戻すときは指示を残す", async () => {
    const state = createUiState(memoryBackend());
    const view = mountWebview(askClient(), { state });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    const note = () =>
      (within(composer()).getByRole("textbox", { name: "指示" }) as HTMLTextAreaElement).value;

    // 開いたまま、ほかの ask で開き直す：対象は替わり、指示は空になる
    fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
      target: { value: "一つ目" },
    });
    view.ask(["s1"]);
    await waitFor(() =>
      expect(within(composer()).getByRole("button", { name: "s1 を外す" })).toBeTruthy(),
    );
    expect(note()).toBe("");
    expect(state.get(ASK_NOTE_KEY)).toBe("");

    // 外を押して閉じ、行の吹き出しから開き直す：指示は空のまま
    fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
      target: { value: "二つ目" },
    });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "エージェントに頼む（行 t5）" }));
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    expect(note()).toBe("");

    // 再読み込み（描き直し）では、開いていた小窓と指示の下書きを戻す
    fireEvent.change(within(composer()).getByRole("textbox", { name: "指示" }), {
      target: { value: "残す" },
    });
    cleanup();
    mountWebview(askClient(), { state });
    await screen.findByText("見直す");
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    expect(note()).toBe("残す");
  });

  it("入力欄は依頼文を作るだけで、読み取りのコマンド（ask など）しか呼ばない", async () => {
    const client = askClient();
    const gate = gateAsk(client);
    const view = mountWebview(client);
    await screen.findByText("見直す");
    view.ask(["t5", "s1"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    const box = within(composer());
    gate.hold();
    // 行のおすすめと、「ほか N」の一覧の先頭を 2 回（選んだ候補は行に移るので、2 回目は別の候補）選ぶ
    fireEvent.click(suggestions()[0]!);
    const picks = [];
    for (let n = 0; n < 2; n++) {
      fireEvent.click(otherButton());
      const first = within(otherMenu()).getAllByRole("menuitem")[0]!;
      picks.push(first.textContent);
      fireEvent.click(first);
    }
    expect(new Set(picks).size).toBe(2);
    fireEvent.click(box.getByRole("button", { name: "t5 を外す" }));
    fireEvent.click(box.getByRole("button", { name: "形式：Skill" }));
    fireEvent.change(box.getByRole("textbox", { name: "指示" }), { target: { value: "x" } });
    fireEvent.click(box.getByRole("button", { name: "コピー" }));
    // 続けて押したコピーは最後の 1 回だけ書き込む（t340）。ask の応答を止めて押し、新しい方から先に解決する
    // （古い方が後から返っても書き込まないことを、待ち時間でなく解決の順で確かめる）
    expect(gate.count()).toBeGreaterThan(1);
    expect(view.copied).toHaveLength(0);
    await gate.release("reverse");
    expect(view.copied).toHaveLength(1);
    // 最後の指示（x）と最後に選んだ頼むことの文が入っている
    expect(view.copied[0]).toMatch(/^s1 を進める Plan を立て/);
    expect(view.copied[0]?.endsWith("\nx")).toBe(true);
    expect(client.calls.some((c) => c.name === "ask")).toBe(true);
    expect(client.calls.filter((c) => !READS.has(c.name))).toEqual([]);
  });

  describe("タイトル行の吹き出しは画面の今の対象で開く", () => {
    function targetClient(): MockClient {
      return mockClient(
        fixture({
          iterations: [
            iteration({ id: "s1", name: "一", status: "active" }),
            iteration({ id: "s2", name: "二", status: "planned" }),
            iteration({
              id: "s0",
              name: "前",
              goal: "前",
              status: "closed",
              closed_at: "2026-01-02T00:00:00Z",
            }),
          ],
          tickets: [
            ticket({ id: "t5", title: "見直す", status: "review", iteration: "s1" }),
            ticket({ id: "t4", title: "済んだ", status: "done", iteration: "s0" }),
          ],
        }),
      );
    }
    /** 入力欄の対象のチップ（「x を外す」のボタン）の ID */
    const chips = () =>
      within(composer())
        .queryAllByRole("button", { name: / を外す$/ })
        .map((b) => b.getAttribute("aria-label")!.replace(/ を外す$/, ""));

    /** カンバンの Iteration の札（id）。描き直されると差し替わるので、使うたびに探す */
    const iterationChip = (id: string) =>
      within(screen.getByRole("group", { name: "Iteration" }))
        .getAllByRole("button")
        .find((b) => b.querySelector("code")?.textContent === id)!;

    /**
     * カンバンが対象（選んでいる Iteration）を選んだ描画を待ってから吹き出しで頼む。対象はその描画のコミットの中で
     * 知らせる（useAskCurrent の layout effect）ので、頼み直さなくても選んだ対象で開く
     */
    const askAnnounced = async (view: ReturnType<typeof mountWebview>, id: string) => {
      await waitFor(() => expect(iterationChip(id).getAttribute("aria-pressed")).toBe("true"));
      await view.askCurrent();
      await waitFor(() => expect(chips()).toEqual([id]));
    };

    it("カンバンで選んでいる Iteration を対象にする（既定の active も、札で選んだ planned も）", async () => {
      const view = mountWebview(targetClient());
      await screen.findByText("見直す");
      await askAnnounced(view, "s1");

      // 開いていれば対象を入れ替える。ハッシュは代入した時点で変わるので、カンバンが描き直されて s2 の札が選ばれ、対象を知らせるのを待ってから頼む
      act(() => void (window.location.hash = "#/board?iteration=s2"));
      await askAnnounced(view, "s2");
    });

    it("履歴で開いている行を対象にし、開いている行がなければ対象なしにする", async () => {
      window.location.hash = "#/history";
      const state = createUiState(memoryBackend({ "history.opened": ["s0"] }));
      const view = mountWebview(targetClient(), { state });
      await screen.findByText("済んだ");
      await view.askCurrent();
      await waitFor(() => expect(chips()).toEqual(["s0"]));
      fireEvent.click(within(composer()).getByRole("button", { name: "閉じる" }));

      // 行を閉じると対象なしに戻る。開いた状態を書いただけでは描き直されていないので、行の中のチケットが消える（取り下げる描画が済む）のを待ってから頼む
      fireEvent.click(screen.getByText("前").closest("summary")!);
      await waitFor(() => expect(state.get("history.opened")).toEqual([]));
      await waitFor(() => expect(screen.queryByText("済んだ")).toBeNull());
      await view.askCurrent();
      await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ起票する"));
      expect(chips()).toEqual([]);
    });

    it.each([
      ["カンバンで「すべて」", "#/board?iteration=*"],
      ["バックログ", "#/backlog"],
      ["設定", "#/config"],
    ])("%sでは今までどおり対象なしで開く", async (_name, hash) => {
      window.location.hash = hash;
      const view = mountWebview(targetClient());
      await waitFor(() => expect(screen.queryByText("読み込み中…")).toBeNull());
      await view.askCurrent();
      await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ起票する"));
      expect(chips()).toEqual([]);
    });
  });

  it("頼むことを選んで開くと、開くと同時に依頼文をコピーして「コピーしました」を出す。開き直しの復元ではコピーしない（t340）", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    await pickFromBubble("行 t5", "変える");
    await waitFor(() => expect(view.copied).toHaveLength(1));
    expect(view.copied[0]).toBe("/dgchange t5\nt5 を直して");
    await waitFor(() =>
      expect(within(composer()).getByRole("status").textContent).toContain("コピーしました"),
    );
    // 札の選び直しでも、その依頼文をコピーする
    fireEvent.click(suggestions().find((b) => b.textContent?.includes("確かめて片付ける"))!);
    await waitFor(() => expect(view.copied).toHaveLength(2));
    expect(view.copied[1]).toBe("/dgdone t5");

    // 見た目の状態から復元して開いたときは、勝手にコピーしない
    cleanup();
    const state = createUiState(
      memoryBackend({ [ASK_OPEN_KEY]: { targets: ["t5"], action: "change" } }),
    );
    // ask の応答を止めて開き、すべて解決して流しきってから、コピーが 1 回も来ていないことを確かめる
    const restoredClient = askClient();
    const restoredGate = gateAsk(restoredClient);
    restoredGate.hold();
    const restored = mountWebview(restoredClient, { state });
    await waitFor(() => expect(restoredGate.count()).toBeGreaterThan(0));
    await restoredGate.release();
    expect(suggestions().length).toBeGreaterThan(0);
    expect(restored.copied).toHaveLength(0);
  });
});

describe("小窓の見出しの行・札・下の段のボタン・コピーの知らせ（t1160）", () => {
  it("一番上の行に「頼む」・対象の札（ID と題）・閉じる × を出し、× は候補の行に置かない。複数の対象は札ごとに × で外せる", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask(["t5", "s1"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    const heading = composer().firstElementChild as HTMLElement;
    expect(heading.className).toBe("ask-heading");
    expect(heading.textContent).toMatch(/^頼む/);
    const targets = [...heading.querySelectorAll(".ask-target")];
    // 題は ask の対象の title（s1 は Iteration の名前）。Status は札のツールチップで読める
    expect(
      targets.map((t) => [
        t.querySelector("code")?.textContent,
        t.querySelector(".ask-target-title")?.textContent,
      ]),
    ).toEqual([
      ["t5", "見直す"],
      ["s1", "一"],
    ]);
    expect(targets[0]!.getAttribute("title")).toContain("review");
    const close = within(heading).getByRole("button", { name: "閉じる" });
    expect(close.getAttribute("title")).toBe("閉じる（Esc）");
    expect(close.closest(".ask-suggestions")).toBeNull();
    expect(
      within(composer()).getByRole("group", { name: "頼むこと" }).querySelector(".ask-icon"),
    ).toBeNull();
    fireEvent.click(within(heading).getByRole("button", { name: "s1 を外す" }));
    await waitFor(() => expect(heading.querySelectorAll(".ask-target")).toHaveLength(1));
    fireEvent.click(close);
    expect(screen.queryByRole("region", { name: "エージェントに頼む" })).toBeNull();
  });

  it("Skill の札は 1 文の頭に置いて塗らず、塗りのボタン（primary）はコピーだけ", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(markedText(suggestions()[0])).toBe("おすすめ確かめて片付ける"));
    const meaning = composer().querySelector(".ask-meaning")!;
    expect(meaning.firstElementChild?.className).toBe("ask-skill");
    expect(meaning.firstElementChild?.textContent).toBe("/dgdone");
    expect(meaning.textContent!.length).toBeGreaterThan("/dgdone".length);
    expect([...composer().querySelectorAll(".primary")].map((b) => b.textContent)).toEqual([
      "コピー",
    ]);
  });

  it("全文・形式・空にするは、名前をツールチップと読み上げに持つアイコンのボタンで、使えないときも出ている。キーはキーの印で出す", async () => {
    const view = mountWebview(askClient());
    await screen.findByText("見直す");
    view.ask(["t5"]);
    await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
    const box = within(composer());
    for (const name of ["全文を見る", "形式：Skill", "空にする"]) {
      const button = box.getByRole("button", { name });
      expect(button.className).toBe("ask-icon");
      expect(button.getAttribute("title")!.startsWith(name)).toBe(true);
      expect(button.querySelector("svg")).toBeTruthy();
      // 字は持たず、アイコンだけ
      expect(button.textContent).toBe("");
    }
    // 指示が空の間、空にするは押せないが形は出ている
    expect((box.getByRole("button", { name: "空にする" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const keys = composer().querySelector("kbd.ask-keys")!;
    expect(keys.textContent).toMatch(/^(⌘|Ctrl) ↵$/);
    expect(keys.getAttribute("title")).toBe("このキーでもコピーできる");
  });

  it(
    "コピーの成功はボタンの中で数秒 ✓ に変え、知らせの文は場所を取らずに読み上げにだけ渡し、時間がたつと戻す",
    async () => {
      const view = mountWebview(askClient());
      await screen.findByText("見直す");
      view.ask(["t5"]);
      await waitFor(() => expect(suggestions().length).toBeGreaterThan(0));
      const box = within(composer());
      const copyButton = box.getByRole("button", { name: "コピー" });
      expect(copyButton.textContent).toBe("コピー");
      fireEvent.click(copyButton);
      await waitFor(() => expect(copyButton.textContent).toBe("✓コピーした"));
      expect(copyButton.classList.contains("ask-done")).toBe(true);
      const status = box.getByRole("status");
      expect(status.textContent).toContain("コピーしました");
      expect(status.classList.contains("ask-result-quiet")).toBe(true);
      await waitFor(() => expect(copyButton.textContent).toBe("コピー"), {
        timeout: ASK_DONE_MS + 1000,
      });
      expect(copyButton.classList.contains("ask-done")).toBe(false);
    },
    ASK_DONE_MS + 5000,
  );
});

describe("開いているターミナルへ送る（UI-15）", () => {
  const TERMINALS = [
    { id: 4, label: "zsh" },
    { id: 7, label: "claude" },
  ];

  it("開いているターミナルがあれば送り先を選んで「送る」を押せ、依頼文がそのターミナルへ渡り、コピーはされない", async () => {
    const view = mountWebview(askClient(), { terminals: TERMINALS });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    const select = await box.findByRole("combobox", { name: "送り先のターミナル" });
    fireEvent.change(select, { target: { value: "7" } });
    fireEvent.click(box.getByRole("button", { name: "送る" }));
    await waitFor(() => expect(view.sent).toEqual([[7, "/dgdone t5"]]));
    await waitFor(() => expect(box.getByRole("status").textContent).toContain("claude"));
    expect(box.getByRole("status").textContent).toContain("Enter を押して");
    expect(view.copied).toEqual([]);
    // 成功は送るのボタンの中の ✓ で知らせ、文は読み上げにだけ渡す。文はボタンのツールチップでも読める（t1160）
    const sendButton = box.getByRole("button", { name: "送る" });
    expect(sendButton.textContent).toBe("✓送った");
    expect(sendButton.getAttribute("title")).toContain("Enter を押して");
    expect(box.getByRole("status").classList.contains("ask-result-quiet")).toBe(true);
    expect(box.getByRole("button", { name: "コピー" }).textContent).toBe("コピー");
  });

  it("開いているターミナルがなければ「送る」も送り先も出さず、コピーだけ", async () => {
    const view = mountWebview(askClient(), { terminals: [] });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    await waitFor(() => expect(box.getByRole("button", { name: "コピー" })).toBeTruthy());
    expect(box.queryByRole("button", { name: "送る" })).toBeNull();
    expect(box.queryByRole("combobox", { name: "送り先のターミナル" })).toBeNull();
  });

  it("ターミナルが開く・閉じる通知で送り先が増減し、全部閉じたら「送る」が消える", async () => {
    const view = mountWebview(askClient(), { terminals: [] });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    await waitFor(() => expect(box.getByRole("button", { name: "コピー" })).toBeTruthy());
    await view.terminalsChanged(TERMINALS);
    expect(await box.findByRole("button", { name: "送る" })).toBeTruthy();
    expect(box.getAllByRole("option").map((o) => o.textContent)).toEqual(["zsh", "claude"]);
    await view.terminalsChanged([]);
    await waitFor(() => expect(box.queryByRole("button", { name: "送る" })).toBeNull());
  });

  it("選んだターミナルが閉じたら、アクティブなターミナルに切り替えて知らせる", async () => {
    const view = mountWebview(askClient(), { terminals: TERMINALS });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    const select = await box.findByRole("combobox", { name: "送り先のターミナル" });
    fireEvent.change(select, { target: { value: "7" } });
    await view.terminalsChanged([{ id: 4, label: "zsh", active: true }]);
    await waitFor(() => expect(box.getByRole("status").textContent).toContain("zsh に切り替え"));
  });

  it("複数行の依頼文を送ったときは、貼り付けの確認が出うることを知らせに添える", async () => {
    const view = mountWebview(askClient(), { terminals: TERMINALS });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(composer());
    fireEvent.change(await box.findByRole("textbox", { name: "指示" }), {
      target: { value: "1 行目\n2 行目" },
    });
    fireEvent.click(box.getByRole("button", { name: "送る" }));
    await waitFor(() => expect(view.sent).toHaveLength(1));
    await waitFor(() =>
      expect(box.getByRole("status").textContent).toContain("貼り付けの確認が出たら"),
    );
  });
});

describe("依頼文の定型の文は表示言語で組む（UI-11）", () => {
  it("表示言語が英語なら ask に language: en を渡し、コピーとターミナルへの送りの両方に英語の依頼文が渡る", async () => {
    setLanguage("en");
    const client = askClient();
    const state = createUiState(memoryBackend());
    // 定型の文が出る文章の形で確かめる
    state.set(ASK_FORMAT_KEY, "text");
    const view = mountWebview(client, { state, terminals: [{ id: 7, label: "claude" }] });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const box = within(document.querySelector<HTMLElement>(".ask-composer")!);
    const note = await box.findByRole("textbox", { name: "Instructions" });
    fireEvent.change(note, { target: { value: "題を短く" } });
    fireEvent.keyDown(note, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.copied).toHaveLength(1));
    const lines = view.copied[0]!.split("\n");
    expect(lines[0]).toBe(
      "Reconcile the PR merges of t5, verify the remaining acceptance criteria, and clean up.",
    );
    // 指示は書いた言葉のまま
    expect(lines.at(-1)).toBe("題を短く");

    fireEvent.click(box.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(view.sent).toEqual([[7, view.copied[0]!]]));
    const languages = client.calls
      .filter((c) => c.name === "ask")
      .map((c) => (c.input as { language?: string }).language);
    expect(languages.length).toBeGreaterThan(0);
    expect(languages.every((l) => l === "en")).toBe(true);
  });

  it("表示言語が日本語なら ask に language: ja を渡し、今までどおり日本語の依頼文になる", async () => {
    const client = askClient();
    const state = createUiState(memoryBackend());
    state.set(ASK_FORMAT_KEY, "text");
    const view = mountWebview(client, { state });
    await screen.findByText("見直す");
    view.ask(["t5"]);
    const note = await within(composer()).findByRole("textbox", { name: "指示" });
    fireEvent.keyDown(note, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.copied).toHaveLength(1));
    expect(view.copied[0]!.split("\n")[0]).toBe(
      "t5 の PR のマージを照合し、残った受け入れ条件を確かめて片付けてください。",
    );
    expect(
      client.calls
        .filter((c) => c.name === "ask")
        .every((c) => (c.input as { language?: string }).language === "ja"),
    ).toBe(true);
  });
});
