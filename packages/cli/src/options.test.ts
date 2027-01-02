import { commands, findCommand, type AnyCommand } from "@deguboard/core";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { bindInputs, collectInput, describeShape, shapesOf, toFlag } from "./options.js";
import { z } from "zod";

function parse(command: string | AnyCommand, argv: string[]): Record<string, unknown> {
  const def = typeof command === "string" ? findCommand(command)! : command;
  // 想定内の引数エラーを stderr に出さない
  const cmd = new Command("x")
    .exitOverride()
    .configureOutput({ writeErr: () => {}, outputError: () => {} });
  const bound = bindInputs(cmd, def);
  let input: Record<string, unknown> = {};
  cmd.action((...args: unknown[]) => {
    input = collectInput(
      bound,
      args.slice(0, -2),
      args[args.length - 2] as Record<string, unknown>,
    );
  });
  cmd.parse(argv, { from: "user" });
  return input;
}

describe("Zod → オプション", () => {
  it("snake_case のキーは --kebab-case になり、boolean はフラグになる", () => {
    expect(toFlag("include_abandoned")).toBe("include-abandoned");
    const shapes = shapesOf(findCommand("ticket.list")!);
    expect(shapes.find((s) => s.key === "include_abandoned")).toMatchObject({
      kind: "boolean",
      flag: "include-abandoned",
      optional: true,
    });
    expect(parse("ticket.list", ["--include-abandoned", "--ready"])).toEqual({
      include_abandoned: true,
      ready: true,
    });
  });

  it("配列は繰り返しとカンマ区切りの両方で受け、nullable は none で null になる", () => {
    expect(
      parse("ticket.create", ["題", "--label", "a,b", "--label", "c", "--depends-on", "1"]),
    ).toEqual({
      title: "題",
      labels: ["a", "b", "c"],
      depends_on: ["1"],
    });
    expect(
      parse("ticket.update", ["t1", "--epic", "none", "--pr", "none", "--iteration", "s2"]),
    ).toEqual({
      ticket: "t1",
      epic: null,
      pr: null,
      iteration: "s2",
    });
    expect(parse("ticket.update", ["t1", "--pr", "42"])).toEqual({ ticket: "t1", pr: 42 });
  });

  it("ticket check は番号を可変長の位置引数で数値として受け、all と undo はフラグになる", () => {
    expect(parse("ticket.check", ["t1", "1", "3", "--undo"])).toEqual({
      ticket: "t1",
      items: [1, 3],
      undo: true,
    });
    expect(parse("ticket.check", ["t1", "1,2"])).toEqual({ ticket: "t1", items: [1, 2] });
    // 番号を省くと [] が入る（all との組み合わせは core が検査する）
    expect(parse("ticket.check", ["t1", "--all"])).toEqual({ ticket: "t1", items: [], all: true });
    expect(() => parse("ticket.check", ["t1", "x"])).toThrow();
  });

  it("自由文の配列（meta freeText）は繰り返しだけで受け、カンマで割らない", () => {
    const shapes = shapesOf(findCommand("ticket.create")!);
    expect(shapes.find((s) => s.key === "acceptance")).toMatchObject({
      kind: "array",
      freeText: true,
    });
    expect(shapes.find((s) => s.key === "labels")?.freeText).toBeUndefined();
    expect(
      parse("ticket.create", ["題", "--acceptance", "a, b", "--acceptance", "c", "--label", "x,y"]),
    ).toEqual({ title: "題", acceptance: ["a, b", "c"], labels: ["x", "y"] });
  });

  it("record は単数形の key=value の繰り返しで受け、true/false と数値を変換する", () => {
    expect(
      parse("plan.create", ["t1", "--scope", "t1=3", "--scope", "t2=ACME", "--scope", "t3=true"]),
    ).toEqual({
      tickets: ["t1"],
      scope: { t1: 3, t2: "ACME", t3: true },
    });
  });

  it("ticket create と ticket update は --field と --workflow を受けない", () => {
    expect(() => parse("ticket.create", ["題", "--field", "estimate=3"])).toThrow();
    expect(() => parse("ticket.create", ["題", "--workflow", "strict"])).toThrow();
    expect(() => parse("ticket.update", ["t1", "--field", "estimate=3"])).toThrow();
    expect(() => parse("ticket.update", ["t1", "--workflow", "none"])).toThrow();
  });

  it("positionals の最後が配列なら可変長になり、enum の位置引数は choices になる", () => {
    expect(parse("epic.add", ["e1", "1", "2", "t3"])).toEqual({
      epic: "e1",
      tickets: ["1", "2", "t3"],
    });
    expect(parse("ticket.move", ["1", "review"])).toEqual({ ticket: "1", status: "review" });
    expect(() => parse("ticket.move", ["1", "nope"])).toThrow();
    expect(parse("config.set", ["commit.mode", "each"])).toEqual({
      key: "commit.mode",
      value: "each",
    });
  });

  it("status のような s で終わる単数の配列はそのままの名前になる", () => {
    expect(parse("ticket.list", ["--status", "todo,review"])).toEqual({
      status: ["todo", "review"],
    });
    expect(() => parse("ticket.list", ["--status", "nope"])).toThrow("Specify one of: todo, ");
  });

  it("ches・shes・xes で終わる配列は es を落とした単数形になる（branches → --branch）", () => {
    // 今のコマンドにこの形の入力はないので、入力だけを差し替えたコマンドで確かめる
    const def = {
      ...findCommand("config.show")!,
      input: z.object({
        branches: z.array(z.string()).optional().describe("x"),
        envs: z.array(z.string()).optional().describe("x"),
      }),
    } as unknown as AnyCommand;
    expect(parse(def, ["--branch", "a,b", "--branch", "c"])).toEqual({ branches: ["a", "b", "c"] });
    expect(() => parse(def, ["--branche", "a"])).toThrow();
    // envs のように s を 1 つ落とす形はそのまま
    expect(parse(def, ["--env", "staging,production"])).toEqual({
      envs: ["staging", "production"],
    });
  });

  it("すべてのコマンドの入力を落とさずにオプションか位置引数にできる", () => {
    for (const def of commands) {
      const shapes = shapesOf(def);
      const cmd = new Command("x");
      const bound = bindInputs(cmd, def, shapes);
      const covered = new Set([...bound.positionals, ...bound.options].map((s) => s.key));
      for (const s of shapes) expect(covered.has(s.key), `${def.name}.${s.key}`).toBe(true);
      for (const key of def.positionals ?? []) {
        // import の file は入力にないので CLI が別に足す
        if (key === "file") continue;
        expect(
          shapes.some((s) => s.key === key),
          `${def.name} の positionals ${key}`,
        ).toBe(true);
      }
    }
  });

  it("describeShape は optional / nullable / default を剥がして中身の型を返す", () => {
    expect(describeShape("n", z.number().int().optional())).toMatchObject({
      kind: "number",
      optional: true,
    });
    expect(describeShape("e", z.enum(["a", "b"]).nullable().optional())).toMatchObject({
      kind: "enum",
      choices: ["a", "b"],
      nullable: true,
    });
    expect(describeShape("d", z.array(z.object({ a: z.string() })))).toMatchObject({
      kind: "objects",
    });
  });
});

describe("オプションの説明", () => {
  it("すべてのコマンドの位置引数とオプションに、空でなく頭の欠けていない説明がある", () => {
    const missing: string[] = [];
    for (const def of commands) {
      const cmd = new Command("x");
      bindInputs(cmd, def);
      for (const arg of cmd.registeredArguments) {
        if (!arg.description.trim() || arg.description.startsWith("。")) {
          missing.push(`${def.name} <${arg.name()}>`);
        }
      }
      for (const opt of cmd.options) {
        if (!opt.description.trim() || opt.description.startsWith("。")) {
          missing.push(`${def.name} ${opt.long}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("すべてのコマンドの要約と入力の説明に、句読点の後の空白の抜けがない（t1519）", () => {
    // 文を + でつなぐときに末尾の空白を落としやすい。句点の後の大文字か --、読点などの後の 2 語以上を抜けとみなす
    const abutted = /[a-z)`"]\.(?=[A-Z][a-z]+ |--[a-z])|[a-z)`"][,;:](?=[A-Za-z]{2,} [a-z])/g;
    const found = commands.flatMap((def) =>
      [def.summary, ...shapesOf(def).map((s) => s.description)].flatMap((text) =>
        [...text.matchAll(abutted)].map(
          (m) => `${def.name}: ${text.slice(Math.max(0, m.index - 30), m.index + 30)}`,
        ),
      ),
    );
    expect(found).toEqual([]);
    // 見つけ方が壊れて 0 件で通らないように、直した形を見つけることも確かめる
    for (const text of [
      "in data.conflicts.--resolve remote",
      "done),the step to",
      "branch.Otherwise it",
    ])
      expect(text.match(abutted), text).toHaveLength(1);
  });

  it("dg ready・dg merge の --override と --approved-by は、残す先を、PR を使う形は PR のコメント、使わない形だけコミットメッセージと案内する（t1519・t1670）", () => {
    for (const name of ["ready", "merge"]) {
      const shapes = shapesOf(findCommand(name)!);
      const text = (key: string) => shapes.find((s) => s.key === key)!.description;
      expect(text("override"), name).toContain(
        "recorded as a comment on the PR, or, when config's review.mode is local, in the commit message",
      );
    }
    expect(
      shapesOf(findCommand("ready")!).find((s) => s.key === "approved_by")!.description,
    ).toContain(
      "recorded as a comment on the PR, or, when config's review.mode is local, in the commit message",
    );
  });
});
