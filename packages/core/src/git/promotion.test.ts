// 長く続くブランチの統合の事実を git から読む関数（promotion.ts）を、bare リモート付きの一時リポジトリで確かめる。
// 読んだ事実から何を決めるかは、読まない関数のテスト（commands の promote-next・close-base-judge・gate-judge）が網羅する

import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import {
  developFromMain,
  mergeDevelopIntoMain,
  pushFileOn,
} from "../../test/helpers/promotion-fixture.js";
import {
  readPromoteBase,
  readPromoteBaseIfBehind,
  readPromotion,
  type PromotedHead,
} from "./promotion.js";

afterEach(runCleanups);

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

describe("from が to の先端を含まないときの、to の側の事実の読み（readPromoteBase・readPromoteBaseIfBehind）", () => {
  it("to に自分のコミットがないときだけマージの結果を比べ、from の tree と同じか・違うか・競合して作れないかを見分ける。普通のチケットと、含むときは読まない", async () => {
    const f = await initializedFixture();
    const { repo } = await reopenInitialized(f);
    const tip = async (branch: string) =>
      (await git(f.cloneA, ["rev-parse", `origin/${branch}`])).stdout.trim();
    const read = async () => readPromoteBase(repo, await tip("develop"), await tip("main"));
    await developFromMain(f);
    await pushFileOn(f, "develop", "a.txt", "1\n");
    await mergeDevelopIntoMain(f);
    // 前の統合のマージコミットだけが main にあり、develop が進んだ
    await pushFileOn(f, "develop", "a.txt", "1\n2\n");
    const same = { kind: "read", ownCommits: 0, merge: "same" };
    expect(await read()).toEqual(same);

    const promote = { promote: { from: "develop", to: "main" } };
    const from = await tip("develop");
    const sha = await tip("main");
    expect(await readPromoteBaseIfBehind(repo, promote, from, { sha, contained: false })).toEqual(
      same,
    );
    expect(
      await readPromoteBaseIfBehind(repo, promote, from, { sha, contained: true }),
    ).toBeUndefined();
    expect(
      await readPromoteBaseIfBehind(repo, {}, from, { sha, contained: false }),
    ).toBeUndefined();

    // マージコミットが、develop にない変更を持つ
    await mergeDevelopIntoMain(f, { file: "evil.txt", content: "main だけ\n" });
    await pushFileOn(f, "develop", "a.txt", "1\n2\n3\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 0, merge: "differs" });
    // マージコミットが持つ変更と、develop の変更が競合する
    await pushFileOn(f, "develop", "evil.txt", "develop だけ\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 0, merge: "none" });
    // main に自分のコミットがあれば、マージは作らない
    await pushFileOn(f, "main", "hotfix.txt", "main\n");
    expect(await read()).toEqual({ kind: "read", ownCommits: 1, merge: null });
    // 読めないコミットは、読めなかったとする
    expect(await readPromoteBase(repo, "0".repeat(40), sha)).toMatchObject({ kind: "unreadable" });
  });
});
