// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./app.js";
import { HostProvider, type Host } from "./host.js";
import { SNAPSHOT_KEY, StoreProvider } from "./store.js";
import { boardFixture, fixture, mockClient, ticket } from "./test-helpers.js";
import type { WhoamiView } from "./types.js";
import { createUiState, memoryBackend, type UiState } from "./ui-state.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
});

function sidebarHost(state: UiState): Host {
  return { surface: "sidebar", open: () => {}, show: () => {}, copy: async () => {}, state };
}

/** 前回の cache に残っている、操作している人 */
const ME: WhoamiView = {
  id: "eiki",
  user: "eiki",
  user_source: "user.name",
  kind: "human",
  own_ids: ["eiki", "eiki/agent"],
};

/** 一覧の読み込みを止めておける client。release で読み込みを進める */
function slowClient() {
  const client = mockClient(boardFixture());
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const run = client.run.bind(client);
  client.run = (async (name: string, input?: unknown) => {
    if (name === "ticket.list") await gate;
    return run(name, input);
  }) as typeof client.run;
  return { client, release };
}

function mount(client: ReturnType<typeof mockClient>, state: UiState, cache?: UiState) {
  render(
    <StoreProvider client={client} cache={cache}>
      <HostProvider host={sidebarHost(state)}>
        <App />
      </HostProvider>
    </StoreProvider>,
  );
}

describe("前回の一覧の cache", () => {
  it("cache に前回の一覧があれば読み込みを待たずに描き、読み終えたら差し替えて cache を書き換える", async () => {
    const state = createUiState(memoryBackend());
    const before = boardFixture();
    state.set(SNAPSHOT_KEY, {
      tickets: [ticket({ id: "t9", title: "前回の題", iteration: "s0" })],
      epics: before.epics,
      iterations: before.iterations,
      plans: before.plans,
      workflow: before.workflow,
      me: ME,
      labels: before.labels,
    });
    const { client, release } = slowClient();
    mount(client, state, state);
    expect(screen.getByText("前回の題")).toBeTruthy();
    expect(screen.queryByText("読み込み中…")).toBeNull();
    release();
    await screen.findByText("ログイン");
    expect(screen.queryByText("前回の題")).toBeNull();
    const saved = state.get<{ tickets: { id: string }[] }>(SNAPSHOT_KEY)!;
    expect(saved.tickets.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("公開済みの版が残した前の鍵（store.snapshot.v5）は読まずに読み込み中を出し、読み直しで cache を書くときに消す", async () => {
    const before = boardFixture();
    const backend = memoryBackend({
      "store.snapshot.v5": {
        tickets: [ticket({ id: "t9", title: "前回の題", iteration: "s0" })],
        epics: before.epics,
        iterations: before.iterations,
        plans: before.plans,
        workflow: { labels: before.workflow.labels },
      },
      other: 1,
    });
    const state = createUiState(backend);
    const { client, release } = slowClient();
    mount(client, state, state);
    expect(screen.getByText("読み込み中…")).toBeTruthy();
    expect(screen.queryByText("前回の題")).toBeNull();
    release();
    await screen.findByText("ログイン");
    const saved = backend.getState() as Record<string, unknown>;
    expect("store.snapshot.v5" in saved).toBe(false);
    expect(saved[SNAPSHOT_KEY]).toBeTruthy();
    expect(saved["other"]).toBe(1);
  });

  it("cache に操作している人（me）があるので、バックログの「自分」のチップは whoami を読み終えるのを待たずに出す", async () => {
    window.location.hash = "#/backlog";
    const state = createUiState(memoryBackend());
    const before = fixture();
    state.set(SNAPSHOT_KEY, {
      tickets: before.tickets,
      epics: before.epics,
      iterations: before.iterations,
      plans: before.plans,
      workflow: before.workflow,
      me: ME,
      labels: before.labels,
    });
    const client = mockClient();
    client.handlers["whoami"] = () => new Promise(() => {});
    mount(client, state, state);
    const group = screen.getByRole("group", { name: "絞り込み" });
    expect(within(group).getByRole("button", { name: "自分" })).toBeTruthy();
  });

  it("cache を渡さなければ（dg serve）前回の一覧はなく、「読み込み中…」と節と行の骨組みを出し、読み終えたら消す", async () => {
    const { client, release } = slowClient();
    render(
      <StoreProvider client={client}>
        <App />
      </StoreProvider>,
    );
    expect(screen.getByText("読み込み中…")).toBeTruthy();
    expect(document.querySelectorAll(".skeleton-section")).toHaveLength(3);
    // 読み込み中は、読み終えた後の空状態（開いた Iteration がない）を出さない
    expect(screen.queryByText(/開いた Iteration（planned・active）はない/)).toBeNull();
    release();
    await screen.findByText("ログイン");
    expect(document.querySelector(".skeleton")).toBeNull();
    expect(screen.queryByText("読み込み中…")).toBeNull();
  });
});

describe("ラベルの語彙（label.list）が読めないとき", () => {
  const vocabulary = {
    state: "on" as const,
    axes: [
      { name: "kind", description: "種類", labels: [] },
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
  };
  function failingLabels(client: ReturnType<typeof mockClient>) {
    client.handlers["label.list"] = () => {
      throw new Error("labels.yaml を読めない");
    };
    return client;
  }

  it("最初の読み込みなら、一覧は描き、ラベルは名前から決めた色で出して語彙にない印を付けない", async () => {
    const state = createUiState(memoryBackend());
    mount(failingLabels(mockClient(boardFixture())), state);
    await screen.findByText("ログイン");
    expect(screen.getByRole("button", { name: "web" }).className).toMatch(
      /^row-label label-color-\d$/,
    );
    expect(document.querySelector(".label-unknown")).toBeNull();
  });

  it("cache に前回の語彙があれば、それで軸の色を出し続け、書き直す cache にも残す", async () => {
    const state = createUiState(memoryBackend());
    const before = boardFixture();
    state.set(SNAPSHOT_KEY, {
      tickets: [],
      epics: before.epics,
      iterations: before.iterations,
      plans: before.plans,
      workflow: before.workflow,
      me: ME,
      labels: vocabulary,
    });
    mount(failingLabels(mockClient(boardFixture())), state, state);
    // 読み直して cache を書き直す（前回の cache はチケットを持たない）まで待つ
    await waitFor(() =>
      expect(state.get<{ tickets: unknown[] }>(SNAPSHOT_KEY)?.tickets).toHaveLength(3),
    );
    await screen.findByText("ログイン");
    expect(screen.getByRole("button", { name: "web" }).className).toBe("row-label label-color-1");
    expect(state.get<{ labels?: unknown }>(SNAPSHOT_KEY)?.labels).toEqual(vocabulary);
  });
});
