// 積み上げた作業（前のチケットの作業ブランチを base にしたチケット。TK-15）を、git と偽の gh を通して確かめる経路の代表：
// claim が前のチケットの作業ブランチから切ること、前のチケットが done になった sync が base を付け替え、前のブランチを消す前に
// PR の向き先を変えて新しい base を merge で取り込むこと、競合したら取り込まずに渡すこと。
// どのチケットをどこへ付け替えるかの組み合わせは reconcile-judge.test.ts が git なしで確かめる

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { resetGhCache } from "../git/facts.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { configSet, sync } from "./setup.js";
import { ticketClaim, ticketCreate, ticketUpdate } from "./ticket.js";

afterEach(runCleanups);

/** dir でファイルを書いてコミットし、branch を push して先端を返す */
async function commitFile(dir: string, branch: string, file: string, content: string) {
  await writeFile(path.join(dir, file), content);
  await git(dir, ["add", "--", file]);
  await git(dir, ["commit", "-q", "-m", `${branch}: ${file}`]);
  await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
}

/**
 * 前のチケット t1（作業ブランチ t1-one。one.txt を足す）と、t1 に依存して t1-one を base にした t2（作業ブランチ t2-two）を作る。
 * t2 の作業は、呼ぶ側が返した worktree（twoDir）で積む
 */
async function stacked(ctx: CommandContext) {
  await runCommand(ticketCreate, ctx, { title: "one" });
  const first = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-one" });
  const oneHead = await commitFile(first.data.worktree!, "t1-one", "one.txt", "前の作業\n");
  await runCommand(ticketCreate, ctx, { title: "two", depends_on: ["t1"] });
  await runCommand(ticketUpdate, ctx, { ticket: "t2", base: "t1-one" });
  // 依存先が終わっていない着手は境目の requires（deps_done）が止めるので、人が理由を付けて越える
  const second = await runCommand(ticketClaim, ctx, {
    ticket: "t2",
    branch: "t2-two",
    override: "t1 に積み上げる",
  });
  const twoDir = second.data.worktree!;
  return { oneHead, claimed: second.data, twoDir };
}

describe("積み上げた作業の base の付け替え（TK-15・ST-4）", () => {
  it("claim は指定した前のチケットの作業ブランチから切り、前が done になった sync は base を前の base に書き換え、前のブランチを消す前に PR の向き先を変えて、新しい base を merge で取り込む", async () => {
    const f = await initializedFixture();
    const first = await reopenInitialized(f);
    await runCommand(configSet, first, { key: "merge.delete_branch", value: "true" });
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    const { oneHead, claimed, twoDir } = await stacked(ctx);
    // claim：base は指定した前のチケットの作業ブランチで、起点と worktree はその先端
    expect(claimed).toMatchObject({ base: "t1-one", base_from: "ticket", branch_base: oneHead });
    expect((await git(twoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(oneHead);
    const twoHead = await commitFile(twoDir, "t2-two", "two.txt", "後の作業\n");

    // 人が GitHub の画面で t1 の PR を squash マージした形：main に同じ中身の別のコミットが入り、作業ブランチはリモートに残る
    await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
    const mainTip = await commitFile(f.cloneB, "main", "one.txt", "前の作業\n");

    // 偽の gh：t1 の PR はマージ済み、t2 の PR（#12）は開いている。pr edit は、呼ばれたときにリモートに前のブランチが
    // 残っているか（消す前に呼ばれたか）を引数と一緒に記録する
    const bin = path.join(f.root, "fake-bin");
    const log = path.join(f.root, "gh-edit.log");
    await mkdir(bin, { recursive: true });
    const open = JSON.stringify({ number: 12, state: "OPEN", isDraft: true, mergedAt: null });
    const merged = JSON.stringify({
      number: 11,
      state: "MERGED",
      isDraft: false,
      headRefOid: oneHead,
    });
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'if [ "$1 $2" = "pr edit" ]; then',
        `  echo "$3 $4 $5 previous=$(git -C '${f.cloneA}' ls-remote --heads origin t1-one | wc -l | tr -d ' ')" >> '${log}'`,
        "  exit 0",
        "fi",
        'case "$3" in',
        `  t1-one|11) echo '${merged}';;`,
        `  t2-two|12) echo '${open}';;`,
        '  *) echo "no pull requests found for branch $3" >&2; exit 1;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const savedPath = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (savedPath ?? "");
    resetGhCache();
    try {
      const synced = await runCommand(sync, ctx, {});
      expect(synced.data.reconciled).toMatchObject([
        {
          id: "t1",
          to: "done",
          when: ["pr_merged"],
          removed: { local_branch: "t1-one", remote_branch: "origin/t1-one" },
        },
      ]);
      // base の記録は前の base になり、出どころ（チケットの指定）は変わらない
      expect(ctx.store.tickets.get("t2")?.data).toMatchObject({
        base: "main",
        base_from: "ticket",
        pr: 12,
      });
      const tip = (await git(f.cloneB, ["ls-remote", "--heads", "origin", "t2-two"])).stdout
        .trim()
        .split(/\s+/)[0]!;
      expect(synced.data.retargeted).toEqual([
        {
          id: "t2",
          from: "t1-one",
          to: "main",
          via: ["t1"],
          pr_retargeted: true,
          merge_commit: tip,
        },
      ]);
      // PR の向き先は、前のブランチがリモートに残っているうちに変えた
      expect((await readFile(log, "utf8")).trim()).toBe("12 --base main previous=1");
      // 取り込みは、push 済みの先端と新しい base の先端を親に持つマージコミット（rebase ではない）で、リモートの作業ブランチに入る
      expect((await git(f.cloneA, ["log", "-1", "--format=%P", tip])).stdout.trim()).toBe(
        `${twoHead} ${mainTip}`,
      );
      // 手元の作業ブランチと worktree も早送りされ、worktree はきれいなまま
      expect((await git(twoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(tip);
      expect((await git(twoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
      expect(synced.warnings.filter((w) => w.startsWith("t2:"))).toEqual([]);
      expect((await git(ctx.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim()).toContain(
        "Retarget bases: t2: t1-one → main",
      );
      // 次の sync は付け替えるものがない
      const again = await runCommand(sync, ctx, {});
      expect(again.data.retargeted).toEqual([]);
      expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(1);
    } finally {
      process.env["PATH"] = savedPath;
      resetGhCache();
    }
  });

  it("PR の向き先を変えられなかったら、その PR が向いたままの前のリモートのブランチを消さずに警告し、手元のブランチは消す", async () => {
    const f = await initializedFixture();
    const first = await reopenInitialized(f);
    await runCommand(configSet, first, { key: "merge.delete_branch", value: "true" });
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    const { oneHead, twoDir } = await stacked(ctx);
    await commitFile(twoDir, "t2-two", "two.txt", "後の作業\n");
    await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
    await commitFile(f.cloneB, "main", "one.txt", "前の作業\n");

    // 偽の gh：t1 の PR はマージ済み、t2 の PR（#12）は開いている。向き先の変更は、pr edit も REST（gh api）も失敗する
    const bin = path.join(f.root, "fake-bin");
    await mkdir(bin, { recursive: true });
    const open = JSON.stringify({ number: 12, state: "OPEN", isDraft: true, mergedAt: null });
    const merged = JSON.stringify({
      number: 11,
      state: "MERGED",
      isDraft: false,
      headRefOid: oneHead,
    });
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'if [ "$1 $2" = "pr edit" ] || [ "$1" = "api" ]; then',
        '  echo "HTTP 502: Bad Gateway" >&2',
        "  exit 1",
        "fi",
        'case "$3" in',
        `  t1-one|11) echo '${merged}';;`,
        `  t2-two|12) echo '${open}';;`,
        '  *) echo "no pull requests found for branch $3" >&2; exit 1;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const savedPath = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (savedPath ?? "");
    resetGhCache();
    try {
      const synced = await runCommand(sync, ctx, {});
      expect(synced.data.retargeted).toMatchObject([
        { id: "t2", from: "t1-one", to: "main", pr_retargeted: false },
      ]);
      // 手元のブランチは消し、PR #12 が向いたままのリモートのブランチは残す
      expect(synced.data.reconciled).toMatchObject([
        { id: "t1", to: "done", removed: { local_branch: "t1-one", remote_branch: null } },
      ]);
      expect(
        (await git(f.cloneB, ["ls-remote", "--heads", "origin", "t1-one"])).stdout.trim(),
      ).toContain(oneHead);
      expect(synced.warnings.filter((w) => w.startsWith("t1:"))).toEqual([
        "t1: remote branch origin/t1-one was kept, because PR #12 could not be pointed at the new base and still targets it (GitHub closes a PR when the branch it targets is deleted). First change the base of PR #12 (gh pr edit 12 --base main (or gh api --method PATCH repos/{owner}/{repo}/pulls/12 -f base=main)), then delete the branch with git push origin --delete t1-one",
      ]);
      expect(
        synced.warnings.filter((w) => w.includes("PR #12 could not be pointed at main")),
      ).toHaveLength(1);
    } finally {
      process.env["PATH"] = savedPath;
      resetGhCache();
    }
  });

  it("コードのリモートから取り込めず付け替えなかった sync は、前のチケットを done にしても、後のチケットが base にしたままの前のブランチを消さずに警告し、次の sync が付け替えられる", async () => {
    const f = await initializedFixture();
    const first = await reopenInitialized(f);
    await runCommand(configSet, first, { key: "merge.delete_branch", value: "true" });
    const ctx = await openContext({ cwd: f.cloneA, actor: first.actor });
    const { oneHead, twoDir } = await stacked(ctx);
    await commitFile(twoDir, "t2-two", "two.txt", "後の作業\n");
    await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
    await commitFile(f.cloneB, "main", "one.txt", "前の作業\n");

    // 偽の gh：t1 の PR はマージ済み、t2 の PR（#12）は開いている。pr edit は呼ばれた引数を記録する
    const bin = path.join(f.root, "fake-bin");
    const log = path.join(f.root, "gh-edit.log");
    await mkdir(bin, { recursive: true });
    const open = JSON.stringify({ number: 12, state: "OPEN", isDraft: true, mergedAt: null });
    const merged = JSON.stringify({
      number: 11,
      state: "MERGED",
      isDraft: false,
      headRefOid: oneHead,
    });
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
        'if [ "$1 $2" = "pr edit" ]; then',
        `  echo "$3 $4 $5" >> '${log}'`,
        "  exit 0",
        "fi",
        'case "$3" in',
        `  t1-one|11) echo '${merged}';;`,
        `  t2-two|12) echo '${open}';;`,
        '  *) echo "no pull requests found for branch $3" >&2; exit 1;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // 追跡 ref のロックが残っていて fetch だけが失敗する形：ls-remote と push --delete はリモートに届く
    const gitDir = (await git(f.cloneA, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const lock = path.join(gitDir, "refs", "remotes", "origin", "main.lock");
    await mkdir(path.dirname(lock), { recursive: true });
    await writeFile(lock, "");
    const savedPath = process.env["PATH"];
    process.env["PATH"] = bin + path.delimiter + (savedPath ?? "");
    resetGhCache();
    try {
      const synced = await runCommand(sync, ctx, {});
      expect(synced.warnings.some((w) => w.startsWith("Cannot fetch from"))).toBe(true);
      // t1 は done になるが、付け替えは次の sync に回り、t2 は t1-one を base にしたまま
      expect(synced.data.reconciled).toMatchObject([
        {
          id: "t1",
          to: "done",
          when: ["pr_merged"],
          removed: { worktree: null, local_branch: null, remote_branch: null },
        },
      ]);
      expect(synced.data.retargeted).toEqual([]);
      expect(ctx.store.tickets.get("t2")?.data.base).toBe("t1-one");
      // 前のブランチは、リモートにも手元にも残る
      expect(
        (await git(f.cloneB, ["ls-remote", "--heads", "origin", "t1-one"])).stdout.trim(),
      ).toContain(oneHead);
      expect((await git(f.cloneA, ["rev-parse", "t1-one"])).stdout.trim()).toBe(oneHead);
      const kept = synced.warnings.filter((w) => w.startsWith("t1: work branch"));
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain(
        "t1: work branch t1-one and its worktree were not deleted, because the branch is still the base of t2 (PR #12) (work stacked on t1 that this sync did not move to the base of t1)",
      );
      expect(kept[0]).toContain("git branch -D t1-one, git push origin --delete t1-one");

      // 取り込めるようになった次の sync は、残っていたブランチを向いた PR の向き先を変えて付け替える
      await rm(lock);
      const again = await runCommand(sync, ctx, {});
      expect(again.data.retargeted).toMatchObject([
        { id: "t2", from: "t1-one", to: "main", via: ["t1"], pr_retargeted: true },
      ]);
      expect((await readFile(log, "utf8")).trim()).toBe("12 --base main");
    } finally {
      process.env["PATH"] = savedPath;
      resetGhCache();
    }
  });

  it("新しい base が作業ブランチと競合したら、base の記録だけを書き換えて何も取り込まず、人か作業のエージェントに渡す案内を warnings に出す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // t2 は、t1 が足した one.txt を書き換える
    const { twoDir } = await stacked(ctx);
    const twoHead = await commitFile(twoDir, "t2-two", "one.txt", "後の作業\n");
    // t1 の作業ブランチが main に入り、その後に main で同じファイルが別の中身に変わる
    await git(f.cloneB, ["pull", "-q", "--ff-only", "origin", "main"]);
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["merge", "-q", "--no-ff", "--no-edit", "origin/t1-one"]);
    await commitFile(f.cloneB, "main", "one.txt", "main の変更\n");

    const synced = await runCommand(sync, ctx, {});
    expect(synced.data.reconciled).toMatchObject([
      { id: "t1", to: "done", when: ["branch_merged"] },
    ]);
    expect(ctx.store.tickets.get("t2")?.data.base).toBe("main");
    expect(synced.data.retargeted).toEqual([
      {
        id: "t2",
        from: "t1-one",
        to: "main",
        via: ["t1"],
        pr_retargeted: null,
        merge_commit: null,
      },
    ]);
    expect(synced.warnings.filter((w) => w.startsWith("t2: its base was changed"))).toEqual([
      "t2: its base was changed from t1-one to main (t1 became done), but main could not be merged into work branch t2-two automatically (the changes conflict), so nothing was merged into it. Hand this to a person or to the agent working on t2: in the worktree of t2-two, run git merge origin/main, resolve the conflicts, commit, and push",
    ]);
    // リモートと手元の作業ブランチは動かず、worktree にマージの途中も残らない
    expect((await git(f.cloneA, ["rev-parse", "origin/t2-two"])).stdout.trim()).toBe(twoHead);
    expect((await git(twoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(twoHead);
    expect((await git(twoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });
});
