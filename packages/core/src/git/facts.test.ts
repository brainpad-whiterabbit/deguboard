import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFixture, git, openRepo, type Fixture } from "../../test/helpers/git-fixture.js";
import { reconcileStatus } from "../workflow/reconcile.js";
import { TEST_WORKFLOW } from "../../test/helpers/workflow.js";
import {
  baseRefName,
  collectBranchFacts,
  fetchBase,
  fetchBaseOnce,
  fetchBases,
  fetchPrGateFacts,
  remoteTip,
  resetGhCache,
  reviewTip,
} from "./facts.js";
import type { GitRepo } from "./repo.js";
import { runGit } from "./run.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

/** 偽の gh が pr view の selector ごとに返すもの */
interface GhReply {
  stdout?: string;
  stderr?: string;
  code?: number;
}

/**
 * PATH を偽の gh だけの置き場所にする（本物の gh を拾わない）。gh を置かなければ gh がない形。
 * pr view の selector（$3）ごとに replies の出力と終了コードを返す。fetchPrGateFacts は topLevel だけを使う
 */
async function fakeGh(
  replies: Record<string, GhReply> | undefined,
): Promise<{ repo: GitRepo; gh: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "dg-fake-gh-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const gh = path.join(bin, "gh");
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  if (replies) {
    await writeFile(
      gh,
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'case "$3" in',
        ...Object.entries(replies).map(
          ([selector, r]) =>
            `  ${selector}) printf '%s' ${quote(r.stdout ?? "")}; printf '%s' ${quote(r.stderr ?? "")} >&2; exit ${r.code ?? 0};;`,
        ),
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  }
  const saved = process.env["PATH"];
  process.env["PATH"] = bin;
  resetGhCache();
  cleanups.push(async () => {
    process.env["PATH"] = saved;
    resetGhCache();
    await rm(root, { recursive: true, force: true });
  });
  return { repo: { topLevel: root } as GitRepo, gh };
}

// 品質ゲート（gate.ts）が PR の事実を読む分岐。gate.test.ts は正常と出力が読めない場合を経路として見る
describe("品質ゲートの PR の事実の読み取り", () => {
  const view = (over: Record<string, unknown>) =>
    JSON.stringify({
      number: 7,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: "abc123",
      baseRefName: "main",
      ...over,
    });
  /** view の既定を読んだ事実 */
  const read = (over: Record<string, unknown>) => ({
    pr: {
      number: 7,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      head: "abc123",
      base: "main",
      ...over,
    },
  });

  it.each<[string, GhReply, unknown]>([
    [
      "読めた PR の事実をそのまま返す",
      { stdout: view({ isDraft: true, mergeable: "CONFLICTING" }) },
      read({ isDraft: true, mergeable: "CONFLICTING" }),
    ],
    [
      "番号のほかが欠ければ、state は空・draft でない・mergeable は UNKNOWN・head なし・base なし",
      { stdout: JSON.stringify({ number: 7 }) },
      read({ state: "", mergeable: "UNKNOWN", head: undefined, base: undefined }),
    ],
    [
      "headRefOid が空なら head なし",
      { stdout: view({ headRefOid: "" }) },
      read({ head: undefined }),
    ],
    [
      "headRefOid が文字列でなければ head なし",
      { stdout: view({ headRefOid: null }) },
      read({ head: undefined }),
    ],
    [
      "baseRefName が空・文字列でなければ base なし",
      { stdout: view({ baseRefName: "" }) },
      read({ base: undefined }),
    ],
    [
      "向き先（baseRefName）は、既定の base でなくてもそのまま返す",
      { stdout: view({ baseRefName: "develop" }) },
      read({ base: "develop" }),
    ],
    [
      "PR がない（no pull requests found）なら missing",
      { stderr: 'no pull requests found for branch "t1"\n', code: 1 },
      { missing: true },
    ],
    [
      "PR が見つからない（could not find）なら missing",
      { stderr: "GraphQL: Could not find pull request 99\n", code: 1 },
      { missing: true },
    ],
    [
      "ほかの失敗は、stderr の 1 行目を理由にする",
      { stderr: "HTTP 502: Bad Gateway\nmore detail\n", code: 1 },
      { reason: "Cannot read the PR with gh (HTTP 502: Bad Gateway)" },
    ],
    [
      "出力が JSON でなければ読めない",
      { stdout: "not json" },
      { reason: "Cannot read the output of gh" },
    ],
    [
      "番号が文字列なら番号を読めない",
      { stdout: view({ number: "7" }) },
      { reason: "Cannot read the PR number from gh" },
    ],
    [
      "番号が整数でなければ番号を読めない",
      { stdout: view({ number: 7.5 }) },
      { reason: "Cannot read the PR number from gh" },
    ],
  ])("%s", async (_name, reply, expected) => {
    const { repo } = await fakeGh({ t1: reply });
    expect(await fetchPrGateFacts(repo, "t1")).toEqual(expected);
  });

  it("gh がなければ、gh がないことを理由にする", async () => {
    const { repo } = await fakeGh(undefined);
    expect(await fetchPrGateFacts(repo, "t1")).toEqual({ reason: "gh is not installed" });
  });

  it("gh があると確かめた後に呼べなくなれば、呼べないことを理由にする", async () => {
    const { repo, gh } = await fakeGh({ t1: { stdout: view({}) } });
    // 1 回目で gh があると覚える
    expect(await fetchPrGateFacts(repo, "t1")).toMatchObject({ pr: { number: 7 } });
    await rm(gh);
    expect(await fetchPrGateFacts(repo, "t1")).toEqual({
      reason: "Cannot call gh (gh not found)",
    });
  });
});

async function fixture(): Promise<Fixture> {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  return f;
}

/** 別の作業が main に入って push された形にする（data worktree にも取り込む） */
async function advanceMain(f: Fixture, dataDir: string, message: string): Promise<void> {
  await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
  await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", message]);
  await git(f.cloneB, ["push", "-q", "origin", "main"]);
  await git(dataDir, ["fetch", "-q", "--prune", "origin"]);
}

// branch_merged の判定の組み合わせ（起点・Status・push の有無）は facts-judge.test.ts が git なしで見る。
// ここは ref と SHA を読み、要るときだけ祖先を聞いて判定に渡す経路を、ブランチの一生の順に見る
describe("branch_merged の事実の読み取り", () => {
  it("切ったばかりでコミットのないブランチは、main が進んでも merged にしない。push して ff マージされ、main が進めば true", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    const opts = { needPr: false, status: "in_progress" as const };
    await git(f.cloneA, ["branch", "feat/t1-x"]);
    // 先端が base と同じ
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_exists: true,
      branch_pushed: false,
      branch_merged: false,
    });
    // main が進んで先端が base の真の祖先になっても、push していない in_progress のブランチは作業がないとみなす（t38）
    await advanceMain(f, a.repo.dataDir, "別の PR が main に入る");
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_merged: false,
    });
    await advanceMain(f, a.repo.dataDir, "さらに別の PR が main に入る");
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_merged: false,
    });
    // 作業を積めば祖先ではなくなるので false のまま
    await git(f.cloneA, ["checkout", "-q", "feat/t1-x"]);
    await git(f.cloneA, ["pull", "-q", "--rebase", "origin", "main"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "作業"]);
    await git(f.cloneA, ["push", "-q", "-u", "origin", "feat/t1-x"]);
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_pushed: true,
      branch_merged: false,
    });
    // ff マージの直後は先端が base と同じなので、まだ merged とは言わない
    await git(f.cloneA, ["checkout", "-q", "main"]);
    await git(f.cloneA, ["pull", "-q", "--ff-only", "origin", "main"]);
    await git(f.cloneA, ["merge", "-q", "--ff-only", "feat/t1-x"]);
    await git(f.cloneA, ["push", "-q", "origin", "main"]);
    await git(a.repo.dataDir, ["fetch", "-q", "--prune", "origin"]);
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_merged: false,
    });
    // base が進めば真の祖先になる（push 済みなので作業の入ったブランチとみなす）
    await advanceMain(f, a.repo.dataDir, "次の作業");
    expect((await collectBranchFacts(a.repo, "feat/t1-x", opts)).facts).toMatchObject({
      branch_merged: true,
    });
  });
});

// dg gate と dg next は、先端のマージコミットを読むときと base の今の先端を読むときに同じ fetchBaseOnce を渡す（t1174）
describe("base の取り込み（fetchBase・fetchBaseOnce）", () => {
  /** 別の作業が main に入って push された形にする（data worktree には取り込まない）。push した SHA を返す */
  async function pushMain(f: Fixture, message: string): Promise<string> {
    await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", message]);
    await git(f.cloneB, ["push", "-q", "origin", "main"]);
    return (await git(f.cloneB, ["rev-parse", "HEAD"])).stdout.trim();
  }

  it("fetchBaseOnce は最初の呼び出しでだけ取り込み、後の呼び出しは取り込まない。新しく作れば取り込み直す", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    const tracked = async () =>
      (await git(a.repo.dataDir, ["rev-parse", baseRefName(a.repo)])).stdout.trim();
    const once = fetchBaseOnce(a.repo);
    const first = await pushMain(f, "1 つ目");
    expect(await once()).toBeUndefined();
    expect(await tracked()).toBe(first);
    const second = await pushMain(f, "2 つ目");
    // 同じ判定の中の 2 回目は取り込まないので、追跡 ref は 1 つ目のまま
    expect(await once()).toBeUndefined();
    expect(await tracked()).toBe(first);
    // 検査の後の読み直し（t1152）のように新しく作れば取り込む
    expect(await fetchBaseOnce(a.repo)()).toBeUndefined();
    expect(await tracked()).toBe(second);
  });

  it("取り込めなければ理由を返す。base の ref の名前はリモートがあれば追跡ブランチ、なければローカルのもの", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    expect(baseRefName(a.repo)).toBe(`refs/remotes/${a.repo.codeRemote}/${a.repo.baseBranch}`);
    expect(baseRefName(a.repo, true)).toBe(`refs/heads/${a.repo.baseBranch}`);
    expect(baseRefName({ ...a.repo, codeRemote: null })).toBe(`refs/heads/${a.repo.baseBranch}`);
    expect(await fetchBase({ ...a.repo, baseBranch: "no-such-branch" })).toMatchObject({
      reason: expect.stringContaining(`git fetch ${a.repo.codeRemote} no-such-branch failed:`),
    });
  });

  it("fetchBases は、リモートの設定の refspec が取り込まない base だけをまとめて取り込み、リモートにない base があってもほかを取り込む", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    const tracked = async (branch: string) =>
      (
        await runGit(a.repo.dataDir, ["rev-parse", "--verify", "--quiet", `origin/${branch}`], {
          allowFailure: true,
        })
      ).stdout.trim();
    /** cloneB から branch にコミットを積んで push し、その SHA を返す */
    const pushTo = async (branch: string): Promise<string> => {
      await git(f.cloneB, ["checkout", "-q", "-B", branch]);
      await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", `${branch} が進む`]);
      await git(f.cloneB, ["push", "-q", "origin", branch]);
      return (await git(f.cloneB, ["rev-parse", "HEAD"])).stdout.trim();
    };
    const release = await pushTo("release/1.x");
    const develop = await pushTo("develop");
    // 既定の refspec はすべてのブランチを取り込むので、fetchBases は取り込まない（sync の取り込みに任せる）
    expect(await fetchBases(a.repo, ["develop", "release/1.x"])).toBeUndefined();
    expect(await tracked("release/1.x")).toBe("");
    // main だけを追う clone では、sync の取り込みが追わない base を名指しで取り込む。リモートにない base は外して続ける
    await git(f.cloneA, [
      "config",
      "remote.origin.fetch",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
    expect(await fetchBases(a.repo, ["develop", "no-such-branch", "release/1.x"])).toBeUndefined();
    expect(await tracked("release/1.x")).toBe(release);
    expect(await tracked("develop")).toBe(develop);
    expect(await tracked("no-such-branch")).toBe("");
    // リモートがなければ何もしない
    expect(await fetchBases({ ...a.repo, codeRemote: null }, ["develop"])).toBeUndefined();
  });
});

describe("見直しの新しさを比べる先端（reviewTip。RN-10・t1239）", () => {
  it("コードのリモートがあれば push していないコミットを見ずにリモートの先端を読み、なければローカルの先端を読む", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    await git(f.cloneA, ["checkout", "-qb", "t1"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "push する"]);
    await git(f.cloneA, ["push", "-q", "origin", "t1"]);
    const pushed = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "push しない"]);
    const local = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    const committedAt = (await git(f.cloneA, ["log", "-1", "--format=%cI", "HEAD"])).stdout.trim();
    // リモートのある形は今までどおりリモートの先端（remoteTip と同じ値）
    expect((await reviewTip(a.repo, "t1", { fetch: true }))?.sha).toBe(pushed);
    expect(await reviewTip(a.repo, "t1", { fetch: true })).toEqual(
      await remoteTip(a.repo, "t1", { fetch: true }),
    );
    // リモートがなければローカルの先端とそのコミットの時刻（fetch を渡しても取り込まない）
    const noRemote = { ...a.repo, codeRemote: null };
    expect(await remoteTip(noRemote, "t1", { fetch: true })).toBeUndefined();
    expect(await reviewTip(noRemote, "t1", { fetch: true })).toEqual({
      sha: local,
      at: new Date(committedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    expect(await reviewTip(noRemote, "no-such-branch")).toBeUndefined();
  });
});

describe("Workflow の照合（土台の Workflow の値）", () => {
  const wf = TEST_WORKFLOW;

  it("push 済みで PR が open、main より 1 コミット先のブランチは review に進み、done には進まない（t42）", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    await git(f.cloneA, ["checkout", "-qb", "feat/watch-data-dir"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "作業"]);
    await git(f.cloneA, ["push", "-q", "-u", "origin", "feat/watch-data-dir"]);
    await git(a.repo.dataDir, ["fetch", "-q", "--prune", "origin"]);
    const { facts: gitFacts } = await collectBranchFacts(a.repo, "feat/watch-data-dir", {
      needPr: false,
      status: "in_progress",
    });
    expect(gitFacts).toMatchObject({ branch_pushed: true, branch_merged: false });
    // PR の事実は gh が出す形をそのまま足す（テストでは gh を呼ばない）
    const facts = { ...gitFacts, pr_open: true, pr_draft: false, pr_merged: false };
    expect(reconcileStatus(wf, "in_progress", facts, { pr: 7 })).toMatchObject({
      kind: "advance",
      to: "review",
      trigger: { when: ["pr_open", "!pr_draft"] },
    });
    // main が進んでも同じ
    await advanceMain(f, a.repo.dataDir, "別の PR が main に入る");
    const { facts: after } = await collectBranchFacts(a.repo, "feat/watch-data-dir", {
      needPr: false,
      status: "in_progress",
    });
    expect(after).toMatchObject({ branch_merged: false });
    expect(
      reconcileStatus(
        wf,
        "in_progress",
        { ...after, pr_open: true, pr_draft: false, pr_merged: false },
        { pr: 7 },
      ),
    ).toMatchObject({ kind: "advance", to: "review" });
  });

  it("claim 直後の commit のないブランチは、PR がなく main が進んでも in_progress のまま（t30・t36・t37 の事故の形）", async () => {
    const f = await fixture();
    const a = await openRepo(f.cloneA);
    await git(f.cloneA, ["branch", "feat/watch-data-dir"]);
    await advanceMain(f, a.repo.dataDir, "別の PR が main に入る");
    const facts = {
      ...(
        await collectBranchFacts(a.repo, "feat/watch-data-dir", {
          needPr: false,
          status: "in_progress",
        })
      ).facts,
      // gh が「PR がない」と答えた形
      pr_open: false,
      pr_draft: false,
      pr_merged: false,
    };
    expect(facts).toMatchObject({
      branch_exists: true,
      branch_pushed: false,
      branch_merged: false,
    });
    expect(reconcileStatus(wf, "in_progress", facts)).toEqual({ kind: "none" });
  });
});
