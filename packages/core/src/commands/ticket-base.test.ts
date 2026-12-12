// チケットの base をコマンドに通す経路（TK-15）：claim が記録する・update が変える・todo に戻すと記録を消し、abandoned は残す・
// ラベルの決まりはチームの値だけ・git.base_branch を変える config set が前の値を書き込む。
// 優先順の組み合わせは model/ticket-base.test.ts が網羅するので、ここは出どころごとの代表だけを通す

import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { defaultConfig, overlayLocalConfig } from "../model/config.js";
import { runCommand } from "./define.js";
import { epicCreate, epicUpdate } from "./epic.js";
import { iterationCreate, iterationUpdate } from "./iteration.js";
import { commit, configSet, configUnset } from "./setup.js";
import {
  ticketClaim,
  ticketCreate,
  ticketMove,
  ticketShow,
  ticketUnclaim,
  ticketUpdate,
} from "./ticket.js";

afterEach(runCleanups);

async function board() {
  const f = await initializedLocalFixture();
  const ctx = await reopenInitialized(f);
  const create = async (extra: Record<string, unknown> = {}) =>
    (await runCommand(ticketCreate, ctx, { title: "A", ...extra })).data.id;
  const claim = async (ticket: string) =>
    (await runCommand(ticketClaim, ctx, { ticket, no_worktree: true })).data;
  const show = async (ticket: string) => (await runCommand(ticketShow, ctx, { ticket })).data;
  const baseOf = async (ticket: string) => {
    const t = await show(ticket);
    return { base: t.base, base_from: t.base_from };
  };
  return { f, ctx, create, claim, show, baseOf };
}

describe("claim が base を記録する", () => {
  it("出どころごとに、いちばん強いものの base と出どころを記録する", async () => {
    const { ctx, create, claim } = await board();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(iterationCreate, ctx, { name: "S" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/e" });
    await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "release/s" });
    await runCommand(configSet, ctx, { key: "git.label_bases", value: "hotfix=release/1.x" });

    // どれもない：既定
    const plain = await claim(await create());
    expect(plain).toMatchObject({ base: "main", base_from: "default" });
    // Iteration だけ
    const inIteration = await claim(await create({ iteration: "s1" }));
    expect(inIteration).toMatchObject({ base: "release/s", base_from: "iteration" });
    // Epic は Iteration より強い
    const inEpic = await claim(await create({ iteration: "s1", epic: "e1" }));
    expect(inEpic).toMatchObject({ base: "feature/e", base_from: "epic" });
    // ラベルの決まりは Epic より強い
    const labeled = await claim(await create({ iteration: "s1", epic: "e1", labels: ["hotfix"] }));
    expect(labeled).toMatchObject({ base: "release/1.x", base_from: "label" });
    // チケットの指定はラベルの決まりより強い
    const own = await create({ iteration: "s1", epic: "e1", labels: ["hotfix"] });
    await runCommand(ticketUpdate, ctx, { ticket: own, base: "develop" });
    expect(await claim(own)).toMatchObject({ base: "develop", base_from: "ticket" });
  });

  it("記録した base は、後で config・Epic・Iteration・ラベルの決まりを変えても動かない", async () => {
    const { f, ctx, create, claim, baseOf } = await board();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/e" });
    const byEpic = await create({ epic: "e1" });
    const byDefault = await create();
    await claim(byEpic);
    await claim(byDefault);
    // 後で既定にする develop を用意する（claim は、ない Epic の base を既定の base から作る。既定の base がなければ止まる）
    await git(f.cloneA, ["branch", "develop"]);

    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/other" });
    await runCommand(configSet, ctx, { key: "git.base_branch", value: "develop" });
    await runCommand(configSet, ctx, { key: "git.label_bases", value: "core=release" });

    expect(await baseOf(byEpic)).toEqual({ base: "feature/e", base_from: "epic" });
    expect(await baseOf(byDefault)).toEqual({ base: "main", base_from: "default" });
    // 後から claim するチケットは、そのときの値で決まる
    expect(await claim(await create({ epic: "e1" }))).toMatchObject({ base: "feature/other" });
    expect(await claim(await create())).toMatchObject({ base: "develop", base_from: "default" });
  });

  it("todo に戻すと、決まりから記録した base は消え、チケットの指定は残る", async () => {
    const { ctx, create, claim, baseOf } = await board();
    const recorded = await create();
    const designated = await create();
    await runCommand(ticketUpdate, ctx, { ticket: designated, base: "release/1.x" });
    await claim(recorded);
    await claim(designated);

    await runCommand(ticketUnclaim, ctx, { ticket: recorded });
    await runCommand(ticketMove, ctx, { ticket: designated, status: "todo" });
    expect(await baseOf(recorded)).toEqual({ base: undefined, base_from: undefined });
    expect(await baseOf(designated)).toEqual({ base: "release/1.x", base_from: "ticket" });
  });

  it("abandoned にすると、決まりから記録した base も出どころごと残る（作業の記録。ST-8）", async () => {
    const { ctx, create, claim, baseOf } = await board();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/e" });
    const byDefault = await create();
    const byEpic = await create({ epic: "e1" });
    await claim(byDefault);
    await claim(byEpic);

    await runCommand(ticketMove, ctx, { ticket: byDefault, status: "abandoned" });
    await runCommand(ticketMove, ctx, { ticket: byEpic, status: "abandoned" });
    expect(await baseOf(byDefault)).toEqual({ base: "main", base_from: "default" });
    expect(await baseOf(byEpic)).toEqual({ base: "feature/e", base_from: "epic" });
  });
});

describe("update --base", () => {
  it("ticket・epic・iteration の base を付け、none（null）で外す", async () => {
    const { ctx, create } = await board();
    const t = await create();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(iterationCreate, ctx, { name: "S" });

    const ticket = await runCommand(ticketUpdate, ctx, { ticket: t, base: "release/1.x" });
    expect(ticket.data).toMatchObject({ base: "release/1.x", base_from: "ticket" });
    const epic = await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/e" });
    expect(epic.data.base).toBe("feature/e");
    const iteration = await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "next" });
    expect(iteration.data.base).toBe("next");

    const cleared = await runCommand(ticketUpdate, ctx, { ticket: t, base: null });
    expect(cleared.data.base).toBeUndefined();
    expect(cleared.data.base_from).toBeUndefined();
    expect((await runCommand(epicUpdate, ctx, { epic: "e1", base: null })).data.base).toBe(
      undefined,
    );
    expect(
      (await runCommand(iterationUpdate, ctx, { iteration: "s1", base: null })).data.base,
    ).toBe(undefined);
  });

  it("ブランチ名に使えない値は、どの update も VALIDATION_FAILED で拒む", async () => {
    const { ctx, create } = await board();
    const t = await create();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(iterationCreate, ctx, { name: "S" });
    const rejected = { code: "VALIDATION_FAILED" };
    await expect(
      runCommand(ticketUpdate, ctx, { ticket: t, base: "bad name" }),
    ).rejects.toMatchObject(rejected);
    await expect(runCommand(epicUpdate, ctx, { epic: "e1", base: "a..b" })).rejects.toMatchObject(
      rejected,
    );
    await expect(
      runCommand(iterationUpdate, ctx, { iteration: "s1", base: "-x" }),
    ).rejects.toMatchObject(rejected);
  });

  it("作業中のチケットの base を変えられ、指定を外すと、そのときの決まりで決め直して記録する", async () => {
    const { ctx, create, claim } = await board();
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/e" });
    const t = await create({ epic: "e1" });
    await claim(t);

    const moved = await runCommand(ticketUpdate, ctx, { ticket: t, base: "release/1.x" });
    expect(moved.data).toMatchObject({ base: "release/1.x", base_from: "ticket" });
    const back = await runCommand(ticketUpdate, ctx, { ticket: t, base: null });
    expect(back.data).toMatchObject({ base: "feature/e", base_from: "epic" });
    // 同じ update で Epic から外すと、外した後の値で決める
    const out = await runCommand(ticketUpdate, ctx, { ticket: t, base: null, epic: null });
    expect(out.data).toMatchObject({ base: "main", base_from: "default" });
  });
});

describe("ラベルの決まり（git.label_bases）はチームの値だけ", () => {
  it("config set はチームの値を受け付け、--local と形に合わない値を拒む", async () => {
    const { ctx } = await board();
    const set = (value: string, local?: boolean) =>
      runCommand(configSet, ctx, { key: "git.label_bases", value, ...(local ? { local } : {}) });

    const written = await set("hotfix=release/1.x,core=develop");
    expect(written.data.git.label_bases).toEqual(["hotfix=release/1.x", "core=develop"]);
    await expect(set("hotfix=release/1.x", true)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: "git.label_bases cannot be set in personal settings",
    });
    await expect(set("hotfix")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(set("hotfix=a,hotfix=b")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      runCommand(configUnset, ctx, { key: "git.label_bases", local: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // 拒んだ書き込みは値を変えない
    expect(ctx.store.teamConfig.git.label_bases).toEqual(["hotfix=release/1.x", "core=develop"]);
  });

  it("個人のファイルに手で書いた値は読まない", () => {
    const { config, ignored } = overlayLocalConfig(defaultConfig(), {
      git: { label_bases: ["hotfix=release/1.x"] },
    });
    expect(config.git.label_bases).toEqual([]);
    expect(ignored).toEqual([
      {
        key: "git.label_bases",
        reason: "Team-only setting (change it in the team's config.yaml)",
      },
    ]);
  });
});

describe("git.base_branch を変える config set", () => {
  /** base の記録のない作業中のチケット（base を記録する前の版の claim と同じ形）を、ticket move で作る */
  async function withUnpinned() {
    const b = await board();
    const { ctx, create, claim } = b;
    const inProgress = await create();
    const review = await create();
    const todo = await create();
    const done = await create();
    const pinned = await create();
    const move = (ticket: string, status: string) =>
      runCommand(ticketMove, ctx, { ticket, status, override: "test" });
    await move(inProgress, "in_progress");
    await move(review, "in_progress");
    await move(review, "review");
    await move(done, "in_progress");
    await move(done, "done");
    await runCommand(ticketUpdate, ctx, { ticket: pinned, base: "release/1.x" });
    await claim(pinned);
    return { ...b, inProgress, review, todo, done, pinned };
  }

  it("base のない in_progress と review のチケットに前の値を書き込み、ほかのチケットには書かない", async () => {
    const { ctx, baseOf, inProgress, review, todo, done, pinned } = await withUnpinned();
    for (const t of [inProgress, review]) expect((await baseOf(t)).base).toBeUndefined();

    const result = await runCommand(configSet, ctx, { key: "git.base_branch", value: "develop" });

    expect(result.data.git.base_branch).toBe("develop");
    for (const t of [inProgress, review])
      expect(await baseOf(t), t).toEqual({ base: "main", base_from: "default" });
    for (const t of [todo, done])
      expect(await baseOf(t), t).toEqual({ base: undefined, base_from: undefined });
    expect(await baseOf(pinned)).toEqual({ base: "release/1.x", base_from: "ticket" });
    expect(result.warnings.join("\n")).toContain(
      `Recorded the previous git.base_branch (main) as the base of the tickets in progress or in review that had none: ${inProgress}, ${review}`,
    );
  });

  it("設定とチケットを同じコミットに入れる", async () => {
    const { f, ctx, inProgress, review } = await withUnpinned();
    // 書き込みごとにコミットする形にして、まとめ待ちの変更を先にコミットしておく（文脈は開いたときの commit.mode を使うので開き直す）
    await runCommand(configSet, ctx, { key: "commit.mode", value: "each" });
    await runCommand(commit, ctx, {});
    const each = await reopenInitialized(f);
    await runCommand(configSet, each, { key: "git.base_branch", value: "develop" });
    const files = (
      await git(each.repo.dataDir, ["show", "--name-only", "--format=", "HEAD"])
    ).stdout
      .trim()
      .split("\n")
      .sort();
    expect(files).toEqual(
      ["config.yaml", `tickets/${inProgress}.md`, `tickets/${review}.md`].sort(),
    );
  });

  it("同じ値への書き込みとほかの項目の書き込みでは、チケットに書かない", async () => {
    const { ctx, baseOf, inProgress } = await withUnpinned();
    const same = await runCommand(configSet, ctx, { key: "git.base_branch", value: "main" });
    await runCommand(configSet, ctx, { key: "git.label_bases", value: "core=develop" });
    expect((await baseOf(inProgress)).base).toBeUndefined();
    expect(same.warnings.join("\n")).not.toContain("Recorded the previous");
  });

  it("既定に戻す config unset も、変わる前の値を書き込む", async () => {
    const { ctx, baseOf, create } = await board();
    await runCommand(configSet, ctx, { key: "git.base_branch", value: "develop" });
    const t = await create();
    await runCommand(ticketMove, ctx, { ticket: t, status: "in_progress", override: "test" });

    const result = await runCommand(configUnset, ctx, { key: "git.base_branch" });

    expect(result.data.git.base_branch).toBe("main");
    expect(await baseOf(t)).toEqual({ base: "develop", base_from: "default" });
    expect(result.warnings.join("\n")).toContain("(develop)");
  });
});
