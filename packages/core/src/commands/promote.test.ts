// 統合チケット（promote: { from, to } を持つチケット。TK-16）をコマンドに通す経路：起票が欄を記録する・claim が from を
// branch に、to を base に記録して worktree を作らない・dg pr merge と sync の片付けが dg の作った記録のない from を消さない・
// 同じ head の前の統合の PR を照合が取り違えない。特別な扱いをするかの組み合わせは model/promote.test.ts が網羅するので、
// ここは経路の代表だけを通す

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, type Fixture } from "../../test/helpers/git-fixture.js";
import {
  cleanups,
  fakeGh,
  initializedFixture,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { OperationError, UsageError } from "../errors.js";
import { resetGhCache } from "../git/facts.js";
import { runCommand, type CommandContext } from "./define.js";
import { epicCreate, epicUpdate } from "./epic.js";
import { prMerge, type PrAdvanceView } from "./pr.js";
import { configSet, sync } from "./setup.js";
import {
  ticketClaim,
  ticketCreate,
  ticketImport,
  ticketShow,
  ticketUnclaim,
  ticketUpdate,
} from "./ticket.js";

afterEach(runCleanups);

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as OperationError,
  );

const tipOf = async (cwd: string, ref: string) =>
  (await git(cwd, ["rev-parse", ref])).stdout.trim();

/** ブランチ branch の先端に空のコミットを 1 つ積んで origin へ push する（checkout は main に戻す）。積んだ先端を返す */
async function pushCommitOn(cwd: string, branch: string, message: string): Promise<string> {
  await git(cwd, ["fetch", "-q", "origin"]);
  await git(cwd, ["checkout", "-q", "--detach", `origin/${branch}`]);
  await git(cwd, ["commit", "-q", "--allow-empty", "-m", message]);
  await git(cwd, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  const tip = await tipOf(cwd, "HEAD");
  await git(cwd, ["checkout", "-q", "main"]);
  return tip;
}

/** 長く続くブランチ develop を main の今の先端に作って push し、その後 main を 1 コミット進める（develop の先端は main の真の祖先になる） */
async function developBehindMain(f: Fixture): Promise<void> {
  await git(f.cloneA, ["branch", "develop"]);
  await git(f.cloneA, ["push", "-q", "origin", "develop"]);
  await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "前の統合の後に main が進む"]);
  await git(f.cloneA, ["push", "-q", "origin", "main"]);
}

/**
 * Epic e1 の base を feature/x にして、その中の普通のチケットを claim する：リモートにない feature/x を dg が作って
 * Epic の base_created に記録する（EP-6）。その後 unclaim して、feature/x を base にしている作業をなくす
 */
async function featureCreatedByDg(ctx: CommandContext): Promise<void> {
  await runCommand(epicCreate, ctx, { title: "E" });
  await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/x" });
  const work = (await runCommand(ticketCreate, ctx, { title: "作業", epic: "e1" })).data.id;
  const claimed = await runCommand(ticketClaim, ctx, { ticket: work, no_worktree: true });
  expect(claimed.data.base_created).toBe("feature/x");
  await runCommand(ticketUnclaim, ctx, { ticket: work });
}

describe("起票が promote を記録する（TK-16）", () => {
  it("promote_from と promote_to を渡すと promote: { from, to } を記録し、起票しただけでは branch も base も付かない。import の下書きも同じ", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const created = await runCommand(ticketCreate, ctx, {
      title: "develop を main へ",
      promote_from: "develop",
      promote_to: "main",
    });
    expect(created.data).toMatchObject({
      status: "todo",
      promote: { from: "develop", to: "main" },
    });
    expect(created.data.branch).toBeUndefined();
    expect(created.data.base).toBeUndefined();
    const shown = (await runCommand(ticketShow, ctx, { ticket: created.data.id })).data;
    expect(shown.promote).toEqual({ from: "develop", to: "main" });
    // 普通のチケットには付かない
    const plain = await runCommand(ticketCreate, ctx, { title: "普通" });
    expect(plain.data.promote).toBeUndefined();
    const imported = await runCommand(ticketImport, ctx, {
      drafts: [{ title: "feature/x を main へ", promote_from: "feature/x", promote_to: "main" }],
    });
    expect(imported.data[0]?.promote).toEqual({ from: "feature/x", to: "main" });
  });

  it("片方だけ・同じブランチ・ブランチ名に使えない値は拒み、何も起票しない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const onlyFrom = await rejection(
      runCommand(ticketCreate, ctx, { title: "A", promote_from: "develop" }),
    );
    expect(onlyFrom).toBeInstanceOf(UsageError);
    expect(onlyFrom?.message).toContain("promote_from and promote_to must be given together");
    const same = await rejection(
      runCommand(ticketCreate, ctx, { title: "A", promote_from: "main", promote_to: "main" }),
    );
    expect(same).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(same?.message).toContain("the same branch (main)");
    const unsafe = await rejection(
      runCommand(ticketCreate, ctx, { title: "A", promote_from: "-x", promote_to: "main" }),
    );
    expect(unsafe).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(ctx.store.tickets.size).toBe(0);
  });
});

describe("統合チケットの claim（TK-16）", () => {
  it("branch に from をそのまま、base に to を記録し、worktree を作らない。先端が to の真の祖先の from でも拒まない（普通のチケットの同じ形は BRANCH_IN_USE）", async () => {
    const f = await initializedLocalFixture();
    const first = await reopenInitialized(f);
    await runCommand(configSet, first, { key: "git.label_prefixes", value: "hotfix=hotfix" });
    await runCommand(configSet, first, { key: "git.label_bases", value: "hotfix=release/1.x" });
    // 設定は文脈を開いたときに読むので、書いた後に開き直す
    const ctx = await reopenInitialized(f);
    // 前の統合で main に入ったままの develop：先端が main の真の祖先
    await git(f.cloneA, ["branch", "develop"]);
    await git(f.cloneA, ["branch", "t2-left"]);
    await git(f.cloneA, ["commit", "-q", "--allow-empty", "-m", "main が進む"]);
    const developTip = await tipOf(f.cloneA, "develop");
    expect(developTip).not.toBe(await tipOf(f.cloneA, "main"));
    // worktree の場所の一覧（データの worktree の HEAD は書き込みで進むので、場所だけを比べる）
    const worktrees = async () =>
      (await git(f.cloneA, ["worktree", "list", "--porcelain"])).stdout
        .split("\n")
        .filter((line) => line.startsWith("worktree "));
    const worktreesBefore = await worktrees();

    await runCommand(ticketCreate, ctx, {
      title: "Promote develop",
      promote_from: "develop",
      promote_to: "main",
      // ラベルの決まりや title からの名前は、統合チケットの branch と base に効かない
      labels: ["hotfix"],
    });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1" });
    expect(claimed.data).toMatchObject({
      status: "in_progress",
      branch: "develop",
      base: "main",
      base_from: "promote",
      // 切らないので、起点は claim のときの from の先端
      branch_base: developTip,
      promote: { from: "develop", to: "main" },
      worktree: null,
      base_created: null,
    });
    expect(await worktrees()).toEqual(worktreesBefore);

    // 同じ形（先端が base の真の祖先のブランチ）を、普通のチケットの claim は前の作業の残りとして拒む
    await runCommand(ticketCreate, ctx, { title: "普通" });
    const leftover = await rejection(
      runCommand(ticketClaim, ctx, { ticket: "t2", branch: "left", no_worktree: true }),
    );
    expect(leftover).toMatchObject({ code: "BRANCH_IN_USE" });
  });

  it("--branch・--without-branch・--worktree-path は使い方の誤りで、update の --branch・--base も拒む。unclaim は branch と base を消して promote を残す", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await git(f.cloneA, ["branch", "develop"]);
    await runCommand(ticketCreate, ctx, {
      title: "Promote",
      promote_from: "develop",
      promote_to: "main",
    });
    for (const extra of [{ branch: "x" }, { without_branch: true }, { worktree_path: "wt" }]) {
      const err = await rejection(runCommand(ticketClaim, ctx, { ticket: "t1", ...extra }));
      expect(err, JSON.stringify(extra)).toBeInstanceOf(UsageError);
      expect(err?.message).toContain("t1 is a promote ticket (develop into main)");
    }
    expect(ctx.store.tickets.get("t1")?.data.status).toBe("todo");
    await runCommand(ticketClaim, ctx, { ticket: "t1" });
    for (const patch of [{ branch: "other" }, { base: "release/1.x" }, { base: null }]) {
      const err = await rejection(runCommand(ticketUpdate, ctx, { ticket: "t1", ...patch }));
      expect(err, JSON.stringify(patch)).toMatchObject({ code: "REJECTED" });
      expect(err?.message).toContain("branch and base cannot be changed");
    }
    const released = await runCommand(ticketUnclaim, ctx, { ticket: "t1" });
    expect(released.data).toMatchObject({
      status: "todo",
      promote: { from: "develop", to: "main" },
    });
    expect(released.data.branch).toBeUndefined();
    expect(released.data.base).toBeUndefined();
    expect(released.data.base_from).toBeUndefined();
    // もう一度 claim しても、同じ branch と base になる
    const again = await runCommand(ticketClaim, ctx, { ticket: "t1" });
    expect(again.data).toMatchObject({ branch: "develop", base: "main", base_from: "promote" });
  });
});

describe("統合チケットの照合と片付け（TK-16）", () => {
  const prJson = (pr: {
    number: number;
    state: "OPEN" | "MERGED";
    createdAt: string;
    mergedAt?: string;
    head?: string;
  }) =>
    JSON.stringify({
      number: pr.number,
      state: pr.state,
      isDraft: false,
      createdAt: pr.createdAt,
      ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
      ...(pr.head ? { headRefOid: pr.head } : {}),
    });

  it("同じ head（develop）の前の統合の PR を今回の PR と取り違えず、警告もしない。claim の後に出した PR のマージで done にし、merge.delete_branch が true でも記録のない develop は消さない", async () => {
    const f = await initializedFixture();
    let clock = new Date("2026-11-02T05:00:00Z");
    await runCommand(configSet, await reopenInitialized(f), {
      key: "merge.delete_branch",
      value: "true",
    });
    // 設定は文脈を開いたときに読むので、書いた後に開く
    const ctx = await reopenInitialized(f, { now: () => clock });
    expect(ctx.config.merge.delete_branch).toBe(true);
    await developBehindMain(f);
    await runCommand(ticketCreate, ctx, {
      title: "Promote develop",
      promote_from: "develop",
      promote_to: "main",
    });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1" });
    // PR の作成時刻は、claim が記録した branch_at の前後に置く（別に読んだ時計と比べない）
    const branchAt = Date.parse(claimed.data.branch_at!);
    const before = new Date(branchAt - 2 * 24 * 3600_000).toISOString();
    const after = new Date(branchAt + 30 * 60_000).toISOString();

    // 前の統合の PR #105：同じ head で、この claim より前に作られてマージ済み。develop の先端は main に入ったまま
    let restore = await fakeGh(f.root, {
      "develop|105": prJson({ number: 105, state: "MERGED", createdAt: before, mergedAt: before }),
    });
    cleanups.push(async () => restore());
    clock = new Date(branchAt + 5 * 60_000);
    const first = await runCommand(sync, ctx, {});
    expect(first.data.reconciled).toEqual([]);
    expect(first.data.pr_recorded).toEqual([]);
    expect(ctx.store.tickets.get("t1")?.data).toMatchObject({ status: "in_progress" });
    expect(ctx.store.tickets.get("t1")?.data.pr).toBeUndefined();
    expect(first.warnings.filter((w) => w.includes("t1"))).toEqual([]);

    // 今回の統合：develop が進み、claim の後に出した PR #200 がマージされた
    const head = await pushCommitOn(f.cloneA, "develop", "統合する変更");
    restore();
    restore = await fakeGh(f.root, {
      "develop|200": prJson({
        number: 200,
        state: "MERGED",
        createdAt: after,
        mergedAt: after,
        head,
      }),
    });
    clock = new Date(branchAt + 60 * 60_000);
    const second = await runCommand(sync, ctx, {});
    expect(second.data.reconciled).toEqual([
      { id: "t1", from: "in_progress", to: "done", when: ["pr_merged"] },
    ]);
    expect(second.data.pr_recorded).toEqual([{ id: "t1", pr: 200 }]);
    // develop は dg が作ったと記録したブランチではないので、消さない（removed も付けない）
    expect((await git(f.cloneA, ["branch", "--list", "develop"])).stdout.trim()).not.toBe("");
    expect(
      (await git(f.cloneA, ["ls-remote", "origin", "refs/heads/develop"])).stdout.trim(),
    ).not.toBe("");
    expect(second.warnings.filter((w) => w.includes("develop"))).toEqual([]);
  });

  it("dg が作ったと記録した from（Epic の base_created）は、merge.delete_branch が true なら done にした sync が消す", async () => {
    const f = await initializedFixture();
    await runCommand(configSet, await reopenInitialized(f), {
      key: "merge.delete_branch",
      value: "true",
    });
    const ctx = await reopenInitialized(f);
    expect(ctx.config.merge.delete_branch).toBe(true);
    await featureCreatedByDg(ctx);
    const id = (
      await runCommand(ticketCreate, ctx, {
        title: "Promote feature",
        promote_from: "feature/x",
        promote_to: "main",
      })
    ).data.id;
    const claimed = await runCommand(ticketClaim, ctx, { ticket: id });
    expect(claimed.data).toMatchObject({ branch: "feature/x", base: "main", worktree: null });
    const head = await pushCommitOn(f.cloneA, "feature/x", "機能");
    const after = new Date(Date.parse(claimed.data.branch_at!) + 60_000).toISOString();
    const restore = await fakeGh(f.root, {
      "feature/x|300": prJson({
        number: 300,
        state: "MERGED",
        createdAt: after,
        mergedAt: after,
        head,
      }),
    });
    cleanups.push(async () => restore());
    const synced = await runCommand(sync, ctx, {});
    expect(synced.data.reconciled).toMatchObject([
      { id, to: "done", removed: { remote_branch: "origin/feature/x" } },
    ]);
    expect(
      (await git(f.cloneA, ["ls-remote", "origin", "refs/heads/feature/x"])).stdout.trim(),
    ).toBe("");
  });

  /** 偽の gh：pr view はブランチ名ごとの JSON を返し、pr merge は引数を記録に書き足す。承認のコメント（api）は受けるだけ */
  async function mergingGh(root: string, views: Record<string, string>) {
    const bin = path.join(root, "fake-bin");
    const log = path.join(root, "gh-calls.log");
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; api) exit 0;; esac',
        'case "$2" in',
        '  view) case "$3" in',
        ...Object.entries(views).map(([key, json]) => `    ${key}) echo '${json}';;`),
        '    *) echo "no pull requests found for branch $3" >&2; exit 1;;',
        "  esac;;",
        `  merge) echo "$@" >> '${log}';;`,
        "  *) exit 1;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const saved = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (saved ?? "");
    resetGhCache();
    cleanups.push(async () => {
      process.env["PATH"] = saved;
      resetGhCache();
    });
    return async () =>
      (await readFile(log, "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
  }

  it("dg pr merge の --delete-branch は、記録のない from では gh に --delete-branch を渡さずに警告し、dg が作ったと記録した from では渡す。merge.delete_branch が false で省けば、どちらも渡さない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await developBehindMain(f);
    await featureCreatedByDg(ctx);
    const promote = async (from: string) => {
      const id = (
        await runCommand(ticketCreate, ctx, {
          title: `Promote ${from}`,
          promote_from: from,
          promote_to: "main",
          gate: "free",
        })
      ).data.id;
      await runCommand(ticketClaim, ctx, { ticket: id });
      return { id, head: await pushCommitOn(f.cloneA, from, `${from} の変更`) };
    };
    const develop = await promote("develop");
    const feature = await promote("feature/x");
    const view = (number: number, head: string) =>
      JSON.stringify({
        number,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        headRefOid: head,
        baseRefName: "main",
      });
    const calls = await mergingGh(f.root, {
      "develop|9": view(9, develop.head),
      "feature/x|10": view(10, feature.head),
    });

    // config の merge.delete_branch は false（既定）で、省けば消さない：gh に --delete-branch を渡さず、警告も removed もない
    const plain = await runCommand(prMerge, ctx, { ticket: develop.id });
    expect((plain.data as PrAdvanceView).removed).toBeUndefined();
    expect(plain.warnings.filter((w) => w.includes("was not deleted"))).toEqual([]);

    // 記録のない develop：言われても消さない
    const kept = await runCommand(prMerge, ctx, { ticket: develop.id, delete_branch: true });
    expect((kept.data as PrAdvanceView).removed).toEqual({
      worktree: null,
      local_branch: null,
      remote_branch: null,
    });
    expect(kept.warnings.filter((w) => w.includes("was not deleted"))).toEqual([
      expect.stringContaining(
        `${develop.id}: branch develop was not deleted, because it is the source branch of a promote ticket and is not recorded as created by dg`,
      ),
    ]);

    // dg が作ったと記録した feature/x：言われれば消す（gh に --delete-branch を渡す）
    const removed = await runCommand(prMerge, ctx, { ticket: feature.id, delete_branch: true });
    expect(removed.warnings.filter((w) => w.includes("was not deleted"))).toEqual([]);
    expect((removed.data as PrAdvanceView).removed).toBeDefined();

    const merge = (pr: number, head: string) =>
      `pr merge ${pr} --squash --match-head-commit ${head}`;
    expect(await calls()).toEqual([
      merge(9, develop.head),
      merge(9, develop.head),
      `${merge(10, feature.head)} --delete-branch`,
    ]);
  });
});
