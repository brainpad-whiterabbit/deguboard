import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman, openForInit } from "../../test/helpers/commands-context.js";
import { createFixtureFrom, git, type Layout } from "../../test/helpers/git-fixture.js";
import { overTestWorkflow } from "../../test/helpers/workflow.js";
import { OperationError } from "../errors.js";
import { resetGhCache } from "../git/facts.js";
import { toIsoDateTime } from "../model/common.js";
import type { Run } from "../model/run.js";
import { putReviewRound, readReviewRounds } from "../run/record.js";
import { readReviewFindings } from "../run/review-list.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { brief } from "./brief.js";
import { gate } from "./gate.js";
import type { GateView } from "./gate-judge.js";
import { next, type NextStep } from "./next.js";
import { prMerge, prReady, type PrAdvanceView } from "./pr.js";
import { ready, type ReadyView } from "./ready.js";
import { runFinish, runHandoff, runReviewResult, runStart } from "./run.js";
import { configSet, init, sync } from "./setup.js";
import {
  ticketCheck,
  ticketClaim,
  ticketCreate,
  ticketDelete,
  ticketList,
  ticketMove,
  ticketShow,
  ticketUnclaim,
  ticketUpdate,
  type TicketDetail,
  type TicketRow,
} from "./ticket.js";
import { workflowSet } from "./workflow.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/**
 * 偽の gh。pr view は PR #7 の JSON（pr() の値。ファイルから返す）を返し、pr ready・pr merge は引数を記録に書き足す。
 * 本文の読み書きは gh api の pulls（REST）で受け、PATCH の --input の中身を edited に残して呼んだことを記録に書く（t600）。
 * Projects (classic) の廃止を写し、pr view --json body と pr edit は GraphQL の projectCards のエラーで落ちる（t637）
 */
async function fakeGh(root: string, pr: () => string) {
  const bin = path.join(root, "fake-bin");
  const log = path.join(root, "gh-calls.log");
  const viewFile = path.join(root, "gh-view.json");
  const edited = path.join(root, "gh-edited-body.json");
  // このファイルがあると、本文の読み取り（gh api の GET）だけ失敗する（検査の view は通す）
  const failBody = path.join(root, "gh-fail-body");
  // このファイルがあると、本文の書き込み（gh api の PATCH）だけ失敗する
  const failWrite = path.join(root, "gh-fail-write");
  // このファイルがあると、gh pr merge だけ失敗する（t643。マージの失敗で消した worktree を戻すかを見る）
  const failMerge = path.join(root, "gh-fail-merge");
  // このファイルがあると、gh pr merge はマージを済ませた状態（mergedView の JSON）にしてから失敗する（t686。ブランチの削除の失敗を写す）
  const mergedThenFail = path.join(root, "gh-merged-then-fail");
  const mergedView = path.join(root, "gh-merged-view.json");
  // このファイルがあると、gh pr merge は比べる前に t1 へ push する（判定の後に PR の先端が進むのを写す。t750）
  const pushBeforeMerge = path.join(root, "gh-push-before-merge");
  // このファイルがあると、gh pr merge はリモートとローカルの t1 を消す（本物の gh の --delete-branch を写す。t849）
  const deleteOnMerge = path.join(root, "gh-delete-on-merge");
  // このファイルがあると、承認者のコメントの書き込み（gh api の POST）だけ失敗する（t883）
  const failComment = path.join(root, "gh-fail-comment");
  // このファイルがあると、gh pr merge はリモートの main を t1 の先端へ進める（本物のマージでリモートの base が進むのを写す。t1315）
  const advanceMain = path.join(root, "gh-advance-main");
  // このファイル（中身はチケットのファイルのパス）があると、gh pr merge は、呼ばれた時点でそのチケットに full_check が
  // 書かれていれば、マージの記録の前に 1 行残す（マージの前に書き込みを挟んでいないかを見る。t1357）
  const probeFullCheck = path.join(root, "gh-probe-full-check");
  const projectCards =
    'echo "GraphQL: Projects (classic) is being deprecated in favor of the new Projects experience (repository.pullRequest.projectCards)" >&2; exit 1';
  await mkdir(bin, { recursive: true });
  const write = async () => {
    await writeFile(viewFile, pr());
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'if [ "$1" = api ]; then',
        '  if [ "$2" = --method ] && [ "$3" = PATCH ] && [ "$4" = "repos/{owner}/{repo}/pulls/7" ] && [ "$5" = --input ]; then',
        `    if [ -f '${failWrite}' ]; then echo "gh の失敗" >&2; exit 1; fi`,
        `    echo "api PATCH pulls/7" >> '${log}'; cp "$6" '${edited}'; exit 0`,
        "  fi",
        '  if [ "$2" = "repos/{owner}/{repo}/pulls/7" ]; then',
        `    if [ -f '${failBody}' ]; then echo "gh の失敗" >&2; exit 1; fi; sed "s|__TIP__|$(git ls-remote origin refs/heads/t1 | cut -f1)|" '${viewFile}'; exit 0`,
        "  fi",
        // 承認者のコメント（REST の issues の comments。-f body=<文>）を記録に書き足す（t883）
        '  if [ "$2" = --method ] && [ "$3" = POST ] && [ "$4" = "repos/{owner}/{repo}/issues/7/comments" ] && [ "$5" = -f ]; then',
        `    if [ -f '${failComment}' ]; then echo "gh の失敗" >&2; exit 1; fi`,
        `    echo "api POST issues/7/comments $6" >> '${log}'; exit 0`,
        "  fi",
        "  exit 1",
        "fi",
        'case "$2" in',
        // __TIP__ は今のリモートの先端（ls-remote。追跡 ref は fetch するまで古い）に置き換える（PR の先端が push で進むのを写す。t750）
        `  view) if [ "$5" = body ]; then ${projectCards}; fi; sed "s|__TIP__|$(git ls-remote origin refs/heads/t1 | cut -f1)|" '${viewFile}';;`,
        // gh pr merge は --match-head-commit の値がリモートの先端と違えば拒む（GitHub と同じく、判定していないコミットをマージしない。t750）
        `  merge) if [ -f '${pushBeforeMerge}' ]; then rm -f '${pushBeforeMerge}'; git commit -q --allow-empty -m "gh の間の作業"; git push -q origin t1; fi; want=""; prev=""; for a in "$@"; do if [ "$prev" = --match-head-commit ]; then want="$a"; fi; prev="$a"; done; if [ -n "$want" ] && [ "$want" != "$(git ls-remote origin refs/heads/t1 | cut -f1)" ]; then echo "Head branch was modified. Review and try the merge again." >&2; exit 1; fi; if [ -f '${mergedThenFail}' ]; then cp '${mergedView}' '${viewFile}'; echo "gh の失敗" >&2; exit 1; fi; if [ -f '${probeFullCheck}' ] && grep -q "full_check" "$(cat '${probeFullCheck}')"; then echo "full_check before merge" >> '${log}'; fi; if [ -f '${failMerge}' ]; then echo "gh の失敗" >&2; exit 1; fi; echo "$@" >> '${log}'; if [ -f '${advanceMain}' ]; then git push -q origin "$(git ls-remote origin refs/heads/t1 | cut -f1):refs/heads/main"; fi; if [ -f '${deleteOnMerge}' ]; then git push -q origin --delete t1; git branch -q -D t1; fi;;`,
        `  ready) echo "$@" >> '${log}';;`,
        `  edit) ${projectCards};;`,
        "  *) exit 1;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  };
  await write();
  const saved = process.env["PATH"];
  process.env["PATH"] = bin + path.delimiter + (saved ?? "");
  resetGhCache();
  cleanups.push(() => {
    process.env["PATH"] = saved;
    resetGhCache();
  });
  const calls = async () =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
  const editedBody = async () =>
    (JSON.parse(await readFile(edited, "utf8")) as { body: string }).body;
  const failBodyView = () => writeFile(failBody, "1");
  const failBodyWrite = () => writeFile(failWrite, "1");
  const failMergeCall = () => writeFile(failMerge, "1");
  const allowMergeCall = () => rm(failMerge, { force: true });
  // gh pr merge が、PR を merged（JSON）にしてから失敗する状態にする
  const mergedThenFailCall = async (merged: string) => {
    await writeFile(mergedView, merged);
    await writeFile(mergedThenFail, "1");
  };
  return {
    write,
    calls,
    editedBody,
    failBodyView,
    failBodyWrite,
    failMergeCall,
    allowMergeCall,
    mergedThenFailCall,
    pushBeforeMerge: () => writeFile(pushBeforeMerge, "1"),
    deleteOnMerge: () => writeFile(deleteOnMerge, "1"),
    failCommentCall: () => writeFile(failComment, "1"),
    advanceMainOnMerge: () => writeFile(advanceMain, "1"),
    probeFullCheckOnMerge: (ticketFile: string) => writeFile(probeFullCheck, ticketFile),
  };
}

/**
 * 雛形の準備（free ごとにテストファイルで 1 度だけ走る）：init・t1 を t1 で claim して 1 コミット push する。
 * free が true なら review → done の decide を anyone にする
 */
async function prepareRepo(f: Layout, free: boolean): Promise<void> {
  const actor = { kind: "agent" as const, user: "eiki" };
  const first = await openForInit({ cwd: f.cloneA, actor });
  await runCommand(init, first, {});
  // workflow.yaml を書き換えるのは、エージェントには人の承認が要る（Core の固定）ので、準備は人の主体で書く
  if (free)
    await runCommand(workflowSet, asHuman(first), {
      definition: overTestWorkflow({
        boundaries: [{ from: "review", to: "done", decide: "anyone" }],
      }),
    });
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, {
    title: "A",
    body: "## 受け入れ条件\n\n- [ ] 1 つめ\n",
    approved_by: "human",
  });
  await runCommand(ticketClaim, ctx, {
    no_worktree: true,
    ticket: "t1",
    branch: "t1",
    no_run: true,
    approved_by: "human",
  });
  await git(f.cloneA, ["checkout", "-qb", "t1"]);
  await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "作業"]);
  await git(f.cloneA, ["push", "-q", "origin", "t1"]);
}

/**
 * prepareRepo を済ませた雛形から写し、PR #7（偽の gh。draft）がある文脈。
 * 土台の Workflow（helpers/workflow.ts）の review → done は ask_unless_auto で、エージェントのマージには人の承認か --auto が要る。
 * free が true なら review → done の decide を anyone にして、エージェントが何も付けずにマージできるようにする
 * （品質ゲートと gh の呼び方を確かめるテストは true で回す）。
 * 見直しの時刻は afterTip で作業ブランチの先端のコミットの時刻から取る
 */
async function prepared(free = true) {
  const f = await createFixtureFrom(free ? "prepared-free" : "prepared-ask", (layout) =>
    prepareRepo(layout, free),
  );
  cleanups.push(f.cleanup);
  const actor = { kind: "agent" as const, user: "eiki" };
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  // base は PR の向き先（gh の baseRefName）。undefined なら JSON から外す（読めない gh。t1331）
  const state: { draft: boolean; noHead: boolean; base: string | undefined } = {
    draft: true,
    noHead: false,
    base: "main",
  };
  // 今の push した先端（PR の headRefOid。偽の gh が __TIP__ をリモートの先端に置き換える）
  const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
  const prJson = (merged: boolean) =>
    JSON.stringify({
      number: 7,
      state: merged ? "MERGED" : "OPEN",
      isDraft: state.draft,
      mergeable: "MERGEABLE",
      // headRefOid を返さない gh（JSON から外す）
      headRefOid: state.noHead ? undefined : "__TIP__",
      baseRefName: state.base,
      body: "## 概要\n\n元の本文\n",
    });
  const gh = await fakeGh(f.root, () => prJson(false));
  const undraft = async () => {
    state.draft = false;
    await gh.write();
  };
  const withoutHead = async () => {
    state.noHead = true;
    await gh.write();
  };
  const retarget = async (base: string | undefined) => {
    state.base = base;
    await gh.write();
  };
  // gh pr merge がマージを済ませた後に失敗する状態（PR の state が MERGED になって gh が非 0 で終わる）
  const mergedThenFail = () => gh.mergedThenFailCall(prJson(true));
  return {
    ctx,
    tip,
    f,
    calls: gh.calls,
    editedBody: gh.editedBody,
    failBodyView: gh.failBodyView,
    failBodyWrite: gh.failBodyWrite,
    failMergeCall: gh.failMergeCall,
    allowMergeCall: gh.allowMergeCall,
    undraft,
    withoutHead,
    retarget,
    mergedThenFail,
    pushBeforeMerge: gh.pushBeforeMerge,
    deleteOnMerge: gh.deleteOnMerge,
    failCommentCall: gh.failCommentCall,
    advanceMainOnMerge: gh.advanceMainOnMerge,
    probeFullCheckOnMerge: gh.probeFullCheckOnMerge,
  };
}

/**
 * 作業ブランチ t1 の先端のコミットの時刻（git が記録した時刻。秒の単位）から offset 秒後の時刻。
 * 見直しの新しさは最後に push したコミットの時刻と比べるので、比べる相手のコミットの時刻から取る。
 * Date.now() を別に読むと、git の時計と秒の境目でずれうる（t1254。gate.test.ts の t1122 と同じ）
 */
async function afterTip(ctx: CommandContext, offset: number): Promise<Date> {
  const out = await git(ctx.repo.topLevel, ["log", "-1", "--format=%ct", "t1"]);
  return new Date(Number(out.stdout.trim()) * 1000 + offset * 1000);
}

/**
 * 見直しの 1 回を記録する（作業ブランチの先端のコミットの offset 秒後の時刻。回の順と作業ブランチの後を分けるため）。
 * 雛形の claim（branch_at）は雛形のコミットの直前で、ずれは 1 秒に満たない。
 * 正の offset（60 以上）は claim と push より後になり、負の offset（-3600）は claim より前になる。
 * 件の中で claim し直すと、branch_at と次の見直しの時刻は同じになりうる（前の作業かは branch_at より前かで分けるので、その見直しは数える）
 */
async function reviewRound(
  ctx: CommandContext,
  offset: number,
  findings: Array<{
    severity: "heavy" | "light";
    category: string;
    file?: string;
    line?: number;
    reason: string;
    fix?: string;
  }>,
) {
  const at = await afterTip(ctx, offset);
  ctx.now = () => at;
  const run = (
    await runCommand(runStart, ctx, { ticket: "t1", step: "review", agent: "claude-code" })
  ).data as Run;
  // 原因の種類は本文に出ないので、どの指摘も同じ値にそろえる
  await runCommand(runReviewResult, ctx, {
    ticket: "t1",
    findings: findings.map((f) => ({ ...f, cause: "implementation" as const })),
  });
  await runCommand(runFinish, ctx, { run: run.id, result: "success" });
}

/** 最後の push より後に通った見直しを記録する（作業ブランチの先端のコミットの 60 秒後） */
async function passedReview(ctx: CommandContext) {
  const at = await afterTip(ctx, 60);
  ctx.now = () => at;
  const run = (
    await runCommand(runStart, ctx, { ticket: "t1", step: "review", agent: "claude-code" })
  ).data as Run;
  await runCommand(runReviewResult, ctx, { ticket: "t1", heavy: 0, light: 0, passed: true });
  await runCommand(runFinish, ctx, { run: run.id, result: "success" });
}

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as OperationError,
  );

describe("dg pr ready・dg pr merge（t545）", () => {
  it("品質ゲートを満たさなければ GATE_FAILED で満たさない条件と理由を返し、gh を呼ばない", async () => {
    const { ctx, calls } = await prepared();
    const ready = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(ready).toBeInstanceOf(OperationError);
    expect(ready!.code).toBe("GATE_FAILED");
    expect(ready!.message).toContain("dg gate t1 --for ready");
    expect(ready!.detail).toContain("review:");
    expect(ready!.detail).toContain("ask a human to run gh pr ready");
    // 段が変更に合わないときの付け替え（版上げの例は出さない。t661）
    expect(ready!.detail).toContain("dg ticket update t1 --gate <level>");
    expect(ready!.detail).toContain("then run dg pr ready again");
    expect(ready!.detail).not.toContain("version-bump");
    const merge = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(merge!.code).toBe("GATE_FAILED");
    expect(merge!.detail).toContain("acceptance:");
    expect(await calls()).toEqual([]);
  });

  it("満たせば gh pr ready・gh pr merge を PR の番号で呼び、判定した品質ゲートを返す", async () => {
    const { ctx, tip, calls, undraft } = await prepared();
    await passedReview(ctx);
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready).toMatchObject({ ticket: "t1", pr: 7, action: "ready", gate: { passed: true } });
    // マージの前は draft でなく、受け入れ条件がすべて付いていること
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const merged = (await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true }))
      .data as PrAdvanceView;
    expect(merged).toMatchObject({ pr: 7, action: "merge", method: "squash" });
    expect(await calls()).toEqual([
      "pr ready 7",
      `pr merge 7 --squash --match-head-commit ${tip} --delete-branch`,
    ]);
  });

  it("dg pr ready は PR の向き先が git.base_branch と違う・読めないとき、理由と gh pr edit --base の直し方を示して REJECTED で拒み、gh pr ready を呼ばない（t1331）", async () => {
    const { ctx, calls, retarget } = await prepared();
    await passedReview(ctx);
    await retarget("develop");
    const other = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(other!.code).toBe("REJECTED");
    expect(other!.message).toContain("PR #7 targets develop, not main");
    expect(other!.detail).toContain("gh pr edit 7 --base main");
    await retarget(undefined);
    const unread = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(unread!.code).toBe("REJECTED");
    expect(unread!.message).toContain("Could not read the base branch of PR #7");
    expect(await calls()).toEqual([]);
    await retarget("main");
    await runCommand(prReady, ctx, { ticket: "t1" });
    expect(await calls()).toEqual(["pr ready 7"]);
  });

  it("--approved-by を渡すと、マージの後に誰が承認してマージしたかを PR のコメントに残す。承認の要らない値で渡さずにマージしたときは残さない。agent の ID を渡すと VALIDATION_FAILED で止まり、gh を呼ばない。マージに失敗したら承認者を残さず、コメントを書けなければマージは成功のまま警告する（t883）", async () => {
    const { ctx, tip, calls, undraft, failMergeCall, allowMergeCall, failCommentCall } =
      await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    for (const ref of ["agent", "eiki/agent"]) {
      const rejected = await rejection(
        runCommand(prMerge, ctx, { ticket: "t1", approved_by: ref }),
      );
      expect(rejected!.code).toBe("VALIDATION_FAILED");
      expect(rejected!.message).toContain("eiki/agent is an agent");
    }
    await failMergeCall();
    expect(
      await rejection(runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" })),
    ).toBeDefined();
    expect(await calls()).toEqual([]);
    await allowMergeCall();
    // 承認の要らない値（anyone）でマージしたときは承認者を残さない（コメントを書かない）
    const auto = (await runCommand(prMerge, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(auto.approved_by).toBeNull();
    expect(await calls()).toEqual([`pr merge 7 --squash --match-head-commit ${tip}`]);
    // human は自分のユーザ本人。マージの後に、打った主体と承認者をコメントに書く
    const approved = await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    expect((approved.data as PrAdvanceView).approved_by).toBe("eiki");
    expect(approved.warnings).toEqual([]);
    expect((await calls()).slice(1)).toEqual([
      `pr merge 7 --squash --match-head-commit ${tip}`,
      "api POST issues/7/comments body=Merged with `dg pr merge` by eiki/agent, after eiki approved the merge.",
    ]);
    // コメントを書けなければマージは成功のまま警告する（ここから後の呼び出しにコメントの記録はない）
    const before = (await calls()).length;
    await failCommentCall();
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "mika" });
    expect(merged.data).toMatchObject({ action: "merge", approved_by: "mika" });
    expect(merged.warnings.join("\n")).toContain(
      "the approver (mika) could not be recorded as a comment on the PR",
    );
    expect((await calls()).slice(before).filter((c) => c.startsWith("api POST"))).toEqual([]);
  });

  it("品質ゲートを満たさない PR は、承認者を渡さなければ GATE_FAILED のままで人に聞く道を案内し、--approved-by を渡すと越えた条件を結果と PR のコメントに残してマージする（t884）", async () => {
    const { ctx, tip, calls, undraft } = await prepared(false);
    await undraft();
    // 見直しがなく、受け入れ条件に印がない。聞かずに進める流れ（--auto）でも、人の承認なしでは越えない（Core の固定）
    const auto = await rejection(runCommand(prMerge, ctx, { ticket: "t1", auto: true }));
    expect(auto!.code).toBe("GATE_FAILED");
    const unapproved = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(unapproved!.code).toBe("GATE_FAILED");
    expect(unapproved!.detail).toContain("acceptance:");
    expect(unapproved!.detail).toContain("review:");
    expect(unapproved!.detail).toContain("it always needs a person's approval (fixed in Core");
    // 人が呼んでも、承認者を渡さなければ越えない（いつも --approved-by を求め、承認者を PR に残す）
    expect((await rejection(runCommand(prMerge, asHuman(ctx), { ticket: "t1" })))!.code).toBe(
      "GATE_FAILED",
    );
    // 人に gh を打ってもらう案内は出さず、人に聞いて承認者を渡す道を案内する
    expect(unapproved!.detail).toContain("ask whether to merge anyway");
    expect(unapproved!.detail).toContain("dg pr merge t1 --approved-by human");
    expect(unapproved!.detail).toContain("check, review, fix_rounds, acceptance");
    expect(unapproved!.detail).not.toContain("ask a human to run gh pr merge");
    expect(await calls()).toEqual([]);
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    expect(merged.data).toMatchObject({
      action: "merge",
      approved_by: "eiki",
      overridden: ["acceptance", "review"],
      gate: { passed: false },
    });
    expect(await calls()).toEqual([
      `pr merge 7 --squash --match-head-commit ${tip}`,
      "api POST issues/7/comments body=Merged with `dg pr merge` by eiki/agent, after eiki approved the merge. The approval overrode these unmet quality gate conditions: acceptance, review.",
    ]);
  });

  it("回さなかっただけの検査は人に聞く道をふさがず、承認の後のマージで検査が回って通れば、越えた条件に check は入らない（t884）", async () => {
    const { ctx: first, calls, undraft } = await prepared();
    const script = path.join(path.dirname(first.repo.topLevel), "passing-override-check.sh");
    await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    await undraft();
    // 見直しがなく受け入れ条件に印がないので、承認がなければ検査は回らない（エージェントは検査を回して解消できない）
    const unapproved = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(unapproved!.code).toBe("GATE_FAILED");
    expect(unapproved!.detail).toContain("the check (actions.test) was not run");
    expect(unapproved!.detail).toContain("ask whether to merge anyway");
    expect(unapproved!.detail).toContain("dg pr merge t1 --approved-by human");
    expect(unapproved!.detail).not.toContain("does not override");
    expect(await calls()).toEqual([]);
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    expect(merged.data).toMatchObject({
      action: "merge",
      approved_by: "eiki",
      overridden: ["acceptance", "review"],
    });
    expect((await calls()).length).toBe(2);
  });

  it("書く保留がないときに rebase の途中を見つけたら、外の変更と報告せず rebase の警告を出して ready にする（t753）", async () => {
    const { ctx, calls } = await prepared();
    await passedReview(ctx);
    // 人が始めた rebase の途中を写す（印のない rebase-merge）
    const dir = (
      await git(ctx.repo.dataDir, ["rev-parse", "--git-path", "rebase-merge"])
    ).stdout.trim();
    await mkdir(path.resolve(ctx.repo.dataDir, dir), { recursive: true });
    const ready = await runCommand(prReady, ctx, { ticket: "t1" });
    expect(ready.warnings.join("\n")).toContain("A rebase started outside dg is in progress");
    expect(ready.warnings.join("\n")).not.toContain("changes made outside dg");
    expect(await calls()).toEqual(["pr ready 7"]);
  });

  it("--method・--delete-branch を省けば config の merge.method・merge.delete_branch に従い、渡せばそちらを使う（t601）", async () => {
    const { ctx: first, tip, calls, undraft } = await prepared();
    await runCommand(configSet, asHuman(first), { key: "merge.method", value: "rebase" });
    await runCommand(configSet, asHuman(first), { key: "merge.delete_branch", value: "true" });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const merged = (await runCommand(prMerge, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(merged.method).toBe("rebase");
    await runCommand(prMerge, ctx, { ticket: "t1", method: "merge", delete_branch: false });
    expect(await calls()).toEqual([
      `pr merge 7 --rebase --match-head-commit ${tip} --delete-branch`,
      `pr merge 7 --merge --match-head-commit ${tip}`,
    ]);
  });

  it("--method を省けば、チケットの base に当たる merge.base_methods の方法を merge.method より先に使い、渡せばそちらを使う（t1336）", async () => {
    const { ctx: first, tip, calls, undraft } = await prepared();
    await runCommand(configSet, asHuman(first), { key: "merge.method", value: "rebase" });
    await runCommand(configSet, asHuman(first), {
      key: "merge.base_methods",
      value: "feature/*=squash,main=merge",
    });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    expect(ctx.store.require("ticket", "t1").data.base ?? "main").toBe("main");
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const merged = (await runCommand(prMerge, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(merged.method).toBe("merge");
    await runCommand(prMerge, ctx, { ticket: "t1", method: "squash" });
    expect(await calls()).toEqual([
      `pr merge 7 --merge --match-head-commit ${tip}`,
      `pr merge 7 --squash --match-head-commit ${tip}`,
    ]);
  });

  it("--delete-branch のときは品質ゲートを通した後、gh を呼ぶ前に作業ブランチの worktree を消し、その worktree から呼べば消さずに警告する（t601）", async () => {
    const { ctx, tip, calls, undraft } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // t1 を cloneA から外し、別の worktree に checkout する
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    // その worktree から呼ぶと、自分の作業ツリーは消さない
    const inner = await openContext({ cwd: wt, actor: ctx.actor });
    const fromInside = await runCommand(prMerge, inner, { ticket: "t1", delete_branch: true });
    expect(fromInside.warnings.join("\n")).toContain("so the worktree is not deleted");
    expect(await git(main, ["worktree", "list"])).toMatchObject({
      stdout: expect.stringContaining("wt-t1"),
    });
    // main の worktree から呼ぶと消してから gh を呼ぶ
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true });
    expect(merged.warnings).toEqual([]);
    expect((await git(main, ["worktree", "list"])).stdout).not.toContain("wt-t1");
    const call = `pr merge 7 --squash --match-head-commit ${tip} --delete-branch`;
    expect(await calls()).toEqual([call, call]);
  });

  it("--delete-branch でマージすると、消した worktree とブランチを結果の removed に出す。ブランチを消さないマージには removed を付けない（t849）", async () => {
    const { ctx, undraft, deleteOnMerge } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    const kept = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false });
    expect((kept.data as PrAdvanceView).removed).toBeUndefined();
    expect(existsSync(wt)).toBe(true);
    // gh がリモートとローカルのブランチを消す
    await deleteOnMerge();
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true });
    expect(merged.warnings).toEqual([]);
    expect((merged.data as PrAdvanceView).removed).toEqual({
      worktree: wt,
      local_branch: "t1",
      remote_branch: "origin/t1",
    });
    expect(existsSync(wt)).toBe(false);
    expect((await git(main, ["branch", "--list", "t1"])).stdout.trim()).toBe("");
  });

  it("終わっていないチケットが作業ブランチを base にしている（積み上げた作業）うちは、--delete-branch でも gh に --delete-branch を渡さず、worktree とブランチを残して警告する（消すと GitHub が後の PR を閉じる。t1341）", async () => {
    const { ctx, tip, calls, undraft } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // t2 は t1 の作業ブランチを base にする（まだ着手していなくても、切る元は t1）
    await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t2", base: "t1" });
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    // gh がブランチを消すのは --delete-branch を受けたときだけなので、渡さなかったことを呼び出しの記録で確かめる
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true });
    expect(await calls()).toEqual([`pr merge 7 --squash --match-head-commit ${tip}`]);
    expect((merged.data as PrAdvanceView).removed).toEqual({
      worktree: null,
      local_branch: null,
      remote_branch: null,
    });
    expect(merged.warnings).toEqual([
      expect.stringContaining(
        "t1: work branch t1 and its worktree were not deleted, because the branch is the base of t2 (work stacked on t1)",
      ),
    ]);
    expect(merged.warnings[0]).toContain(
      `delete it by hand after that sync: git worktree remove ${wt}, git branch -D t1, git push origin --delete t1`,
    );
    expect(existsSync(wt)).toBe(true);
    expect((await git(main, ["branch", "--list", "t1"])).stdout.trim()).not.toBe("");
    expect((await git(main, ["ls-remote", "origin", "refs/heads/t1"])).stdout.trim()).not.toBe("");
  });

  it("--delete-branch で gh pr merge が失敗したら、消した作業ブランチの worktree を同じパスに戻し、エラーの detail にその扱いを出す。原因を直した後の再実行はマージできる（t643）", async () => {
    const { ctx, tip, calls, undraft, failMergeCall, allowMergeCall } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    await failMergeCall();
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GIT_ERROR");
    expect(err!.detail).toContain("the deleted worktree");
    expect(err!.detail).toContain("was restored (you can continue working)");
    // 同じパスに、作業ブランチを checkout した worktree が戻っている
    expect(existsSync(wt)).toBe(true);
    expect((await git(wt, ["branch", "--show-current"])).stdout.trim()).toBe("t1");
    expect((await git(main, ["worktree", "list"])).stdout).toContain("wt-t1");
    expect(await calls()).toEqual([]);
    // 原因を直した後は、同じ呼び方でマージでき、今度は worktree を消してから gh を呼ぶ
    await allowMergeCall();
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true });
    expect(merged.data).toMatchObject({ pr: 7, action: "merge" });
    expect(merged.warnings).toEqual([]);
    expect((await git(main, ["worktree", "list"])).stdout).not.toContain("wt-t1");
    expect(await calls()).toEqual([
      `pr merge 7 --squash --match-head-commit ${tip} --delete-branch`,
    ]);
  });

  /**
   * worktree.setup を書き、作業ブランチの worktree を main の外に用意して、gh pr merge が失敗する状態にした文脈を返す。
   * --delete-branch で呼ぶと worktree は消され、失敗で同じパスに戻る
   */
  async function setupWorktreeMergeFails(setup: string[]) {
    const { ctx: first, calls, undraft, failMergeCall, mergedThenFail } = await prepared();
    await runCommand(configSet, asHuman(first), { key: "worktree.setup", value: setup });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    await failMergeCall();
    return { ctx, main, wt, calls, mergedThenFail };
  }

  it("--delete-branch で gh pr merge が失敗して worktree を戻したら、戻した worktree で config の worktree.setup を回し直す（t643）", async () => {
    // node で印のファイルを書くだけの準備のコマンド（シェルを通さない）
    const marker = ["node", "-e", "require('node:fs').writeFileSync('setup-ran.txt', 'ok')"];
    const { ctx, main, wt, calls } = await setupWorktreeMergeFails(marker);
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true }));
    expect(err!.code).toBe("GIT_ERROR");
    expect(err!.detail).toContain("was restored (you can continue working)");
    expect(err!.detail).toContain("The setup command (node -e");
    expect(err!.detail).toContain("was also run again");
    // 印のファイルは戻した worktree の中にあり、元のクローンには無い
    expect(existsSync(path.join(wt, "setup-ran.txt"))).toBe(true);
    expect(existsSync(path.join(main, "setup-ran.txt"))).toBe(false);
    expect(await calls()).toEqual([]);
  });

  it("gh pr merge が失敗しても PR がマージ済み（MERGED）なら成功を返し、ブランチの削除の失敗を warnings に出す。worktree は戻さず、準備のコマンドも回さない（t686）", async () => {
    const marker = ["node", "-e", "require('node:fs').writeFileSync('setup-ran.txt', 'ok')"];
    const { ctx, main, wt, calls, mergedThenFail } = await setupWorktreeMergeFails(marker);
    // gh はマージを済ませたあと、ローカルのブランチの削除に失敗した状態
    await mergedThenFail();
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true });
    expect(merged.data).toMatchObject({ pr: 7, action: "merge", method: "squash" });
    expect(merged.warnings.join("\n")).toContain(
      "is merged, but gh could not delete the work branch",
    );
    expect(merged.warnings.join("\n")).toContain("gh の失敗");
    // worktree は消したまま戻さず、準備のコマンドも回していない（戻す先の worktree が無い）
    expect(existsSync(wt)).toBe(false);
    expect((await git(main, ["worktree", "list"])).stdout).not.toContain("wt-t1");
    expect(existsSync(path.join(main, "setup-ran.txt"))).toBe(false);
    expect(merged.warnings.join("\n")).not.toContain("was restored");
    expect(await calls()).toEqual([]);
  });

  it("戻した worktree で準備のコマンドが止まったら、エラーの detail に終了コードと手で回す案内を出す（t643）", async () => {
    const { ctx, wt, calls } = await setupWorktreeMergeFails([
      "node",
      "-e",
      "console.error('準備の失敗'); process.exit(3)",
    ]);
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true }));
    expect(err!.code).toBe("GIT_ERROR");
    expect(err!.detail).toContain("was restored (you can continue working)");
    expect(err!.detail).toContain("exit code 3");
    expect(err!.detail).toContain("end of stderr: 準備の失敗");
    expect(err!.detail).toContain("by hand in");
    // 戻した worktree は残っている（作業を続けられる）
    expect(existsSync(wt)).toBe(true);
    expect(await calls()).toEqual([]);
  });

  it("検査（actions.test）が通らなければ dg pr merge は GATE_FAILED で止まり、gh を呼ばず、検査に使った作業ブランチの worktree を残す（t615）", async () => {
    const { ctx: first, calls, undraft } = await prepared();
    const script = path.join(path.dirname(first.repo.topLevel), "failing-merge-check.sh");
    await writeFile(script, "#!/bin/sh\necho 落ちたテスト\nexit 1\n", { mode: 0o755 });
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // t1 を main の worktree から外し、別の worktree に checkout する（検査はその worktree で回る）
    const main = ctx.repo.topLevel;
    await git(main, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(main), "wt-t1");
    await git(main, ["worktree", "add", "-q", wt, "t1"]);
    // --delete-branch でも、品質ゲートを通らなければ worktree は消さない（消すのは通った後だけ）
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: true }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GATE_FAILED");
    expect(err!.detail).toContain("check: The check");
    expect(err!.detail).toContain("exit 1");
    expect(err!.detail).toContain("落ちたテスト");
    expect(await calls()).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect((await git(main, ["worktree", "list"])).stdout).toContain("wt-t1");
  });

  it("dg pr ready は直さなかった軽い指摘を PR の本文に書き足し、もとの本文は残す。受け入れ条件の軽い指摘は手直しに回るので書かない（t600）。gh pr view --json body・gh pr edit が Projects (classic) のエラーで落ちても、REST で読み書きして ready にする（t637）", async () => {
    const { ctx, calls, editedBody } = await prepared();
    // 雛形の push したコミットの 60 秒後の見直しは push より後になる
    const at = await afterTip(ctx, 60);
    ctx.now = () => at;
    const run = (
      await runCommand(runStart, ctx, { ticket: "t1", step: "review", agent: "claude-code" })
    ).data as Run;
    await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: [
        {
          severity: "light",
          category: "受け入れ条件の漏れ",
          cause: "implementation",
          reason: "1 つめが足りない",
        },
        {
          severity: "light",
          category: "参考節との食い違い",
          cause: "plan",
          file: "src/b.ts",
          reason: "広がり",
          fix: "節に足す",
        },
      ],
    });
    await runCommand(runFinish, ctx, { run: run.id, result: "success" });
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready.noted).toBe(1);
    const body = await editedBody();
    expect(body).toContain("## 概要\n\n元の本文");
    expect(body).toContain("## Unfixed light findings");
    expect(body).toContain("- [light] src/b.ts (参考節との食い違い): 広がり Fix: 節に足す");
    expect(body).not.toContain("1 つめが足りない");
    expect(await calls()).toEqual(["api PATCH pulls/7", "pr ready 7"]);
  });

  it("見直しを 2 回したとき、1 回目に手直しに渡さなかった軽い指摘も本文に載り、同じ文は 1 つだけ書く（t600）", async () => {
    const { ctx, calls, editedBody } = await prepared();
    await reviewRound(ctx, 60, [
      { severity: "heavy", category: "不具合", file: "src/a.ts", line: 3, reason: "型が違う" },
      { severity: "light", category: "受け入れ条件の漏れ", reason: "1 つめが足りない" },
      { severity: "light", category: "参考節との食い違い", file: "src/b.ts", reason: "広がり1" },
    ]);
    await reviewRound(ctx, 120, [
      { severity: "light", category: "参考節との食い違い", file: "src/b.ts", reason: "広がり1" },
      { severity: "light", category: "言い回し", file: "src/c.ts", reason: "2 回目の軽い" },
    ]);
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready.noted).toBe(2);
    const body = await editedBody();
    expect(body.split("[light] src/b.ts (参考節との食い違い): 広がり1").length - 1).toBe(1);
    expect(body).toContain("- [light] src/c.ts (言い回し): 2 回目の軽い");
    expect(body).not.toContain("1 つめが足りない");
    expect(body).not.toContain("型が違う");
    expect(body).toContain("## 概要\n\n元の本文");
    expect(await calls()).toEqual(["api PATCH pulls/7", "pr ready 7"]);
  });

  it("作業ブランチより前の見直しの軽い指摘は本文に載せない（t600）", async () => {
    const { ctx, editedBody } = await prepared();
    // 作業ブランチ（claim）より前の見直しの回。本文には載らない
    await reviewRound(ctx, -3600, [
      { severity: "light", category: "言い回し", reason: "前の作業" },
    ]);
    await reviewRound(ctx, 60, [{ severity: "light", category: "言い回し", reason: "今回の軽い" }]);
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready.noted).toBe(1);
    const body = await editedBody();
    expect(body).toContain("今回の軽い");
    expect(body).not.toContain("前の作業");
  });

  it("run handoff の --help は、重い指摘と受け入れ条件の文の指摘は渡さなくても手直しに行き、ほかの軽い指摘は人が頼んだときだけ渡すと示す（t1302）", () => {
    const help = runHandoff.summary;
    expect(help).toContain(
      "The heavy findings and the light findings about the wording of acceptance criteria go to the fix without it",
    );
    expect(help).toContain("use it only for other light findings that a human asked to have fixed");
    expect(help).toContain("by default they are not handed over and stay in the PR body");
  });

  it("手直しに渡す指摘は最新の見直しの一覧にあるものだけ。ないものは VALIDATION_FAILED で、一覧がなければ同じく止まる。渡した軽い指摘は手直しの文（brief --role fix）の直す指摘に入り、直したかによらず PR の本文に書かない。渡さなかった軽い指摘は本文に載る（t639）", async () => {
    const { ctx, editedBody } = await prepared();
    const none = await rejection(
      runCommand(runHandoff, ctx, {
        ticket: "t1",
        findings: [
          { severity: "light", category: "言い回し", file: "src/x.ts", reason: "一覧なし" },
        ],
      }),
    );
    expect(none!.code).toBe("VALIDATION_FAILED");
    await reviewRound(ctx, 60, [
      {
        severity: "light",
        category: "参考節との食い違い",
        file: "src/b.ts",
        reason: "渡した広がり",
      },
      { severity: "light", category: "言い回し", file: "src/c.ts", reason: "渡さなかった言い回し" },
    ]);
    const err = await rejection(
      runCommand(runHandoff, ctx, {
        ticket: "t1",
        findings: [{ severity: "light", category: "言い回し", reason: "一覧にない" }],
      }),
    );
    expect(err!.code).toBe("VALIDATION_FAILED");
    expect(err!.detail).toContain("一覧にない");
    await runCommand(runHandoff, ctx, {
      ticket: "t1",
      findings: [
        {
          severity: "light",
          category: "参考節との食い違い",
          file: "src/b.ts",
          reason: "渡した広がり",
        },
      ],
    });
    const fix = (await runCommand(brief, ctx, { ticket: "t1", role: "fix" })).data as {
      text: string;
    };
    expect(fix.text).toContain("渡した広がり");
    expect(fix.text).not.toContain("渡さなかった言い回し");
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready.noted).toBe(1);
    const body = await editedBody();
    expect(body).toContain("- [light] src/c.ts (言い回し): 渡さなかった言い回し");
    expect(body).not.toContain("渡した広がり");
  });

  it("run review-result と run handoff は片付いていない指摘をデータのブランチの reviews/<ticket>.yaml に書いて commit.mode に従って送り、Run との結び付きは手元に残す。担当を付け替えて引き継いだ別のマシンの dg next の手直しの依頼文・ticket show・dg pr ready の本文に、前の人の見直しの指摘が出る（t1247）", async () => {
    const { ctx: first, f, editedBody } = await prepared();
    await runCommand(configSet, asHuman(first), { key: "commit.mode", value: "each" });
    await runCommand(sync, first, {});
    const a = await openContext({ cwd: f.cloneA, actor: first.actor });
    const heavy = { severity: "heavy" as const, category: "不具合", file: "src/a.ts", line: 3 };
    const light = { severity: "light" as const, category: "言い回し" };
    const cause = "implementation" as const;
    const handed = { ...light, cause, file: "src/b.ts", reason: "渡した軽い指摘" };

    // マシン A：1 回目の見直し（重い指摘が残る）。軽い指摘の 1 つを手直しに渡す
    const atA = await afterTip(a, 60);
    a.now = () => atA;
    const run = (
      await runCommand(runStart, a, { ticket: "t1", step: "review", agent: "claude-code" })
    ).data as Run;
    const reviewed = await runCommand(runReviewResult, a, {
      ticket: "t1",
      findings: [
        { ...heavy, cause, reason: "前の人が見つけた重い指摘", fix: "型を直す" },
        handed,
        { ...light, cause, file: "src/c.ts", reason: "渡さなかった軽い指摘" },
      ],
    });
    expect(reviewed.write).toMatchObject({ committed: true, pushed: true });
    const handoff = await runCommand(runHandoff, a, { ticket: "t1", findings: [handed] });
    expect(handoff.write).toMatchObject({ committed: true, pushed: true });
    await runCommand(runFinish, a, { run: run.id, result: "success" });
    // Run との結び付きはこのマシンの deguboard-local にだけ置き、データのブランチの一覧には指摘と時刻だけを書く
    expect((await readReviewRounds(a.repo, "t1"))!.rounds).toMatchObject([{ run: run.id }]);
    const listed = await readFile(path.join(a.repo.dataDir, "reviews", "t1.yaml"), "utf8");
    expect(listed).toContain("前の人が見つけた重い指摘");
    expect(listed).not.toContain(run.id);
    expect(listed).not.toMatch(/session|head|run:/);

    // マシン B：別のユーザが担当を付け替えて引き継ぐ。A の deguboard-local は持たない
    const taro = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "taro" },
    });
    await runCommand(ticketUpdate, taro, { ticket: "t1", assignee: "taro/agent" });
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "-b", "t1", "origin/t1"]);
    const b = await openContext({ cwd: f.cloneB, actor: { kind: "agent", user: "taro" } });
    const atB = await afterTip(b, 120);
    b.now = () => atB;
    expect(await readReviewRounds(b.repo, "t1")).toBeUndefined();
    const step = (await runCommand(next, b, { ticket: "t1" })).data as NextStep;
    expect(step.kind).toBe("fix");
    // 手直しの依頼文に、前の人の見直しの重い指摘と手直しに渡した軽い指摘が入る
    expect(step.brief).toContain(
      "- [heavy] src/a.ts:3 (不具合): 前の人が見つけた重い指摘 Fix: 型を直す",
    );
    expect(step.brief).toContain("渡した軽い指摘");
    expect(step.brief).not.toContain("渡さなかった軽い指摘");
    const shown = (await runCommand(ticketShow, b, { ticket: "t1" })).data as TicketDetail;
    expect(shown.review_findings).toMatchObject({
      latest: [
        "[heavy] src/a.ts:3 (不具合): 前の人が見つけた重い指摘 Fix: 型を直す",
        "[light] src/b.ts (言い回し): 渡した軽い指摘",
        "[light] src/c.ts (言い回し): 渡さなかった軽い指摘",
      ],
      handed: ["[light] src/b.ts (言い回し): 渡した軽い指摘"],
      unfixed_light: ["[light] src/c.ts (言い回し): 渡さなかった軽い指摘"],
    });

    // B で手直しを push して見直し直す。dg pr ready は、A の回の直さなかった軽い指摘も本文に足す
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", "手直し"]);
    await git(f.cloneB, ["push", "-q", "origin", "t1"]);
    await reviewRound(b, 180, [{ ...light, file: "src/d.ts", reason: "2 回目の軽い指摘" }]);
    // 前の回は直さなかった軽い指摘と手直しに渡した指摘だけを残し、直した重い指摘はデータのブランチに残さない
    const kept = await readFile(path.join(b.repo.dataDir, "reviews", "t1.yaml"), "utf8");
    expect(kept).not.toContain("前の人が見つけた重い指摘");
    const ready = (await runCommand(prReady, b, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready.noted).toBe(2);
    const body = await editedBody();
    expect(body).toContain("- [light] src/c.ts (言い回し): 渡さなかった軽い指摘");
    expect(body).toContain("- [light] src/d.ts (言い回し): 2 回目の軽い指摘");
    expect(body).not.toContain("渡した軽い指摘");
    expect(body).not.toContain("前の人が見つけた重い指摘");
  });

  // 作業のブランチが続かなくなるとき（todo・done・abandoned への移動、unclaim、チケットの削除）に消し、担当の付け替えでは残す（RN-11）
  it("チケットの見直しの一覧は、unclaim と todo・abandoned・done への移動と ticket delete で消し、担当の付け替えでは残す（t1247・t1250）", async () => {
    const { ctx } = await prepared();
    const list = path.join(ctx.repo.dataDir, "reviews", "t1.yaml");
    const review = () =>
      reviewRound(ctx, 60, [{ severity: "light", category: "言い回し", reason: "軽い" }]);
    const human = asHuman(ctx);
    const claim = () =>
      runCommand(ticketClaim, ctx, {
        no_worktree: true,
        ticket: "t1",
        branch: "t1",
        no_run: true,
        approved_by: "human",
      });

    await review();
    expect(existsSync(list)).toBe(true);
    await runCommand(ticketUnclaim, ctx, { ticket: "t1" });
    expect(existsSync(list)).toBe(false);
    // 消した後の ticket show と手直しの文には、前の作業の指摘は出ない
    const shown = (await runCommand(ticketShow, ctx, { ticket: "t1" })).data as TicketDetail;
    expect(shown.review_findings).toBeNull();

    // 担当を付け替えても作業のブランチは続くので、一覧は残る。todo に戻すとブランチを外すので消す
    await claim();
    await review();
    await runCommand(ticketUpdate, human, { ticket: "t1", assignee: "taro/agent" });
    expect(existsSync(list)).toBe(true);
    await runCommand(ticketMove, human, { ticket: "t1", status: "todo" });
    expect(existsSync(list)).toBe(false);

    await claim();
    await review();
    expect(existsSync(list)).toBe(true);
    await runCommand(ticketMove, human, { ticket: "t1", status: "abandoned" });
    expect(existsSync(list)).toBe(false);

    await runCommand(ticketMove, human, { ticket: "t1", status: "todo" });
    await claim();
    await review();
    expect(existsSync(list)).toBe(true);
    await runCommand(ticketMove, human, { ticket: "t1", status: "done", override: "テスト" });
    expect(existsSync(list)).toBe(false);
    // 消したのはコミットに入る（まとめ待ちの変更として残る。commit.mode は batch）
    expect((await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout).not.toContain(
      "?? reviews",
    );

    await runCommand(ticketMove, human, { ticket: "t1", status: "todo" });
    await claim();
    await review();
    expect(existsSync(list)).toBe(true);
    await runCommand(ticketDelete, human, { ticket: "t1" });
    expect(existsSync(list)).toBe(false);
  });

  it("前の版が deguboard-local にだけ置いた一覧は、手直しの文と PR の本文に合わせて読み、次に一覧を書くときにデータのブランチへ移して手元から消す（t1247）", async () => {
    const { ctx } = await prepared();
    const at = toIsoDateTime(await afterTip(ctx, 60));
    const old = {
      severity: "light" as const,
      category: "受け入れ条件の漏れ",
      cause: "ticket" as const,
      file: null,
      line: null,
      reason: "前の版の一覧の指摘",
      fix: null,
    };
    const wording = { ...old, category: "言い回し", reason: "前の版の軽い指摘" };
    // 前の版の形：指摘の一覧を deguboard-local の回に持つ
    await putReviewRound(ctx.repo, "t1", {
      run: null,
      at,
      review: { heavy: 0, light: 2, passed: true },
      findings: [old, wording],
    });
    const list = path.join(ctx.repo.dataDir, "reviews", "t1.yaml");
    expect(existsSync(list)).toBe(false);
    const fix = (await runCommand(brief, ctx, { ticket: "t1", role: "fix" })).data as {
      text: string;
    };
    expect(fix.text).toContain("前の版の一覧の指摘");
    // 一覧を書く操作（run handoff）が、前の版の回ごとデータのブランチへ移す
    await runCommand(runHandoff, ctx, { ticket: "t1", findings: [wording] });
    const moved = await readFile(list, "utf8");
    expect(moved).toContain("前の版の一覧の指摘");
    expect((await readReviewFindings(ctx.repo, "t1"))!.rounds).toEqual([
      { at, findings: [old, wording], handed: [wording] },
    ]);
    // 手元には Run との結び付きだけが残る
    const local = (await readReviewRounds(ctx.repo, "t1"))!.rounds;
    expect(local).toEqual([{ run: null, at, review: { heavy: 0, light: 2, passed: true } }]);
  });

  it("本文の読み取りの失敗は本文を書き足せなかったと OperationError で返し、ready を呼ばない（t600）", async () => {
    const { ctx, calls, failBodyView } = await prepared();
    await reviewRound(ctx, 60, [{ severity: "light", category: "言い回し", reason: "軽い" }]);
    await failBodyView();
    const err = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GIT_ERROR");
    expect(err!.message).toContain("Could not append to the body");
    expect(err!.message).toContain("so it was not made ready");
    expect(await calls()).toEqual([]);
  });

  it("本文の書き込みの失敗は GIT_ERROR で返し、ready を呼ばない（t637）", async () => {
    const { ctx, calls, failBodyWrite } = await prepared();
    await reviewRound(ctx, 60, [{ severity: "light", category: "言い回し", reason: "軽い" }]);
    await failBodyWrite();
    const err = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GIT_ERROR");
    expect(err!.message).toContain("writing the body failed");
    expect(await calls()).toEqual([]);
  });

  it("free のチケットは見直しがなくても dg pr ready・dg pr merge が gh を呼び、受け入れ条件に印がなくても通る（t663）", async () => {
    const { ctx, tip, calls, undraft } = await prepared();
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "free" });
    const ready = (await runCommand(prReady, ctx, { ticket: "t1" })).data as PrAdvanceView;
    expect(ready).toMatchObject({ pr: 7, action: "ready" });
    expect(ready.gate).toMatchObject({ gate: "free", passed: true });
    await undraft();
    const merged = (await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false }))
      .data as PrAdvanceView;
    expect(merged).toMatchObject({ pr: 7, action: "merge", gate: { gate: "free", passed: true } });
    expect(await calls()).toEqual(["pr ready 7", `pr merge 7 --squash --match-head-commit ${tip}`]);
  });

  it("ゲートが判定した後、gh pr merge の直前に別のコミットが push されても、判定したコミットに固定した --match-head-commit を gh が拒み、マージしない（t750）", async () => {
    const { ctx, f, tip, calls, undraft, pushBeforeMerge } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // gh が比べる前に、リモートの先端が判定したコミットから進む（ゲートは判定の後に走らないので、これは gh の段で止まる）
    await pushBeforeMerge();
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false }));
    expect(err!.message).toContain("Head branch was modified");
    expect(await calls()).toEqual([]);
    const remoteTip = (await git(f.cloneA, ["ls-remote", "origin", "refs/heads/t1"])).stdout
      .trim()
      .split(/\s+/)[0];
    expect(remoteTip).not.toBe(tip);
  });

  it("low のチケットで、別の clone から fetch されずに push されて PR の先端が作業ブランチの最新と違えば、dg pr merge は head を理由に GATE_FAILED で止まる（t750）", async () => {
    const { ctx, f, calls, undraft } = await prepared();
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "low" });
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // 別の clone から push する。この clone は fetch しないので、追跡 ref（作業ブランチの最新）は古いまま
    await git(f.cloneB, ["fetch", "-q", "origin", "t1"]);
    await git(f.cloneB, ["checkout", "-q", "-B", "t1", "FETCH_HEAD"]);
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", "別の clone の作業"]);
    await git(f.cloneB, ["push", "-q", "origin", "t1"]);
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GATE_FAILED");
    expect(err!.detail).toContain("head: PR #7's head");
    expect(err!.detail).toContain("is not the latest commit of the work branch");
    expect(await calls()).toEqual([]);
  });

  it("main が進んだ後の dg pr merge は、承認があっても base を理由に GATE_FAILED で止まり、main を取り込んで push し直した先端に固定してマージする（t1152）", async () => {
    const { ctx, f, tip, calls, undraft } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    // 別の clone が main を進める
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await writeFile(path.join(f.cloneB, "main.txt"), "main\n");
    await git(f.cloneB, ["add", "--", "main.txt"]);
    await git(f.cloneB, ["commit", "-q", "-m", "main を進める"]);
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:main"]);
    for (const approved_by of [undefined, "human"]) {
      const err = await rejection(
        runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false, approved_by }),
      );
      expect(err).toBeInstanceOf(OperationError);
      expect(err!.code).toBe("GATE_FAILED");
      expect(err!.detail).toContain("base: The latest commit of the work branch");
      expect(err!.detail).toContain("Merge base into the work branch, push, and judge again");
      expect(err!.detail).toContain("A person's approval does not override base");
    }
    expect(await calls()).toEqual([]);
    // 取り込んだだけのマージコミットを push する（前の見直しは数えたまま）
    await git(f.cloneA, ["merge", "-q", "--no-edit", "origin/main"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    const merged = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    expect(merged).not.toBe(tip);
    const view = (await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false }))
      .data as PrAdvanceView;
    expect(view.gate).toMatchObject({ passed: true, sha: merged });
    expect(await calls()).toEqual([`pr merge 7 --squash --match-head-commit ${merged}`]);
  });

  const notForwarded = (warnings: string[]) =>
    warnings.filter((w) => w.startsWith("Local main was not fast-forwarded"));

  it("dg pr merge はマージの後に base を取り込み、base を checkout した worktree がなければローカルの base の ref だけを早送りして、進めたものを base_updated に返す（t1315）", async () => {
    const { ctx, f, tip, undraft, advanceMainOnMerge } = await prepared();
    await passedReview(ctx);
    await undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const rev = async (ref: string) => (await git(f.cloneA, ["rev-parse", ref])).stdout.trim();
    const before = await rev("refs/heads/main");
    expect(before).not.toBe(tip);
    // リモートの base が進まないマージ（偽の gh の既定）では、進めるものがないので null で、警告もしない
    const same = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false });
    expect((same.data as PrAdvanceView).base_updated).toBeNull();
    expect(notForwarded(same.warnings)).toEqual([]);
    await advanceMainOnMerge();
    const merged = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false });
    expect((merged.data as PrAdvanceView).base_updated).toEqual({
      branch: "main",
      from: before,
      to: tip,
      worktree: null,
    });
    expect(notForwarded(merged.warnings)).toEqual([]);
    expect(await rev("refs/heads/main")).toBe(tip);
    expect(await rev("refs/remotes/origin/main")).toBe(tip);
    // 呼んだ作業ツリー（t1 を checkout している）には触れない
    expect(await rev("HEAD")).toBe(tip);
    expect((await git(f.cloneA, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  it("merge.update_base が false（個人の設定でも）ならローカルの base に触れない。未 push のコミット・rebase の途中・worktree の変更との重なりでは何も変えず、マージは成功のまま理由と手で進めるコマンドを警告する。早送りできれば base の worktree で ff-only で進める（t1315）", async () => {
    const { ctx: first, f, calls, undraft, advanceMainOnMerge } = await prepared();
    // マージで base に入るファイル（worktree の変更と重なるかを見る）
    await writeFile(path.join(f.cloneA, "work.txt"), "作業\n");
    await git(f.cloneA, ["add", "--", "work.txt"]);
    await git(f.cloneA, ["commit", "-q", "-m", "ファイルを足す"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    const wt = path.join(f.root, "wt-main");
    await git(f.cloneA, ["worktree", "add", "-q", wt, "main"]);
    const rev = async (ref: string) => (await git(wt, ["rev-parse", ref])).stdout.trim();
    const before = await rev("HEAD");
    await runCommand(configSet, asHuman(first), {
      key: "merge.update_base",
      value: "false",
      local: true,
    });
    const off = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    expect(off.config.merge.update_base).toBe(false);
    await passedReview(off);
    await undraft();
    await runCommand(ticketCheck, off, { ticket: "t1", items: [1] });
    await advanceMainOnMerge();
    const merge = async (ctx: CommandContext) => {
      const r = await runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false });
      return { data: r.data as PrAdvanceView, warnings: notForwarded(r.warnings) };
    };

    // false：リモートの base が進んでも、ローカルの base に触れない
    const untouched = await merge(off);
    expect(untouched.data.base_updated).toBeNull();
    expect(untouched.warnings).toEqual([]);
    expect(await rev("refs/heads/main")).toBe(before);

    await runCommand(configSet, asHuman(off), {
      key: "merge.update_base",
      value: "true",
      local: true,
    });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });

    // ローカルの base に未 push のコミットがある
    await git(wt, ["commit", "-q", "--allow-empty", "-m", "手元のコミット"]);
    const local = await rev("HEAD");
    const diverged = await merge(ctx);
    expect(diverged.data).toMatchObject({ action: "merge", base_updated: null });
    expect(diverged.warnings).toHaveLength(1);
    expect(diverged.warnings[0]).toContain("unpushed commits");
    expect(diverged.warnings[0]).toContain(`git -C ${wt} rebase origin/main`);
    expect(await rev("refs/heads/main")).toBe(local);

    // base を rebase している途中（HEAD が外れ、git の一覧は main を checkout していると答えない）
    await rejection(git(wt, ["rebase", "-q", "--exec", "false", "HEAD~1"]));
    expect((await git(wt, ["branch", "--show-current"])).stdout.trim()).toBe("");
    const rebasing = await merge(ctx);
    expect(rebasing.data.base_updated).toBeNull();
    expect(rebasing.warnings).toHaveLength(1);
    expect(rebasing.warnings[0]).toContain(`main is being rebased in ${wt}`);
    expect(await rev("refs/heads/main")).toBe(local);
    await git(wt, ["rebase", "--abort"]);
    await git(wt, ["reset", "-q", "--hard", before]);

    // 進むファイルと重なる、コミットしていない変更がある（git が拒む）
    await writeFile(path.join(wt, "work.txt"), "手元\n");
    const overlap = await merge(ctx);
    expect(overlap.data.base_updated).toBeNull();
    expect(overlap.warnings).toHaveLength(1);
    expect(overlap.warnings[0]).toContain(`git -C ${wt} merge --ff-only origin/main`);
    expect(await rev("HEAD")).toBe(before);
    expect(await readFile(path.join(wt, "work.txt"), "utf8")).toBe("手元\n");
    await rm(path.join(wt, "work.txt"));

    // 早送りできる：worktree の作業ツリーごと進み、重ならない変更は残る
    await writeFile(path.join(wt, "memo.txt"), "手元のメモ\n");
    const advanced = await merge(ctx);
    expect(advanced.data.base_updated).toEqual({
      branch: "main",
      from: before,
      to: tip,
      worktree: wt,
    });
    expect(advanced.warnings).toEqual([]);
    expect(await rev("HEAD")).toBe(tip);
    expect((await git(wt, ["branch", "--show-current"])).stdout.trim()).toBe("main");
    expect(await readFile(path.join(wt, "work.txt"), "utf8")).toBe("作業\n");
    expect((await git(wt, ["status", "--porcelain"])).stdout.trim()).toBe("?? memo.txt");
    // どの回もマージは成功している
    expect(await calls()).toHaveLength(5);
  });

  it("free のチケットで gh が PR の先端を返さなければ、dg pr merge は理由を head: で示して GATE_FAILED で止まる（判定できる条件がなくても理由が空にならない。t750）", async () => {
    const { ctx, calls, undraft, withoutHead } = await prepared();
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t1", gate: "free" });
    await undraft();
    await withoutHead();
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", delete_branch: false }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("GATE_FAILED");
    expect(err!.detail).toContain("head: cannot read the PR head commit from gh");
    expect(await calls()).toEqual([]);
  });
});

describe("全体の検査が通った秒数の記録（full_check。TK-18。t1357）", () => {
  /**
   * 呼ぶたびに step 秒ずつ進む時計。渡した時刻を handed に残す。検査のコマンドの前後で 1 回ずつ読むので、測った秒数は step になる。
   * 記録の時刻は、Date.now() を別に読んで比べず、この時計が渡した値と比べる
   */
  function steppingClock(start: Date, step: number) {
    const handed: string[] = [];
    let n = 0;
    const now = () => {
      const at = new Date(start.getTime() + step * 1000 * n++);
      handed.push(toIsoDateTime(at));
      return at;
    };
    return { now, handed };
  }

  /**
   * actions.test に、回るたびに回数のファイルに 1 行足して exit-code のファイルの値で終わる台本を置き、開き直した文脈。
   * extra はほかに書く config（review.mode など）。during は、終わる前に台本が回すシェルの行（検査の間に起きることを写す）
   */
  async function withCheck(
    first: CommandContext,
    root: string,
    extra: Record<string, string> = {},
    during = "",
  ) {
    const script = path.join(root, "full-check.sh");
    const count = path.join(root, "full-check-count");
    const code = path.join(root, "full-check-exit-code");
    await writeFile(code, "0");
    await writeFile(
      script,
      `#!/bin/sh\necho run >> '${count}'\n${during}\nexit $(cat '${code}')\n`,
      { mode: 0o755 },
    );
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    for (const [key, value] of Object.entries(extra))
      await runCommand(configSet, asHuman(first), { key, value });
    const ctx = await openContext({ cwd: first.repo.topLevel, actor: first.actor });
    const runs = async () =>
      (await readFile(count, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
    const setCode = (n: number) => writeFile(code, String(n));
    const stored = async () => {
      await ctx.store.rescan();
      return ctx.store.require("ticket", "t1").data;
    };
    return { ctx, runs, setCode, stored };
  }

  it("dg pr ready・dg pr merge は、全体の検査を実際に回して通った回の秒数・コミット・時刻をチケットに記録し、ほかの clone の ticket show・ticket list でも読める。覚えた結果を使った回・dg gate --only check・落ちた回は記録を変えない", async () => {
    const p = await prepared();
    const { ctx, runs, setCode, stored } = await withCheck(p.ctx, p.f.root);
    await passedReview(ctx);
    const before = await stored();
    expect(before.full_check).toBeUndefined();

    // ready が検査を回して通る：その 1 回を記録する。updated_at は変えない（後から足す計測の値）
    const clock = steppingClock(await afterTip(ctx, 120), 7);
    ctx.now = clock.now;
    const ready = await runCommand(prReady, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect(ready.warnings).toEqual([]);
    expect(ready.write).toBeDefined();
    const first = (await stored()).full_check!;
    expect(first).toEqual({ seconds: 7, commit: p.tip, at: expect.any(String) });
    expect(clock.handed).toContain(first.at);
    expect((await stored()).updated_at).toBe(before.updated_at);

    // ほかの clone（このマシンの deguboard-local を持たない）でも、取り込めば読める
    await runCommand(sync, ctx, {});
    const other = await openContext({
      cwd: p.f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "taro" },
    });
    await runCommand(sync, other, {});
    const shown = (await runCommand(ticketShow, other, { ticket: "t1" })).data as TicketDetail;
    expect(shown.full_check).toEqual(first);
    const rows = (await runCommand(ticketList, other, {})).data as TicketRow[];
    expect(rows.find((r) => r.id === "t1")?.full_check).toEqual(first);

    // 同じコミットの ready は覚えた結果を使う（回さない）：記録を変えない
    await runCommand(prReady, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect((await stored()).full_check).toEqual(first);

    // 新しいコミット。dg gate --only check は、全体の検査を回して通っても（見直しの前の検査は未設定）記録を変えない
    await git(p.f.cloneA, ["commit", "-q", "--allow-empty", "-m", "直し"]);
    const only = (await runCommand(gate, ctx, { ticket: "t1", only: "check" })).data as GateView;
    expect(only.passed).toBe(true);
    expect(only.conditions[0]!.detail).toContain("The check (actions.test:");
    expect(await runs()).toBe(2);
    expect((await stored()).full_check).toEqual(first);

    // さらに新しいコミットを push して見直す。merge の検査が落ちた回は記録を変えない
    await git(p.f.cloneA, ["commit", "-q", "--allow-empty", "-m", "直し 2"]);
    await git(p.f.cloneA, ["push", "-q", "origin", "t1"]);
    const tip = (await git(p.f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    await passedReview(ctx);
    await p.undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    await setCode(1);
    const failed = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(failed!.code).toBe("GATE_FAILED");
    expect(await runs()).toBe(3);
    expect((await stored()).full_check).toEqual(first);

    // 通れば、その回（新しい先端）で書き換える
    await setCode(0);
    const later = steppingClock(await afterTip(ctx, 300), 11);
    ctx.now = later.now;
    const merged = await runCommand(prMerge, ctx, { ticket: "t1" });
    expect(await runs()).toBe(4);
    expect(merged.write).toBeDefined();
    const last = (await stored()).full_check!;
    expect(last).toEqual({ seconds: 11, commit: tip, at: expect.any(String) });
    expect(later.handed).toContain(last.at);
  });

  it("dg の外の変更があって記録を書けなくても、dg pr ready は止まらずに警告で知らせる", async () => {
    const p = await prepared();
    const { ctx, runs, stored } = await withCheck(p.ctx, p.f.root);
    await passedReview(ctx);
    // dg の外でデータの worktree を書き換える（コミットしない）
    await writeFile(path.join(ctx.repo.dataDir, "outside.txt"), "dg の外\n");
    const ready = await runCommand(prReady, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect(ready.warnings.join("\n")).toContain("full_check could not be recorded on t1");
    expect((await stored()).full_check).toBeUndefined();
    expect(await p.calls()).toEqual(["pr ready 7"]);
  });

  // 出力の warnings は返す書き込みの警告しか拾わないので、保留の見直しの記録を書いて返すときも、秒数の書き込みの警告を落とさない
  /**
   * 秒数の書き込みにだけ警告を出させた文脈：まとめ待ちの変更を作り、書き込みのたびにコミットする文脈を開く。
   * 先の書き込み（full_check）がまとめ待ちの変更を先にコミットして警告し、後の書き込みは警告しない。
   * 見直しは Run のない結果（保留）で置き、ゲートが見直しとして数え、呼んだコマンドが閉じた Run として書く
   */
  async function pendingBeforeRecord(extra: Record<string, string> = {}) {
    const p = await prepared();
    const { stored } = await withCheck(p.ctx, p.f.root, extra);
    const local = async (value: string) =>
      runCommand(configSet, asHuman(p.ctx), { key: "commit.mode", value, local: true });
    await local("batch");
    const batch = await openContext({ cwd: p.f.cloneA, actor: p.ctx.actor });
    await runCommand(ticketUpdate, asHuman(batch), { ticket: "t1", priority: "high" });
    await local("each");
    const ctx = await openContext({ cwd: p.f.cloneA, actor: p.ctx.actor });
    await putReviewRound(ctx.repo, "t1", {
      run: null,
      at: toIsoDateTime(await afterTip(ctx, 60)),
      review: { heavy: 0, light: 0, passed: true },
    });
    return { p, ctx, stored };
  }
  const PENDING = "Committed the pending changes first";

  // 出力の warnings は返す書き込みの警告しか拾わないので、ほかの書き込みを返すときも、秒数の書き込みの警告を落とさない
  it("保留の見直しの記録の書き込みを返すときも、dg pr ready は full_check の書き込みの警告を出力の warnings に出す（t1374）", async () => {
    const { p, ctx, stored } = await pendingBeforeRecord();
    const result = await runCommand(prReady, ctx, { ticket: "t1" });
    expect((result.data as PrAdvanceView).reviews_recorded).toHaveLength(1);
    expect(result.warnings.filter((w) => w === PENDING)).toHaveLength(1);
    expect((await stored()).full_check).toMatchObject({ commit: p.tip });
    expect(await p.calls()).toEqual(["pr ready 7"]);
  });

  it("移動の書き込みを返す dg ready（review.mode: local）も、full_check の書き込みの警告を出力の warnings に出す（t1374）", async () => {
    const { p, ctx, stored } = await pendingBeforeRecord({ "review.mode": "local" });
    const result = await runCommand(ready, ctx, { ticket: "t1" });
    expect((result.data as ReadyView).reviews_recorded).toHaveLength(1);
    expect(result.warnings.filter((w) => w === PENDING)).toHaveLength(1);
    const ticket = await stored();
    expect(ticket.status).toBe("review");
    expect(ticket.full_check).toMatchObject({ commit: p.tip });
  });

  /** 品質ゲートを通る状態（見直し済み・draft でない・受け入れ条件に印）で、偽の gh がマージの時点の full_check を見る */
  async function mergeableWithProbe(free: boolean) {
    const p = await prepared(free);
    const checked = await withCheck(p.ctx, p.f.root);
    await passedReview(checked.ctx);
    await p.undraft();
    await runCommand(ticketCheck, checked.ctx, { ticket: "t1", items: [1] });
    await p.probeFullCheckOnMerge(path.join(checked.ctx.repo.dataDir, "tickets", "t1.md"));
    return { p, ...checked };
  }
  const BEFORE_MERGE = "full_check before merge";

  // ゲートは検査の後に base を読み直すが、gh pr merge が固定するのは PR の先端だけ。読み直しから gh までの間にデータの
  // fetch・コミット・push を挟むと、その間に動いた base との組み合わせを検査しないままマージする幅が広がる
  it("dg pr merge は、秒数の記録を gh pr merge を呼んだ後に書く（ゲートの判定とマージの間にチケットを書かない）", async () => {
    const { p, ctx, runs, stored } = await mergeableWithProbe(true);
    const mergeCall = `pr merge 7 --squash --match-head-commit ${p.tip}`;
    const clock = steppingClock(await afterTip(ctx, 300), 9);
    ctx.now = clock.now;
    const merged = await runCommand(prMerge, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect(merged.warnings).toEqual([]);
    expect(merged.write).toBeDefined();
    // gh が呼ばれた時点では、まだ書かれていない
    expect(await p.calls()).toEqual([mergeCall]);
    expect((await stored()).full_check).toEqual({
      seconds: 9,
      commit: p.tip,
      at: expect.any(String),
    });
    // 書いた後に呼べば、偽の gh はその 1 行を残す（上の確かめが見ているものが、書き込みであることの確かめ）
    await runCommand(prMerge, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect(await p.calls()).toEqual([mergeCall, BEFORE_MERGE, mergeCall]);
  });

  it("dg pr merge が承認がなくて止まったとき・gh がマージしなかったときも、回して通った回を記録する（次は覚えた結果を使うので、測り直せない）", async () => {
    const asked = await mergeableWithProbe(false);
    const rejected = await rejection(runCommand(prMerge, asked.ctx, { ticket: "t1" }));
    expect(rejected!.code).toBe("TRANSITION_REJECTED");
    expect(await asked.runs()).toBe(1);
    expect(await asked.p.calls()).toEqual([]);
    expect((await asked.stored()).full_check).toMatchObject({ commit: asked.p.tip });

    const failing = await mergeableWithProbe(true);
    await failing.p.failMergeCall();
    const failed = await rejection(runCommand(prMerge, failing.ctx, { ticket: "t1" }));
    expect(failed).toBeDefined();
    expect(await failing.runs()).toBe(1);
    // 失敗した gh の呼び出しの時点でも、まだ書かれていない（偽の gh は失敗する前に見る）
    expect(await failing.p.calls()).toEqual([]);
    expect((await failing.stored()).full_check).toMatchObject({ commit: failing.p.tip });
  });

  it("PR を使わない形（review.mode: local）の dg ready も、回して通った回を記録して review に進める", async () => {
    const p = await prepared(false);
    const { ctx, runs, stored } = await withCheck(p.ctx, p.f.root, { "review.mode": "local" });
    expect(ctx.repo.reviewMode).toBe("local");
    await passedReview(ctx);
    const clock = steppingClock(await afterTip(ctx, 120), 5);
    ctx.now = clock.now;
    const result = await runCommand(ready, ctx, { ticket: "t1" });
    expect(await runs()).toBe(1);
    expect(result.warnings).toEqual([]);
    const ticket = await stored();
    expect(ticket.status).toBe("review");
    expect(ticket.full_check).toEqual({ seconds: 5, commit: p.tip, at: expect.any(String) });
    expect(clock.handed).toContain(ticket.full_check!.at);
  });

  // 検査はほかの条件をすべて満たすか越えるときだけ回るので、検査が通った後に落ちるのは、検査の後に読み直す base が進んだとき。
  // 受け入れ条件は印を付けずに人の承認で越え、越えられない base で落ちることも確かめる
  it("dg pr merge は、全体の検査が通った後に、検査の間に進んだ base で GATE_FAILED になっても、回して通った回を記録する。gh は呼ばない", async () => {
    const p = await prepared();
    // 検査の間に main を進めるコミットを、別の clone に用意しておく（台本が検査の中で push する）
    await git(p.f.cloneB, ["fetch", "-q", "origin"]);
    await git(p.f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await git(p.f.cloneB, ["commit", "-q", "--allow-empty", "-m", "main を進める"]);
    const moved = (await git(p.f.cloneB, ["rev-parse", "HEAD"])).stdout.trim();
    const { ctx, runs, stored } = await withCheck(
      p.ctx,
      p.f.root,
      {},
      `git -C '${p.f.cloneB}' push -q origin HEAD:main`,
    );
    await passedReview(ctx);
    await p.undraft();
    const clock = steppingClock(await afterTip(ctx, 300), 13);
    ctx.now = clock.now;
    const failed = await rejection(
      runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" }),
    );
    expect(failed!.code).toBe("GATE_FAILED");
    expect(failed!.detail).toContain("base: ");
    expect(failed!.detail).toContain("acceptance: ");
    expect(failed!.detail).not.toContain("check: ");
    expect(await runs()).toBe(1);
    expect((await git(p.f.cloneA, ["ls-remote", "origin", "refs/heads/main"])).stdout).toContain(
      moved,
    );
    expect(await p.calls()).toEqual([]);
    const recorded = (await stored()).full_check!;
    expect(recorded).toEqual({ seconds: 13, commit: p.tip, at: expect.any(String) });
    expect(clock.handed).toContain(recorded.at);
  });

  // dg pr merge は gh の後に書くので、チケットを読み直すのは gh の後だけ（ready・dg ready・dg merge は書いた後もチケットを読む）
  it("検査の間にチケットが消えて記録を書けなくても、dg pr merge は止まらずにマージし、警告で知らせる", async () => {
    const p = await prepared();
    const started = path.join(p.f.root, "check-started");
    const deleted = path.join(p.f.root, "ticket-deleted");
    // 台本は、始まった印を置き、テストがチケットを消し終えるまで待つ（待ちきれなければ落ちる）
    const { ctx, runs } = await withCheck(
      p.ctx,
      p.f.root,
      {},
      [
        `touch '${started}'`,
        "i=0",
        `while [ ! -f '${deleted}' ]; do i=$((i+1)); [ $i -gt 300 ] && exit 9; sleep 0.05; done`,
      ].join("\n"),
    );
    await passedReview(ctx);
    await p.undraft();
    await runCommand(ticketCheck, ctx, { ticket: "t1", items: [1] });
    const running = runCommand(prMerge, ctx, { ticket: "t1" });
    for (let i = 0; i < 300 && !existsSync(started); i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(started)).toBe(true);
    // ほかの dg が検査の間にチケットを消す（同じ clone の別の呼び出し）
    const other = await openContext({ cwd: p.f.cloneA, actor: { kind: "human", user: "eiki" } });
    await runCommand(ticketDelete, other, { ticket: "t1" });
    await writeFile(deleted, "1");
    const result = await running;
    expect(await runs()).toBe(1);
    expect(result.warnings.join("\n")).toContain(
      "full_check could not be recorded on t1 (t1 no longer exists)",
    );
    expect(await p.calls()).toEqual([`pr merge 7 --squash --match-head-commit ${p.tip}`]);
  });
});

describe("dg pr ready・dg pr merge の権限（境目の decide。WF-1）", () => {
  /** 品質ゲートを通る状態（見直し済み・draft でない・受け入れ条件に印）にする */
  async function mergeable() {
    const p = await prepared(false);
    await passedReview(p.ctx);
    await p.undraft();
    await runCommand(ticketCheck, p.ctx, { ticket: "t1", items: [1] });
    const human = await openContext({ cwd: p.f.cloneA, actor: { kind: "human", user: "eiki" } });
    return { ...p, human };
  }
  const setBoundary = (ctx: CommandContext, from: string, to: string, decide: string) =>
    runCommand(workflowSet, asHuman(ctx), {
      definition: overTestWorkflow({ boundaries: [{ from, to, decide }] }),
    });
  const mergeCall = (tip: string) => `pr merge 7 --squash --match-head-commit ${tip}`;

  it("review → done が ask_unless_auto（土台の Workflow の値）：エージェントのマージは --approved-by がなければ拒否され gh を呼ばず、付ければ通る。人は聞かずに通る", async () => {
    const { ctx, human, tip, calls } = await mergeable();
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe("TRANSITION_REJECTED");
    expect(err!.message).toContain("asks for a person's approval for merging the PR of t1");
    expect(err!.message).toContain("ask_unless_auto");
    expect(err!.detail).toContain("--approved-by human");
    expect(await calls()).toEqual([]);
    const approved = await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    expect(approved.data).toMatchObject({ action: "merge", approved_by: "eiki" });
    const byHuman = await runCommand(prMerge, human, { ticket: "t1" });
    expect(byHuman.data).toMatchObject({ action: "merge", approved_by: null });
    expect((await calls()).filter((c) => c.startsWith("pr merge"))).toEqual([
      mergeCall(tip),
      mergeCall(tip),
    ]);
  });

  it("ask_unless_auto は --auto のときだけ聞かずに通り、承認者にエージェントを PR のコメントに残す。always_ask と anyone の --auto は拒否され、always_ask は --approved-by が要る", async () => {
    const { ctx, human, tip, calls } = await mergeable();
    const auto = await runCommand(prMerge, ctx, { ticket: "t1", auto: true });
    expect(auto.data).toMatchObject({ action: "merge", approved_by: "eiki/agent" });
    expect(await calls()).toEqual([
      mergeCall(tip),
      "api POST issues/7/comments body=Merged with `dg pr merge` by eiki/agent, without asking a person (--auto, where the Workflow's value is ask_unless_auto; the approver is recorded as eiki/agent).",
    ]);
    // --auto はエージェントのもので、人の承認（--approved-by）とは一緒に渡せない。どちらも gh を呼ぶ前に止まる
    const byHuman = await rejection(runCommand(prMerge, human, { ticket: "t1", auto: true }));
    expect(byHuman!.code).toBe("VALIDATION_FAILED");
    const both = await rejection(
      runCommand(prMerge, ctx, { ticket: "t1", auto: true, approved_by: "human" }),
    );
    expect(both!.code).toBe("VALIDATION_FAILED");
    expect(both!.message).toContain("--auto cannot be combined with --approved-by");
    await setBoundary(ctx, "review", "done", "always_ask");
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(err!.code).toBe("TRANSITION_REJECTED");
    expect(err!.message).toContain("always_ask");
    // always_ask の案内は --auto を勧めない
    expect(err!.detail).not.toContain("--auto");
    const asked = await rejection(runCommand(prMerge, ctx, { ticket: "t1", auto: true }));
    expect(asked!.code).toBe("TRANSITION_REJECTED");
    expect(asked!.message).toContain(
      // t1 は in_progress のまま（照合していない）なので、手前の境目（anyone）の値も並ぶ
      "--auto goes ahead without asking only where the value is ask_unless_auto, and merging the PR of t1 is not such a place (boundaries in_progress → review, review → done: anyone, always_ask)",
    );
    expect(asked!.detail).toContain("--auto never skips this approval");
    await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    // 聞かない値（anyone）に付けた --auto も拒否する（聞かずに進めるのを ask_unless_auto の場面に限る）
    await setBoundary(ctx, "review", "done", "anyone");
    const free = await rejection(runCommand(prMerge, ctx, { ticket: "t1", auto: true }));
    expect(free!.code).toBe("TRANSITION_REJECTED");
    expect(free!.detail).toContain("run the command again without --auto");
    expect((await calls()).filter((c) => c.startsWith("pr merge"))).toEqual([
      mergeCall(tip),
      mergeCall(tip),
    ]);
  });

  it("human_only はエージェントを --approved-by があっても拒否し、anyone と agent_only は聞かずに通す。agent_only は人を拒否し、人は --override の理由で越えて理由が PR のコメントに残る。エージェントの --override は値によらず拒否される", async () => {
    const { ctx, human, tip, calls } = await mergeable();
    await setBoundary(ctx, "review", "done", "human_only");
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" }));
    expect(err!.code).toBe("TRANSITION_REJECTED");
    expect(err!.message).toContain("limits merging the PR of t1 to a person");
    expect(await calls()).toEqual([]);
    for (const decide of ["anyone", "agent_only"]) {
      await setBoundary(ctx, "review", "done", decide);
      expect((await runCommand(prMerge, ctx, { ticket: "t1" })).data).toMatchObject({
        approved_by: null,
      });
    }
    expect(await calls()).toEqual([mergeCall(tip), mergeCall(tip)]);

    // review → done は上の繰り返しの最後の agent_only のまま。ここから後の呼び出しだけを見る
    const before = (await calls()).length;
    const since = async () => (await calls()).slice(before);
    await human.store.rescan();
    const byHuman = await rejection(runCommand(prMerge, human, { ticket: "t1" }));
    expect(byHuman!.code).toBe("TRANSITION_REJECTED");
    expect(byHuman!.message).toContain("leaves merging the PR of t1 to an agent");
    expect(byHuman!.detail).toContain("--override");
    const byAgent = await rejection(
      runCommand(prMerge, ctx, { ticket: "t1", override: "急ぎ", approved_by: "human" }),
    );
    expect(byAgent!.code).toBe("TRANSITION_REJECTED");
    expect(byAgent!.message).toContain("--override is for a person only");
    expect(await since()).toEqual([]);
    const forced = await runCommand(prMerge, human, { ticket: "t1", override: "緊急の修正" });
    expect(forced.data).toMatchObject({ action: "merge", approved_by: null });
    expect(await since()).toEqual([
      mergeCall(tip),
      "api POST issues/7/comments body=Merged with `dg pr merge` by eiki. eiki forced it with --override: 緊急の修正",
    ]);
  });

  it("飛ばすマージ（in_progress のままのチケット）は、間の境目（in_progress → review）の値も効く", async () => {
    const { ctx, tip, calls } = await mergeable();
    // t1 は in_progress（照合していない）。review → done は ask_unless_auto だが、手前の境目が always_ask なので --auto は効かない
    await setBoundary(ctx, "in_progress", "review", "always_ask");
    const auto = await rejection(runCommand(prMerge, ctx, { ticket: "t1", auto: true }));
    expect(auto!.code).toBe("TRANSITION_REJECTED");
    expect(auto!.message).toContain("is not such a place");
    const err = await rejection(runCommand(prMerge, ctx, { ticket: "t1" }));
    expect(err!.code).toBe("TRANSITION_REJECTED");
    expect(err!.message).toContain("in_progress → review, review → done: always_ask");
    await runCommand(prMerge, ctx, { ticket: "t1", approved_by: "human" });
    expect((await calls()).filter((c) => c.startsWith("pr merge"))).toEqual([mergeCall(tip)]);
  });

  it("pr ready は in_progress → review の decide で判定し、承認者を PR のコメントに残す。品質ゲートを満たさなければ先に GATE_FAILED を返す", async () => {
    const { ctx, calls } = await prepared(false);
    await setBoundary(ctx, "in_progress", "review", "always_ask");
    // 見直しがまだ：承認を求める前に、満たさない条件を返す
    expect((await rejection(runCommand(prReady, ctx, { ticket: "t1" })))!.code).toBe("GATE_FAILED");
    await passedReview(ctx);
    const err = await rejection(runCommand(prReady, ctx, { ticket: "t1" }));
    expect(err!.code).toBe("TRANSITION_REJECTED");
    expect(err!.message).toContain("taking the PR of t1 out of draft");
    expect(await calls()).toEqual([]);
    const ready = await runCommand(prReady, ctx, { ticket: "t1", approved_by: "human" });
    expect(ready.data).toMatchObject({ action: "ready" });
    expect(await calls()).toEqual([
      "pr ready 7",
      "api POST issues/7/comments body=Made ready with `dg pr ready` by eiki/agent, after eiki approved the ready.",
    ]);
    await setBoundary(ctx, "in_progress", "review", "human_only");
    expect((await rejection(runCommand(prReady, ctx, { ticket: "t1" })))!.code).toBe(
      "TRANSITION_REJECTED",
    );
  });
});

describe("PR を使わない形の dg ready（review.mode: local。t1241）", () => {
  /** review.mode を local にして開き直した文脈（土台の Workflow。in_progress → review は anyone）。偽の gh の記録で gh を呼ばないことを見る */
  async function local() {
    const p = await prepared(false);
    await runCommand(configSet, asHuman(p.ctx), { key: "review.mode", value: "local" });
    const ctx = await openContext({ cwd: p.f.cloneA, actor: p.ctx.actor });
    expect(ctx.repo.reviewMode).toBe("local");
    const human = await openContext({ cwd: p.f.cloneA, actor: { kind: "human", user: "eiki" } });
    const status = async () => {
      await ctx.store.rescan();
      return ctx.store.require("ticket", "t1").data.status;
    };
    const subject = async () =>
      (await git(ctx.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
    return { ...p, ctx, human, status, subject };
  }
  const setBoundary = (ctx: CommandContext, from: string, to: string, decide: string) =>
    runCommand(workflowSet, asHuman(ctx), {
      definition: overTestWorkflow({ boundaries: [{ from, to, decide }] }),
    });

  it("pr の形のボードでは、ゲートを判定する前に REJECTED で拒み、dg pr ready を案内する", async () => {
    const { ctx, calls } = await prepared();
    const err = await rejection(runCommand(ready, ctx, { ticket: "t1" }));
    expect(err!.code).toBe("REJECTED");
    expect(err!.message).toContain("use dg pr ready t1");
    expect(ctx.store.require("ticket", "t1").data.status).toBe("in_progress");
    expect(await calls()).toEqual([]);
  });

  it("品質ゲートを満たさなければ GATE_FAILED で条件と理由を返してチケットを書き換えず、満たせば gh を呼ばずに review に進める。review のチケットは REJECTED で拒む", async () => {
    const { ctx, status, calls } = await local();
    const failed = await rejection(runCommand(ready, ctx, { ticket: "t1" }));
    expect(failed!.code).toBe("GATE_FAILED");
    expect(failed!.message).toBe(
      "t1 does not meet the quality gate (dg gate t1 --for ready), so t1 is not moved to review",
    );
    expect(failed!.detail).toContain("review:");
    expect(failed!.detail).toContain("dg ticket move t1 review");
    expect(await status()).toBe("in_progress");
    await passedReview(ctx);
    const done = (await runCommand(ready, ctx, { ticket: "t1" })).data as ReadyView;
    expect(done).toMatchObject({
      ticket: "t1",
      status: "review",
      from: "in_progress",
      gate: { for: "ready", passed: true, pr: null },
      reviews_recorded: [],
      approved_by: null,
    });
    expect(await status()).toBe("review");
    // 照合は PR を読まないので review を in_progress に戻さない（branch_exists のきっかけは後ろを指す）
    await runCommand(sync, ctx, {});
    expect(await status()).toBe("review");
    const again = await rejection(runCommand(ready, ctx, { ticket: "t1" }));
    expect(again!.code).toBe("REJECTED");
    expect(again!.message).toContain("t1 is review");
    expect(await calls()).toEqual([]);
  });

  it("in_progress → review の decide を dg pr ready と同じ規則で判定し、承認者と強制の理由を移動のコミットに残す", async () => {
    const { ctx, human, status, subject } = await local();
    await passedReview(ctx);
    await setBoundary(ctx, "in_progress", "review", "always_ask");
    const asked = await rejection(runCommand(ready, ctx, { ticket: "t1" }));
    expect(asked!.code).toBe("TRANSITION_REJECTED");
    expect(asked!.message).toContain("asks for a person's approval for moving t1 to review");
    const auto = await rejection(runCommand(ready, ctx, { ticket: "t1", auto: true }));
    expect(auto!.code).toBe("TRANSITION_REJECTED");
    expect(auto!.detail).toContain("--auto never skips this approval");
    const forced = await rejection(
      runCommand(ready, ctx, { ticket: "t1", override: "急ぎ", approved_by: "human" }),
    );
    expect(forced!.message).toContain("--override is for a person only");
    await setBoundary(ctx, "in_progress", "review", "human_only");
    expect(
      (await rejection(runCommand(ready, ctx, { ticket: "t1", approved_by: "human" })))!.code,
    ).toBe("TRANSITION_REJECTED");
    await setBoundary(ctx, "in_progress", "review", "agent_only");
    await human.store.rescan();
    const byHuman = await rejection(runCommand(ready, human, { ticket: "t1" }));
    expect(byHuman!.message).toContain("leaves moving t1 to review to an agent");
    expect(await status()).toBe("in_progress");
    const overridden = await runCommand(ready, human, { ticket: "t1", override: "緊急の修正" });
    expect(overridden.data).toMatchObject({ status: "review", approved_by: null });
    expect(await subject()).toBe(
      "Move t1 from in_progress to review after the quality gate passed (dg ready) (override by eiki: 緊急の修正)",
    );
  });

  it("ask_unless_auto は --auto で通り、承認者を移動のコミットに残す。境目の requires は PR の事実（pr_*）を除いて判定する", async () => {
    const { ctx, subject } = await local();
    await passedReview(ctx);
    await runCommand(workflowSet, asHuman(ctx), {
      definition: overTestWorkflow({
        boundaries: [
          {
            from: "in_progress",
            to: "review",
            requires: ["pr_open", "branch_exists"],
            decide: "ask_unless_auto",
          },
        ],
      }),
    });
    const auto = await runCommand(ready, ctx, { ticket: "t1", auto: true });
    expect(auto.data).toMatchObject({ status: "review", approved_by: "eiki/agent" });
    expect(await subject()).toBe(
      "Move t1 from in_progress to review after the quality gate passed (dg ready) (approved by eiki/agent with --auto)",
    );
    // 満たさない requires（PR の事実でないもの）は、承認があってもエージェントを止める
    const other = await local();
    await passedReview(other.ctx);
    await runCommand(workflowSet, asHuman(other.ctx), {
      definition: overTestWorkflow({
        boundaries: [
          { from: "in_progress", to: "review", requires: ["!branch_exists"], decide: "anyone" },
        ],
      }),
    });
    const unmet = await rejection(runCommand(ready, other.ctx, { ticket: "t1" }));
    expect(unmet!.code).toBe("TRANSITION_REJECTED");
    expect(unmet!.message).toContain("!branch_exists");
    expect(await other.status()).toBe("in_progress");
  });
});
