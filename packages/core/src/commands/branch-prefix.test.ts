// 作業ブランチの名前の接頭辞をコマンドに通す経路（ST-3）：claim と update が `<接頭辞>/<id>-<値>` で記録する・
// 決まりはチームの値だけ・接頭辞と同じ名前のブランチがあると config set が拒む。
// 形と当て方の組み合わせは model/branch-prefix.test.ts と claim-judge.test.ts が網羅するので、ここは経路の代表だけを通す

import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { UsageError } from "../errors.js";
import { runCommand } from "./define.js";
import { next, type NextStep } from "./next.js";
import { configSet } from "./setup.js";
import { ticketClaim, ticketCreate, ticketUpdate } from "./ticket.js";

afterEach(runCleanups);

async function board(remote = false) {
  const f = remote ? await initializedFixture() : await initializedLocalFixture();
  const ctx = await reopenInitialized(f);
  const create = async (extra: Record<string, unknown> = {}) =>
    (await runCommand(ticketCreate, ctx, { title: "作業", ...extra })).data.id;
  const claim = (ticket: string, extra: Record<string, unknown> = {}) =>
    runCommand(ticketClaim, ctx, { ticket, no_worktree: true, ...extra });
  const setPrefixes = (value: string, extra: Record<string, unknown> = {}) =>
    runCommand(configSet, ctx, { key: "git.label_prefixes", value, ...extra });
  return { f, ctx, create, claim, setPrefixes };
}

describe("claim と update が接頭辞を付けて記録する", () => {
  it("決まりに当たるラベルのチケットは <接頭辞>/<id>-<値> で、当たらないチケットは <id>-<値> で記録する", async () => {
    const { ctx, create, claim, setPrefixes } = await board();
    await setPrefixes("hotfix=hotfix,core=feature");
    const hot = await create({ labels: ["hotfix"] });
    const plain = await create({ labels: ["docs"] });
    const titled = await create({ title: "Fix login", labels: ["core"] });
    const idOnly = await create({ labels: ["hotfix"] });

    // dg next は、記録する形を接頭辞つきで案内する
    const step = (await runCommand(next, ctx, { ticket: hot })).data as NextStep;
    expect(step.commands.join("\n")).toContain(`dg records the branch as hotfix/${hot}-<value>`);

    expect((await claim(hot, { branch: "fix-login" })).data.branch).toBe(`hotfix/${hot}-fix-login`);
    expect((await claim(plain, { branch: "fix-login" })).data.branch).toBe(`${plain}-fix-login`);
    // --branch を省いた名前にも接頭辞を付ける（title が ASCII なら slug、ほかは ID だけ）
    expect((await claim(titled)).data.branch).toBe(`feature/${titled}-fix-login`);
    expect((await claim(idOnly)).data.branch).toBe(`hotfix/${idOnly}`);

    // update も同じ組み立て。組み立てた名前が記録済みと同じなら何も変えない
    const before = ctx.store.tickets.get(hot)?.data.branch_at;
    for (const branch of ["fix-login", `${hot}-fix-login`, `hotfix/${hot}-fix-login`])
      await runCommand(ticketUpdate, ctx, { ticket: hot, branch });
    expect(ctx.store.tickets.get(hot)?.data).toMatchObject({
      branch: `hotfix/${hot}-fix-login`,
      branch_at: before,
    });
    const moved = await runCommand(ticketUpdate, ctx, { ticket: hot, branch: "retry" });
    expect(moved.data.branch).toBe(`hotfix/${hot}-retry`);
    // 同じ update でラベルを替えると、替えた後のラベルで接頭辞を決める
    const relabeled = await runCommand(ticketUpdate, ctx, {
      ticket: hot,
      labels: ["core"],
      branch: "again",
    });
    expect(relabeled.data.branch).toBe(`feature/${hot}-again`);
  });

  it("--branch の値は / を拒んだままで、別のチケットの ID で始まる値も拒む（接頭辞を値に書かせない）", async () => {
    const { ctx, create, claim, setPrefixes } = await board();
    await setPrefixes("hotfix=hotfix");
    const other = await create();
    const hot = await create({ labels: ["hotfix"] });
    const rejected: [string, RegExp][] = [
      ["hotfix/fix-login", /characters that cannot be used.*hotfix\/t2-<value>/],
      [`hotfix/${hot}-fix-login`, /characters that cannot be used/],
      [
        `${other}-fix-login`,
        /starts with another ticket's ID \(t1\).*dg puts hotfix\/t2- in front/,
      ],
      [other, /starts with another ticket's ID \(t1\)/],
    ];
    for (const [branch, message] of rejected) {
      const error = await claim(hot, { branch }).catch((e: unknown) => e);
      expect(error, branch).toBeInstanceOf(UsageError);
      expect((error as UsageError).message, branch).toMatch(message);
    }
    expect(ctx.store.tickets.get(hot)?.data.status).toBe("todo");
  });

  it("接頭辞のある名前のブランチと worktree を、worktree.root の下の同じ名前の場所に作る", async () => {
    const { f, ctx, create, setPrefixes } = await board();
    await setPrefixes("hotfix=hotfix");
    const hot = await create({ labels: ["hotfix"] });

    const claimed = await runCommand(ticketClaim, ctx, { ticket: hot, branch: "fix" });

    expect(claimed.data.branch).toBe(`hotfix/${hot}-fix`);
    expect(claimed.data.worktree).not.toBeNull();
    expect(claimed.data.worktree?.split(path.sep).slice(-2)).toEqual(["hotfix", `${hot}-fix`]);
    const head = await git(claimed.data.worktree!, ["rev-parse", "--abbrev-ref", "HEAD"]);
    expect(head.stdout.trim()).toBe(`hotfix/${hot}-fix`);
    const listed = await git(f.cloneA, ["branch", "--list", `hotfix/${hot}-fix`]);
    expect(listed.stdout).toContain(`hotfix/${hot}-fix`);
  });

  it("記録したブランチは、後で決まりを変えても動かない", async () => {
    const { ctx, create, claim, setPrefixes } = await board();
    const before = await create({ labels: ["hotfix"] });
    await claim(before, { branch: "fix" });
    await setPrefixes("hotfix=hotfix");
    const after = await create({ labels: ["hotfix"] });
    await claim(after, { branch: "fix" });
    await setPrefixes("");

    expect(ctx.store.tickets.get(before)?.data.branch).toBe(`${before}-fix`);
    expect(ctx.store.tickets.get(after)?.data.branch).toBe(`hotfix/${after}-fix`);
  });
});

describe("ラベルの決まり（git.label_prefixes）を書く config set", () => {
  it("チームの値を受け付け、--local と形に合わない値を拒む", async () => {
    const { ctx, setPrefixes } = await board();

    const written = await setPrefixes("hotfix=hotfix,core=feature");
    expect(written.data.git.label_prefixes).toEqual(["hotfix=hotfix", "core=feature"]);
    await expect(setPrefixes("hotfix=hotfix", { local: true })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: "git.label_prefixes cannot be set in personal settings",
    });
    for (const value of ["hotfix", "hotfix=hot/fix", "hotfix=t12", "hotfix=a,hotfix=b"])
      await expect(setPrefixes(value), value).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    // 拒んだ書き込みは値を変えない
    expect(ctx.store.teamConfig.git.label_prefixes).toEqual(["hotfix=hotfix", "core=feature"]);
  });

  it("接頭辞と同じ名前のローカルのブランチがあると拒み、前から書いてある接頭辞は確かめない", async () => {
    const { f, ctx, setPrefixes } = await board();
    await setPrefixes("core=feature");
    await git(f.cloneA, ["branch", "hotfix"]);
    await git(f.cloneA, ["branch", "feature"]);

    await expect(setPrefixes("core=feature,hotfix=hotfix")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message:
        "git.label_prefixes cannot use the prefix hotfix: a branch with the same name exists, and git cannot hold both hotfix and hotfix/<id>-<value>",
    });
    expect(ctx.store.teamConfig.git.label_prefixes).toEqual(["core=feature"]);
    // 前からある接頭辞（feature）は、後から同じ名前のブランチができていても、ほかの決まりを足す書き込みを止めない
    const added = await setPrefixes("core=feature,bug=fix");
    expect(added.data.git.label_prefixes).toEqual(["core=feature", "bug=fix"]);
    // hotfix/ で始まるブランチは、接頭辞と同じ名前ではない
    await git(f.cloneA, ["branch", "-m", "hotfix", "hotfix/old"]);
    const passed = await setPrefixes("core=feature,hotfix=hotfix");
    expect(passed.data.git.label_prefixes).toEqual(["core=feature", "hotfix=hotfix"]);
  });

  it("接頭辞と同じ名前のブランチがコードのリモートにだけあるときも拒む", async () => {
    const { f, setPrefixes } = await board(true);
    // 手元に追跡ブランチのない、リモートだけのブランチ
    await git(f.remoteDir, ["branch", "hotfix", "main"]);

    await expect(setPrefixes("hotfix=hotfix")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringContaining("cannot use the prefix hotfix"),
    });
    const passed = await setPrefixes("hotfix=fix");
    expect(passed.data.git.label_prefixes).toEqual(["hotfix=fix"]);
  });
});
