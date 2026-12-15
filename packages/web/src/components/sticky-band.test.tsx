// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app.js";
import { HostProvider, type Host } from "../host.js";
import { StoreProvider } from "../store.js";
import { boardFixture, iteration, mockClient, type MockClient } from "../test-helpers.js";
import { createUiState, memoryBackend } from "../ui-state.js";
import { ASK_HINT_KEY } from "./ask-menu.js";
import { STICKY_SEARCH_PX } from "./sticky-band.js";

/** jsdom には IntersectionObserver がないので、見張った要素と呼び返しを覚える代わりを置く */
class FakeObserver {
  static all: FakeObserver[] = [];
  readonly targets: Element[] = [];
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    FakeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.push(el);
  }
  disconnect() {
    FakeObserver.all = FakeObserver.all.filter((o) => o !== this);
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
}

/** jsdom には ResizeObserver もないので、見張った要素と呼び返しを覚える代わりを置く */
class FakeResizeObserver {
  static all: FakeResizeObserver[] = [];
  readonly targets: Element[] = [];
  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.push(el);
  }
  disconnect() {
    FakeResizeObserver.all = FakeResizeObserver.all.filter((o) => o !== this);
  }
  unobserve() {}
}

/** 目印の行が見えているか、上へ抜けたか（下に外れたか）を呼び返しで伝える。rootBounds の上の端は top の所 */
function scrollTo(state: "visible" | "above" | "below", top: number) {
  const observer = FakeObserver.all.at(-1)!;
  const bottom = state === "visible" ? top + 10 : state === "above" ? top - 1 : 900;
  act(() =>
    observer.callback(
      [
        {
          isIntersecting: state === "visible",
          boundingClientRect: { top: bottom - 6, bottom } as DOMRectReadOnly,
          rootBounds: { top, bottom: 800 } as DOMRectReadOnly,
        } as IntersectionObserverEntry,
      ],
      observer as unknown as IntersectionObserver,
    ),
  );
}

beforeEach(() => {
  FakeObserver.all = [];
  FakeResizeObserver.all = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

function hostOf(surface: Host["surface"]): Host {
  return {
    surface,
    open: () => {},
    show: () => {},
    copy: async () => {},
    state: createUiState(memoryBackend({ [ASK_HINT_KEY]: true })),
  };
}

function mount(client: MockClient) {
  render(
    <StoreProvider client={client}>
      <HostProvider host={hostOf("sidebar")}>
        <App />
      </HostProvider>
    </StoreProvider>,
  );
}

const pin = () => document.querySelector<HTMLElement>(".board-pin")!;
const page = () => document.querySelector<HTMLElement>(".page")!;

describe("左パネルのカンバンで上の端に貼り付ける見出し（UI-2）", () => {
  it("見出しの直前の目印を一覧（.page）の上の端で見張り、上へ抜けたら貼り付いた形（目標を 1 行に縮める is-pinned）にし、見えたら戻す。下に外れている間は貼り付いた形にしない", async () => {
    mount(mockClient(boardFixture()));
    await screen.findByText("ログイン");
    const observer = FakeObserver.all.at(-1)!;
    const mark = observer.targets[0] as HTMLElement;
    expect(mark.classList.contains("board-pin-mark")).toBe(true);
    // 目印は見出しの外の直前（見出しの中の要素は貼り付いて上へ抜けないため）
    expect(mark.nextElementSibling).toBe(pin());
    expect(observer.options.root).toBe(page());
    expect(observer.options.rootMargin).toBe("-0px 0px 0px 0px");
    expect(pin().classList.contains("is-pinned")).toBe(false);

    scrollTo("above", 0);
    expect(pin().classList.contains("is-pinned")).toBe(true);
    scrollTo("visible", 0);
    expect(pin().classList.contains("is-pinned")).toBe(false);
    scrollTo("below", 0);
    expect(pin().classList.contains("is-pinned")).toBe(false);
  });

  it("貼り付く見出しは Iteration の札・漏斗・表示・Epic の札・名前・目標・進みの帯・件数と、その下の絞り込みの欄と札をまるごと含み、▾ の帯は出さない", async () => {
    window.location.hash = "#/board?epic=e1&assignee=eiki%2Fagent";
    const client = mockClient(
      boardFixture({
        iterations: [iteration({ id: "s0", name: "既定", status: "active", goal: "最初の目標" })],
      }),
    );
    client.data.tickets[1] = { ...client.data.tickets[1]!, assignee: "eiki/agent" };
    mount(client);
    await screen.findByText("API");
    scrollTo("above", 0);
    const head = within(pin());
    expect(head.getByRole("group", { name: "Iteration" })).toBeTruthy();
    expect(head.getByRole("button", { name: /^絞り込み/ })).toBeTruthy();
    expect(head.getByRole("button", { name: "表示" })).toBeTruthy();
    expect(pin().querySelector(".epic-chips")).toBeTruthy();
    expect(head.getByText("最初の目標")).toBeTruthy();
    expect(pin().querySelector(".status-band")).toBeTruthy();
    expect(pin().querySelector(".status-counts")).toBeTruthy();
    expect(head.getByRole("button", { name: "Epic e1 の絞り込みを外す" })).toBeTruthy();
    expect(pin().querySelector(".filter-chips")!.textContent).toBe("担当 eiki/agent×");
    fireEvent.click(head.getByRole("button", { name: /^絞り込み/ }));
    expect(pin().contains(document.getElementById("board-filters"))).toBe(true);
    expect(document.querySelector(".sticky-band, .sticky-band-bar")).toBeNull();
  });

  it("貼り付いた見出しで Iteration を切り替えると一番上へ戻し、Epic・担当・ラベルの切り替えと Epic の見出しの × では一覧の位置を保つ", async () => {
    const client = mockClient(boardFixture());
    client.data.iterations.push(iteration({ id: "s1", name: "次", status: "planned" }));
    client.data.tickets[1] = { ...client.data.tickets[1]!, assignee: "eiki/agent" };
    mount(client);
    await screen.findByText("ログイン");
    page().scrollTop = 400;
    scrollTo("above", 0);
    const head = within(pin());

    fireEvent.click(head.getByRole("button", { name: /e1/ }));
    expect(window.location.hash).toContain("epic=e1");
    expect(page().scrollTop).toBe(400);
    fireEvent.click(await within(pin()).findByRole("button", { name: "Epic e1 の絞り込みを外す" }));
    await vi.waitFor(() => expect(window.location.hash).not.toContain("epic="));
    expect(page().scrollTop).toBe(400);

    fireEvent.click(head.getByRole("button", { name: /^絞り込み/ }));
    fireEvent.change(head.getByLabelText("担当"), { target: { value: "eiki/agent" } });
    expect(window.location.hash).toContain("assignee=eiki");
    expect(page().scrollTop).toBe(400);
    fireEvent.change(within(pin()).getByLabelText("ラベル"), { target: { value: "web" } });
    expect(window.location.hash).toContain("label=web");
    expect(page().scrollTop).toBe(400);

    fireEvent.click(within(pin()).getByRole("button", { name: /^s1/ }));
    expect(window.location.hash).toContain("iteration=s1");
    expect(page().scrollTop).toBe(0);
  });

  it("貼り付いている間も、見出しは選んでいる Iteration を頼む場所のままで、吹き出しと Shift+F10 で頼む一覧を開く。右クリックは Iteration の詳細・ID のコピー", async () => {
    mount(mockClient(boardFixture()));
    await screen.findByText("ログイン");
    scrollTo("above", 0);
    const title = pin().querySelector<HTMLElement>(".head-title")!;
    expect(JSON.parse(title.getAttribute("data-vscode-context")!)).toMatchObject({ id: "s0" });
    expect(
      within(title).getByRole("button", { name: "エージェントに頼む（Iteration の見出し s0）" }),
    );
    fireEvent.keyDown(title, { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menu")).toBeTruthy();
  });

  it("見出しの高さを測って一覧（.page）の --dg-board-head-h に書き、高さが変わるたびに書き直す。カンバンを離れたら消す", async () => {
    mount(mockClient(boardFixture()));
    await screen.findByText("ログイン");
    const resize = FakeResizeObserver.all.find((o) => o.targets.includes(pin()))!;
    expect(resize).toBeTruthy();
    let height = 120;
    vi.spyOn(pin(), "getBoundingClientRect").mockImplementation(() => ({ height }) as DOMRect);
    act(() => resize.callback([], resize as unknown as ResizeObserver));
    expect(page().style.getPropertyValue("--dg-board-head-h")).toBe("120px");
    height = 96;
    act(() => resize.callback([], resize as unknown as ResizeObserver));
    expect(page().style.getPropertyValue("--dg-board-head-h")).toBe("96px");

    act(() => {
      window.location.hash = "#/backlog";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByRole("searchbox", { name: "検索" });
    expect(page().style.getPropertyValue("--dg-board-head-h")).toBe("");
  });

  it("状態の節の見出しは、貼り付いても頼む場所のままで、押せば節を開閉する", async () => {
    mount(mockClient(boardFixture()));
    await screen.findByText("ログイン");
    scrollTo("above", 0);
    const todo = document.querySelector<HTMLDetailsElement>('details[data-status="todo"]')!;
    const summary = todo.querySelector("summary")!;
    expect(summary.hasAttribute("data-ask-spot")).toBe(true);
    expect(todo.open).toBe(true);
    todo.open = false;
    fireEvent(todo, new Event("toggle"));
    expect(todo.open).toBe(false);
  });
});

describe("左パネルのバックログで検索の行の下に重ねる効いている条件の札の行（UI-3）", () => {
  const filters = () => document.querySelector<HTMLElement>(".sticky-band .backlog-band-filters");
  const mountBacklog = async () => {
    window.location.hash = "#/backlog";
    mount(mockClient(boardFixture()));
    await screen.findByText("API");
  };

  it("よく使う絞り込みの行を一覧（.page）の中で検索の行の高さを除いて見張り、絞っていない間は抜けても札の行を出さない", async () => {
    await mountBacklog();
    const observer = FakeObserver.all.at(-1)!;
    expect(observer.targets[0]!.classList.contains("quick-filters")).toBe(true);
    expect(observer.options.root).toBe(document.querySelector(".page"));
    expect(observer.options.rootMargin).toBe(`-${STICKY_SEARCH_PX}px 0px 0px 0px`);
    // 札の行の箱は検索の行のすぐ後ろに置き、中身だけを出し入れする（一覧は動かない）
    expect(document.querySelector(".backlog-search + .sticky-band")).toBeTruthy();
    scrollTo("above", STICKY_SEARCH_PX);
    expect(filters()).toBeNull();
  });

  it("絞っている間に抜けたら、Epic を含む効いている条件の札と「n / m 件」を出し、× で外す。効かなくなれば消え、見えている間は出さない", async () => {
    await mountBacklog();
    fireEvent.click(screen.getByRole("button", { name: "e1 最初の版" }));
    fireEvent.click(screen.getByRole("button", { name: "high" }));
    scrollTo("above", STICKY_SEARCH_PX);
    expect(filters()!.textContent).toBe("優先度 high×Epic e1×1 / 2 件");
    fireEvent.click(within(filters()!).getByRole("button", { name: "Epic e1 の絞り込みを外す" }));
    expect(filters()!.textContent).toBe("優先度 high×1 / 2 件");
    fireEvent.click(
      within(filters()!).getByRole("button", { name: "優先度 high の絞り込みを外す" }),
    );
    expect(filters()).toBeNull();

    // 検索だけでも件数の行を出し、よく使う絞り込みの行が見えたら消す
    fireEvent.change(screen.getByRole("searchbox", { name: "検索" }), { target: { value: "API" } });
    scrollTo("above", STICKY_SEARCH_PX);
    expect(filters()!.textContent).toBe("1 / 2 件");
    scrollTo("visible", STICKY_SEARCH_PX);
    expect(filters()).toBeNull();
  });

  it("絞っていなくても並びが既定と違う間に抜けたら、並びの札の行を出し、× で既定に戻すと消える。帯に「表示」のメニューは入れない", async () => {
    await mountBacklog();
    fireEvent.click(screen.getByRole("button", { name: "表示" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Status" }));
    scrollTo("above", STICKY_SEARCH_PX);
    expect(filters()!.textContent).toBe("並び Status ↓×");
    expect(document.querySelector(".sticky-band .view-menu")).toBeNull();
    fireEvent.click(within(filters()!).getByRole("button", { name: "並び Status ↓ を既定に戻す" }));
    expect(filters()).toBeNull();
  });

  it("検索欄に打ち込むと一覧を一番上へ戻す", async () => {
    await mountBacklog();
    const page = document.querySelector<HTMLElement>(".page")!;
    page.scrollTop = 400;
    fireEvent.change(screen.getByRole("searchbox", { name: "検索" }), { target: { value: "画" } });
    expect(page.scrollTop).toBe(0);
  });

  it("貼り付いた漏斗で絞り込みの欄を開くと、欄が見えるよう一覧を一番上へ戻す。閉じるときは戻さない", async () => {
    await mountBacklog();
    const page = document.querySelector<HTMLElement>(".page")!;
    const funnel = screen.getByRole("button", { name: "絞り込み" });
    page.scrollTop = 400;
    fireEvent.click(funnel);
    expect(document.getElementById("backlog-filters")).toBeTruthy();
    expect(page.scrollTop).toBe(0);
    page.scrollTop = 400;
    fireEvent.click(funnel);
    expect(document.getElementById("backlog-filters")).toBeNull();
    expect(page.scrollTop).toBe(400);
  });

  it("区画の見出しは、貼り付いても頼む場所のままで、吹き出しと Shift+F10 で頼む一覧を開く", async () => {
    await mountBacklog();
    const summary = document.querySelector<HTMLElement>(".backlog-section > summary")!;
    expect(summary.hasAttribute("data-ask-spot")).toBe(true);
    expect(within(summary).getByRole("button", { name: "エージェントに頼む（区画の見出し s0）" }));
    fireEvent.keyDown(summary, { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menu")).toBeTruthy();
  });
});
