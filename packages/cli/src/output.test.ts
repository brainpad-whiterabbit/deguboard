// 人向けの出力の形（printHuman）と、CLI だけの操作の出し方（runCliOnly）を確かめる

import { afterEach, describe, expect, it } from "vitest";
import {
  UsageError,
  decisionEffects,
  resolveWorkflow,
  workflowShowDiagram,
  workflowSections,
} from "@deguboard/core";
import { printHuman, runCliOnly, type CliOnlyResult, type Streams } from "./output.js";

function capture(): Streams & { text(): string } {
  const out: string[] = [];
  return {
    out: (t) => out.push(t),
    err: () => {},
    text: () => out.join("\n"),
  };
}

describe("printHuman の dg workflow show", () => {
  it("sections を鍵ごとの値・既定値・modified の表に開き、[object Object] を出さない", () => {
    const wf = resolveWorkflow({
      wip: { review: 3 },
      flow: { design: { decide: "always_ask", after: "plan", guide: "docs/design.md" } },
    });
    const streams = capture();
    printHuman(streams, "workflow.show", {
      data: { path: "workflow.yaml", exists: true, sections: workflowSections(wf) },
      warnings: [],
    });
    const lines = streams.text().split("\n");
    const at = lines.indexOf("sections:");
    expect(at).toBeGreaterThanOrEqual(0);
    const row = (key: string) =>
      lines
        .slice(at + 1)
        .find((l) => l.trim().startsWith(`${key} `))
        ?.trim()
        .split(/\s{2,}/);

    expect(streams.text()).not.toContain("[object Object]");
    expect(lines[at + 1]?.trim().split(/\s{2,}/)).toEqual([
      "key",
      "kind",
      "value",
      "default",
      "modified",
      "custom",
    ]);
    // 既定のままの行
    expect(row("states.todo.label")).toEqual([
      "states.todo.label",
      "name",
      "Todo",
      "Todo",
      "false",
    ]);
    // 配列の値は並べ、空の配列は [] と出す
    expect(row("boundaries.todo.in_progress.requires")).toEqual([
      "boundaries.todo.in_progress.requires",
      "fact",
      "deps_done",
      "deps_done",
      "false",
    ]);
    expect(row("boundaries.in_progress.review.requires")).toEqual([
      "boundaries.in_progress.review.requires",
      "fact",
      "[]",
      "[]",
      "false",
    ]);
    // 上限を外した wip は none、既定と違うので modified
    expect(row("wip.in_progress")).toEqual(["wip.in_progress", "limit", "none", "5", "true"]);
    // 独自の段階は既定がなく、after と guide を custom に出す
    expect(row("flow.design")).toEqual([
      "flow.design",
      "decision",
      "always_ask",
      "true",
      "after: plan, guide: docs/design.md",
    ]);
  });

  it("diagram を行のキーの表に開く：外した段階は skipped: true で残り、値を持たない場所は -、実装の中の Status と境目は work_steps", () => {
    const wf = resolveWorkflow({
      flow: {
        design: { decide: "always_ask", after: "plan", guide: "docs/design.md" },
        skip: ["audit"],
      },
    });
    const streams = capture();
    printHuman(streams, "workflow.show", {
      data: {
        path: "workflow.yaml",
        sections: workflowSections(wf),
        diagram: workflowShowDiagram(wf),
        effects: decisionEffects(),
      },
      warnings: [],
    });
    const lines = streams.text().split("\n");
    /** 見出しの次の表の行を、セルに分けて返す（次の見出しまで） */
    const tableOf = (title: string) => {
      const at = lines.indexOf(`${title}:`);
      expect(at, title).toBeGreaterThanOrEqual(0);
      const rest = lines.slice(at + 1);
      const end = rest.findIndex((l) => !l.startsWith("  "));
      return rest.slice(0, end === -1 ? rest.length : end).map((l) => l.trim().split(/\s{2,}/));
    };

    expect(streams.text()).not.toContain("[object Object]");
    expect(streams.text()).not.toContain('{"');
    expect(lines).toContain("diagram.skip: flow.skip");
    expect(tableOf("diagram.stages")).toEqual([
      ["id", "after", "skipped", "enter", "decide", "targets", "scenes"],
      // 割り当てだけが、返す流れの対象の種類を持つ。scenes はその段階で検証を回す場面の行のキー
      ["assign", "-", "false", "flow.assign.enter", "flow.assign", "tickets, plan", "-"],
      ["inspect", "-", "false", "flow.inspect.enter", "flow.inspect", "-", "-"],
      ["plan", "-", "false", "-", "flow.plan", "-", "-"],
      ["design", "plan", "false", "flow.design.enter", "flow.design", "-", "-"],
      ["work", "-", "false", "-", "-", "-", "-"],
      ["audit", "-", "true", "flow.audit.enter", "flow.audit", "-", "verify.audit"],
      [
        "release",
        "-",
        "false",
        "flow.release.enter",
        "flow.release",
        "-",
        "verify.release, verify.publish",
      ],
      ["retro", "-", "false", "flow.retro.enter", "flow.retro", "-", "-"],
    ]);
    const steps = tableOf("diagram.work_steps");
    expect(steps[0]).toEqual(["kind", "at", "label", "wip", "requires", "decide", "verify"]);
    expect(steps).toContainEqual(["scene", "push", "verify.push"]);
    expect(steps.slice(1, 4)).toEqual([
      ["status", "todo", "states.todo.label", "-"],
      // 境目の行は label と wip のセルが空で、続く 2 つが条件と決める人のキー
      [
        "boundary",
        "todo → in_progress",
        "boundaries.todo.in_progress.requires",
        "boundaries.todo.in_progress.decide",
      ],
      ["status", "in_progress", "states.in_progress.label", "wip.in_progress"],
    ]);
    expect(tableOf("diagram.exceptions")).toEqual([
      ["move", "decide", "from", "to", "label", "wip"],
      [
        "abandon",
        "exceptions.abandon",
        "todo, in_progress, review, done",
        "abandoned",
        "states.abandoned.label",
        "-",
      ],
      ["back", "exceptions.back", "in_progress, review", "todo, in_progress", "-", "-"],
      [
        "reopen",
        "exceptions.reopen",
        "done, abandoned",
        "todo, in_progress, review, done",
        "-",
        "-",
      ],
    ]);
    expect(tableOf("diagram.governance")[1]).toEqual(["delete", "governance.delete"]);
    expect(tableOf("effects")).toEqual([
      ["decision", "human", "agent", "agent_auto"],
      ...decisionEffects().map((e) => [e.decision, e.human, e.agent, e.agent_auto]),
    ]);
  });
});

describe("runCliOnly（CLI だけの操作の結果と失敗の出し方）", () => {
  const before = process.exitCode;
  afterEach(() => {
    process.exitCode = before;
  });

  /** 書いた順に、標準出力は out、標準エラーは err を付けて返す */
  async function record(
    json: boolean,
    operate: (print: (result: CliOnlyResult) => void, streams: Streams) => Promise<void>,
  ): Promise<{ lines: [string, string][]; code: typeof process.exitCode }> {
    const lines: [string, string][] = [];
    const streams: Streams = {
      out: (t) => lines.push(["out", t]),
      err: (t) => lines.push(["err", t]),
    };
    await runCliOnly(streams, json, (print) => operate(print, streams));
    return { lines, code: process.exitCode };
  }

  it("成功は、--json なら字下げした 1 つの JSON、人向けなら本文と警告を書き、0 で終える", async () => {
    const operate =
      (warningsFirst: boolean) =>
      async (print: (result: CliOnlyResult) => void, streams: Streams) =>
        print({
          data: { a: 1 },
          warnings: ["w"],
          human: () => streams.out("body"),
          warningsFirst,
        });
    expect(await record(true, operate(false))).toEqual({
      lines: [
        [
          "out",
          JSON.stringify({ ok: true, data: { a: 1 }, warnings: ["w"], write: null }, null, 2),
        ],
      ],
      code: 0,
    });
    const body = ["out", "body"];
    const warning = ["err", "Warning: w"];
    expect(await record(false, operate(false))).toEqual({ lines: [body, warning], code: 0 });
    expect(await record(false, operate(true))).toEqual({ lines: [warning, body], code: 0 });
  });

  it("失敗は、--json なら標準出力の JSON、人向けなら標準エラーの文にし、例外の終了コードで終える", async () => {
    const operate = async () => {
      throw new UsageError("bad", "why");
    };
    const error = { code: "INVALID_INPUT", message: "bad", detail: "why" };
    expect(await record(true, operate)).toEqual({
      lines: [["out", JSON.stringify({ ok: false, error }, null, 2)]],
      code: 2,
    });
    expect(await record(false, operate)).toEqual({
      lines: [
        ["err", "Error: bad"],
        ["err", "  why"],
      ],
      code: 2,
    });
  });

  it("結果を出した後に投げた例外も、続けて失敗として出す", async () => {
    const result = await record(false, async (print, streams) => {
      print({ data: null, human: () => streams.out("started") });
      throw new Error("later");
    });
    expect(result).toEqual({
      lines: [
        ["out", "started"],
        ["err", "Error: later"],
      ],
      code: 1,
    });
  });
});

describe("printHuman の表のセル", () => {
  it("オブジェクトの配列を JSON で出し、[object Object] を出さない", () => {
    const streams = capture();
    printHuman(streams, "x.list", {
      data: [{ id: "a1", items: [{ n: 1 }, { n: 2 }] }],
      warnings: [],
    });
    expect(streams.text()).not.toContain("[object Object]");
    expect(
      streams
        .text()
        .split("\n")[1]
        ?.trim()
        .split(/\s{2,}/),
    ).toEqual(["a1", '[{"n":1},{"n":2}]']);
  });

  it("show の中の表でも、行の中のオブジェクトの配列を JSON で出す", () => {
    const streams = capture();
    printHuman(streams, "x.show", {
      data: { id: "a1", rows: [{ key: "k", values: [{ at: "x" }] }] },
      warnings: [],
    });
    expect(streams.text()).not.toContain("[object Object]");
    expect(streams.text()).toContain('[{"at":"x"}]');
  });

  it("値だけの配列は従来どおり「,」で並べる", () => {
    const streams = capture();
    printHuman(streams, "x.list", {
      data: [{ id: "a1", labels: ["p", "q"] }],
      warnings: [],
    });
    expect(
      streams
        .text()
        .split("\n")[1]
        ?.trim()
        .split(/\s{2,}/),
    ).toEqual(["a1", "p,q"]);
  });
});
