// dg next の統合チケットの案内（EX-13・TK-16）を、手の組み立て（nextOf）と、git を読む経路の代表に通す：
// from に to にない変更があるかの読み（git/promotion.ts）・done のチケットの勧め・統合の PR の競合の読み（withPromoteConflict）・
// 2 回目からの統合の base の条件の読み（readPromoteBase。満たすかの組み合わせは gate-judge.test.ts）。
// 勧めるか・手順の文の組み合わせは promote-next.test.ts が網羅するので、ここは経路の代表だけを通す

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, type Fixture } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import {
  readPromoteBase,
  readPromotion,
  type PromoteBaseRead,
  type PromotedHead,
} from "../git/promotion.js";
import type { Run, RunReview } from "../model/run.js";
import { runCommand } from "./define.js";
import { epicCreate, epicUpdate } from "./epic.js";
import { gate } from "./gate.js";
import type { GateView } from "./gate-judge.js";
import { iterationCreate, iterationUpdate } from "./iteration.js";
import {
  next,
  nextOf,
  promoteConflictOf,
  stageFactsOf,
  withBaseFact,
  withPromoteConflict,
  type NextStep,
  type StageFacts,
} from "./next.js";
import { configSet } from "./setup.js";
import { ticketClaim, ticketCreate, ticketMove } from "./ticket.js";

afterEach(runCleanups);

const promote = { from: "develop", to: "main" };

const passed: RunReview = { heavy: 0, light: 0, passed: true };
/** 最後の push（10:05）より後に閉じた、通った見直しの Run（段階の判定が読む欄だけを持つ） */
const review = (): Run =>
  ({
    id: "r6",
    ticket: "t1",
    step: "review",
    started_at: "2026-11-07T10:06:00Z",
    finished_at: "2026-11-07T10:07:00Z",
    result: "success",
    waiting_since: null,
    review: passed,
  }) as unknown as Run;

type TicketFacts = StageFacts["ticket"];
/** 段階の事実。ticket は既定（in_progress・PR #7・統合チケット t1）に重ねる */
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
      branch: "develop",
      branch_at: "2026-11-07T10:00:00Z",
      base: "main",
      promote,
      ...over.ticket,
    },
  }) as StageFacts;

const localContext = async () => reopenInitialized(await initializedLocalFixture());

describe("done の手に載せる統合チケットの起票の勧め（nextOf。EX-13）", () => {
  const suggestion = { commands: ["Only after a person approves filing it: x"], ask: "ask" };

  it("done のチケットは、勧めがあれば人に聞く文と承認の後のコマンドを返す。手は done のまま", async () => {
    const ctx = await localContext();
    const done = facts({ ticket: { status: "done", promote: undefined } });
    expect(nextOf(ctx, done, { promoteSuggestion: suggestion })).toMatchObject({
      kind: "done",
      step: null,
      ask_human: "ask",
      commands: suggestion.commands,
    });
    expect(nextOf(ctx, done, { promoteSuggestion: null })).toMatchObject({
      kind: "done",
      ask_human: null,
      commands: [],
    });
    expect(nextOf(ctx, done)).toMatchObject({ kind: "done", ask_human: null, commands: [] });
  });

  it("abandoned のチケットと終わっていないチケットの手には載せない", async () => {
    const ctx = await localContext();
    const opts = { promoteSuggestion: suggestion };
    expect(
      nextOf(ctx, facts({ ticket: { status: "abandoned", promote: undefined } }), opts),
    ).toMatchObject({ kind: "done", ask_human: null, commands: [] });
    const working = nextOf(ctx, facts({ ticket: { promote: undefined } }), opts);
    expect(working.kind).toBe("review");
    expect(working.ask_human).toBeNull();
  });
});

describe("統合の PR が向き先と競合したときの手（promoteConflictOf・nextOf。TK-16）", () => {
  it("PR のある終わっていない統合チケットは、段によらず人に聞く手（wait_human）になり、from を base にしたチケットで直す手順を返す", async () => {
    const ctx = await localContext();
    const stages: Array<Parameters<typeof facts>[0]> = [
      // implemented（見直しの前）
      {},
      // reviewed（見直しが通った draft。ready の番）
      { runs: [review()] },
      // ready（マージ待ち）
      { ticket: { status: "review" }, runs: [review()] },
    ];
    for (const over of stages) {
      const conflicting = facts({ ...over, conflictsWith: "origin/main" });
      expect(promoteConflictOf(conflicting)).toBe("origin/main");
      const step = nextOf(ctx, conflicting);
      expect(step, JSON.stringify(over)).toMatchObject({
        kind: "wait_human",
        step: null,
        running_run: null,
        brief: null,
      });
      expect(step.ask_human).toContain(
        "The pull request of t1 (develop into main) conflicts with main",
      );
      expect(step.commands).toEqual([
        expect.stringContaining("ticket create 'Merge main into develop' --base develop"),
        expect.stringContaining("git merge --no-ff origin/main"),
        expect.stringContaining("--method merge"),
        expect.stringContaining("next t1"),
      ]);
    }
  });

  it("競合の事実がない・普通のチケット・PR の前（claimed）・終わったチケットは、今までどおりの手", async () => {
    const ctx = await localContext();
    expect(promoteConflictOf(facts())).toBeNull();
    expect(nextOf(ctx, facts()).kind).toBe("review");
    // 普通のチケットは、事実があっても見ない（読むのは統合チケットだけ）
    const plain = facts({ ticket: { promote: undefined }, conflictsWith: "origin/main" });
    expect(promoteConflictOf(plain)).toBeNull();
    expect(nextOf(ctx, plain).kind).toBe("review");
    const claimed = facts({ ticket: { pr: undefined }, conflictsWith: "origin/main" });
    expect(promoteConflictOf(claimed)).toBeNull();
    expect(nextOf(ctx, claimed).kind).toBe("implement");
    const done = facts({ ticket: { status: "done" }, conflictsWith: "origin/main" });
    expect(promoteConflictOf(done)).toBeNull();
    expect(nextOf(ctx, done).kind).toBe("done");
  });

  it("ready の番で from が to の先端を含まない（競合はしない）統合チケットの merge_base は、worktree で merge する手ではなく、同じ手順を人に聞く文つきで返す", async () => {
    const ctx = await localContext();
    const behind = facts({
      runs: [review()],
      base: { ref: "origin/main", contained: false },
    });
    const step = nextOf(ctx, behind);
    expect(step).toMatchObject({ kind: "merge_base", step: null, running_run: null });
    expect(step.ask_human).toContain(
      "develop, the branch of t1, does not contain the current tip of main",
    );
    expect(step.commands.join("\n")).not.toContain("In the worktree of the work branch");
    expect(step.commands.join("\n")).not.toContain("resolve the conflict");
    expect(step.commands[0]).toContain("ticket create 'Merge main into develop' --base develop");
    // 普通のチケットの merge_base は、worktree で merge する手のまま
    const plain = nextOf(ctx, { ...behind, ticket: { ...behind.ticket, promote: undefined } });
    expect(plain).toMatchObject({ kind: "merge_base", ask_human: null });
    expect(plain.commands[0]).toContain("In the worktree of the work branch");
  });

  it("to に from 以外の変更がなければ（前の統合のマージコミットだけ）、from が to の先端を含まなくても取り込みの手を返さず ready に進む。to に自分のコミットがあれば返す（t1346）", async () => {
    const ctx = await localContext();
    const behind = (promoteBase: PromoteBaseRead) =>
      nextOf(
        ctx,
        facts({
          runs: [review()],
          base: { ref: "origin/main", contained: false, promote: promoteBase },
        }),
      );
    expect(behind({ kind: "read", ownCommits: 0, merge: "same" }).kind).toBe("ready");
    for (const unmet of [
      { kind: "read", ownCommits: 1, merge: null },
      { kind: "read", ownCommits: 0, merge: "differs" },
      { kind: "read", ownCommits: 0, merge: "none" },
    ] satisfies PromoteBaseRead[]) {
      const step = behind(unmet);
      expect(step.kind, JSON.stringify(unmet)).toBe("merge_base");
      expect(step.ask_human).toContain("does not contain the current tip of main");
    }
  });
});

describe("2 回目からの統合の base の条件（readPromoteBase・dg gate・withBaseFact。t1346）", () => {
  /** origin の main に develop をマージコミットで入れて push する。amend は、マージコミットに足す変更（file を content に） */
  async function mergeDevelopIntoMain(f: Fixture, amend?: { file: string; content: string }) {
    await git(f.cloneA, ["fetch", "-q", "origin"]);
    await git(f.cloneA, ["checkout", "-q", "--detach", "origin/main"]);
    await git(f.cloneA, ["merge", "-q", "--no-ff", "-m", "develop を統合", "origin/develop"]);
    if (amend) {
      await writeFile(path.join(f.cloneA, amend.file), amend.content);
      await git(f.cloneA, ["add", amend.file]);
      await git(f.cloneA, ["commit", "-q", "--amend", "--no-edit"]);
    }
    await git(f.cloneA, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    await git(f.cloneA, ["checkout", "-q", "main"]);
  }

  it("前の統合がマージコミットで入った後、from が進んだだけなら base を満たす。マージコミットが変更を持つ・to に自分のコミットがあると満たさない", async () => {
    const f = await initializedFixture();
    // PR を使わない形にして、gh なしで dg gate を通す（base の条件の読み方は PR を使う形と同じ関数）
    await runCommand(configSet, await reopenInitialized(f), {
      key: "review.mode",
      value: "local",
    });
    const ctx = await reopenInitialized(f);
    await developFromMain(f);
    await pushFileOn(f, "develop", "a.txt", "1\n");
    await mergeDevelopIntoMain(f);
    await runCommand(ticketCreate, ctx, {
      title: "Merge develop into main",
      promote_from: "develop",
      promote_to: "main",
    });
    await runCommand(ticketClaim, ctx, { ticket: "t1" });
    const rev = async (ref: string) => (await git(f.cloneA, ["rev-parse", ref])).stdout.trim();
    const read = async () =>
      readPromoteBase(ctx.repo, await rev("origin/develop"), await rev("origin/main"));
    const baseOfGate = async () =>
      (
        (await runCommand(gate, ctx, { ticket: "t1", for: "merge" })).data as GateView
      ).conditions.find((c) => c.id === "base")!;
    /** ready の番（見直しが通った PR つきの統合チケット）の事実に、dg next と同じ読みで base の事実を足す */
    const baseOfNext = async () =>
      (await withBaseFact(ctx, facts({ runs: [review()], pushedSha: await rev("origin/develop") })))
        .base;

    // 2 回目の統合：develop が進み、main には前の統合のマージコミットだけがある（develop はそれを含まない）
    const second = await pushFileOn(f, "develop", "a.txt", "1\n2\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 0, merge: "same" });
    const met = await baseOfGate();
    expect(met.ok).toBe(true);
    expect(met.detail).toContain(`does not contain the current tip of base`);
    expect(met.detail).toContain(`gives the tree of ${second.slice(0, 8)}`);
    expect(await baseOfNext()).toMatchObject({
      contained: false,
      promote: { kind: "read", ownCommits: 0, merge: "same" },
    });

    // main のマージコミットが、develop にない変更を持つ（手で足した変更）：マージコミットだけでも満たさない
    await mergeDevelopIntoMain(f, { file: "evil.txt", content: "main だけ\n" });
    await pushFileOn(f, "develop", "a.txt", "1\n2\n3\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 0, merge: "differs" });
    expect((await baseOfGate()).ok).toBe(false);

    // main に自分のコミット（hotfix）がある：今までどおり、to を from に入れるまで満たさない
    await pushFileOn(f, "main", "hotfix.txt", "main\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 1, merge: null });
    const unmet = await baseOfGate();
    expect(unmet.ok).toBe(false);
    expect(unmet.detail).toContain("base has 1 commit(s) of its own that the branch lacks");
    expect(await baseOfNext()).toMatchObject({
      contained: false,
      promote: { kind: "read", ownCommits: 1 },
    });
  });
});

/** branch の先端に、file を content にしたコミットを積んで origin へ push する（checkout は main に戻す）。積んだ先端を返す */
async function pushFileOn(
  f: Fixture,
  branch: string,
  file: string,
  content: string,
): Promise<string> {
  await git(f.cloneA, ["fetch", "-q", "origin"]);
  await git(f.cloneA, ["checkout", "-q", "--detach", `origin/${branch}`]);
  await writeFile(path.join(f.cloneA, file), content);
  await git(f.cloneA, ["add", file]);
  await git(f.cloneA, ["commit", "-q", "-m", `${branch}: ${file}`]);
  await git(f.cloneA, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
  await git(f.cloneA, ["checkout", "-q", "main"]);
  return tip;
}

/** 長く続くブランチ develop を、main の今の先端に作って push する */
async function developFromMain(f: Fixture): Promise<void> {
  await git(f.cloneA, ["push", "-q", "origin", "main:refs/heads/develop"]);
}

describe("from に to にない変更があるかの読み（readPromotion）", () => {
  it("to にないコミットの数と、マージで to が変わるかを、取り込んだ今の先端で読む。squash で統合済み・競合・from のブランチがない・確かめられない場合を見分ける", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await developFromMain(f);
    const read = (commits: number, changes: boolean, promoted = false) => ({
      kind: "read",
      commits,
      changes,
      promoted,
    });
    const tip = async (ref: string) => (await git(f.cloneA, ["rev-parse", ref])).stdout.trim();
    // 同じ先端：入れるものはない
    expect(await readPromotion(ctx.repo, "develop", "main")).toEqual(read(0, false));
    // develop が進む：手元の追跡ブランチが古くても、取り込んで読む
    await pushFileOn(f, "develop", "a.txt", "develop\n");
    expect(await readPromotion(ctx.repo, "develop", "main")).toEqual(read(1, true));
    // main に同じ中身が入った（squash の統合）：コミットは残るが、マージしても main は変わらない
    await pushFileOn(f, "main", "a.txt", "develop\n");
    expect(await readPromotion(ctx.repo, "develop", "main")).toEqual(read(1, false));
    // 両方が同じファイルを別の中身にした：競合は、入れる変更があるとする
    await pushFileOn(f, "develop", "a.txt", "develop 2\n");
    await pushFileOn(f, "main", "a.txt", "main 2\n");
    expect(await readPromotion(ctx.repo, "develop", "main")).toEqual(read(2, true));
    // 統合した先端（promotedHeads）は、変更があると読んだときだけ比べる：from の先端と同じなら promoted。
    // 手元にないコミットと、from の先端を含まない先端（統合の後に from へ積んだ）は promoted にしない
    const merged = await tip("origin/develop");
    const before = await tip("origin/develop~1");
    /** 渡した順に 1 つずつ読ませ、読ませた数を数える */
    let asked = 0;
    const heads = (...found: PromotedHead[]) =>
      [
        async function* () {
          for (const head of found) {
            asked += 1;
            yield head;
          }
        },
      ] as const;
    const pr = { source: "pull request #12 of the done promote ticket t9", reason: "gh failed" };
    expect(await readPromotion(ctx.repo, "develop", "main", ...heads({ head: merged }))).toEqual(
      read(2, true, true),
    );
    expect(
      await readPromotion(
        ctx.repo,
        "develop",
        "main",
        ...heads({ head: "0".repeat(40) }, { head: before }),
      ),
    ).toEqual(read(2, true));
    // 合う先端があれば、そこで読むのをやめる（後ろの出どころは読まない）。その前に読めなかった出どころは、もう要らない
    asked = 0;
    expect(
      await readPromotion(
        ctx.repo,
        "develop",
        "main",
        ...heads({ unread: pr }, { head: merged }, { head: before }, { unread: pr }),
      ),
    ).toEqual(read(2, true, true));
    expect(asked).toBe(2);
    // 合う先端がなく、読めなかった出どころがあれば、unread に残す
    expect(
      await readPromotion(ctx.repo, "develop", "main", ...heads({ head: before }, { unread: pr })),
    ).toEqual({ ...read(2, true), unread: [pr] });
    // 変更があると読まなかったとき（ここは from のブランチがない）は、統合した先端を読まない
    asked = 0;
    await readPromotion(ctx.repo, "release/9.x", "main", ...heads({ head: merged }));
    expect(asked).toBe(0);
    // from の先端が統合した先端の祖先（from を巻き戻した）なら promoted
    await git(f.cloneA, ["push", "-q", "-f", "origin", `${before}:refs/heads/develop`]);
    expect(await readPromotion(ctx.repo, "develop", "main", ...heads({ head: merged }))).toEqual(
      read(1, true, true),
    );
    await git(f.cloneA, ["push", "-q", "origin", `${merged}:refs/heads/develop`]);
    // from のブランチがない（統合の後に消した）：missing。to がないのは、確かめられない
    expect(await readPromotion(ctx.repo, "release/9.x", "main")).toEqual({ kind: "missing" });
    expect(await readPromotion(ctx.repo, "develop", "release/9.x")).toEqual({
      kind: "unreadable",
      reason: "branch release/9.x was not found",
    });
    // リモートに届かない：手元に追跡ブランチがあっても、確かめられないとする
    expect(
      await readPromotion({ ...ctx.repo, codeRemote: "nowhere" }, "develop", "main"),
    ).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("git fetch nowhere") });
    // 自動マージで git が失敗した（履歴のつながらないブランチは git がマージを断る）：競合（変更がある）と分けて、
    // 確かめられないとする
    const lone = (
      await git(f.cloneA, ["commit-tree", "-m", "つながらない履歴", `${merged}^{tree}`])
    ).stdout.trim();
    await git(f.cloneA, ["push", "-q", "origin", `${lone}:refs/heads/lone`]);
    expect(await readPromotion(ctx.repo, "lone", "main")).toMatchObject({
      kind: "unreadable",
      reason: expect.stringContaining("refusing to merge unrelated histories"),
    });
  });
});

describe("dg next が done のチケットで統合チケットの起票を勧める（EX-13）", () => {
  it("Epic のチケットがすべて done で、base が dg の作ったブランチなら、その base を既定の base へ統合するチケットを Epic に入れて起票するよう勧める。既定の base にない変更がないときと、起票した後は勧めない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/x" });
    await runCommand(ticketCreate, ctx, { title: "作業", epic: "e1" });
    // リモートにない feature/x を、最初の claim が作って Epic に記録する（EP-6）
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data.base_created).toBe("feature/x");
    const of = async () => (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    // feature/x と main が同じ先端：勧めない
    expect(await of()).toMatchObject({ kind: "done", ask_human: null, commands: [] });

    await pushFileOn(f, "feature/x", "a.txt", "feature\n");
    // Epic に終わっていないチケットがある間は、done のチケットでも勧めない
    await runCommand(ticketCreate, ctx, { title: "残りの作業", epic: "e1" });
    expect((await of()).ask_human).toBeNull();
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "テスト" });

    const suggested = await of();
    expect(suggested.kind).toBe("done");
    expect(suggested.ask_human).toContain(
      "feature/x has changes that main does not have (1 commits",
    );
    expect(suggested.ask_human).toContain(
      "every ticket of Epic e1 is done, and dg created its base branch feature/x",
    );
    expect(suggested.commands).toEqual([
      expect.stringContaining(
        "--promote-from feature/x --promote-to main --epic e1 --created-by human",
      ),
    ]);

    // 人の承認で起票した後は、同じ組をもう勧めない
    await runCommand(ticketCreate, ctx, {
      title: "Merge feature/x into main",
      promote_from: "feature/x",
      promote_to: "main",
      epic: "e1",
    });
    expect(await of()).toMatchObject({ kind: "done", ask_human: null, commands: [] });
  });

  it("Iteration も同じ：チケットがすべて done（リリースのチケットは数えない）で、base が dg の作ったブランチなら、Iteration に入れて起票するよう勧める", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "feature/s1" });
    await runCommand(ticketCreate, ctx, { title: "作業", iteration: "s1" });
    // リモートにない feature/s1 を、最初の claim が作って Iteration に記録する（IT-5）
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data.base_created).toBe("feature/s1");
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    // リリースの手順が起票したチケット（release-s1）が終わっていなくても、勧める
    await runCommand(ticketCreate, ctx, {
      title: "リリース",
      iteration: "s1",
      labels: ["release-s1"],
    });
    const suggested = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(suggested.kind).toBe("done");
    expect(suggested.ask_human).toContain(
      "every ticket of Iteration s1 is done, and dg created its base branch feature/s1",
    );
    expect(suggested.commands).toEqual([
      expect.stringContaining(
        "--promote-from feature/s1 --promote-to main --iteration s1 --created-by human",
      ),
    ]);
  });
});

describe("統合の PR の競合の読み（withPromoteConflict。TK-16）", () => {
  it("統合チケットの from の先端が to の今の先端と競合するときだけ、to の ref を事実に足す。競合しない・普通のチケット・終わったチケットには足さない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await developFromMain(f);
    await pushFileOn(f, "develop", "a.txt", "develop\n");
    await runCommand(ticketCreate, ctx, {
      title: "Merge develop into main",
      promote_from: "develop",
      promote_to: "main",
    });
    await runCommand(ticketClaim, ctx, { ticket: "t1" });
    const read = async (over: Partial<StageFacts["ticket"]> = {}) => {
      const ticket = { ...ctx.store.tickets.get("t1")!.data, ...over };
      const tip = (await git(f.cloneA, ["rev-parse", "origin/develop"])).stdout.trim();
      const found = await stageFactsOf(ctx, ticket);
      return (await withPromoteConflict(ctx, { ...found, ticket, pushedSha: tip })).conflictsWith;
    };

    // main が別のファイルで進んだ：from は to の先端を含まないが、競合しない
    await pushFileOn(f, "main", "b.txt", "main\n");
    expect(await read()).toBeUndefined();

    // main が同じファイルを別の中身にした：競合する
    await pushFileOn(f, "main", "a.txt", "main\n");
    expect(await read()).toBe("origin/main");
    expect(await read({ promote: undefined })).toBeUndefined();
    expect(await read({ status: "done" })).toBeUndefined();
  });
});
