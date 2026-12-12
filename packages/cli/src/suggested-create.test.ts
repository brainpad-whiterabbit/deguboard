// dg next が勧める手（統合チケット・取り込みのチケット・backport チケットの起票と、その後の next・pr merge）を、
// 実際のコマンドの定義に bindInputs した commander で解析する。core のテストは文字列の一致だけを見るので、
// 無いオプション（--title など）や引用の誤りは、ここで初めて見つかる
import {
  backMergeStep,
  backportSuggestionStep,
  findCommand,
  promoteSuggestionStep,
} from "@deguboard/core";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { bindInputs, collectInput } from "./options.js";

/**
 * sh と同じく、単一引用符・二重引用符・\ を解いて語に分ける。手の後ろに続く英文で止める：引用の外の ( で始まる語、
 * 引用の外で . か , で終わる語（その記号を外して入れる）、引用の外で : で終わる語（入れない。"next t5 again:" の again:）
 */
function words(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " ") i++;
    if (i >= line.length || line[i] === "(") break;
    let word = "";
    let quotedEnd = false;
    while (i < line.length && line[i] !== " ") {
      const c = line[i]!;
      quotedEnd = c === "'" || c === '"';
      if (c === "'") {
        const end = line.indexOf("'", i + 1);
        word += line.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        const end = line.indexOf('"', i + 1);
        word += line.slice(i + 1, end);
        i = end + 1;
      } else if (c === "\\") {
        word += line[i + 1];
        i += 2;
      } else {
        word += c;
        i++;
      }
    }
    if (!quotedEnd && word.endsWith(":")) break;
    if (!quotedEnd && /[.,]$/.test(word)) {
      out.push(word.slice(0, -1));
      break;
    }
    out.push(word);
  }
  return out;
}

const GLOBAL = ["--json", "--actor", "agent"];

/** 手の文から dg のコマンドを取り出し、グローバルのフラグを外して、コマンドの名前と入力に解析する */
function parseSuggested(
  text: string,
  placeholder = "t9",
): { name: string; input: Record<string, unknown> } {
  const at = text.indexOf("dg --json --actor agent ");
  expect(at, text).toBeGreaterThanOrEqual(0);
  const argv = words(text.slice(at).replaceAll("<new-id>", placeholder));
  expect(argv.slice(0, 4)).toEqual(["dg", ...GLOBAL]);
  const rest = argv.slice(4);
  // 2 語の名前（ticket create・pr merge）を先に、なければ 1 語（next）を引く
  const two = `${rest[0]}.${rest[1]}`;
  const name = findCommand(two) ? two : rest[0]!;
  const def = findCommand(name);
  expect(def, name).toBeDefined();
  const cmd = new Command("x")
    .exitOverride()
    .configureOutput({ writeErr: () => {}, outputError: () => {} });
  const bound = bindInputs(cmd, def!);
  let input: Record<string, unknown> = {};
  cmd.action((...args: unknown[]) => {
    input = collectInput(
      bound,
      args.slice(0, -2),
      args[args.length - 2] as Record<string, unknown>,
    );
  });
  // 無いオプションは commander が unknown option で投げる
  cmd.parse(rest.slice(name.split(".").length), { from: "user" });
  return { name, input };
}

describe("dg next が勧める手は、実際のコマンドの定義で解析できる", () => {
  // ブランチ名は $ や ` を含みうる：引用が崩れず、そのままの値で入るかも見る
  const odd = "feat/$x`y";

  it("統合チケットの起票：題名は位置引数で、promote_from・promote_to・epic・人の承認が入る", () => {
    const step = promoteSuggestionStep([
      { from: odd, to: "main", reason: "epic_done", epic: "e1", commits: 2 },
      { from: "develop", to: "main", reason: "promotion", commits: 1 },
    ]);
    const [epic, promotion] = step!.commands.map((c) => parseSuggested(c));
    expect(epic).toEqual({
      name: "ticket.create",
      input: expect.objectContaining({
        title: `Merge ${odd} into main`,
        promote_from: odd,
        promote_to: "main",
        epic: "e1",
        created_by: "human",
        approved_by: "human",
      }),
    });
    expect(promotion!.input).toMatchObject({
      title: "Merge develop into main",
      promote_from: "develop",
      promote_to: "main",
    });
    expect(promotion!.input).not.toHaveProperty("epic");
  });

  it("取り込みのチケットの起票：base が from になり、人の承認が入る。続く next と pr merge の手も解析できる", () => {
    for (const conflict of [true, false]) {
      const step = backMergeStep({
        id: "t5",
        promote: { from: odd, to: "main" },
        ref: "origin/main",
        conflict,
      });
      const [create, next, merge, again] = step.commands.map((c) => parseSuggested(c));
      expect(create).toEqual({
        name: "ticket.create",
        input: expect.objectContaining({
          title: `Merge main into ${odd}`,
          base: odd,
          created_by: "human",
          approved_by: "human",
        }),
      });
      expect(next).toEqual({
        name: "next",
        input: expect.objectContaining({ ticket: "t9", reserve: true }),
      });
      expect(merge).toEqual({
        name: "pr.merge",
        input: expect.objectContaining({ ticket: "t9", method: "merge", approved_by: "human" }),
      });
      expect(again).toEqual({ name: "next", input: expect.objectContaining({ ticket: "t5" }) });
    }
  });

  it("backport チケットの起票：backport_of と base が入り、人の承認が入る", () => {
    const step = backportSuggestionStep([
      { of: "t1", to: "release/1.x" },
      { of: "t1", to: odd },
    ]);
    const parsed = step!.commands.map((c) => parseSuggested(c));
    expect(parsed).toEqual([
      {
        name: "ticket.create",
        input: expect.objectContaining({
          title: "Backport t1 to release/1.x",
          backport_of: "t1",
          base: "release/1.x",
          created_by: "human",
          approved_by: "human",
        }),
      },
      {
        name: "ticket.create",
        input: expect.objectContaining({ title: `Backport t1 to ${odd}`, base: odd }),
      },
    ]);
  });

  it("無いオプションは解析で落ちる（この検査が --title のような誤りを見つける）", () => {
    expect(() =>
      parseSuggested('dg --json --actor agent ticket create --title "x" --base main'),
    ).toThrow(/unknown option '--title'/);
  });
});
