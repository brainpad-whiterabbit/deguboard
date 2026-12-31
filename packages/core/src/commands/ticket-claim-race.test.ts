// 着手の競争（フレーム claim-race。ST-3・SY-3）：push の直前に別の clone が先に push し、拒否された claim が最新の状態からやり直す経路を、
// bare リモート付きの一時リポジトリで確かめる。やり直した後の判定の組み合わせ（ほかのユーザの claim・status・PR）は claim-judge.test.ts、
// 同時の claim の base の決定の組み合わせは base-create-judge.test.ts が git なしで見る。ここに置かないもの：
// - 負けた claim が予約を戻すこと（--take-over で越えた前の予約・取り込み直しの競合を含む）は reservations.test.ts
// - リモートに届かない claim は commands-offline.test.ts、push が続けて拒否されたときの上限は git/git.test.ts

import { afterEach, describe, expect, it } from "vitest";
import { git, revOf, tipOf, worktreesAndBranches } from "../../test/helpers/git-fixture.js";
import {
  headOf,
  initializedFixture,
  inSession,
  openRacer,
  reopenInitialized,
  rivalBeforePush,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { peekRunningRuns, startRun } from "../run/record.js";
import { readSessionClaim } from "./claim-sessions.js";
import { configSet } from "./config.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { epicCreate, epicShow } from "./epic.js";
import { readReservation } from "./reservations.js";
import { commit } from "./setup.js";
import { sync } from "./sync.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketShow } from "./ticket.js";

afterEach(runCleanups);

const NOW = new Date("2026-11-09T03:00:00Z");

describe("同時の claim で push に負けた側（ST-3・SY-3）", () => {
  /**
   * t1 と t2 のあるカンバンで、clone A の agent（eiki。セッション s-new）が claim を push する直前に、clone B の agent（taro）が
   * rivalTicket を claim して先に push する。clone A には、t1 の前の作業の手直しの Run（別のセッション s-old）が開いたまま残っている
   */
  async function racing(rivalTicket: "t1" | "t2") {
    const f = await initializedFixture();
    const human = await reopenInitialized(f, { now: () => NOW });
    for (const title of ["Raced", "Unrelated"]) await runCommand(ticketCreate, human, { title });
    const agent = await inSession(f.cloneA, "s-new", () => NOW);
    const fix = await startRun(agent.repo, {
      ticket: "t1",
      step: "fix",
      agent: "claude-code",
      session: "s-old",
      now: new Date("2026-11-09T01:00:00Z"),
    });
    const taro = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "agent", user: "taro" },
      now: () => NOW,
    });
    // rival が呼ばれた回数。1 回目の判定が通って push まで進んだこと（拒否は、やり直した後の判定）を見る
    const pushes = { raced: 0 };
    agent.hooks = rivalBeforePush(async () => {
      pushes.raced += 1;
      await runCommand(ticketClaim, taro, {
        approved_by: "human",
        no_worktree: true,
        no_run: true,
        ticket: rivalTicket,
        branch: `${rivalTicket}-taro`,
      });
    });
    return { f, agent, taro, fix: fix.id, pushes };
  }

  it("相手が同じチケットを先に claim すると CLAIM_LOST で止まり、チケットは相手の claim のまま、手元に未送信のコミット・Run・予約・セッションの記録・作業ブランチ・worktree を残さない。前の手直しの Run も閉じない（RN-6）", async () => {
    const { f, agent, taro, fix, pushes } = await racing("t1");
    const layout = await worktreesAndBranches(f.cloneA);

    // worktree も Run も作る claim（no_worktree・no_run を渡さない）で負ける
    await expect(
      runCommand(ticketClaim, agent, { approved_by: "human", ticket: "t1", branch: "t1-eiki" }),
    ).rejects.toMatchObject({
      code: "CLAIM_LOST",
      message: "t1 is already claimed by taro/agent",
    });
    expect(pushes.raced).toBe(1);

    // チケット：担当・ブランチ・起点などのどの欄も、相手が書いたまま
    const ticket = agent.store.tickets.get("t1")!.data;
    expect(ticket).toMatchObject({
      status: "in_progress",
      assignee: "taro/agent",
      branch: "t1-taro",
    });
    expect(ticket).toEqual(taro.store.tickets.get("t1")!.data);
    // データのブランチ：先端はリモートと同じ（未送信のコミットがない）で、作業ツリーに変更がない
    expect(await headOf(agent)).toBe(await tipOf(f.remoteDir, "deguboard"));
    expect((await git(agent.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    // コードのリポジトリ：worktree も作業ブランチも作っていない
    expect(await worktreesAndBranches(f.cloneA)).toEqual(layout);
    // このマシンの記録：Run を開かず、前の手直しの Run は開いたまま。予約とセッションの記録がない
    expect((await peekRunningRuns(agent.repo)).map((r) => r.id)).toEqual([fix]);
    expect(agent.store.runs.has(fix)).toBe(false);
    expect(await readReservation(agent.repo.localDir, "t1")).toBeUndefined();
    expect(await readSessionClaim(agent.repo.localDir, "t1")).toBeUndefined();
  });

  it("相手が別のチケットを先に claim すると、やり直して 2 回目の push で取れ、相手の claim も残る。前の手直しの Run は取れた後に 1 回だけ閉じる（RN-6）", async () => {
    const { f, agent, fix, pushes } = await racing("t2");

    const claimed = await runCommand(ticketClaim, agent, {
      approved_by: "human",
      no_worktree: true,
      ticket: "t1",
      branch: "t1-eiki",
    });
    expect(pushes.raced).toBe(1);
    expect(claimed.write).toMatchObject({ pushed: true, attempts: 2 });
    expect(claimed.data).toMatchObject({
      status: "in_progress",
      assignee: "eiki/agent",
      branch: "t1-eiki",
    });
    expect(agent.store.tickets.get("t2")!.data).toMatchObject({
      status: "in_progress",
      assignee: "taro/agent",
      branch: "t2-taro",
    });
    // 捨てた 1 回目のコミットは残らず、相手の claim の上に自分の claim が 1 つだけ載る
    expect(await headOf(agent)).toBe(await tipOf(f.remoteDir, "deguboard"));
    expect(
      (await git(agent.repo.dataDir, ["log", "-2", "--format=%s"])).stdout.trim().split("\n"),
    ).toEqual([
      expect.stringMatching(/^Claim t1: eiki\/agent/),
      expect.stringMatching(/^Claim t2: taro\/agent/),
    ]);

    // 実装の Run を開くので、別のセッションの前の手直しも success。閉じた知らせは 1 つ
    expect(claimed.warnings.filter((w) => w.includes(fix))).toEqual([
      `t1: closing the earlier fix Run ${fix} with the start of the next implement Run as the boundary, at the start time, since there was no push`,
      `Closed the fix Run ${fix} of t1 with success (finished_at 2026-11-09T03:00:00Z)`,
      // 既定で会話記録を読むが、HOME は一時ディレクトリ（agentWithRuns）なのでセッションの記録がない
      `Run ${fix}: The Claude Code conversation record has no session s-old for Run ${fix} (the record is on another machine, or it was deleted). Usage is left as null`,
    ]);
    expect(agent.store.runs.get(fix)!.data).toMatchObject({
      step: "fix",
      result: "success",
      finished_at: "2026-11-09T03:00:00Z",
    });
    expect((await peekRunningRuns(agent.repo)).map((r) => [r.id, r.step])).toEqual([
      [claimed.data.run, "implement"],
    ]);
    // 閉じた Run の記録は 1 つのコミットにだけ入る
    await runCommand(commit, agent, {});
    const commits = (
      await git(agent.repo.dataDir, ["log", "--format=%H", "--", `runs/${fix}.json`])
    ).stdout
      .trim()
      .split("\n");
    expect(commits).toHaveLength(1);
  });
});

// どちらの claim も取れ、争うのは Epic の base と作った記録（EP-6）
describe("feature モードで同じ Epic のチケットを 2 人が同時に claim する（EP-6）", () => {
  /**
   * 同じ Epic（e1）の t1 と t2 を、b（clone B）が t2・a（clone A）が t1 の順に claim し、b が feature ブランチを作って claim を push する
   * 直前に a が先に push する。values は 2 人が渡す --feature-branch の値（省けば e1）
   */
  async function raceOnEpic(values: { a?: string; b?: string } = {}) {
    const f = await initializedFixture();
    const a = await reopenInitialized(f, { now: () => NOW });
    await runCommand(configSet, a, { key: "git.branching.mode", value: "feature" });
    await runCommand(configSet, a, { key: "git.branching.unit", value: "epic" });
    await runCommand(epicCreate, a, { title: "E" });
    for (const title of ["A", "B"]) await runCommand(ticketCreate, a, { title, epic: "e1" });
    await runCommand(sync, a, {});
    const main = await revOf(f.cloneA, "origin/main");
    const claim = (value: string | undefined) => ({
      no_worktree: true,
      ...(value === undefined ? {} : { feature_branch: value }),
    });
    const raced: { first?: unknown; createdByB?: string | undefined } = {};
    const b = await openRacer(
      { cwd: f.cloneB, initialize: {}, actor: { kind: "human", user: "b" }, now: () => NOW },
      async () => {
        raced.createdByB = await tipOf(f.remoteDir, values.b ? `e1-${values.b}` : "e1");
        raced.first = (await runCommand(ticketClaim, a, { ticket: "t1", ...claim(values.a) })).data;
      },
    );
    const second = await runCommand(ticketClaim, b, { ticket: "t2", ...claim(values.b) });
    // b は、a が割り込む前に自分のブランチを main の先端から作っていた
    expect(raced.createdByB).toBe(main);
    // 2 人の push の後に取り込んだ、Epic と 2 枚のチケット
    const after = await reopenInitialized(f, { now: () => NOW });
    await runCommand(sync, after, {});
    const epic = (await runCommand(epicShow, after, { epic: "e1" })).data;
    const tickets = [];
    for (const ticket of ["t1", "t2"])
      tickets.push((await runCommand(ticketShow, after, { ticket })).data);
    return { f, main, first: raced.first, second, epic, tickets };
  }

  it("後に push した側はやり直して書いてある base を読み、先に書いた base を上書きしない。ブランチを作った側が作った記録を書く", async () => {
    const { f, main, first, second, epic, tickets } = await raceOnEpic();
    // a は、b が作ったブランチを既にあるものとして使い、Epic に base だけを書いた
    expect(first).toMatchObject({ base: "e1", base_from: "epic", base_created: null });
    // b はやり直しの回で、a が書いた base を読む（書き直さない）。ブランチを作ったのは b なので、作った記録は b が書く
    expect(second.data).toMatchObject({
      status: "in_progress",
      base: "e1",
      base_from: "epic",
      base_created: "e1",
      branch_base: main,
    });
    expect(second.warnings.join("\n")).not.toContain("Wrote e1");
    expect(second.warnings.join("\n")).toContain("recorded it on e1 (base_created)");
    expect(epic).toMatchObject({ base: "e1", base_created: { branch: "e1", ticket: "t2" } });
    const claimed = { status: "in_progress", base: "e1", base_from: "epic" };
    expect(tickets).toMatchObject([claimed, claimed]);
    expect(await tipOf(f.remoteDir, "e1")).toBe(main);
  });

  // 名前が値で決まるので、同時の 2 人が別の値を渡すと 2 本とも push できる。負けたかの組み合わせは base-create-judge.test.ts
  // （supersededCreatedBase）が確かめ、ここは git を通す 1 件だけ
  it("別の値を渡すと、ブランチは 2 本とも残り、先に書いた名前だけが base と作った記録に残る。後に push した側はその base を使い、自分が作ったブランチを残したと警告する", async () => {
    const { f, main, first, second, epic, tickets } = await raceOnEpic({ a: "login", b: "auth" });
    // a は自分の名前のブランチを作り、Epic の base と作った記録を書いた
    expect(first).toMatchObject({
      base: "e1-login",
      base_from: "epic",
      base_created: "e1-login",
    });
    // b はやり直しの回で a が書いた base を読み、それを使う。b が作った e1-auth は消さずに残し（使われていないことを確かめられない）、
    // 残したことを警告で知らせる。消し方は案内しない
    expect(second.data).toMatchObject({
      status: "in_progress",
      base: "e1-login",
      base_from: "epic",
      base_created: "e1-auth",
      branch_base: main,
    });
    expect(second.warnings).toContain(
      "This claim created branch e1-auth for e1, but the base of e1 became e1-login while the claim was retried, so this ticket uses e1-login. Branch e1-auth was left on origin, and is not recorded as created by dg (base_created)",
    );
    const all = second.warnings.join("\n");
    expect(all).not.toContain("Wrote e1-auth");
    expect(all).not.toContain("Created base branch");
    expect(all).not.toContain("was not used");
    expect(all).not.toContain("--delete");
    expect(await tipOf(f.remoteDir, "e1-auth")).toBe(main);
    expect(await tipOf(f.remoteDir, "e1-login")).toBe(main);
    expect(epic).toMatchObject({
      base: "e1-login",
      base_created: { branch: "e1-login", ticket: "t1" },
    });
    const claimed = { status: "in_progress", base: "e1-login", base_from: "epic" };
    expect(tickets).toMatchObject([claimed, claimed]);
  });
});
