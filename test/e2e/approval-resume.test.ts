// E2E：フレーム「承認待ちと再開」（test/viewpoints.yaml の approval-resume）。エージェントが人の承認を待って止まり、
// 別のセッションが dg next から続きの手を得て、人の承認でマージし、チケットが done になるまでの 1 本の流れを、dg のプロセスで通す。
// PR を使わない形（review.mode: local）と本物の git で動かし、GitHub と本物の AI は使わない。
// 細かい条件の組み合わせは足さない（ゲートは gate-judge.test.ts、マージは merge-judge.test.ts と merge.test.ts、次の手は next.test.ts）

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initializedFixture,
  runCleanups,
} from "../../packages/core/test/helpers/commands-context.js";
import { git } from "../../packages/core/test/helpers/git-fixture.js";
import { useBundledDg, type Caller } from "./helpers/dg-process.js";

const caller = useBundledDg();
afterEach(runCleanups);

interface Step {
  kind: string;
  stage: { name: string };
  commands: string[];
  ask_human: string | null;
}
interface TicketView {
  status: string;
  merged?: { commit: string; head: string; by: string; approved_by?: string };
}

/** Claude Code の 1 つのセッションの中のエージェント。dg はセッションを環境変数で見分ける */
const agentSession = (cwd: string, session: string): Caller =>
  caller(cwd, "eiki", {
    DEGUBOARD_ACTOR: "agent",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: session,
  });

/** dg next の commands から dg の呼び出しだけを、書いてある引数のまま取り出す（「〜したら: dg …」の説明は外す） */
const dgCommandsOf = (step: Step): string[][] =>
  step.commands.flatMap((line) => {
    const found = /(?:^|: )dg (.+)$/.exec(line);
    return found ? [found[1]!.split(" ").filter((a) => a !== "--json")] : [];
  });

describe("承認待ちと再開の E2E", () => {
  it("承認なしのマージは拒まれて何も変わらず、別のセッションが dg next の手で再開し、人の承認でマージして done になる", async () => {
    const f = await initializedFixture();
    const repo = f.cloneA;
    const dataDir = path.join(repo, ".git", "deguboard");
    const rev = async (ref: string) => (await git(repo, ["rev-parse", ref])).stdout.trim();
    /** リモートのブランチの先端（追跡 ref でなく、リモートに聞く） */
    const remoteTip = async (branch: string) =>
      (await git(repo, ["ls-remote", "origin", `refs/heads/${branch}`])).stdout.split(/\s+/)[0]!;
    /** マージが変えうるもの：base の先端・チケットのファイル（状態と承認の記録を含む）・データのブランチ */
    const snapshot = async () => ({
      localBase: await rev("refs/heads/main"),
      remoteBase: await remoteTip("main"),
      ticket: await readFile(path.join(dataDir, "tickets", "t1.md"), "utf8"),
      dataTip: await rev("refs/heads/deguboard"),
      remoteDataTip: await remoteTip("deguboard"),
      dataChanges: (await git(dataDir, ["status", "--porcelain"])).stdout,
    });

    // 人：PR を使わない形にして起票する
    const human = caller(repo, "eiki");
    await human.dg("config", "set", "review.mode", "local");
    await human.dg("ticket", "create", "あいさつを足す", "--acceptance", "あいさつが出る");

    // 1 つ目のセッション：着手 → 実装 → 見直し → 渡す。マージの前で人の承認が要る
    const first = agentSession(repo, "session-1");
    await first.dg("next", "t1", "--reserve");
    const claimed = await first.dg<{ worktree: string; branch: string; run: string }>(
      "ticket",
      "claim",
      "t1",
      "--branch",
      "greeting",
      "--approved-by",
      "human",
    );
    await writeFile(path.join(claimed.worktree, "greeting.txt"), "こんにちは\n");
    await git(claimed.worktree, ["add", "greeting.txt"]);
    await git(claimed.worktree, ["commit", "-q", "-m", "あいさつを足す"]);
    await git(claimed.worktree, ["push", "-q", "origin", claimed.branch]);
    const head = await rev(`refs/heads/${claimed.branch}`);
    await first.dg("run", "finish", claimed.run, "--result", "success");
    await first.dg("ticket", "check", "t1", "1");
    const review = await first.dg<{ id: string }>("run", "start", "t1", "review");
    const findings = path.join(f.root, "findings.json");
    await writeFile(findings, "[]");
    await first.dg("run", "review-result", "t1", "--findings-file", findings);
    await first.dg("run", "finish", review.id, "--result", "success");
    await first.dg("ready", "t1");

    const before = await snapshot();
    expect(await first.rejected("merge", "t1")).toEqual({ exit: 1, code: "TRANSITION_REJECTED" });
    expect(await snapshot()).toEqual(before);
    const waiting = await first.dg<TicketView>("ticket", "show", "t1");
    expect(waiting.status).toBe("review");
    expect(waiting.merged).toBeUndefined();

    // 承認を待ったままセッションが終わる（SessionEnd のフックが予約と着手のセッションの記録を手放す）
    const payload = path.join(f.root, "session-end.json");
    await writeFile(payload, JSON.stringify({ session_id: "session-1", cwd: repo }));
    await first.dg("hook", "SessionEnd", "--payload", payload);

    // 2 つ目のセッション：チケットの ID だけを知っていて、続きの手は dg next から得る
    const second = agentSession(repo, "session-2");
    const step = await second.dg<Step>("next", "t1", "--reserve");
    expect(step).toMatchObject({ kind: "wait_merge", stage: { name: "ready" } });
    expect(step.ask_human).toContain("Only when the person approves");
    const commands = dgCommandsOf(step);
    expect(commands).toEqual([
      ["--actor", "agent", "gate", "t1", "--for", "merge"],
      ["--actor", "agent", "merge", "t1", "--approved-by", "human"],
      ["--actor", "agent", "sync"],
    ]);

    // 人が承認したので、dg next が返した手をそのまま順に打つ
    const [gate, merge, sync] = commands;
    expect(await second.dg(...gate!)).toMatchObject({ passed: true });
    const merged = await second.dg<{ commit: string }>(...merge!);
    await second.dg(...sync!);

    // base に作業が入り、承認者がチケットとデータのコミットに残り、チケットは done
    expect(merged.commit).not.toBe(before.remoteBase);
    expect(await rev("refs/heads/main")).toBe(merged.commit);
    expect(await remoteTip("main")).toBe(merged.commit);
    expect((await git(repo, ["show", `${merged.commit}:greeting.txt`])).stdout).toBe(
      "こんにちは\n",
    );
    const done = await second.dg<TicketView>("ticket", "show", "t1");
    expect(done.status).toBe("done");
    expect(done.merged).toMatchObject({
      commit: merged.commit,
      head,
      by: "eiki/agent",
      approved_by: "eiki",
    });
    const subjects = (await git(dataDir, ["log", "--format=%s", "origin/deguboard"])).stdout;
    expect(subjects).toMatch(/^Record the merge of t1 into main .*\(approved by eiki\)$/m);
    expect(await second.dg<Step>("next", "t1")).toMatchObject({ kind: "done" });
  }, 120_000);
});
