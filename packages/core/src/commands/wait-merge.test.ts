// マージ待ちの手（dg next の wait_merge）の、review → done の値と形（PR・local）の組み合わせを、git なしで網羅する。
// Workflow から値を引く経路は next.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import { DECISIONS, type Decision } from "../model/workflow.js";
import { waitMergeStepOf } from "./wait-merge.js";

const AGENT = "dg --json --actor agent";
const FORMS = [
  { local: false, merge: "pr merge t1" },
  { local: true, merge: "merge t1" },
] as const;

const stepOf = (local: boolean, ...decisions: Decision[]) =>
  waitMergeStepOf({
    id: "t1",
    pr: local ? undefined : 7,
    local,
    policy: { name: "boundaries review → done", decisions },
  });

/** エージェントがそのまま呼ぶコマンド（文でない行） */
const runnable = (commands: string[]) => commands.filter((c) => c.startsWith("dg "));

describe("マージ待ちの手（waitMergeStepOf。t1488）", () => {
  for (const { local, merge } of FORMS) {
    const form = local ? "local" : "PR";
    const synced = local ? [`After the merge: ${AGENT} sync`] : [];
    const gate = `${AGENT} gate t1 --for merge`;

    it(`${form}：human_only は、人に打ってもらうコマンドを示し、承認があってもエージェントに打たせない`, () => {
      const { commands, ask } = stepOf(local, "human_only");
      expect(commands).toEqual([
        gate,
        `Ask a person to run dg ${merge} (only a person can merge on this board; an agent's merge is rejected: boundaries review → done: human_only)`,
        ...synced,
      ]);
      expect(commands.join("\n")).not.toContain("--approved-by");
      expect(ask).toContain(
        `it can be merged by running dg ${merge}, and go on with other tickets`,
      );
      expect(ask).toContain("an agent's merge is rejected even after an approval");
      // --approved-by が出るのは、ゲートを満たさないマージを人が自分で打つ形だけ
      expect(ask.match(/--approved-by/g)).toHaveLength(1);
      expect(ask).toContain(
        `the person runs dg ${merge} --approved-by human, and you never run it`,
      );
      expect(ask).not.toContain("--auto");
    });

    it.each(["always_ask", "ask_unless_auto"] as const)(
      `${form}：%s は、承認の後にだけ打つ形を返し、--auto の案内だけが値で変わる`,
      (decision) => {
        const { commands, ask } = stepOf(local, decision);
        expect(commands).toEqual([
          gate,
          `Only after a person approves the merge: ${AGENT} ${merge} --approved-by human`,
          ...synced,
        ]);
        expect(ask).toContain(`Only when the person approves, run dg ${merge} --approved-by human`);
        expect(ask).toContain("When declined or not answered, do not merge");
        expect(ask).toContain(`(boundaries review → done: ${decision})`);
        const offersAuto = decision === "ask_unless_auto";
        expect(ask.includes(`is merged without asking, with dg ${merge} --auto`)).toBe(offersAuto);
        expect(ask.includes("--auto does not skip this approval")).toBe(!offersAuto);
      },
    );

    it.each(["anyone", "agent_only"] as const)(
      `${form}：%s は、承認の引数のないマージをすぐ打つ形を返し、ゲートを満たすときは人に聞かせない`,
      (decision) => {
        const { commands, ask } = stepOf(local, decision);
        expect(commands).toEqual([gate, `${AGENT} ${merge}`, ...synced]);
        expect(ask).toMatch(/^Do not ask a person about the merge of /);
        expect(ask).toContain(
          `so run dg ${merge} at once, with neither --approved-by nor --auto. If it does not meet the gate`,
        );
      },
    );

    it.each(DECISIONS)(
      `${form}：%s でも、ゲートを満たさないマージは人の承認を求め、越えられない条件をその形で示す`,
      (decision) => {
        const { commands, ask } = stepOf(local, decision);
        const unmet = ask.slice(ask.indexOf("If it does not meet the gate"));
        expect(unmet).toMatch(/merge it anyway/);
        expect(unmet).toContain(
          "a person's approval overrides verify, review, fix_rounds, acceptance (fixed in Core)",
        );
        expect(ask).toContain(`dg ${merge} --approved-by human`);
        expect(unmet).toContain(
          local
            ? "pr (the ticket has a work branch), mergeable, and base are never overridden"
            : "pr, mergeable, head, and base are never overridden",
        );
        expect(unmet).toContain(
          `never ask a person to ${local ? "merge it with git outside dg" : "run gh pr merge"}`,
        );
        // 「何も残っていない」の定義は guide の 1 か所を指す
        expect(ask).toContain(
          'only when nothing is left to start or wait for (defined in the "Merging after approval" section of dg guide work)',
        );
        // エージェントがそのまま呼べる行に、承認の引数は入らない
        expect(runnable(commands).join("\n")).not.toMatch(/--approved-by|--auto/);
        if (local) expect(ask).not.toMatch(/pr merge|PR #/);
        else expect(ask).toContain("PR #7");
      },
    );
  }

  it("値がいくつか並ぶときは、厳しいほうに合わせる", () => {
    expect(stepOf(false, "anyone", "human_only")).toMatchObject({
      commands: [expect.anything(), expect.stringContaining("Ask a person to run dg pr merge t1")],
    });
    expect(stepOf(false, "ask_unless_auto", "always_ask").ask).toContain(
      "--auto does not skip this approval",
    );
  });
});
