import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  asHuman,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import type { Run, RunReview } from "../model/run.js";
import { BRANCH_VALUE_MAX } from "../model/ticket.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { epicCreate, epicUpdate } from "./epic.js";
import {
  handedOver,
  heldStepOf,
  mergesBaseBeforeReady,
  next,
  nextOf,
  stageFactsOf,
  stageOf,
  type NextStep,
  type StageFacts,
} from "./next.js";
import { iterationAdd, iterationCreate, iterationStart } from "./iteration.js";
import { planApprove, planCreate } from "./plan.js";
import { findCommand } from "./registry.js";
import { runStart } from "./run.js";
import { configSet } from "./config.js";
import { validate } from "./setup.js";
import { ticketCreate, ticketMove, ticketShow, ticketUpdate, type TicketDetail } from "./ticket.js";
import { workflowSet } from "./workflow.js";
import { wipOverOf } from "../workflow/wip.js";
import type { Ticket } from "../model/ticket.js";

// 次の一手の判定は同期を確かめないので、データのリモートのない initializedLocalFixture で回す（SY-6）
afterEach(runCleanups);

let seq = 0;
/** 閉じた（finished を渡せば）か実行中の Run。at は開始の時刻の分（2026-11-07T10:<at>:00Z） */
function run(step: string, at: number, over: Partial<Run> = {}): Run {
  const t = `2026-11-07T10:${String(at).padStart(2, "0")}:00Z`;
  return {
    id: `r20261107-10${String(at).padStart(2, "0")}00-${(seq++).toString(16).padStart(4, "0")}` as Run["id"],
    ticket: "t1",
    step,
    agent: "claude-code",
    model: null,
    started_at: t,
    finished_at: `2026-11-07T10:${String(at).padStart(2, "0")}:30Z`,
    result: "success",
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
    ...over,
  };
}
const review = (at: number, r: RunReview | null, over: Partial<Run> = {}) =>
  run("review", at, { review: r, ...over });
const passed: RunReview = { heavy: 0, light: 1, passed: true };
const heavy: RunReview = { heavy: 2, light: 0, passed: false };

type TicketFacts = StageFacts["ticket"];
/** 段階の事実。ticket は既定（in_progress・PR #7・t1）に重ねる。pr: undefined で PR を外す */
const facts = (
  over: Omit<Partial<StageFacts>, "ticket"> & {
    ticket?: { [K in keyof TicketFacts]?: TicketFacts[K] | undefined };
  } = {},
): StageFacts =>
  ({
    waiting: [],
    runs: [],
    implementStep: "implement",
    fixStep: "fix",
    pushedAt: "2026-11-07T10:05:00Z",
    ...over,
    ticket: {
      id: "t1",
      status: "in_progress",
      pr: 7,
      branch: "t1",
      branch_at: "2026-11-07T10:00:00Z",
      ...over.ticket,
    },
  }) as StageFacts;

describe("作業の段階（stageOf。EX-3）", () => {
  it("todo は待ちがなければ todo、Plan の待ちか依存先があれば blocked。done・abandoned は merged・closed", () => {
    expect(stageOf(facts({ ticket: { status: "todo", pr: undefined } })).name).toBe("todo");
    expect(
      stageOf(facts({ ticket: { status: "todo", pr: undefined }, waiting: ["t2"] })),
    ).toMatchObject({ name: "blocked", reason: expect.stringContaining("t2") });
    expect(stageOf(facts({ ticket: { status: "done" } })).name).toBe("merged");
    expect(stageOf(facts({ ticket: { status: "abandoned" } })).name).toBe("closed");
  });

  it("承認待ちの Plan に入った todo は、待ちがなくても awaiting_approval で、どの Plan かを理由に書く（PL-5）", () => {
    expect(
      stageOf(facts({ ticket: { status: "todo", pr: undefined }, pendingPlan: "p1" })),
    ).toMatchObject({ name: "awaiting_approval", reason: expect.stringContaining("p1") });
    // 承認済みの Plan（pendingPlan が null）と Plan の外は、今と同じく todo
    expect(
      stageOf(facts({ ticket: { status: "todo", pr: undefined }, pendingPlan: null })).name,
    ).toBe("todo");
  });

  it("PR がなければ claimed、PR があって見直しがなければ implemented、最後の push より前の見直ししかなければ fixed", () => {
    expect(stageOf(facts({ ticket: { pr: undefined } })).name).toBe("claimed");
    expect(stageOf(facts()).name).toBe("implemented");
    expect(stageOf(facts({ runs: [review(1, heavy)] }))).toMatchObject({
      name: "fixed",
      reviews: 1,
      fixes: 1,
    });
  });

  it("最後の push より後の見直しが実行中なら reviewing、重い指摘があれば reviewed、通れば draft のうちは reviewed・出したら ready", () => {
    expect(
      stageOf(facts({ runs: [review(6, null, { finished_at: null, result: null })] })).name,
    ).toBe("reviewing");
    expect(stageOf(facts({ runs: [review(6, heavy)] }))).toMatchObject({
      name: "reviewed",
      fixes: 1,
    });
    expect(stageOf(facts({ runs: [review(6, passed)] })).name).toBe("reviewed");
    expect(stageOf(facts({ ticket: { status: "review" }, runs: [review(6, passed)] })).name).toBe(
      "ready",
    );
    // 結果のない見直しや failure で閉じた見直しは見直し直す
    expect(stageOf(facts({ runs: [review(6, null)] })).name).toBe("fixed");
  });

  it("見直した SHA があればリモートの先端の SHA と比べ、なければ今までどおり開始と先端のコミットの時刻で比べる（t763）", () => {
    const tip = "a".repeat(40);
    const other = "b".repeat(40);
    // 先端のコミットの時刻より後に始めた見直しでも、別の SHA を見直したなら今の見直しでない（見直しの前に作って後で push したコミット）
    expect(
      stageOf(facts({ pushedSha: tip, runs: [review(6, passed, { head: other })] })).name,
    ).toBe("fixed");
    // 先端のコミットの時刻より前に始めた見直しでも、先端の SHA を見直したなら今の見直し（push の前に見直して後で push した）
    expect(stageOf(facts({ pushedSha: tip, runs: [review(1, passed, { head: tip })] })).name).toBe(
      "reviewed",
    );
    // SHA のない見直しは時刻で比べる
    expect(stageOf(facts({ pushedSha: tip, runs: [review(1, passed)] })).name).toBe("fixed");
    expect(stageOf(facts({ pushedSha: tip, runs: [review(6, passed)] })).name).toBe("reviewed");
    // dg gate と同じく、先端を見直した見直しのうち最後のものを見る（後で push していないコミットを見直しても、先端の見直しが今の見直し）
    expect(
      stageOf(
        facts({
          pushedSha: tip,
          runs: [review(6, passed, { head: tip }), review(7, heavy, { head: other })],
        }),
      ).name,
    ).toBe("reviewed");
  });

  it("先端が base を取り込んだだけのマージコミットなら、取り込む前の先端の見直しを今の見直しとする。tree が自動マージの結果と違えば見直し直す（RN-10）", () => {
    const tip = "a".repeat(40);
    const reviewed = "b".repeat(40);
    const main = "c".repeat(40);
    const tree = "e".repeat(40);
    const merge = { parents: [reviewed, main], onBase: [main], earlier: [], tree, autoTree: tree };
    const runs = [review(1, passed, { head: reviewed })];
    expect(stageOf(facts({ pushedSha: tip, pushedMerge: merge, runs }))).toMatchObject({
      name: "reviewed",
      review_passed: true,
    });
    // base を 2 回取り込んだ先端（先端 → mid → 見直した SHA）も、連なりの先の見直しを数える
    const mid = "d".repeat(40);
    const oldMain = "9".repeat(40);
    const twice = {
      ...merge,
      parents: [mid, main],
      earlier: [{ sha: mid, parents: [reviewed, oldMain], onBase: [oldMain] }],
    };
    expect(stageOf(facts({ pushedSha: tip, pushedMerge: twice, runs }))).toMatchObject({
      name: "reviewed",
      review_passed: true,
    });
    // 競合を手で解いた（tree が違う）・マージコミットでない先端（取り込みの後のコミット・rebase）は数えない
    const resolved = { ...merge, tree: "f".repeat(40) };
    expect(stageOf(facts({ pushedSha: tip, pushedMerge: resolved, runs })).name).toBe("fixed");
    expect(stageOf(facts({ pushedSha: tip, runs })).name).toBe("fixed");
  });

  it("重い指摘が出た見直しが上限（2 回）を超えたら waiting_human", () => {
    const runs = [review(1, heavy), review(2, heavy), review(6, heavy)];
    expect(stageOf(facts({ runs }))).toMatchObject({ name: "waiting_human", fixes: 3 });
    expect(stageOf(facts({ runs: runs.slice(1) })).name).toBe("reviewed");
  });

  it("止まって待っている印の付いた実行中の Run があれば、ほかの事実によらず waiting_human", () => {
    const waiting = run("implement", 1, {
      finished_at: null,
      result: null,
      waiting_since: "2026-11-07T10:02:00Z",
    });
    expect(stageOf(facts({ ticket: { pr: undefined }, runs: [waiting] }))).toMatchObject({
      name: "waiting_human",
      reason: expect.stringContaining("has stopped and is waiting"),
    });
  });

  it("段が low・free で PR があれば見直しを飛ばす：draft は通った reviewed、出したら ready。段がなければ今と同じ", () => {
    for (const gate of ["low", "free"] as const) {
      // 見直しがなくても、重い指摘の見直しがあっても、見直しの往復に入らない
      for (const runs of [[], [review(6, heavy)]]) {
        expect(stageOf(facts({ ticket: { gate }, runs }))).toMatchObject({
          name: "reviewed",
          review_passed: true,
          reason: expect.stringContaining(`gate level is ${gate}`),
        });
      }
      expect(stageOf(facts({ ticket: { gate, status: "review" } }))).toMatchObject({
        name: "ready",
        review_passed: true,
      });
      // PR がない・todo・done・止まった Run の判定は段によらず先に効く
      expect(stageOf(facts({ ticket: { gate, pr: undefined } })).name).toBe("claimed");
      expect(stageOf(facts({ ticket: { gate, status: "todo", pr: undefined } })).name).toBe("todo");
      expect(stageOf(facts({ ticket: { gate, status: "done" } })).name).toBe("merged");
      const waiting = run("implement", 1, {
        finished_at: null,
        result: null,
        waiting_since: "2026-11-07T10:02:00Z",
      });
      expect(stageOf(facts({ ticket: { gate }, runs: [waiting] })).name).toBe("waiting_human");
    }
    // 段のない・high のチケットは今と同じ（見直しがなければ implemented）
    expect(stageOf(facts()).name).toBe("implemented");
    expect(stageOf(facts({ ticket: { gate: "high" } })).name).toBe("implemented");
  });

  it("ブランチを記録する前の見直しは数えない（使い回したブランチの前の作業）", () => {
    expect(
      stageOf(facts({ ticket: { branch_at: "2026-11-07T10:03:00Z" }, runs: [review(1, heavy)] })),
    ).toMatchObject({ name: "implemented", reviews: 0 });
  });
});

describe("PR を使わない形（review.mode: local）の段（handedOver・stageOf。t1240）", () => {
  const impl = (at: number, over: Partial<Run> = {}) => run("implement", at, over);
  /** local の形の事実。PR はなく、既定で実装の Run が success で閉じている */
  const local = (over: Parameters<typeof facts>[0] = {}) =>
    facts({ runs: [impl(1)], ...over, local: true, ticket: { pr: undefined, ...over.ticket } });

  it("実装を渡したかは、PR を使う形は PR の記録、local はこのブランチの最後の実装の Run が success で閉じたこと。review のチケットは渡したもの", () => {
    // PR を使う形は今までどおり PR の有無だけで決まり、実装の Run は見ない
    expect(handedOver(facts())).toBe(true);
    expect(handedOver(facts({ ticket: { pr: undefined }, runs: [impl(1)] }))).toBe(false);
    // local は PR を見ず、実装の Run を見る
    expect(handedOver(local())).toBe(true);
    expect(handedOver(local({ ticket: { pr: 7 }, runs: [] }))).toBe(false);
    expect(handedOver(local({ runs: [] }))).toBe(false);
    for (const result of ["failure", "interrupted"] as const)
      expect(handedOver(local({ runs: [impl(1, { result })] }))).toBe(false);
    expect(handedOver(local({ runs: [impl(1, { finished_at: null, result: null })] }))).toBe(false);
    // 最後に始まった実装の Run で決める（成功の後に実装し直していれば、その Run が閉じるまで渡していない。失敗の後の成功は渡した）
    expect(
      handedOver(local({ runs: [impl(1), impl(3, { finished_at: null, result: null })] })),
    ).toBe(false);
    expect(handedOver(local({ runs: [impl(1, { result: "failure" }), impl(3)] }))).toBe(true);
    // branch_at より前の実装の Run は使い回したブランチの前の作業なので数えない
    expect(handedOver(local({ ticket: { branch_at: "2026-11-07T10:03:00Z" } }))).toBe(false);
    // dg ready の後（review）は、実装の Run によらず渡したもの
    expect(handedOver(local({ ticket: { status: "review" }, runs: [] }))).toBe(true);
  });

  it("local は実装の Run が閉じるまで claimed で、閉じた後は PR を使う形と同じ事実から同じ段を返す", () => {
    expect(stageOf(local({ runs: [] }))).toMatchObject({
      name: "claimed",
      reason: "The implementation Run has not closed with success yet",
    });
    expect(stageOf(local())).toMatchObject({
      name: "implemented",
      reason: "The implementation Run closed, and there is no review yet",
    });
    const tip = "a".repeat(40);
    const over = [review(1, heavy), review(2, heavy), review(6, heavy)];
    // 見直し・手直し・ready・マージ待ちの組み合わせを、PR を使う形の同じ事実と比べる
    const cases: Array<NonNullable<Parameters<typeof facts>[0]>> = [
      {},
      { runs: [review(1, heavy)] },
      { runs: [review(6, null, { finished_at: null, result: null })] },
      { runs: [review(6, heavy)] },
      { runs: [review(6, passed)] },
      { runs: [review(6, null)] },
      { ticket: { status: "review" }, runs: [review(6, passed)] },
      { runs: over },
      { runs: [review(6, heavy), run("fix", 7, { result: "failure" })] },
      { pushedSha: tip, runs: [review(1, passed, { head: tip })] },
      { pushedSha: tip, runs: [review(6, passed, { head: "b".repeat(40) })] },
      { pushedAt: undefined, runs: [review(6, passed)] },
      { ticket: { gate: "low" } },
      { ticket: { gate: "free", status: "review" } },
      { ticket: { status: "done" } },
      { ticket: { status: "abandoned" } },
    ];
    for (const c of cases) {
      const pr = stageOf(facts({ ...c, runs: [impl(0), ...(c.runs ?? [])] }));
      const own = stageOf(local({ ...c, runs: [impl(0), ...(c.runs ?? [])] }));
      expect({ name: own.name, reviews: own.reviews, fixes: own.fixes }).toEqual({
        name: pr.name,
        reviews: pr.reviews,
        fixes: pr.fixes,
      });
      expect(own.review_passed).toBe(pr.review_passed);
      // local の理由に PR の番号は出さない
      expect(own.reason).not.toContain("PR #");
    }
    expect(stageOf(local({ runs: [impl(0), review(6, passed)] })).reason).toContain(
      "not marked ready yet",
    );
    expect(
      stageOf(local({ ticket: { status: "review" }, runs: [impl(0), review(6, passed)] })).reason,
    ).toContain("the work branch was marked ready");
  });

  it("local でも、実装の Run が閉じる前の todo・依存待ち・止まった Run の判定は PR を使う形と同じ", () => {
    expect(stageOf(local({ ticket: { status: "todo" }, runs: [] })).name).toBe("todo");
    expect(stageOf(local({ ticket: { status: "todo" }, runs: [], waiting: ["t2"] })).name).toBe(
      "blocked",
    );
    const waiting = impl(1, {
      finished_at: null,
      result: null,
      waiting_since: "2026-11-07T10:02:00Z",
    });
    expect(stageOf(local({ runs: [waiting] })).name).toBe("waiting_human");
  });
});

describe("dg next と ticket show の stage（EX-3）", () => {
  async function prepared() {
    const ctx = await reopenInitialized(await initializedLocalFixture(), {
      actor: { kind: "agent", user: "eiki" },
    });
    await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
    await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
    return ctx;
  }

  it("着手できるチケットは implement、依存先が終わっていなければ wait_deps を返し、ticket show も同じ段階を出す", async () => {
    const ctx = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t2", depends_on: ["t1"] });
    const t1 = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(t1).toMatchObject({
      kind: "implement",
      step: "implement",
      stage: { name: "todo" },
      running_run: null,
      ask_human: null,
    });
    expect(t1.commands[0]).toContain("dg --json --actor agent ticket claim t1");
    const t2 = (await runCommand(next, ctx, { ticket: "t2" })).data as NextStep;
    expect(t2).toMatchObject({ kind: "wait_deps", stage: { name: "blocked" } });
    const shown = (await runCommand(ticketShow, ctx, { ticket: "t2" })).data as TicketDetail;
    expect(shown.stage).toEqual(t2.stage);
  });

  it("印で頼む手（実装・見直し・手直し）は、落ちたセッションに残ったサブエージェントの Run を待たずに、印で頼み直す手順とその Run を閉じることを返す（t765）", async () => {
    const ctx = await prepared();
    const open = { finished_at: null, result: null, session: "s-old" };
    const crashedOf = (r: Run) => ({ crashed: new Map([[r.id, "2026-11-07T10:02:00Z"]]) });
    const reviewing = review(6, null, open);
    const asked = nextOf(ctx, facts({ runs: [reviewing] }), crashedOf(reviewing));
    expect(asked).toMatchObject({ kind: "review", running_run: null });
    expect(asked.commands[0]).toContain(`The review Run ${reviewing.id} was opened by a sub-agent`);
    expect(asked.commands[0]).toContain("since 2026-11-07T10:02:00Z");
    expect(asked.commands[1]).toContain("deguboard: ticket=t1 step=review");
    const fixing = run("fix", 7, open);
    const fix = nextOf(ctx, facts({ runs: [review(6, heavy), fixing] }), crashedOf(fixing));
    expect(fix).toMatchObject({ kind: "fix", running_run: null });
    expect(fix.commands[0]).toContain(`The fix Run ${fixing.id}`);
    // 残りでない Run（crashed にない）は今までどおり待つ
    expect(nextOf(ctx, facts({ runs: [reviewing] })).commands).toEqual([
      expect.stringContaining("Wait for the running Run"),
    ]);
    // 印で頼まない手（ready）は、残りの見直しの Run も今までどおり待つ
    const low = facts({ ticket: { gate: "low" }, runs: [review(6, passed), reviewing] });
    expect(nextOf(ctx, low, crashedOf(reviewing))).toMatchObject({
      kind: "ready",
      running_run: reviewing.id,
    });
  });

  it("段階から手を選ぶ：見直しが通れば ready、重い指摘なら fix（印で頼み、直す者が run retry-reason で理由を書く）、上限を超えたら通っても wait_human、出した PR は wait_merge", async () => {
    const ctx = await prepared();
    const kind = (f: StageFacts) => nextOf(ctx, f);
    const ready = kind(facts({ runs: [review(6, passed)] }));
    expect(ready).toMatchObject({ kind: "ready", stage: { review_passed: true } });
    expect(ready.commands).toEqual([
      "dg --json --actor agent pr ready t1",
      "dg --json --actor agent sync",
    ]);
    const fix = kind(facts({ runs: [review(6, heavy)] }));
    expect(fix).toMatchObject({ kind: "fix", step: "fix" });
    expect(fix.commands.join(" ")).toContain("run retry-reason t1 --reason");
    expect(fix.commands.join(" ")).toContain("deguboard: ticket=t1 step=fix");
    expect(fix.commands.join(" ")).not.toContain("ticket claim");
    const over = kind(
      facts({ runs: [review(1, heavy), review(2, heavy), review(3, heavy), review(6, passed)] }),
    );
    expect(over).toMatchObject({ kind: "wait_human", stage: { name: "waiting_human", fixes: 3 } });
    expect(over.ask_human).toContain("gh pr ready");
    // 出した PR は、マージしてよいかを人に聞く問いと、承認の後に打つ dg pr merge（承認者を渡す）を返す（t883）
    const merge = kind(facts({ ticket: { status: "review" }, runs: [review(6, passed)] }));
    expect(merge).toMatchObject({ kind: "wait_merge", step: null, running_run: null, pr: 7 });
    expect(merge.commands).toEqual([
      "dg --json --actor agent gate t1 --for merge",
      "Only after a person approves the merge: dg --json --actor agent pr merge t1 --approved-by human",
    ]);
    // すぐ文章で知らせて先へ進み、選択肢で聞くのは残りがなくなったときだけ（dg guide work と同じ時期。t1482）
    expect(merge.ask_human).toContain(
      "tell a person in plain text now that it can be merged, and go on with other tickets without waiting for the answer",
    );
    expect(merge.ask_human).toContain(
      "Ask with the choices (merge it, or not yet) only when nothing is left to start or wait for",
    );
    // 品質ゲートを満たさない PR も同じ時期に知らせて聞く
    expect(merge.ask_human).toContain("ask whether to merge it anyway, at the same times");
    expect(merge.ask_human).toContain("dg pr merge t1 --approved-by human");
    expect(merge.ask_human).toContain("When declined or not answered, do not merge");
    // dg next は流れが --auto で始まったかを知らないので、commands には出さず、--auto の道を文で指すだけ
    expect(merge.ask_human).toContain("dg pr merge t1 --auto");
    // 実装を委譲する親は --no-run で claim し、印で頼む
    const impl = kind(facts({ ticket: { status: "todo", pr: undefined } }));
    // 既定の着手の境目（todo → in_progress）は ask_unless_auto なので、claim は --approved-by human の形で返し、
    // 付けてよい場面と --auto に替える場面を次の行で案内する（ST-2）
    expect(impl.commands[0]).toBe(
      "dg --json --actor agent ticket claim t1 --branch <short-english-words> --no-run --approved-by human",
    );
    expect(impl.commands[1]).toContain(
      "Pass --approved-by human on the claim only when a person instructed or approved starting t1",
    );
    expect(impl.commands[1]).toContain("pass --auto instead of --approved-by human");
    expect(impl.commands[1]).toContain("(boundaries todo → in_progress: ask_unless_auto)");
    // ブランチ名の形（dg が ID を付ける）と値に使える文字を、claim の手の後で案内する（ST-3）
    expect(impl.commands[2]).toContain("dg records the branch as t1-<value>");
    expect(impl.commands[2]).toContain("lowercase letters, digits, and hyphens");
    // 上限は claim の検査と同じ定数から引く（t985）
    expect(impl.commands[2]).toContain(`up to ${BRANCH_VALUE_MAX} characters`);
    expect(impl.commands[3]).toContain("deguboard: ticket=t1 step=implement");
    // 実行中の見直し・実装があれば、新しく起動させず終わりを待つ
    const reviewing = kind(facts({ runs: [review(6, null, { finished_at: null, result: null })] }));
    expect(reviewing).toMatchObject({ kind: "review", running_run: expect.any(String) });
    expect(reviewing.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    const implementing = kind(
      facts({
        ticket: { pr: undefined },
        runs: [run("implement", 1, { finished_at: null, result: null })],
      }),
    );
    expect(implementing.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    // 手直しが failure・interrupted で閉じたら人を待つ
    expect(
      kind(facts({ runs: [review(6, heavy), run("fix", 7, { result: "interrupted" })] })),
    ).toMatchObject({
      kind: "wait_human",
      stage: { reason: expect.stringContaining("interrupted") },
    });
    expect(
      kind(facts({ runs: [review(6, heavy), run("fix", 7, { result: "failure" })] })),
    ).toMatchObject({
      kind: "wait_human",
    });
    // 失敗の後に人が続けると決めて開き直した手直しを push したら、開いたままでも見直しに戻る
    const reopened = kind(
      facts({
        pushedAt: "2026-11-07T10:20:00Z",
        runs: [
          review(6, heavy),
          run("fix", 7, { result: "failure" }),
          run("fix", 10, { finished_at: null, result: null }),
        ],
      }),
    );
    expect(reopened).toMatchObject({ kind: "review", stage: { name: "fixed" }, running_run: null });
    expect(reopened.commands[0]).toContain("deguboard: ticket=t1 step=review");
    // 手直しが実行中で、push がまだ（最後の push が見直しより前）なら、fix の手は終わりを待つ
    const fixing = kind(
      facts({ runs: [review(6, heavy), run("fix", 7, { finished_at: null, result: null })] }),
    );
    expect(fixing).toMatchObject({ kind: "fix", running_run: expect.any(String) });
    expect(fixing.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    // 最後の push が読めないときは最後の見直しを今の見直しとみなし、開いたままの手直しを待つ
    const noPush = kind(
      facts({
        pushedAt: undefined,
        runs: [review(6, heavy), run("fix", 7, { finished_at: null, result: null })],
      }),
    );
    expect(noPush.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    // 見直しの手（fixed）で、開始より後に push がない手直しは待つ。push のあとの手直しは待たず見直しを返す
    const reviewWaits = kind(
      facts({
        pushedAt: "2026-11-07T10:08:00Z",
        runs: [
          review(6, heavy),
          run("fix", 7, { result: "failure" }),
          run("fix", 10, { finished_at: null, result: null }),
        ],
      }),
    );
    expect(reviewWaits).toMatchObject({ kind: "review", running_run: expect.any(String) });
    expect(reviewWaits.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    const reviewPushed = kind(
      facts({
        pushedAt: "2026-11-07T10:08:00Z",
        runs: [review(6, heavy), run("fix", 7, { finished_at: null, result: null })],
      }),
    );
    expect(reviewPushed).toMatchObject({
      kind: "review",
      stage: { name: "fixed" },
      running_run: null,
    });
    expect(reviewPushed.commands[0]).toContain("deguboard: ticket=t1 step=review");
    // 最後の見直しより前に始まった開いたままの手直しは、待たずに直す claim を返す（その claim が閉じる）
    const stale = kind(
      facts({
        pushedAt: "2026-11-07T10:08:00Z",
        runs: [
          review(6, heavy),
          run("fix", 7, { finished_at: null, result: null }),
          review(9, heavy),
        ],
      }),
    );
    expect(stale).toMatchObject({ kind: "fix", running_run: null });
    expect(stale.commands.join(" ")).toContain("run retry-reason t1 --reason");
    // 上限を超えた後は push があっても人を待つ
    expect(
      kind(
        facts({
          pushedAt: "2026-11-07T10:30:00Z",
          runs: [review(1, heavy), review(2, heavy), review(6, heavy)],
        }),
      ),
    ).toMatchObject({ kind: "wait_human" });
    // 止まって待っている Run は、続きを送る先として running_run に出す
    const waiting = run("review", 6, {
      finished_at: null,
      result: null,
      waiting_since: "2026-11-07T10:07:00Z",
    });
    expect(kind(facts({ runs: [waiting] }))).toMatchObject({
      kind: "wait_human",
      step: "review",
      running_run: waiting.id,
    });
  });

  it("local の形の手は同じ段から同じ種類を返し、PR の代わりに実装の Run を閉じて渡し、ready は dg ready、マージ待ちは dg merge を返す（t1240）", async () => {
    const ctx = await prepared();
    const impl = run("implement", 1);
    const local = (over: Parameters<typeof facts>[0] = {}) =>
      nextOf(
        ctx,
        facts({
          ...over,
          runs: [impl, ...(over.runs ?? [])],
          local: true,
          ticket: { pr: undefined, ...over.ticket },
        }),
      );
    // 着手と実装の手は、PR を記録する代わりに、作業ブランチにコミットして実装の Run を閉じることを案内する
    for (const step of [
      local({ ticket: { status: "todo" }, runs: [] }),
      nextOf(ctx, facts({ local: true, ticket: { pr: undefined } })),
    ]) {
      expect(step.kind).toBe("implement");
      expect(step.commands.join(" ")).not.toContain("--pr <number>");
      expect(step.commands.at(-1)).toContain("Commit the implementation on the work branch");
      expect(step.commands.at(-1)).toContain("run finish <run> --result success");
    }
    // 実装の Run が閉じたら見直しを頼む
    const reviewStep = local();
    expect(reviewStep).toMatchObject({ kind: "review", stage: { name: "implemented" }, pr: null });
    expect(reviewStep.commands[0]).toContain("deguboard: ticket=t1 step=review");
    // 手直しは同じブランチにコミットし、リモートがあれば push する
    const fix = local({ runs: [review(6, heavy)] });
    expect(fix.kind).toBe("fix");
    expect(fix.commands.at(-1)).toBe(
      "Fix on the same branch and commit, and push when the code has a remote",
    );
    // 見直しが通れば dg ready（dg pr ready・照合を使わない）
    expect(local({ runs: [review(6, passed)] })).toMatchObject({
      kind: "ready",
      commands: ["dg --json --actor agent ready t1"],
    });
    // ready の後（review）は dg merge でマージを待つ
    const merge = local({ ticket: { status: "review" }, runs: [review(6, passed)] });
    expect(merge).toMatchObject({ kind: "wait_merge", pr: null });
    expect(merge.commands).toEqual([
      "dg --json --actor agent gate t1 --for merge",
      "Only after a person approves the merge: dg --json --actor agent merge t1 --approved-by human",
      "After the merge: dg --json --actor agent sync",
    ]);
    expect(merge.ask_human).toContain("The work branch of t1 waits for its merge");
    expect(merge.ask_human).toContain("dg merge t1 --auto");
    expect(merge.ask_human).not.toContain("pr merge");
    expect(merge.ask_human).not.toContain("PR #");
    // 承認があっても越えられない条件は、この形のゲートが判定するもの（head は判定しない。t1242）
    expect(merge.ask_human).toContain(
      "pr (the ticket has a work branch), mergeable, and base are never overridden",
    );
    expect(merge.ask_human).not.toContain("mergeable, head");
    // dg merge がマージを記録したチケットは、段によらず人に聞かず、残り（dg merge の続きと照合）だけを返す。done になれば片付けの手
    const record = {
      commit: "a".repeat(40),
      head: "b".repeat(40),
      at: "2026-01-02T00:00:00Z",
      by: "eiki/agent",
    };
    for (const status of ["review", "in_progress"] as const) {
      const merged = local({ ticket: { status, merged: record }, runs: [review(6, passed)] });
      expect(merged).toMatchObject({ kind: "wait_merge", ask_human: null });
      expect(merged.commands[0]).toContain("do not merge it again and do not ask a person");
      expect(merged.commands[0]).toContain("dg --json --actor agent merge t1 only finishes it");
      expect(merged.commands[1]).toBe("dg --json --actor agent sync");
    }
    expect(local({ ticket: { status: "done", merged: record } }).kind).toBe("done");
    // 上限を超えたら、人に聞く ready の道は人の ticket move（dg ready は fix_rounds で GATE_FAILED になる。gh pr ready と同じくゲートの外の道。t1241）
    const over = local({
      runs: [review(1, heavy), review(2, heavy), review(3, heavy), review(6, passed)],
    });
    expect(over.kind).toBe("wait_human");
    expect(over.ask_human).toContain("a person runs dg ticket move t1 review");
    // 取り込みの手の push は、リモートがあるときだけ
    const behind = local({ runs: [review(6, passed)], base: { ref: "main", contained: false } });
    expect(behind.kind).toBe("merge_base");
    expect(behind.commands.at(-1)).toContain("push the work branch when the code has a remote");
    // PR を使う形の同じ手のコマンドは今までどおり
    expect(nextOf(ctx, facts({ runs: [review(6, passed)] })).commands).toEqual([
      "dg --json --actor agent pr ready t1",
      "dg --json --actor agent sync",
    ]);
    expect(nextOf(ctx, facts({ runs: [review(6, heavy)] })).commands.at(-1)).toBe(
      "Fix on the same branch and push",
    );
    expect(nextOf(ctx, facts({ ticket: { pr: undefined } })).commands.at(-1)).toBe(
      "dg --json --actor agent ticket update t1 --pr <number>",
    );
  });

  it("review.mode が local のボードでは、事実を集めるときに local の形と記録し、ticket show も同じ段を出す（t1240）", async () => {
    const pr = await prepared();
    expect((await stageFactsOf(pr, pr.store.require("ticket", "t1").data)).local).toBe(false);
    await runCommand(configSet, asHuman(pr), { key: "review.mode", value: "local" });
    const ctx = await openContext({ cwd: pr.repo.topLevel, actor: pr.actor });
    expect((await stageFactsOf(ctx, ctx.store.require("ticket", "t1").data)).local).toBe(true);
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step.commands.at(-1)).toContain("Commit the implementation on the work branch");
    const shown = (await runCommand(ticketShow, ctx, { ticket: "t1" })).data as TicketDetail;
    expect(shown.stage).toEqual(step.stage);
  });

  it("着手の claim の手は todo → in_progress の境目の decide に合わせ、聞かない値なら承認の引数を付けず、ask_unless_auto なら --auto の道を添え、always_ask なら --auto を勧めず、human_only なら人に頼む文にする（ST-2）", async () => {
    const ctx = await prepared();
    const claim = "dg --json --actor agent ticket claim t1 --branch <short-english-words> --no-run";
    const stepOf = async (decide: string) => {
      await runCommand(workflowSet, asHuman(ctx), {
        definition: {
          boundaries: [{ from: "todo", to: "in_progress", requires: ["deps_done"], decide }],
        },
      });
      return nextOf(ctx, facts({ ticket: { status: "todo", pr: undefined } })).commands;
    };
    const open = await stepOf("anyone");
    expect(open[0]).toBe(claim);
    expect(open.join(" ")).not.toContain("--approved-by");
    // 承認を求める値では --approved-by human の形で返し、付けてよい場面と --auto に替える場面を次の行で案内する
    const unlessAuto = await stepOf("ask_unless_auto");
    expect(unlessAuto[0]).toBe(`${claim} --approved-by human`);
    expect(unlessAuto[1]).toContain(
      "Pass --approved-by human on the claim only when a person instructed or approved starting t1",
    );
    expect(unlessAuto[1]).toContain("pass --auto instead of --approved-by human");
    expect(unlessAuto[1]).toContain("(boundaries todo → in_progress: ask_unless_auto)");
    const always = await stepOf("always_ask");
    expect(always[0]).toBe(`${claim} --approved-by human`);
    expect(always[1]).toContain("--auto does not skip this approval");
    expect(always[1]).toContain("(boundaries todo → in_progress: always_ask)");
    const humanOnly = await stepOf("human_only");
    expect(humanOnly[0]).toContain("Ask a person to start t1 with dg ticket claim t1");
    expect(humanOnly[0]).toContain("an agent's claim is rejected");
    expect(humanOnly.some((c) => c.startsWith(claim))).toBe(false);
  });

  // 値と形の組み合わせは wait-merge.test.ts が網羅する。ここは next がボードの review → done の値を引く経路の代表
  it("マージ待ちの手は review → done の境目の decide に合わせ、ヘルプも値ごとの形を説明する（t1488）", async () => {
    const ctx = await prepared();
    const stepOf = async (decide: string) => {
      await runCommand(workflowSet, asHuman(ctx), {
        definition: {
          boundaries: [{ from: "review", to: "done", requires: ["pr_merged"], decide }],
        },
      });
      return nextOf(ctx, facts({ ticket: { status: "review" }, runs: [review(6, passed)] }));
    };
    const open = await stepOf("anyone");
    expect(open.kind).toBe("wait_merge");
    expect(open.commands[1]).toBe("dg --json --actor agent pr merge t1");
    expect(open.ask_human).toContain("(boundaries review → done: anyone)");
    const humanOnly = await stepOf("human_only");
    expect(humanOnly.kind).toBe("wait_merge");
    expect(humanOnly.commands[1]).toContain("Ask a person to run dg pr merge t1 (");
    const summary = findCommand("next")!.summary;
    for (const word of [
      "in the form that fits the decide value of the Workflow's review → done boundary",
      "it is dg pr merge <id> --approved-by human, to run only after a person approves",
      "When only a person can merge, it is a sentence asking a person to run dg pr merge <id>",
      "it is dg pr merge <id> with no approval flag, to run at once",
      "Whatever the value, a PR that does not meet the gate is merged only when a person approves it anyway",
    ])
      expect(summary, word).toContain(word);
  });

  // 導くかの組み合わせは model/ticket-base.test.ts（derivedBaseOf・decideTicketBase）が確かめる。ここは next が同じ決め方を引く経路の代表
  it("feature モードで、この claim がまとまりの feature ブランチに名前を付けるときだけ、claim の手に --feature-branch を付けて値の選び方を案内する（EP-6・IT-5）", async () => {
    const ctx = await prepared();
    const commands = () =>
      nextOf(ctx, facts({ ticket: { status: "todo", pr: undefined } })).commands.join("\n");
    const arg = "--feature-branch <short-english-words>";
    // github-flow は付けない
    expect(commands()).not.toContain("--feature-branch");
    await runCommand(configSet, asHuman(ctx), { key: "git.branching.mode", value: "feature" });
    // 単位（epic）の外のチケットは既定の base から切るので付けない
    expect(commands()).not.toContain("--feature-branch");

    const human = asHuman(ctx);
    await runCommand(epicCreate, human, { title: "Login flow" });
    await runCommand(ticketUpdate, human, { ticket: "t1", epic: "e1" });
    const named = nextOf(ctx, facts({ ticket: { status: "todo", pr: undefined } })).commands;
    expect(named[0]).toBe(
      `dg --json --actor agent ticket claim t1 --branch <short-english-words> ${arg} --no-run --approved-by human`,
    );
    expect(named).toContain(
      `This claim names the feature branch of e1 ("Login flow"), which has no base yet: give --feature-branch short English words for what e1 is about, taken from that title, in lowercase letters, digits, and hyphens, up to ${BRANCH_VALUE_MAX} characters. dg records the branch as e1-<value>, writes it as the base of e1, and later tickets of e1 take it (see dg ticket claim --help)`,
    );

    // Epic に base が書いてあれば（前の claim か人が書いた）、claim はそれを使うので付けない
    await runCommand(epicUpdate, human, { epic: "e1", base: "e1-login" });
    expect(commands()).not.toContain("--feature-branch");
    // チケットの指定があるときも付けない
    await runCommand(epicUpdate, human, { epic: "e1", base: null });
    expect(commands()).toContain(arg);
    await runCommand(ticketUpdate, human, { ticket: "t1", base: "release/1.x" });
    expect(commands()).not.toContain("--feature-branch");
  });

  it("統合チケット（promote を持つ）の着手の claim の手には --branch を付けず、付けないことを案内する。人に頼む文も同じ（TK-16）", async () => {
    const ctx = await prepared();
    const promote = { from: "develop", to: "main" };
    const commands = () =>
      nextOf(ctx, facts({ ticket: { status: "todo", pr: undefined, promote } })).commands;
    const step = commands();
    // claim は --branch を使い方の誤りにするので、返す手のどこにも名前の引数を書かない
    expect(step[0]).toBe("dg --json --actor agent ticket claim t1 --no-run --approved-by human");
    expect(step.join("\n")).not.toContain("<short-english-words>");
    expect(step.join("\n")).not.toContain("Give --branch short English words");
    expect(step[2]).toContain("t1 is a promote ticket (develop into main)");
    expect(step[2]).toContain("do not give --branch");
    expect(step.join("\n")).toContain("(it then has the branch)");
    await runCommand(workflowSet, asHuman(ctx), {
      definition: {
        boundaries: [
          { from: "todo", to: "in_progress", requires: ["deps_done"], decide: "human_only" },
        ],
      },
    });
    const humanOnly = commands();
    expect(humanOnly[0]).toContain("Ask a person to start t1 with dg ticket claim t1, and wait");
    expect(humanOnly.join("\n")).not.toContain("<short-english-words>");
  });

  it("統合チケットのマージ待ちの手は、merge.method が squash でも方法を付けない（dg pr merge が統合チケットに merge を選ぶ）。--auto の道と local の dg merge も同じ（t1347）", async () => {
    const ctx = await prepared();
    ctx.config = { ...ctx.config, merge: { ...ctx.config.merge, method: "squash" } };
    const promote = { from: "develop", to: "main" };
    const merge = nextOf(
      ctx,
      facts({ ticket: { status: "review", promote }, runs: [review(6, passed)] }),
    );
    expect(merge.kind).toBe("wait_merge");
    expect(merge.commands).toEqual([
      "dg --json --actor agent gate t1 --for merge",
      "Only after a person approves the merge: dg --json --actor agent pr merge t1 --approved-by human",
    ]);
    expect(merge.ask_human).toContain("dg pr merge t1 --approved-by human");
    expect(merge.ask_human).toContain("dg pr merge t1 --auto");
    expect(merge.ask_human).not.toContain("--method");
    const local = nextOf(
      ctx,
      facts({
        local: true,
        ticket: { status: "review", pr: undefined, promote },
        runs: [review(6, passed)],
      }),
    );
    expect(local.commands[1]).toBe(
      "Only after a person approves the merge: dg --json --actor agent merge t1 --approved-by human",
    );
  });

  it("フックが届くセッションでは、implement・fix の手はモデルが親と同じ（null）ときも、いつもサブエージェントに頼むと先に案内し、親が自分で進める道を案内しない（t713）", async () => {
    const ctx = await prepared();
    ctx.config = { ...ctx.config, models: { ...ctx.config.models, standard: "" } };
    const always = "Always ask a sub-agent";
    const hooked = { hooksReach: true };
    const todo = facts({ ticket: { status: "todo", pr: undefined } });
    const claimed = facts({ ticket: { pr: undefined } });
    const fixing = facts({ runs: [review(6, heavy)] });
    for (const f of [todo, claimed, fixing]) {
      const step = nextOf(ctx, f, hooked);
      expect(step.model).toBeNull();
      expect(step.commands[0]).toContain(always);
      expect(step.commands[0]).toContain("do not do it yourself");
      // claim は --no-run のまま（親が自分で Run を開く claim を案内しない）
      for (const c of step.commands.filter((c) => c.includes("ticket claim")))
        expect(c).toContain("--no-run");
      // フックが届かないセッションでは、この行を足さず、今までの手のまま
      const plain = nextOf(ctx, f);
      expect(plain.commands.some((c) => c.includes(always))).toBe(false);
      expect(step.commands.slice(1)).toEqual(plain.commands);
    }
    // review・ready の手と、実行中の Run を待つ手には足さない
    expect(nextOf(ctx, facts(), hooked).commands.join(" ")).not.toContain(always);
    expect(nextOf(ctx, facts({ runs: [review(6, passed)] }), hooked).commands).toEqual([
      "dg --json --actor agent pr ready t1",
      "dg --json --actor agent sync",
    ]);
    const implementing = nextOf(
      ctx,
      facts({ ticket: { pr: undefined }, runs: [run("implement", 1, { finished_at: null })] }),
      hooked,
    );
    expect(implementing.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
    // 説明は、フックが届くセッションでいつも頼み、親が自分で進めるのは届かないときだけと書く
    const summary = findCommand("next")!.summary;
    expect(summary).toContain(
      "In a session that dg hooks have reached, implement and fix are always delegated",
    );
    expect(summary).toMatch(
      /Only when no dg hook reaches the session[^.]*, the parent may proceed on its own/,
    );
    expect(summary).not.toContain(
      "If the model is the same as the parent's and it proceeds on its own",
    );
  });

  it("段が low・free のチケットは review・fix の手を返さず、draft なら ready、出した PR は wait_merge。段がなければ review", async () => {
    const ctx = await prepared();
    for (const gate of ["low", "free"] as const) {
      const draft = nextOf(ctx, facts({ ticket: { gate }, runs: [review(6, heavy)] }));
      expect(draft).toMatchObject({ kind: "ready", step: null });
      expect(draft.commands).toEqual([
        "dg --json --actor agent pr ready t1",
        "dg --json --actor agent sync",
      ]);
      expect(nextOf(ctx, facts({ ticket: { gate, status: "review" } })).kind).toBe("wait_merge");
      // 実装の Run が実行中なら、ready の手も終わりを待つ
      const implementing = nextOf(
        ctx,
        facts({
          ticket: { gate },
          runs: [run("implement", 6, { finished_at: null, result: null })],
        }),
      );
      expect(implementing).toMatchObject({ kind: "ready", running_run: expect.any(String) });
      // 見直しの Run が開いたまま段を下げたら、ready の手は見直しの終わりを待つ（フックが閉じる Run を置いて進まない）
      const openReview = review(6, null, { finished_at: null, result: null });
      const reviewing = nextOf(ctx, facts({ ticket: { gate }, runs: [openReview] }));
      expect(reviewing).toMatchObject({ kind: "ready", running_run: openReview.id });
      expect(reviewing.commands).toEqual([
        expect.stringContaining(`Wait for the running Run ${openReview.id} to end`),
      ]);
      // 見直しが終われば、重い指摘があっても段は見直しを判定しないので dg pr ready を返す
      const reviewed = nextOf(ctx, facts({ ticket: { gate }, runs: [review(6, heavy)] }));
      expect(reviewed).toMatchObject({ kind: "ready", running_run: null });
      expect(reviewed.commands[0]).toContain("pr ready t1");
      // 出した PR（status review）は wait_merge で、開いた見直しの Run を待たない（マージは人を待つ手）
      expect(
        nextOf(ctx, facts({ ticket: { gate, status: "review" }, runs: [openReview] })),
      ).toMatchObject({ kind: "wait_merge" });
      // 使い回したブランチの前に始まった見直しの Run は待たない
      const stale = nextOf(
        ctx,
        facts({ ticket: { gate, branch_at: "2026-11-07T10:07:00Z" }, runs: [openReview] }),
      );
      expect(stale).toMatchObject({ kind: "ready", running_run: null });
    }
    expect(nextOf(ctx, facts()).kind).toBe("review");
  });

  it("ready の番で先端が base の今の先端を含まなければ、high も low も ready の前に base を取り込む手（merge_base）を返す。含む・読めない・free・ほかの段階は今までどおり（t1155）", async () => {
    const ctx = await prepared();
    const behind = { ref: "origin/main", contained: false };
    // high は見直しが通った後、low は見直しを判定しないので実装の後（PR がある draft）
    const turns = [
      { gate: undefined, runs: [review(6, passed)] },
      { gate: "high", runs: [review(6, passed)] },
      { gate: "low", runs: [] },
    ] as const;
    for (const { gate, runs } of turns) {
      const of = (over: Parameters<typeof facts>[0] = {}) =>
        facts({ runs: [...runs], ...over, ticket: { gate, ...over.ticket } });
      const stale = of({ base: behind });
      expect(mergesBaseBeforeReady(stale), String(gate)).toBe(true);
      const step = nextOf(ctx, stale);
      // 取り込みは親が行い、Run を開かない。サブエージェントに頼む文もモデルもない
      expect(step, String(gate)).toMatchObject({
        kind: "merge_base",
        step: null,
        running_run: null,
        model: null,
        ask_human: null,
        stage: { name: "reviewed", review_passed: true },
      });
      expect(step.commands).toEqual([
        expect.stringContaining("git merge --no-ff origin/main"),
        expect.stringContaining("git merge --abort"),
        expect.stringContaining("push the work branch"),
      ]);
      // 競合は手で解かず、印を付けて手直しに回す
      expect(step.commands[1]).toContain("deguboard: ticket=t1 step=fix");
      expect(step.commands.join(" ")).not.toContain("pr ready");
      // 含む・読んでいない（読めない）ときは ready
      for (const base of [{ ref: "origin/main", contained: true }, undefined]) {
        expect(mergesBaseBeforeReady(of({ base })), String(gate)).toBe(false);
        expect(nextOf(ctx, of({ base })).kind, String(gate)).toBe("ready");
      }
      // 出した PR（status review）は、含まなくても wait_merge（マージの前の dg gate の base が止める）
      expect(nextOf(ctx, of({ base: behind, ticket: { status: "review" } })).kind).toBe(
        "wait_merge",
      );
      // 競合の手直しを頼んだ後（push のない手直しの Run が実行中）と、開いたままの見直しの Run は、終わりを待つ
      for (const open of [
        run("fix", 7, { finished_at: null, result: null }),
        ...(gate === "low" ? [review(7, null, { finished_at: null, result: null })] : []),
      ]) {
        const waiting = nextOf(ctx, of({ base: behind, runs: [...runs, open] }));
        expect(waiting, String(gate)).toMatchObject({ kind: "merge_base", running_run: open.id });
        expect(waiting.commands).toEqual([expect.stringContaining("Wait for the running Run")]);
      }
    }
    // free は base を判定しないので取り込まない
    const free = facts({ ticket: { gate: "free" }, base: behind });
    expect(mergesBaseBeforeReady(free)).toBe(false);
    expect(nextOf(ctx, free).kind).toBe("ready");
    // high で見直しが通っていない段階（見直しの前・重い指摘・見直しの後の push）は、含まなくても見直しと手直しが先
    expect(nextOf(ctx, facts({ base: behind })).kind).toBe("review");
    expect(nextOf(ctx, facts({ base: behind, runs: [review(6, heavy)] })).kind).toBe("fix");
    expect(nextOf(ctx, facts({ base: behind, runs: [review(1, passed)] })).kind).toBe("review");
    // PR がまだない low は実装が先
    expect(nextOf(ctx, facts({ base: behind, ticket: { gate: "low", pr: undefined } })).kind).toBe(
      "implement",
    );
  });

  it("段のないまま ready にした low のチケットを high に上げると、見直しがないので review の手を返す", async () => {
    const ctx = await prepared();
    // low で見直しを飛ばして PR を出した（status review）。そのままなら wait_merge
    const low = facts({ ticket: { gate: "low", status: "review" } });
    expect(nextOf(ctx, low).kind).toBe("wait_merge");
    // high に上げると、見直しの Run がないので implemented に戻り、見直しを頼む
    const high = facts({ ticket: { gate: "high", status: "review" } });
    expect(stageOf(high).name).toBe("implemented");
    const step = nextOf(ctx, high);
    expect(step).toMatchObject({ kind: "review", step: "review", running_run: null });
    expect(step.commands[0]).toContain("deguboard: ticket=t1 step=review");
  });

  it("実行中の Run で置き換えるのは実装・見直し・手直し・ready の手だけ。使い回したブランチの前に始まった Run は数えない", async () => {
    const ctx = await prepared();
    const kind = (f: StageFacts) => nextOf(ctx, f);
    const openFix = run("fix", 7, { finished_at: null, result: null });
    // 完了（done）・依存待ち（wait_deps）・マージ待ち（wait_merge）は、実行中の Run があっても待たない
    expect(
      kind(
        facts({
          ticket: { status: "done" },
          runs: [run("implement", 1, { finished_at: null, result: null })],
        }),
      ),
    ).toMatchObject({ kind: "done", commands: [] });
    expect(
      kind(
        facts({
          ticket: { status: "todo", pr: undefined },
          waiting: ["t2"],
          runs: [run("implement", 1, { finished_at: null, result: null })],
        }),
      ),
    ).toMatchObject({ kind: "wait_deps", commands: [] });
    const merge = kind(
      facts({
        ticket: { status: "review" },
        runs: [review(6, passed), openFix],
        pushedAt: "2026-11-07T10:05:00Z",
      }),
    );
    expect(merge).toMatchObject({ kind: "wait_merge" });
    expect(merge.commands).toEqual([
      expect.stringContaining("gate t1 --for merge"),
      expect.stringContaining("pr merge t1 --approved-by human"),
    ]);
    // branch_at より前に始まった実装の Run は、このブランチの作業ではないので待たない
    const stale = kind(
      facts({
        ticket: { pr: undefined, branch_at: "2026-11-07T10:03:00Z" },
        runs: [run("implement", 1, { finished_at: null, result: null })],
      }),
    );
    expect(stale).toMatchObject({ kind: "implement", running_run: null });
    expect(stale.commands[0]).toContain("deguboard: ticket=t1 step=implement");
  });

  it("サブエージェントの手直しの Run が push なしで返った（止まって待っている印がある）ら、待たずに wait_human で続きを送るか人に聞く", async () => {
    const ctx = await prepared();
    const returned = run("fix", 7, {
      finished_at: null,
      result: null,
      waiting_since: "2026-11-07T10:08:00Z",
    });
    const step = nextOf(
      ctx,
      facts({
        pushedAt: "2026-11-07T10:05:00Z",
        runs: [review(6, heavy), returned],
      }),
    );
    expect(step).toMatchObject({
      kind: "wait_human",
      step: "fix",
      running_run: returned.id,
      stage: { name: "waiting_human" },
    });
    expect(step.commands).toEqual([]);
    expect(step.ask_human).toContain("returned without a push");
  });

  it("implement・fix の手の model は plan.tier を models.* に対応させ、tier を省いた段階は standard、対応が空なら null。review とほかの手は null", async () => {
    const ctx = await prepared();
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    const created = await runCommand(planCreate, ctx, {
      tickets: ["t1", "t2"],
      tier: { t1: "heavy", t2: "light" },
    });
    // 承認待ちの Plan のチケットは implement を返さない（PL-5）。以下は承認した後の手を確かめる
    await runCommand(planApprove, ctx, { plan: created.data.id, approved_by: "human" });
    const models = { light: "haiku", standard: "sonnet", heavy: "opus" };
    const withModels = { ...ctx, config: { ...ctx.config, models } };
    const kind = (f: StageFacts) => nextOf(withModels, f);
    const todo = (id: string) =>
      facts({ ticket: { id: id as TicketFacts["id"], status: "todo", pr: undefined } });
    // tier に対応するモデル（heavy は opus、light は haiku）
    expect(kind(todo("t1"))).toMatchObject({ kind: "implement", model: "opus" });
    expect(kind(todo("t2"))).toMatchObject({ kind: "implement", model: "haiku" });
    // Plan に入らないチケットは standard（tier を省いた段階と同じ）
    expect(kind(todo("t3"))).toMatchObject({ kind: "implement", model: "sonnet" });
    // 直す手は実装と同じモデル。見直しと、見直しが通った後の手は親のモデル（null）
    expect(kind(facts({ runs: [review(6, heavy)] }))).toMatchObject({ kind: "fix", model: "opus" });
    expect(kind(facts({ runs: [] }))).toMatchObject({ kind: "review", model: null });
    expect(kind(facts({ runs: [review(6, passed)] }))).toMatchObject({
      kind: "ready",
      model: null,
    });
    // 対応が空なら null（親のモデル）
    const bare = {
      ...ctx,
      config: { ...ctx.config, models: { light: "", standard: "", heavy: "" } },
    };
    expect(nextOf(bare, todo("t1"))).toMatchObject({ kind: "implement", model: null });
    expect(nextOf(bare, todo("t3"))).toMatchObject({ kind: "implement", model: null });
    // 既定の config（models.* は空）の dg next も model を返す
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step).toMatchObject({ kind: "implement", model: null, plan: { tier: "heavy" } });
  });

  it("前の版が書いた models.<agent>.<tier> は未知の鍵で、config の読み込みを壊さず、チームの config でも個人の config でも dg next の model に効かない（t1465）", async () => {
    const ctx = await prepared();
    const created = await runCommand(planCreate, ctx, {
      tickets: ["t1", "t2"],
      tier: { t1: "heavy", t2: "light" },
    });
    await runCommand(planApprove, ctx, { plan: created.data.id, approved_by: "human" });
    // 前の版の形の config（agent ごとの入れ子）をそのまま渡しても、models.<tier> だけを引く。手直しも同じ
    const models = {
      ...ctx.config.models,
      light: "haiku",
      heavy: "opus",
      codex: { light: "", standard: "", heavy: "gpt-heavy" },
      "claude-code": { light: "claude-light", standard: "", heavy: "claude-heavy" },
    };
    const withModels = { ...ctx, config: { ...ctx.config, models } };
    const todo = (id: string) =>
      facts({ ticket: { id: id as TicketFacts["id"], status: "todo", pr: undefined } });
    expect(nextOf(withModels, todo("t1")).model).toBe("opus");
    expect(nextOf(withModels, todo("t2")).model).toBe("haiku");
    expect(nextOf(withModels, facts({ runs: [review(6, heavy)] }))).toMatchObject({
      kind: "fix",
      model: "opus",
    });
    // agent ごとの鍵だけがあり models.<tier> が空なら、親のモデル（null）
    const onlyAgent = {
      ...ctx,
      config: {
        ...ctx.config,
        models: { ...ctx.config.models, codex: { light: "", standard: "", heavy: "gpt-heavy" } },
      },
    };
    expect(nextOf(onlyAgent, todo("t1")).model).toBeNull();

    // チームの config.yaml と個人の config.yaml に前の版の鍵が残っていても、読み込めて、models.<tier> を返す。
    // dg next は環境から agent を判定しないので、環境を変えて呼び分けない
    await runCommand(configSet, asHuman(ctx), { key: "models.heavy", value: "opus" });
    await runCommand(configSet, asHuman(ctx), { key: "models.codex.heavy", value: "gpt-team" });
    await runCommand(configSet, asHuman(ctx), {
      key: "models.claude-code.heavy",
      value: "claude-team",
    });
    await mkdir(ctx.repo.localDir, { recursive: true });
    await writeFile(
      path.join(ctx.repo.localDir, "config.yaml"),
      "models:\n  codex:\n    heavy: gpt-mine\n  claude-code:\n    heavy: claude-mine\n",
    );
    // 文脈の config は開いたときの値なので、書いた後は開き直す
    const reopen = () =>
      openContext({ cwd: ctx.repo.topLevel, actor: { kind: "agent", user: "eiki" } });
    const asked = await runCommand(next, { ...(await reopen()), env: {} }, { ticket: "t1" });
    expect((asked.data as NextStep).model).toBe("opus");
    // 個人の config の鍵は、ほかの未知の鍵と同じく無視した項目として validate が警告する。チームの config の鍵は、
    // なくした項目として警告する（文の組み合わせは storage/removed-config-keys.test.ts。t1472）
    const v = await runCommand(validate, await reopen(), {});
    expect(v.data.ok).toBe(true);
    expect(
      v.data.issues.filter((i) => i.code === "local_config_ignored").map((i) => i.message),
    ).toEqual([
      "Ignored the personal setting models.codex.heavy",
      "Ignored the personal setting models.claude-code.heavy",
    ]);
    expect(
      v.data.issues
        .filter((i) => i.path === "config.yaml")
        .map((i) => [i.code, i.message.split(" ")[0]]),
    ).toEqual([
      ["removed_config_key", "models.claude-code.heavy"],
      ["removed_config_key", "models.codex.heavy"],
    ]);
  });

  it("承認待ちの Plan に入った todo は、dg next が着手ではなく人の承認を待つ手（wait_human）と Plan を返し、ticket show も同じ段階を出す。承認すると implement に戻る（PL-5）", async () => {
    const ctx = await prepared();
    const created = await runCommand(planCreate, ctx, { tickets: ["t1"] });
    const planId = created.data.id;
    const waiting = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(waiting).toMatchObject({
      kind: "wait_human",
      step: null,
      stage: { name: "awaiting_approval" },
      plan: { id: planId },
      running_run: null,
      commands: [],
      brief: null,
    });
    expect(waiting.ask_human).toContain(planId);
    const shown = (await runCommand(ticketShow, ctx, { ticket: "t1" })).data as TicketDetail;
    expect(shown.stage).toEqual(waiting.stage);
    // 承認すると、同じチケットは着手できる todo に戻る
    await runCommand(planApprove, ctx, { plan: planId, approved_by: "human" });
    expect((await runCommand(next, ctx, { ticket: "t1" })).data).toMatchObject({
      kind: "implement",
      stage: { name: "todo" },
    });
  });

  it("Iteration が planned でほかに active がある・closed の todo は、claim が拒否するので着手でなく wait_human と理由・出口を返す。planned だけなら着手（claim が開始する）（IT-4）", async () => {
    const ctx = await prepared();
    const human = asHuman(ctx);
    await runCommand(ticketCreate, ctx, { title: "C", approved_by: "human" });
    for (const name of ["Sprint 1", "Sprint 2", "Sprint 3"])
      await runCommand(iterationCreate, human, { name });
    await runCommand(iterationAdd, human, { iteration: "s2", tickets: ["t1"] });
    await runCommand(iterationAdd, human, { iteration: "s3", tickets: ["t3"] });
    // ほかに active がなければ、planned の Iteration のチケットは着手できる（claim が開始する）
    expect((await runCommand(next, ctx, { ticket: "t1" })).data).toMatchObject({
      kind: "implement",
      stage: { name: "todo" },
    });
    await runCommand(iterationStart, human, { iteration: "s1" });
    const waiting = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(waiting).toMatchObject({
      kind: "wait_human",
      step: null,
      stage: { name: "todo" },
      running_run: null,
      commands: [],
      brief: null,
    });
    expect(waiting.ask_human).toContain("t1 is in s2 (planned, and s1 is active)");
    expect(waiting.ask_human).toContain("dg iteration add s1 t1");
    // active の Iteration のチケットと、Iteration のないチケットは今までどおり着手する
    await runCommand(iterationAdd, human, { iteration: "s1", tickets: ["t1"] });
    expect((await runCommand(next, ctx, { ticket: "t1" })).data).toMatchObject({
      kind: "implement",
    });
    expect((await runCommand(next, ctx, { ticket: "t2" })).data).toMatchObject({
      kind: "implement",
    });
    // 閉じた Iteration に残った todo（閉じると外すので、直接の編集やマージで残ったもの）も着手しない
    await human.store.update("iteration", "s3", { status: "closed" });
    const closed = (await runCommand(next, ctx, { ticket: "t3" })).data as NextStep;
    expect(closed).toMatchObject({ kind: "wait_human" });
    expect(closed.ask_human).toContain("t3 is in s3 (closed, and s1 is active)");
  });

  it("CLI・HTTP・MCP が写す一覧に next があり、読み取りだけ（write: false）", () => {
    expect(findCommand("next")).toMatchObject({ write: false, needs: "store" });
  });
});

describe("列の WIP の上限（wipOverOf。WF-8）", () => {
  const tickets = (...statuses: Ticket["status"][]) => statuses.map((status) => ({ status }));

  it("上限を超えた列だけを返し、上限のない列は見ない。着手するときは in_progress が上限ちょうどでも超えるとみなす", () => {
    const wip = { in_progress: 2, review: 1 };
    expect(wipOverOf(tickets("in_progress", "in_progress", "todo", "todo"), wip)).toEqual([]);
    expect(wipOverOf(tickets("in_progress", "in_progress"), wip, { starting: true })).toEqual([
      { status: "in_progress", count: 2, limit: 2, at_limit: true },
    ]);
    // review は着手で増えないので、ちょうどなら超えない
    expect(wipOverOf(tickets("review"), wip, { starting: true })).toEqual([]);
    expect(wipOverOf(tickets("review", "review", "done", "done"), { ...wip, todo: 1 })).toEqual([
      { status: "review", count: 2, limit: 1, at_limit: false },
    ]);
  });
});

describe("dg next の WIP の上限（WF-8）", () => {
  async function board() {
    const ctx = await reopenInitialized(await initializedLocalFixture());
    for (const title of ["A", "B", "C"]) await runCommand(ticketCreate, ctx, { title });
    return ctx;
  }
  const nextOfT = async (ctx: Awaited<ReturnType<typeof board>>, ticket: string) => {
    const result = await runCommand(next, ctx, { ticket });
    return { step: result.data as NextStep, warnings: result.warnings };
  };

  it("上限を超える列があると、警告と先の列を進める手を先に返し、着手（claim）の手も返す", async () => {
    const ctx = await board();
    await runCommand(workflowSet, ctx, { definition: { wip: { in_progress: 1, review: 1 } } });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    const { step, warnings } = await nextOfT(ctx, "t2");
    expect(step.kind).toBe("implement");
    expect(step.commands[0]).toBe(
      "WIP limit (in_progress): rather than starting new work, first advance a ticket in a column further along (in_progress: t1) with dg --json --actor agent next <id> --reserve. Starting is not refused",
    );
    // 拒否しない：着手の手（claim）はそのまま残る
    expect(step.commands.some((c) => c.includes("ticket claim t2"))).toBe(true);
    expect(warnings).toContain(
      "The In Progress column (in_progress) is at its WIP limit (1 of 1, wip in workflow.yaml), so starting another ticket goes over it",
    );

    // 着手しない手（そのチケット自身を先へ進める）は、警告だけで手を足さない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "in_progress" });
    const claimed = await nextOfT(ctx, "t1");
    expect(claimed.step.kind).toBe("implement");
    expect(claimed.step.commands.some((c) => c.startsWith("WIP limit"))).toBe(false);
    expect(claimed.warnings).toContain(
      "The In Progress column (in_progress) is over its WIP limit (2 for a limit of 1, wip in workflow.yaml)",
    );
  });

  it("review の列が上限を超えると、着手の手の前に review の列のチケットを進める手を置く。ちょうどなら超えない", async () => {
    const ctx = await board();
    await runCommand(workflowSet, ctx, { definition: { wip: { review: 1 } } });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "review" });
    // review は着手で増えないので、上限ちょうどでは手も警告も足さない
    const atLimit = await nextOfT(ctx, "t3");
    expect(atLimit.step.commands.some((c) => c.startsWith("WIP limit"))).toBe(false);
    expect(atLimit.warnings.some((w) => w.includes("WIP limit"))).toBe(false);

    await runCommand(ticketMove, ctx, { ticket: "t2", status: "in_progress" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "review" });
    const { step, warnings } = await nextOfT(ctx, "t3");
    expect(step.commands[0]).toBe(
      "WIP limit (review): rather than starting new work, first advance a ticket in a column further along (review: t1, t2) with dg --json --actor agent next <id> --reserve. Starting is not refused",
    );
    expect(step.commands.some((c) => c.includes("ticket claim t3"))).toBe(true);
    expect(warnings).toContain(
      "The Review column (review) is over its WIP limit (2 for a limit of 1, wip in workflow.yaml)",
    );
  });

  it("todo の列が上限を超えると、todo でなく in_progress から先の列のチケットを進める手を置く", async () => {
    const ctx = await board();
    await runCommand(workflowSet, ctx, { definition: { wip: { todo: 1 } } });
    await runCommand(ticketMove, ctx, { ticket: "t3", status: "in_progress" });
    const { step, warnings } = await nextOfT(ctx, "t1");
    // 進める先に todo の列（t1・t2）は挙げない
    expect(step.commands[0]).toBe(
      "WIP limit (todo): rather than starting new work, first advance a ticket in a column further along (in_progress: t3) with dg --json --actor agent next <id> --reserve. Starting is not refused",
    );
    expect(step.commands.some((c) => c.includes("ticket claim t1"))).toBe(true);
    expect(warnings).toContain(
      "The Todo column (todo) is over its WIP limit (2 for a limit of 1, wip in workflow.yaml)",
    );
  });

  it("着手するチケットの Run が実行中なら、先の列を進める手を置かずに終わりを待つ手だけを返し、警告は出す", async () => {
    const ctx = await board();
    await runCommand(workflowSet, ctx, { definition: { wip: { in_progress: 1 } } });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    const started = (
      await runCommand(runStart, ctx, { ticket: "t2", step: "implement", agent: "claude-code" })
    ).data as Run;
    const { step, warnings } = await nextOfT(ctx, "t2");
    expect(step).toMatchObject({
      kind: "implement",
      stage: { name: "todo" },
      running_run: started.id,
    });
    expect(step.commands).toEqual([
      expect.stringContaining(`Wait for the running Run ${started.id}`),
    ]);
    expect(warnings).toContain(
      "The In Progress column (in_progress) is at its WIP limit (1 of 1, wip in workflow.yaml), so starting another ticket goes over it",
    );
  });

  it("wip は config の work.parallel と別に扱い、work.parallel は今のまま読める", async () => {
    const ctx = await board();
    await runCommand(configSet, ctx, { key: "work.parallel", value: "1" });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "in_progress" });
    // wip を書かなければ既定（in_progress 5・review 3）で、work.parallel の 1 を超えても上限の警告は出ない
    const fresh = await openContext({ cwd: ctx.repo.topLevel, actor: ctx.actor });
    expect(fresh.config.work.parallel).toBe(1);
    const { step, warnings } = await nextOfT(fresh, "t3");
    expect(step.commands.some((c) => c.startsWith("WIP limit"))).toBe(false);
    expect(warnings.some((w) => w.includes("WIP limit"))).toBe(false);
  });
});

describe("別のセッションが予約したチケットの手（heldStepOf。PL-7）", () => {
  it("進める手（step・実行中の Run・モデル・コマンド・人への問い・頼む文）を落とし、進めているセッションの文だけを commands に返す。段階・PR・Plan はそのまま", () => {
    const step: NextStep = {
      ticket: "t1",
      stage: { name: "reviewed", reviews: 1, fixes: 1, review_passed: false, reason: "r" },
      kind: "fix",
      step: "fix",
      running_run: "r-1",
      pr: 7,
      plan: { id: "p1", tier: "heavy", scope: "s", approach: "a" },
      model: "some-model",
      commands: ["Put deguboard: ticket=t1 step=fix on the first line"],
      ask_human: "ask",
      brief: "deguboard: ticket=t1 step=fix",
    };
    expect(heldStepOf(step, "t1 is being worked on by another session of yours")).toEqual({
      ticket: "t1",
      stage: step.stage,
      kind: "wait_session",
      step: null,
      running_run: null,
      pr: 7,
      plan: step.plan,
      model: null,
      commands: ["t1 is being worked on by another session of yours"],
      ask_human: null,
      brief: null,
    });
  });
});
