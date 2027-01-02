// テスト用の CommandClient。コマンド名ごとの応答を持ち、呼ばれた記録を残す

import {
  askCandidates,
  askConfigItem,
  askMenuKey,
  branchingStartsOf,
  buildAsk,
  decisionEffects,
  DEFAULT_WORKFLOW,
  defaultConfig,
  LABEL_AXIS_CANDIDATES,
  MODE_VALUE_CHOICES,
  MODE_VALUE_INPUTS,
  parseAskMenuKey,
  planReadiness,
  progressOf,
  setAcceptance,
  workflowSections,
  workflowShowDiagram,
  type AskMenu,
  type AskSubject,
} from "@deguboard/core";
import type {
  CommandClient,
  CommandResult,
  SetupView,
  SetupViewItem,
  StatusView,
} from "@deguboard/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect } from "vitest";
import { ClientError } from "./client/http.js";
import type {
  BranchingView,
  ConfigShowView,
  EpicRow,
  Iteration,
  IterationDetail,
  LabelListView,
  PlanRow,
  RunSummary,
  Ticket,
  TicketRow,
  WorkflowView,
} from "./types.js";

/**
 * config.branching の結果の keys（core の BRANCHING_CONFIG_KEYS。web は core の実行時の定数を取り込まないので写し、
 * 中身は core の commands/branching.test.ts が確かめる）
 */
export const BRANCHING_KEYS = ["git.base_branch", "git.branching.mode", "git.branching.unit"];

/**
 * config.branching の結果の starts（モードごとの入れ始めの中の値）・inputs（中の値の名前から入力の名前）・choices（中の値の選択肢）を、
 * core の関数と定数で作ったもの
 */
export function branchingStarts(
  mode: BranchingView["mode"],
): Pick<BranchingView, "starts" | "inputs" | "choices"> {
  const branching = mode.mode === "feature" ? { mode: mode.mode, unit: mode.unit } : undefined;
  const starts = branchingStartsOf({ git: { base_branch: mode.base, branching } });
  return { starts, inputs: MODE_VALUE_INPUTS, choices: MODE_VALUE_CHOICES };
}

/**
 * config.show（fields つき）の結果のうち、値と項目の定義のほかに core がいつも返すもの：既定、ラベルの軸の状態と候補、リモート。
 * ラベルの軸を書いていないチームで、git.remote（origin）だけがあり、git.data_remote が空のクローンの形
 */
export function configShowRest(): Pick<
  ConfigShowView,
  "defaults" | "label_axes_state" | "label_axis_candidates" | "remotes" | "data_remotes"
> {
  const origin = { name: "origin", url: "https://github.com/owner/repo.git" };
  const hint = { kind: "url", ...origin, from_code: true } as const;
  return {
    defaults: defaultConfig(),
    label_axes_state: "undecided",
    label_axis_candidates: LABEL_AXIS_CANDIDATES,
    remotes: [origin],
    data_remotes: { team: hint, config: hint },
  };
}

export interface Fixture {
  tickets: TicketRow[];
  epics: EpicRow[];
  iterations: Iteration[];
  plans: PlanRow[];
  workflow: WorkflowView;
  status: StatusView;
  /** label.list の応答（ラベルの軸と語彙）。既定は軸を決めていない語彙なしのボード */
  labels: LabelListView;
}

/**
 * ticket.list の 1 行。deps_done を省けば、依存先がないときだけ真にする。依存先を持つ行で依存先が終わった場合を試すときは deps_done を明示する。
 * run_agent を省けば Run のないチケット（null）
 */
export function ticket(partial: Partial<TicketRow> & { id: string }): TicketRow {
  return {
    deps_done: (partial.depends_on ?? []).length === 0,
    run_agent: null,
    title: `題 ${partial.id}`,
    status: "todo",
    priority: "medium",
    labels: [],
    depends_on: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

/**
 * run.recent の Run の要約の 1 件。省けば閉じた implement の Run で、結果はなし（未完了）。
 * running を真にすると実行中の Run として waiting_since・settling_since を null で置く（core と同じく閉じた Run には置かない）。
 * 時間は core と同じく、duration_seconds を開始と終了から、active_seconds を待ち（waited_seconds。省けば不明の null）から求める
 */
export function runSummary(partial: Partial<RunSummary> = {}): RunSummary {
  const running = partial.running ?? false;
  const started_at = partial.started_at ?? "2026-11-14T01:00:00Z";
  const finished_at =
    partial.finished_at !== undefined
      ? partial.finished_at
      : running
        ? null
        : "2026-11-14T01:10:00Z";
  const waited_seconds = partial.waited_seconds ?? null;
  const duration_seconds =
    finished_at === null ? null : (Date.parse(finished_at) - Date.parse(started_at)) / 1000;
  return {
    id: "r20261114-010000-aaaa",
    step: "implement",
    result: null,
    started_at,
    finished_at,
    review: null,
    retries: 0,
    error: null,
    waited_seconds,
    duration_seconds,
    active_seconds:
      duration_seconds === null || waited_seconds === null
        ? null
        : Math.max(0, duration_seconds - waited_seconds),
    running,
    ...(running ? { waiting_since: null, settling_since: null } : {}),
    ...partial,
  };
}

export function iteration(partial: Partial<Iteration> & { id: string; name: string }): Iteration {
  return { goal: "", status: "planned", ...partial };
}

/** iteration.show の応答。進捗は core と同じく中のチケットから求める */
export function iterationDetail(it: Iteration, items: Ticket[] = []): IterationDetail {
  return { ...it, progress: progressOf(items), items, next: null, plans: [] };
}

/** boardFixture が置く active の Iteration */
const BOARD_ITERATION = iteration({ id: "s0", name: "既定", status: "active" });

/** plan.list の 1 行。progress・waiting・ready・next は空のまま（fixture の plan.list は withPlanFacts でチケットから求めて載せる） */
export function plan(partial: Partial<PlanRow> & { id: string; tickets: string[] }): PlanRow {
  return {
    after: {},
    pending_approval: false,
    details: {},
    status: partial.pending_approval ? "pending" : "approved",
    progress: {
      total: 0,
      done: 0,
      by_status: { todo: 0, in_progress: 0, review: 0, done: 0, abandoned: 0 },
    },
    waiting: {},
    ready: [],
    next: null,
    ...partial,
  };
}

/** fixture の plan.list だけが使う。core の plan.list と同じく、進捗と着手できるか（PL-6）をチケットから求めて Plan の行に載せる */
function withPlanFacts(row: PlanRow, tickets: readonly Ticket[]): PlanRow {
  const byId = new Map<string, Ticket>(tickets.map((t) => [t.id, t]));
  const found = row.tickets.flatMap((id) => byId.get(id) ?? []);
  return { ...row, progress: progressOf(found), ...planReadiness(row, (id) => byId.get(id)) };
}

/**
 * カンバンのテスト用の fixture。カンバンは開いた Iteration のチケットだけを出すので、active の Iteration（BOARD_ITERATION）を置き、
 * Iteration を持たないチケット（既定の t1〜t3 を含む）をそこに入れる。後から足すチケットは iteration を明示する
 */
export function boardFixture(partial: Partial<Fixture> = {}): Fixture {
  const result = fixture({ iterations: [BOARD_ITERATION], ...partial });
  return {
    ...result,
    tickets: result.tickets.map((t) => (t.iteration ? t : { ...t, iteration: BOARD_ITERATION.id })),
  };
}

export function fixture(partial: Partial<Fixture> = {}): Fixture {
  return {
    tickets: [
      ticket({ id: "t1", title: "ログイン", status: "done" }),
      ticket({ id: "t2", title: "API", status: "in_progress", priority: "high", epic: "e1" }),
      ticket({ id: "t3", title: "画面", labels: ["web"], created_by: "eiki/agent" }),
    ],
    epics: [
      {
        id: "e1",
        title: "最初の版",
        status: "open",
        labels: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        progress: {
          total: 1,
          done: 0,
          by_status: { todo: 0, in_progress: 1, review: 0, done: 0, abandoned: 0 },
        },
      },
    ],
    iterations: [],
    plans: [],
    workflow: {
      labels: {
        todo: "Todo",
        in_progress: "In Progress",
        review: "Code Review",
        done: "Done",
        abandoned: "Abandoned",
      },
      // 既定を labels と違う文にして、どの表示名も書き換えたものとして訳さずに出させる（訳を確かめるテストが core の既定に替える）
      default_labels: { todo: "", in_progress: "", review: "", done: "", abandoned: "" },
      moves: [],
      steps: [],
      exists: true,
      sections: workflowSections(DEFAULT_WORKFLOW),
      diagram: workflowShowDiagram(DEFAULT_WORKFLOW),
      effects: decisionEffects(),
      verifications: [],
    },
    status: {
      ahead: 0,
      behind: 0,
      dirty: false,
      remote: "origin",
      issues: 0,
      auto_pulls: 0,
      auto_pull_blocked: false,
      data_dir: "/x",
      web_url: null,
    },
    labels: { state: "undecided", axes: [] },
    ...partial,
  };
}

export interface MockClient extends CommandClient {
  calls: { name: string; input: unknown }[];
  /** コマンド名ごとの応答を差し替える */
  handlers: Record<string, (input: unknown) => unknown>;
  data: Fixture;
  /** 導入のチェックリストを確かめる口。既定はない（テストが足す） */
  setup?: (() => Promise<SetupView>) | undefined;
}

/** 導入のチェックリストの 1 項目。省けば満たしている必須の項目で、message は画面に出ないので空 */
function setupItem(partial: Partial<SetupViewItem> & { id: SetupViewItem["id"] }): SetupViewItem {
  return { label: partial.id, level: "required", status: "ok", message: "", fix: [], ...partial };
}

const SETUP_REQUIRED: SetupViewItem["id"][] = ["folder", "os", "git", "repository", "board"];
const SETUP_RECOMMENDED: SetupViewItem["id"][] = ["skills_hooks", "dg_command", "gitignore"];

/**
 * VS Code 拡張が返す形の導入のチェックリスト（必須 5 項目・推奨 3 項目）。省けばすべて満たす。changes で項目を書き換える。
 * 入口と同じく、必須の項目を満たさなければ、その後の項目を pending にし、ready を偽にする
 */
export function setupView(
  changes: Partial<Record<SetupViewItem["id"], Partial<SetupViewItem>>> = {},
): SetupView {
  let blocked = false;
  const items = [...SETUP_REQUIRED, ...SETUP_RECOMMENDED].map((id) => {
    const level: SetupViewItem["level"] = SETUP_REQUIRED.includes(id) ? "required" : "recommended";
    const head = { id, level, ...(id === "gitignore" ? { label: ".claude/.gitignore" } : {}) };
    const item = blocked
      ? setupItem({ ...head, status: "pending" })
      : setupItem({ ...head, ...changes[id] });
    if (level === "required" && item.status !== "ok") blocked = true;
    return item;
  });
  return { ready: !blocked, items, cwd: "/work/repo" };
}

/** mockClient の ticket.show・ticket.update が返す本文 */
const TICKET_BODY = "## 概要\n\n本文\n\n## 受け入れ条件\n\n- [ ] a\n";

function askSubjectOf(data: Fixture, id: string): AskSubject {
  const it = data.iterations.find((i) => i.id === id);
  if (it) return { kind: "iteration", id, title: it.name, status: it.status, complete: false };
  const ep = data.epics.find((e) => e.id === id);
  if (ep) return { kind: "epic", id, title: ep.title, status: ep.status };
  const p = data.plans.find((x) => x.id === id);
  if (p)
    return {
      kind: "plan",
      id,
      status: p.closed_at ? "closed" : p.pending_approval ? "pending_approval" : "approved",
      tickets: p.tickets,
      complete: false,
    };
  const t = data.tickets.find((x) => x.id === id);
  if (!t) throw new Error(`テストの fixture にない対象: ${id}`);
  return {
    kind: "ticket",
    id,
    title: t.title,
    status: t.status,
    iteration: t.iteration ?? null,
    iteration_status: data.iterations.find((i) => i.id === t.iteration)?.status ?? null,
    epic: t.epic ?? null,
    deps_done: t.deps_done,
    running: false,
  };
}

/** ask・ask-menu の設定の項目（key）で受ける振り返りの観点の ID。core の既定の観点 */
const DEFAULT_PERSPECTIVES = Object.keys(defaultConfig().retro.perspectives);

export function mockClient(data = fixture()): MockClient {
  const calls: MockClient["calls"] = [];
  /** ticket.check で書き換えた本文。ticket.show はこれを返し、なければ TICKET_BODY */
  const bodies: Record<string, string> = {};
  /** ask の key に受ける Workflow の節と行（core の askWorkflowKeys と同じく、今の workflow.show の sections の key） */
  const workflowKeys = () =>
    data.workflow.sections.flatMap((s) => [s.key, ...s.rows.map((r) => r.key)]);
  const handlers: MockClient["handlers"] = {
    "config.show": (input) => {
      const config = {
        priority: {
          high: "利用者に見える不具合・ほかのチケットを止めている",
          medium: "機能の追加と改善・テストの抜け",
          low: "使われていないコードと依存・急がない調査",
        },
      };
      // fields を付けると core と同じ形で返す（config は一部の項目だけで、振り返りの観点は持たない）
      return (input as { fields?: boolean } | undefined)?.fields
        ? { config, team: config, local: {}, ...configShowRest(), fields: [] }
        : config;
    },
    // core の config.branching と同じ形：既定の config（base が main だけ）から読み取った github-flow と、そのグラフ
    "config.branching": () => ({
      mode: { mode: "github-flow", base: "main" },
      graph: {
        lanes: [
          {
            name: "main",
            kind: "branch",
            base: null,
            default: true,
            epics: [],
            iterations: [],
            example: null,
          },
          {
            name: "<id>-<value>",
            kind: "work",
            base: "main",
            default: false,
            epics: [],
            iterations: [],
            example: null,
          },
        ],
        forks: [{ from: "main", to: "<id>-<value>", kind: "work", created: null }],
        merges: [{ from: "<id>-<value>", to: "main", kind: "work", method: "squash" }],
      },
      keys: BRANCHING_KEYS,
      ...branchingStarts({ mode: "github-flow", base: "main" }),
    }),
    whoami: () => ({
      id: "eiki",
      user: "eiki",
      user_source: "user.name",
      kind: "human",
      own_ids: ["eiki", "eiki/agent"],
    }),
    "ticket.list": () => data.tickets,
    // core の epic.list と同じく、進みは Epic のチケットから求める（fixture の progress は使わない）
    "epic.list": () =>
      data.epics.map((e) => ({
        ...e,
        progress: progressOf(data.tickets.filter((t) => t.epic === e.id)),
      })),
    "iteration.list": () => data.iterations,
    "plan.list": () => data.plans.map((p) => withPlanFacts(p, data.tickets)),
    // core の plan.show と同じく、Plan の順のチケット（消えたものは飛ばす）に待ちの相手と着手できるかを足して返す。Plan 全体の待ちは持たない
    "plan.show": (input) => {
      const id = (input as { plan: string }).plan;
      const found = data.plans.find((x) => x.id === id);
      if (!found) throw new Error(`${id} が見つからない`);
      const { waiting, ...rest } = withPlanFacts(found, data.tickets);
      const items = rest.tickets.flatMap((tid) => {
        const t = data.tickets.find((x) => x.id === tid);
        return t ? [{ ...t, waiting: waiting[tid] ?? [], ready: rest.ready.includes(tid) }] : [];
      });
      return { ...rest, items };
    },
    "workflow.show": () => data.workflow,
    "label.list": () => data.labels,
    history: () => ({ events: [], shallow: false, incomplete: [] }),
    "run.list": () => [],
    "run.recent": () => [],
    // core の ask と同じく、対象を fixture から引いて buildAsk で依頼文を作る（チケットと Iteration だけ。実行中の Run はない）
    // 設定の項目（key）も core と同じく確かめる（観点は既定の観点の ID、Workflow の節と行は fixture の workflow の sections）
    ask: (input) => {
      const {
        targets = [],
        key,
        ...rest
      } = input as { targets?: string[]; key?: string } & Record<string, unknown>;
      return buildAsk({
        subjects: targets.map((id) => askSubjectOf(data, id)),
        item: key ? askConfigItem(key, DEFAULT_PERSPECTIVES, workflowKeys()) : undefined,
        ...rest,
      });
    },
    // core の ask-menu と同じく、組（core の askMenuKey の形にそろえた鍵）ごとに候補を返す。fixture にない対象は error。
    // 返す key は core と同じくそろえた形なので、画面が別の形の鍵で引くと候補が見つからない
    "ask-menu": (input) =>
      ((input as { sets?: string[] }).sets ?? []).map((set): AskMenu => {
        const { refs, within, place, item } = parseAskMenuKey(set);
        const key = askMenuKey(refs, within, place, item);
        try {
          const candidates = askCandidates(
            refs.map((id) => askSubjectOf(data, id)),
            within,
            (input as { language?: "ja" | "en" }).language,
            place as Parameters<typeof askCandidates>[3],
            item ? askConfigItem(item, DEFAULT_PERSPECTIVES, workflowKeys()) : undefined,
          );
          return { key, candidates, error: null };
        } catch (e) {
          return { key, candidates: [], error: e instanceof Error ? e.message : String(e) };
        }
      }),
    "ticket.show": (input) => {
      const t = data.tickets.find((x) => x.id === (input as { ticket: string }).ticket)!;
      return {
        ...t,
        body: bodies[t.id] ?? TICKET_BODY,
        dependents: [],
        deps_done: true,
        pending_deps: [],
      };
    },
    // core の ticket.update と同じく、属性を直して（null は外す）チケットの属性と本文を返す。
    // 本物と違い data.tickets の中のオブジェクトをその場で書き換え、ticket.list は同じ配列を返すので、
    // 保存の後に読み直しても store.tickets は変わらず、一覧の読み直しによる ticket.show も走らない。
    // それを確かめるテストでは ticket.list を毎回別の配列で返すよう差し替える
    // core の ticket.update と同じく、expected_body が今の本文と違えば REJECTED で何も書かない（本文は bodies に残す）
    "ticket.update": (input) => {
      const {
        ticket: id,
        expected_body: base,
        ...patch
      } = input as { ticket: string; expected_body?: string } & Record<string, unknown>;
      const body = bodies[id] ?? TICKET_BODY;
      if (base !== undefined && base !== body)
        throw new ClientError({
          code: "REJECTED",
          message: `${id} の本文は読んだ後に変わっている`,
        });
      const t = data.tickets.find((x) => x.id === id)! as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        // body と acceptance は本文（の節）を置き換える入力で、属性ではない
        if (key === "body" || key === "acceptance") continue;
        if (value === null) delete t[key];
        else t[key] = value;
      }
      if (typeof patch["body"] === "string") bodies[id] = patch["body"];
      return { ...t, body: bodies[id] ?? TICKET_BODY };
    },
    // core の ticket.check と同じく、expected_body が今の本文と違えば REJECTED、同じなら番号の項目の印だけを書き換える
    "ticket.check": (input) => {
      const {
        ticket: id,
        items = [],
        undo,
        expected_body: base,
      } = input as {
        ticket: string;
        items?: number[];
        undo?: boolean;
        expected_body?: string;
      };
      const t = data.tickets.find((x) => x.id === id)!;
      const body = bodies[id] ?? TICKET_BODY;
      if (base !== undefined && base !== body)
        throw new ClientError({
          code: "REJECTED",
          message: `${id} の本文は読んだ後に変わっている`,
        });
      bodies[id] = setAcceptance(body, items, !undo);
      return { ...t, body: bodies[id] };
    },
    "ticket.move": (input) => {
      const { ticket: id, status } = input as { ticket: string; status: Ticket["status"] };
      const t = data.tickets.find((x) => x.id === id)!;
      t.status = status;
      return t;
    },
  };
  return {
    calls,
    handlers,
    data,
    async run<O>(name: string, input: unknown = {}): Promise<CommandResult<O>> {
      calls.push({ name, input });
      const h = handlers[name];
      if (!h) throw new Error(`テストの応答がない: ${name}`);
      return { data: (await h(input)) as O, warnings: [] };
    },
    async status() {
      return data.status;
    },
  };
}

/**
 * 要素の文字に、文字を持たない印（role="img"。おすすめの青い点など）を読み上げの名前（aria-label）で入れたもの。
 * 印がどこにあるかを文字の並びで確かめる（「おすすめ点検する」は点が頭、「進めるおすすめ」は点が後ろ）
 */
export function markedText(el: Element | null | undefined): string | undefined {
  if (!el) return undefined;
  const copy = el.cloneNode(true) as Element;
  for (const mark of copy.querySelectorAll("[role=img][aria-label]"))
    mark.replaceWith(mark.getAttribute("aria-label")!);
  return copy.textContent ?? "";
}

/**
 * 開いている一覧（画面に 1 つだけの role="menu"）を Esc で閉じる。先頭の項目にフォーカスが移るのを待ってから、その項目で押す。
 * フォーカスは一覧を描いた後の effect（ask-menu.tsx の PopupMenu など）が置くので、項目が出た時点（候補を待った直後）には
 * まだ body に残っていることがある（負荷が高いと、描画と effect が別のタスクに分かれる）。そのときの document.activeElement に
 * Esc を送ると一覧の onKeyDown に届かず開いたまま残り、後の操作がずれる
 */
export async function escapeMenu(): Promise<void> {
  const first = within(screen.getByRole("menu")).getAllByRole("menuitem")[0]!;
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.keyDown(first, { key: "Escape" });
}
