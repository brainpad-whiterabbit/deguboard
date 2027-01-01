// E2E：フレーム「2 人の作業」（test/viewpoints.yaml の two-workers）。2 人が別々の clone で、着手し、同じチケットを変え、
// 同期で揃えるまでの 1 本の流れを、dg のプロセスで通す。競合は、dg の出力が示す手順で解く。
// 細かい条件の組み合わせは足さない（着手の競争は ticket-claim-race.test.ts、項目ごとのマージと競合は core の git/merge.test.ts）

import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initializedBothFixture,
  runCleanups,
} from "../../packages/core/test/helpers/commands-context.js";
import { git, revOf, tipOf } from "../../packages/core/test/helpers/git-fixture.js";
import { useBundledDg, type Caller } from "./helpers/dg-process.js";

const caller = useBundledDg();
afterEach(runCleanups);

interface TicketView {
  title: string;
  status: string;
  priority: string;
  assignee?: string;
}
interface SyncView {
  pushed: boolean;
  conflicts: string[];
  conflict_fields: unknown[];
  resolved: unknown[];
  status: { ahead: number; behind: number; dirty: boolean };
}

const IN_SYNC = { conflicts: [], status: { ahead: 0, behind: 0, dirty: false } };

/** 警告の文が示す `dg sync --resolve <remote|local>` を、選んだ側で打つ引数にする。文にその手順がなければ落ちる */
function resolveCommandFrom(warnings: string[], side: "remote" | "local"): string[] {
  const shown = /\bdg (sync \S+) <([\w|]+)>/.exec(warnings.join("\n"));
  expect(shown, warnings.join("\n")).not.toBeNull();
  expect(shown![2]!.split("|")).toContain(side);
  return [...shown![1]!.split(" "), side];
}

describe("2 人の作業の E2E", () => {
  it("同じチケットは先の人だけが着手でき、重ならない変更は両方残り、重なった変更は後の人が dg の示す手順で解くと、両方の clone が揃う", async () => {
    const f = await initializedBothFixture();
    const eiki = caller(f.cloneA, "eiki");
    const taro = caller(f.cloneB, "taro");
    const show = (who: Caller, id: string) => who.dg<TicketView>("ticket", "show", id);
    /** 両方の clone のデータが、リモートの先端と同じコミットで、コミットしていない変更もない（全部のファイルの中身が同じ） */
    const expectSameData = async () => {
      const remote = await tipOf(f.remoteDir, "deguboard");
      for (const clone of [f.cloneA, f.cloneB]) {
        const dataDir = path.join(clone, ".git", "deguboard");
        expect(await revOf(dataDir)).toBe(remote);
        expect((await git(dataDir, ["status", "--porcelain"])).stdout).toBe("");
      }
    };

    // 準備：PR を使わない形にして（gh を呼ばせない）、2 枚を起票し、2 人とも取り込む
    await eiki.dg("config", "set", "review.mode", "local");
    await eiki.dg("ticket", "create", "あいさつを足す");
    await eiki.dg("ticket", "create", "別れのことばを足す");
    await eiki.dg("sync");
    await taro.dg("sync");

    // 着手：taro の手元ではまだ todo の t1 を、eiki が先に取る。taro は t1 を取れず、別の t2 は取れる
    await eiki.dg("ticket", "claim", "t1", "--branch", "greeting");
    expect((await show(taro, "t1")).status).toBe("todo");
    const claimedTip = await tipOf(f.remoteDir, "deguboard");
    expect(await taro.rejected("ticket", "claim", "t1", "--branch", "greeting-too")).toEqual({
      exit: 1,
      code: "CLAIM_LOST",
    });
    expect(await tipOf(f.remoteDir, "deguboard")).toBe(claimedTip);
    await taro.dg("ticket", "claim", "t2", "--branch", "farewell");
    await eiki.dg("sync");
    for (const who of [eiki, taro]) {
      expect(await show(who, "t1")).toMatchObject({ status: "in_progress", assignee: "eiki" });
      expect(await show(who, "t2")).toMatchObject({ status: "in_progress", assignee: "taro" });
    }

    // 重ならない変更：同じチケットの別の項目を、互いの変更を取り込む前に変える
    await eiki.dg("ticket", "update", "t1", "--title", "朝のあいさつを足す");
    await taro.dg("ticket", "update", "t1", "--priority", "high");
    for (const who of [eiki, taro, eiki])
      expect(await who.dg<SyncView>("sync")).toMatchObject(IN_SYNC);
    for (const who of [eiki, taro])
      expect(await show(who, "t1")).toMatchObject({
        title: "朝のあいさつを足す",
        priority: "high",
      });
    await expectSameData();

    // 重なった変更：同じ項目を違う値にする。先に同期した eiki は通り、後の taro は競合を知らされて、何も送らない
    await eiki.dg("ticket", "update", "t1", "--title", "昼のあいさつを足す");
    await taro.dg("ticket", "update", "t1", "--title", "夜のあいさつを足す");
    expect(await eiki.dg<SyncView>("sync")).toMatchObject(IN_SYNC);
    const eikiTip = await tipOf(f.remoteDir, "deguboard");
    const stopped = await taro.dgWithWarnings<SyncView>("sync");
    expect(stopped.data).toMatchObject({
      pushed: false,
      conflicts: ["tickets/t1.md"],
      conflict_fields: [
        {
          file: "tickets/t1.md",
          field: "title",
          base: "朝のあいさつを足す",
          local: "夜のあいさつを足す",
          remote: "昼のあいさつを足す",
        },
      ],
    });
    expect(await tipOf(f.remoteDir, "deguboard")).toBe(eikiTip);
    expect((await show(taro, "t1")).title).toBe("夜のあいさつを足す");

    // 警告が示す手順のとおり、残す側を人が選んで 1 回打つ。手元を選び、解いた結果が eiki にも届くことを見る
    const resolved = await taro.dg<SyncView>(...resolveCommandFrom(stopped.warnings, "local"));
    expect(resolved).toMatchObject({
      ...IN_SYNC,
      pushed: true,
      resolved: [
        {
          file: "tickets/t1.md",
          field: "title",
          taken: "夜のあいさつを足す",
          discarded: "昼のあいさつを足す",
        },
      ],
    });
    expect(await eiki.dg<SyncView>("sync")).toMatchObject(IN_SYNC);
    for (const who of [eiki, taro])
      expect(await show(who, "t1")).toMatchObject({
        title: "夜のあいさつを足す",
        priority: "high",
        assignee: "eiki",
      });
    await expectSameData();
  }, 120_000);
});
