// dg lint の経路の代表：索引・作業ツリーから事実を集め、指摘を決まった順に、置くファイルのパスと ID を付けて並べること。
// 判定の組み合わせは lint-judge.test.ts と、model/ の label-lint.test.ts・reference-paths.test.ts・run-gaps.test.ts。
// 待ちの循環の見つけ方（storage/wait-cycle.ts の findCrossingCycle）は、ほかに単体のテストがないので、ここで組み合わせも見る。
// ラベルの指摘の経路は label.test.ts、Run の抜けの経路は ticket-claim-again.test.ts と orphan-review.test.ts が見る

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
  setDependsOn,
} from "../../test/helpers/commands-context.js";
import { runCommand } from "./define.js";
import { epicClose, epicCreate } from "./epic.js";
import { iterationCreate, iterationStart } from "./iteration.js";
import { lint } from "./lint.js";
import { planClose, planCreate } from "./plan.js";
import { configSet } from "./config.js";
import { ticketCreate, ticketDelete, ticketMove } from "./ticket.js";

afterEach(runCleanups);

describe("lint", () => {
  it("食い違いのないカンバンは ok を返し、本文の節と Epic・Plan・Iteration の状態の食い違いは、決まった順にそのファイルと ID の指摘にする", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    // e1：閉じて t3 が残る / e2：t4 が終わったのに開いている
    for (const title of ["閉じる", "終わった"])
      await runCommand(epicCreate, ctx, { title, summary: "s" });
    for (const name of ["Sprint 1", "Sprint 2", "Sprint 3"])
      await runCommand(iterationCreate, ctx, { name });
    await runCommand(iterationStart, ctx, { iteration: "s1" });
    expect((await runCommand(lint, ctx, {})).data).toEqual({ ok: true, issues: [] });

    await runCommand(epicCreate, ctx, { title: "節がない", body: "本文だけ\n" });
    await runCommand(ticketCreate, ctx, { title: "節がない", body: "本文だけ\n" });
    // 雛形のまま（受け入れ条件の項目が空）
    await runCommand(ticketCreate, ctx, { title: "雛形のまま", summary: "s" });
    for (const [title, epic] of [
      ["閉じた Epic に残る", "e1"],
      ["終わる", "e2"],
      ["消す", undefined],
      ["planned で作業中", undefined],
    ] as const)
      await runCommand(ticketCreate, ctx, { title, summary: "s", acceptance, epic });
    // p1：終わった t4 と消した t5 / p2：終わっていない t3
    await runCommand(planCreate, ctx, { tickets: ["t4", "t5"] });
    await runCommand(planCreate, ctx, { tickets: ["t3"] });
    await runCommand(ticketMove, ctx, { ticket: "t4", status: "done", override: "PR なし" });
    await runCommand(ticketDelete, ctx, { ticket: "t5" });
    await runCommand(epicClose, ctx, { epic: "e1", force: true });
    // コマンドの検査を通らない直接の編集やマージで、2 つ目の active と、planned の Iteration の作業中のチケットができた場合
    await ctx.store.update("iteration", "s3", { status: "active" });
    await ctx.store.update("ticket", "t6", { status: "in_progress", iteration: "s2" });

    const l = await runCommand(lint, ctx, {});
    expect(l.data.ok).toBe(false);
    const issue = (file: string, code: string, message: unknown) => ({
      severity: "warning",
      code,
      path: file,
      id: path.parse(file).name,
      message,
    });
    const noSummary = "The body has no ## Summary (or ## 概要)";
    const twoActive = "There are 2 active Iterations (s1, s3)";
    expect(l.data.issues).toEqual([
      issue("tickets/t1.md", "lint_summary_missing", noSummary),
      issue(
        "tickets/t1.md",
        "lint_acceptance_missing",
        "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
      ),
      issue("tickets/t2.md", "lint_acceptance_empty", "The acceptance criteria have no items"),
      issue("epics/e3.md", "lint_summary_missing", noSummary),
      issue(
        "epics/e1.md",
        "lint_epic_closed_unfinished",
        "Unfinished tickets t3 remain in a closed Epic",
      ),
      issue(
        "epics/e2.md",
        "lint_epic_finished_open",
        "All tickets are finished, but the Epic is open",
      ),
      issue(
        "plans/p1.yaml",
        "lint_plan_finished_open",
        "All tickets are finished, but the Plan is open",
      ),
      issue("iterations/s1.yaml", "lint_iteration_multiple_active", twoActive),
      issue("iterations/s3.yaml", "lint_iteration_multiple_active", twoActive),
      issue(
        "tickets/t6.md",
        "lint_iteration_not_active",
        expect.stringMatching(
          /^in_progress in s2 \(planned, and s1 is active\).*move t6 into s1 \(dg iteration add s1 t6\)/,
        ),
      ),
    ]);
  });

  it("lint.require_iteration を true にしたときだけ、Iteration に入らずに進んだチケットを指摘し、閉じた Epic の done は除く", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    await runCommand(epicCreate, ctx, { title: "閉じる", summary: "s" });
    await runCommand(ticketCreate, ctx, { title: "A", summary: "s", acceptance });
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s", acceptance, epic: "e1" });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "PR なし" });
    await runCommand(epicClose, ctx, { epic: "e1" });
    const missing = async () =>
      (await runCommand(lint, ctx, {})).data.issues.map((i) => [i.id, i.code, i.message]);
    // 既定（false）では指摘しない
    expect(ctx.store.config.lint.require_iteration).toBe(false);
    expect(await missing()).toEqual([]);
    const c = await runCommand(configSet, ctx, { key: "lint.require_iteration", value: "true" });
    expect(c.data.lint.require_iteration).toBe(true);
    expect(await missing()).toEqual([
      ["t1", "lint_iteration_missing", "Moved to in_progress without being in an Iteration"],
    ]);
    await runCommand(configSet, ctx, { key: "lint.require_iteration", value: "false" });
    expect(await missing()).toEqual([]);
  });

  it("todo のチケットの References のうち、作業ツリーにないパスを指摘し、ある・印の付いたパスと done のチケットは指摘しない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await mkdir(path.join(ctx.repo.topLevel, "src"), { recursive: true });
    await writeFile(path.join(ctx.repo.topLevel, "src", "here.ts"), "");
    const body =
      "## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] a\n\n## References\n\n- src/here.ts、src/gone.ts\n- src/made.ts (new)\n- `dg lint --help`、t1\n";
    await runCommand(ticketCreate, ctx, { title: "A", body });
    await runCommand(ticketCreate, ctx, { title: "B", body });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "PR なし" });
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      [
        "t1",
        "lint_reference_missing",
        "## References names paths that are not in the repository: src/gone.ts. Fix the path, or write (new) right after a path that the ticket will create",
      ],
    ]);
    // 印は dg lint --help にも書く（dg guide import と同じ印）
    expect(lint.summary).toContain(
      "Write (new) right after the path of a file that the ticket will create",
    );
  });

  it("Plan を作った後の depends_on の変更でできた after とまたぐ循環を、開いた Plan だけ経路つきで指摘する", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const acceptance = ["a"];
    await runCommand(ticketCreate, ctx, { title: "A", summary: "s", acceptance });
    await runCommand(ticketCreate, ctx, { title: "B", summary: "s", acceptance });
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2"], after: { t1: "t2" } });
    // 作ったときは循環しないが、後から t2 が t1 を待つようにするとまたぐ循環になる。dg の書き込みは拒否するので、直接の編集で作る
    await setDependsOn(ctx, "t2", "[t1]");
    await ctx.store.rescan();
    const l = await runCommand(lint, ctx, {});
    expect(l.data.issues.map((i) => [i.id, i.code, i.message])).toEqual([
      [
        "p1",
        "lint_plan_wait_cycle",
        "after and depends_on form a cycle: t1 →(after) t2 →(depends_on) t1",
      ],
    ]);
    // 終わったチケットは待ちにならないので、そこを通る循環は指摘しない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned" });
    const through = await runCommand(lint, ctx, {});
    expect(through.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
    // Plan の外の t3 まで回る循環は経路つきで指摘し、t3 が終わると（終わったチケットへの depends_on は待ちにならないので）指摘しない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "todo" });
    await runCommand(ticketCreate, ctx, {
      title: "C",
      summary: "s",
      acceptance,
      depends_on: ["t1"],
    });
    await setDependsOn(ctx, "t2", "[t3]");
    await ctx.store.rescan();
    const outer = await runCommand(lint, ctx, {});
    expect(outer.data.issues.map((i) => i.message)).toEqual([
      "after and depends_on form a cycle: t1 →(after) t2 →(depends_on) t3 →(depends_on) t1",
    ]);
    await runCommand(ticketMove, ctx, { ticket: "t3", status: "done", override: "PR なし" });
    const outerDone = await runCommand(lint, ctx, {});
    expect(outerDone.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
    // 閉じた Plan は指摘しない
    await runCommand(planClose, ctx, { plan: "p1" });
    const closed = await runCommand(lint, ctx, {});
    expect(closed.data.issues.map((i) => i.code)).not.toContain("lint_plan_wait_cycle");
  });
});
