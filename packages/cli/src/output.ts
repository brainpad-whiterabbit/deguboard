// 人向けの出力と --json。どちらも core の CommandResult をそのまま写す。CLI だけの操作（AG-4）は runCliOnly を通す

import {
  formatIssue,
  type AskView,
  type CommandResult,
  type Issue,
  type WorkflowDiagram,
  type WorkflowSection,
  type WriteOutcome,
} from "@deguboard/core";
import { toErrorView, type ErrorView } from "./errors.js";
import { printHookView, printWarnings } from "./hook-print.js";

export interface Streams {
  out(text: string): void;
  err(text: string): void;
}

type Row = Record<string, unknown>;

export function printJsonResult(streams: Streams, result: CommandResult<unknown>): void {
  streams.out(
    JSON.stringify(
      { ok: true, data: result.data, warnings: result.warnings, write: result.write ?? null },
      null,
      2,
    ),
  );
}

export function printJsonError(streams: Streams, error: ErrorView): void {
  const { exitCode: _exitCode, ...rest } = error;
  streams.out(JSON.stringify({ ok: false, error: rest }, null, 2));
}

export function printError(streams: Streams, error: ErrorView): void {
  streams.err(`Error: ${error.message}`);
  if (error.detail) streams.err(indent(error.detail));
}

/** 失敗を --json か人向けの文で書き、終了コードを決める */
export function printFailure(streams: Streams, json: boolean | undefined, error: ErrorView): void {
  if (json) printJsonError(streams, error);
  else printError(streams, error);
  process.exitCode = error.exitCode;
}

/** CLI だけの操作（AG-4）の結果 */
export interface CliOnlyResult {
  data: unknown;
  warnings?: string[];
  /** --json でないときに本文を書く。警告は printCliOnlyResult が書く */
  human: () => void;
  /** 本文が長く、後に出す警告が見落とされる操作（guide）は、警告を本文の前に書く */
  warningsFirst?: boolean;
}

function printCliOnlyResult(
  streams: Streams,
  json: boolean | undefined,
  { data, warnings = [], human, warningsFirst = false }: CliOnlyResult,
): void {
  if (json) {
    printJsonResult(streams, { data, warnings });
    return;
  }
  if (warningsFirst) printWarnings(streams, warnings);
  human();
  if (!warningsFirst) printWarnings(streams, warnings);
}

/**
 * core のコマンド定義にない CLI だけの操作を動かし、結果と失敗の出し方と終了コードをそろえる。
 * 結果は戻り値でなく print で渡す：dg serve は結果を出した後も動き続ける。print の後に投げた例外も失敗として続けて出すので、
 * 動き続ける操作は、続けられる失敗（ブラウザを開けないなど）を自分で受けて警告にする
 */
export async function runCliOnly(
  streams: Streams,
  json: boolean | undefined,
  operate: (print: (result: CliOnlyResult) => void) => Promise<void>,
): Promise<void> {
  try {
    await operate((result) => printCliOnlyResult(streams, json, result));
    process.exitCode = 0;
  } catch (error) {
    printFailure(streams, json, toErrorView(error));
  }
}

/** 人向けの出力。コマンド名で形を選ぶ */
export function printHuman(
  streams: Streams,
  commandName: string,
  result: CommandResult<unknown>,
): void {
  const data = result.data;
  const group = commandName.split(".")[0] ?? "";
  if (commandName === "hook") {
    printHookView(streams, data as { done?: string[]; output?: string } | undefined);
  } else if (commandName === "ask" && isAskView(data)) {
    // 依頼文はそのまま貼れるよう標準出力に文だけを出し、候補は標準エラーに出す
    streams.out(data.text);
    streams.err(
      `Candidates: ${data.candidates.map((c) => `${c.recommended ? "★" : ""}${c.label} (${c.action})`).join(", ")}`,
    );
  } else if (commandName === "ticket.claim" && isClaimView(data)) {
    // 開いた Run の ID は控えるものなので、本文の後の最後の行に出す
    const { run, ...rest } = data;
    streams.out(record(rest));
    if (run) streams.out(`run: ${run}`);
  } else if (commandName === "workflow.show" && isWorkflowView(data)) {
    // sections は項目ごとに rows を入れ子に持ち、表のセルに入らない。鍵ごとの 1 行に開いて 1 つの表にする
    // diagram は段階の中に実装の steps を入れ子に持つので、同じく表に開く
    streams.out(
      record({
        ...data,
        sections: sectionRows(data.sections),
        ...(isDiagram(data["diagram"]) ? { diagram: diagramTables(data["diagram"]) } : {}),
      }),
    );
  } else if (isIssueReport(data)) {
    if (data.issues.length === 0) streams.out("No issues");
    for (const issue of data.issues) streams.out(formatIssue(issue));
  } else if (Array.isArray(data)) {
    if (data.length === 0) streams.out("(none)");
    else streams.out(table(data as Row[], columnsFor(group)));
  } else if (data && typeof data === "object") {
    streams.out(record(data as Row));
  } else if (data !== undefined) {
    streams.out(String(data));
  }
  printWarnings(streams, result.warnings);
  if (result.write) streams.err(describeWrite(result.write));
}

function isAskView(data: unknown): data is Pick<AskView, "text" | "candidates"> {
  return typeof data === "object" && data !== null && "text" in data && "candidates" in data;
}

function isClaimView(data: unknown): data is Row & { run: string | null } {
  return typeof data === "object" && data !== null && "run" in data;
}

function isWorkflowView(data: unknown): data is Row & { sections: WorkflowSection[] } {
  return (
    typeof data === "object" &&
    data !== null &&
    Array.isArray((data as { sections?: unknown }).sections)
  );
}

/**
 * dg workflow show の sections を、鍵ごとの行（key・kind・value・default・modified・custom）にする。
 * 鍵は項目の名前で始まるので項目の列は置かない。値は空の配列と上限のない wip（null）を空のセルと分けて出す
 */
function sectionRows(sections: WorkflowSection[]): Row[] {
  return sections.flatMap((s) =>
    s.rows.map((r) => ({
      key: r.key,
      kind: r.kind,
      value: rowValue(r.value),
      default: "default" in r ? rowValue(r.default) : "",
      modified: r.modified,
      custom: r.custom ? `after: ${r.custom.after}, guide: ${r.custom.guide}` : undefined,
    })),
  );
}

function isDiagram(data: unknown): data is WorkflowDiagram {
  return (
    typeof data === "object" &&
    data !== null &&
    Array.isArray((data as { stages?: unknown }).stages)
  );
}

/** 行のキー。値を持たない場所（null）は、空のセルと分けて - と出す */
function rowKey(key: string | null): string {
  return key ?? "-";
}

/**
 * dg workflow show の diagram を表にする：段階の表（進む順。外した段階も skipped: true で残る）、実装の段階の中の
 * Status と境目の表（work_steps。境目は from → to）、流れの外の動きの表、カンバンの管理の表。セルは sections の行のキー
 * （段階の targets は流れの対象の種類、流れの外の動きの from と to は Status を、", " で並べる）。検証を回す場面は、段階の表では
 * scenes の列に、実装の段階の中では work_steps の行に出す
 */
function diagramTables(diagram: WorkflowDiagram): Row {
  return {
    stages: diagram.stages.map((s) => ({
      id: s.id,
      after: s.after ?? "-",
      skipped: s.skipped,
      enter: rowKey(s.enter),
      decide: rowKey(s.decide),
      // 対象の種類を選ばない段階（null）は -
      targets: s.targets?.join(", ") ?? "-",
      scenes: s.scenes.map((c) => c.verify).join(", ") || "-",
    })),
    work_steps: diagram.stages
      .flatMap((s) => s.steps ?? [])
      .map((step) =>
        step.kind === "status"
          ? {
              kind: step.kind,
              at: step.status,
              label: step.label,
              wip: rowKey(step.wip),
              // 表の列は最初の行の鍵で決まるので、Status の行も境目と場面の列を（空で）持つ
              requires: undefined,
              decide: undefined,
              verify: undefined,
            }
          : step.kind === "scene"
            ? { kind: step.kind, at: step.scene, verify: step.verify }
            : {
                kind: step.kind,
                at: `${step.from} → ${step.to}`,
                requires: step.requires,
                decide: step.decide,
              },
      ),
    exceptions: diagram.exceptions.map((e) => ({
      move: e.move,
      decide: e.decide,
      from: e.from.join(", "),
      to: e.to.join(", "),
      label: rowKey(e.status?.label ?? null),
      wip: rowKey(e.status?.wip ?? null),
    })),
    governance: diagram.governance,
    skip: diagram.skip,
  };
}

function rowValue(v: unknown): string {
  if (v === null) return "none";
  if (Array.isArray(v)) return v.length === 0 ? "[]" : v.map(String).join(", ");
  return String(v);
}

function isIssueReport(data: unknown): data is { ok: boolean; issues: Issue[] } {
  return (
    typeof data === "object" &&
    data !== null &&
    "issues" in data &&
    Array.isArray((data as { issues: unknown }).issues)
  );
}

/** 結果が ok: false を持てば終了コード 1（validate・lint・workflow validate） */
export function exitCodeOf(result: CommandResult<unknown>): number {
  const data = result.data as { ok?: unknown } | null;
  return data && typeof data === "object" && data.ok === false ? 1 : 0;
}

function describeWrite(write: WriteOutcome): string {
  if (!write.committed) return "Left in the working tree (commit with dg commit or dg sync)";
  const parts = ["Committed"];
  parts.push(write.pushed ? "pushed" : "not pushed (the next dg sync sends it)");
  if (write.provisional) parts.push("provisional number");
  return parts.join(", ");
}

const COLUMNS: Record<string, string[]> = {
  ticket: ["id", "status", "priority", "title", "labels", "iteration", "epic", "assignee"],
  epic: ["id", "status", "title", "progress"],
  iteration: ["id", "status", "name", "started_at", "closed_at"],
  plan: ["id", "status", "tickets", "progress"],
  // dg metrics show の単位ごとの集計
  groups: [
    "key",
    "runs",
    "results",
    "retries",
    "duration_seconds",
    "active_seconds",
    "waited_seconds",
    "check_seconds",
    "check_ratio",
    "input",
    "output",
    "cache_read",
    "cache_write",
    "tools",
    "missing",
    "estimated_runs",
    "reviews",
  ],
  // dg history の events
  events: ["at", "id", "type", "changes", "subject"],
};

function columnsFor(group: string): string[] | undefined {
  return COLUMNS[group];
}

function cell(key: string, row: Row): string {
  const v = row[key];
  if (v === undefined || v === null) return "";
  if (key === "id" && row["provisional"] === true) return `${String(v)}*`;
  if (key === "progress" && typeof v === "object") {
    const p = v as { done: number; total: number };
    return `${p.done}/${p.total}`;
  }
  if (key === "tickets" && Array.isArray(v))
    return `${v.length} ${v.length === 1 ? "item" : "items"}`;
  if (key === "changes" && Array.isArray(v))
    return (v as { field: string; from: string | null; to: string | null }[])
      .map((c) => `${c.field}: ${c.from ?? "-"} → ${c.to ?? "-"}`)
      .join(", ");
  // オブジェクトを含む配列は formatValue と同じく JSON にする（String では [object Object] になる）。
  // 値だけの配列は表の幅を抑えるため「,」で詰めて並べる
  if (Array.isArray(v))
    return v.every((x) => typeof x !== "object" || x === null)
      ? v.map(String).join(",")
      : JSON.stringify(v);
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function table(rows: Row[], columns?: string[]): string {
  const cols = (columns ?? Object.keys(rows[0] ?? {})).filter((c) =>
    rows.some((r) => r[c] !== undefined && r[c] !== null),
  );
  const cells = rows.map((r) => cols.map((c) => cell(c, r)));
  const widths = cols.map((c, i) => Math.max(width(c), ...cells.map((row) => width(row[i] ?? ""))));
  const line = (values: string[]) =>
    values
      .map((v, i) => pad(v, widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(cols), ...cells.map(line)].join("\n");
}

/** show 系の出力。入れ子のオブジェクトは `key.sub: value`、オブジェクトの配列は表、body は最後に本文として出す */
function record(data: Row, prefix = ""): string {
  const { body, ...rest } = data;
  const lines: string[] = [];
  const tables: string[] = [];
  for (const [k, v] of Object.entries(rest)) {
    if (
      Array.isArray(v) &&
      v.length > 0 &&
      v.every((x) => x && typeof x === "object" && !Array.isArray(x))
    ) {
      const group = columnsFor(k) ? k : guessGroup(v[0] as Row);
      tables.push(`${prefix}${k}:`, indent(table(v as Row[], columnsFor(group))));
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      lines.push(record(v as Row, `${prefix}${k}.`));
    } else {
      lines.push(`${prefix}${k}: ${formatValue(v)}`);
    }
  }
  if (tables.length > 0) lines.push("", ...tables);
  if (typeof body === "string" && body.trim()) lines.push("", body.trimEnd());
  return lines.join("\n");
}

/** 行の形から表の列を選ぶ（チケットの配列なら ticket の列） */
function guessGroup(row: Row): string {
  const id = String(row["id"] ?? "");
  return id.startsWith("t")
    ? "ticket"
    : id.startsWith("e")
      ? "epic"
      : id.startsWith("s")
        ? "iteration"
        : "";
}

function formatValue(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v))
    return v.length === 0
      ? "[]"
      : v.every((x) => typeof x !== "object")
        ? v.map(String).join(", ")
        : JSON.stringify(v);
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** 全角を 2 として表示幅を数える（表の列を揃えるため） */
function width(text: string): number {
  let w = 0;
  for (const ch of text) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  return w;
}

function pad(text: string, to: number): string {
  return text + " ".repeat(Math.max(0, to - width(text)));
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}
