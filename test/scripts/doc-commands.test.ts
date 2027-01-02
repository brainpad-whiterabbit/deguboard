// scripts/lib/doc-commands.mjs（mise run lint:docs が、文書の dg の例をどう取り出し、ない名前をどう見つけるか）を確かめる（t1618）。
// 照らす木はここで作る。実際のコマンドの木と文書を読む経路は check-doc-commands.test.ts が見る

import { describe, expect, it } from "vitest";
import {
  checkDocCommands,
  RETIRED_MARK,
  type CommandSpec,
} from "../../scripts/lib/doc-commands.mjs";

const GLOBAL = { "--json": false, "--actor": true, "-C": true, "--help": false };

function spec(
  options: Record<string, boolean>,
  subcommands: Record<string, CommandSpec> = {},
  takesArguments = false,
): CommandSpec {
  return {
    options: new Map(Object.entries({ ...GLOBAL, ...options })),
    subcommands: new Map(Object.entries(subcommands)),
    takesArguments,
  };
}

const root = spec(
  {},
  {
    sync: spec({ "--resolve": true }),
    gate: spec({}, {}, true),
    ticket: spec(
      {},
      {
        show: spec({ "--full": false }, {}, true),
        move: spec({ "--approved-by": true }, {}, true),
        create: spec({ "--summary": true, "--no-run": false }, {}, true),
      },
    ),
    // コマンドが群も兼ねる形（config branching と config branching set）
    branching: spec({}, { set: spec({ "--dry-run": false }, {}, true) }, true),
  },
);

const check = (text: string) => checkDocCommands(text, root);
const messages = (text: string) => check(text).findings.map((f) => `${f.line}: ${f.message}`);

describe("文中のコードの dg の例", () => {
  it.each([
    "`dg ticket show t12 --full`",
    "`dg --json --actor agent ticket move t12 done --approved-by human`",
    "`mise run dg -- ticket move t12 done --approved-by human`",
    "`DEGUBOARD_ACTOR=agent dg sync`",
    "`dg gate push t12`", // 位置引数は値なので見ない
    "`dg branching set <mode> --dry-run`",
    "`dg branching simple`",
    "`dg help ticket show`",
    "`dg ticket create \"sync --nope の説明\" --summary='a --nope' --no-run`",
    "`dg ticket show|move <id>`",
    "`dg ticket show/move --approved-by human`",
    "`dg sync [--resolve <remote|local>]`",
    "`dg <command> --help`と`dg … --nope`と`dg {{sh:x}}`",
    "`dg sync && git push --force`と`dg sync | jq --raw`",
    "`dg sync (retries, reviews)`",
    "`dg` と `dg.js nope` と `~/.local/bin/dg nope` と `dg-old nope`",
    "地の文の dg nope は例ではない",
  ])("実在する名前だけなら指摘しない: %s", (text) => {
    expect(messages(text)).toEqual([]);
  });

  it.each([
    ["`dg nope t12`", ["1: dg に nope がない"]],
    ["`dg ticket nope t12`", ["1: dg ticket に nope がない"]],
    ["`dg ticket show t12 --nope`", ["1: dg ticket show に --nope がない"]],
    ["`dg ticket show <id> [--nope <x>]`", ["1: dg ticket show に --nope がない"]],
    ["`dg ticket move t12 --nope=x --approved-by human`", ["1: dg ticket move に --nope がない"]],
    ["`dg --nope sync`", ["1: dg に --nope がない"]],
    ["`mise run dg -- nope`", ["1: dg に nope がない"]],
    ["`mise run dg -- --json sync --nope`", ["1: dg sync に --nope がない"]],
    ["`dg ticket show|nope t12`", ["1: dg ticket に nope がない"]],
    ["`dg help ticket nope`", ["1: dg ticket に nope がない"]],
    ["`dg sync && dg nope`", ["1: dg に nope がない"]],
    ["``dg nope``", ["1: dg に nope がない"]],
    // ほかのコマンドのオプションは、そのコマンドにはない
    ["`dg sync --approved-by human`", ["1: dg sync に --approved-by がない"]],
    ["一覧\n\n| `dg sync` |\n| `dg nope` |", ["4: dg に nope がない"]],
  ])("ない名前を行とともに出す: %s", (text, expected) => {
    expect(messages(text)).toEqual(expected);
  });
});

describe("コードブロックの dg の例", () => {
  it("ない名前を、続きの行（\\）でもその行で出す", () => {
    const text = [
      "```sh",
      "dg sync # dg nope はコメント",
      "# dg nope",
      "dg ticket show t12 \\",
      "  --nope",
      "$ mise run dg -- nope",
      "```",
    ].join("\n");
    expect(messages(text)).toEqual(["5: dg ticket show に --nope がない", "6: dg に nope がない"]);
    expect(check(text).examples).toBe(3);
  });

  it("一覧の中の字下げしたブロックも見る", () => {
    expect(messages("- 手順\n\n  ```sh\n  dg nope\n  ```\n")).toEqual(["4: dg に nope がない"]);
  });

  it.each([
    ["> の付いた印で閉じる", "> ```sh\n> dg nope\n> ```\n\n`dg gone`", [2, 5]],
    ["> の後ろに空白がない", ">```sh\n>dg nope\n>```\n`dg gone`", [2, 4]],
    ["閉じる印がなく、引用が終わる", "> ```sh\n> dg nope\n`dg gone`", [2, 3]],
    ["一覧の中の引用", "- > ```sh\n  > dg nope\n  > ```\n- `dg gone`", [2, 4]],
  ])("引用の中のブロックも、その後ろの例も見る: %s", (_, text, [inside, after]) => {
    expect(messages(text)).toEqual([`${inside}: dg に nope がない`, `${after}: dg に gone がない`]);
  });

  it("引用の中のブロックの続きの行（\\）は、> を除いて読む", () => {
    expect(messages("> ```sh\n> dg ticket show t12 \\\n>   --nope\n> ```")).toEqual([
      "3: dg ticket show に --nope がない",
    ]);
  });

  it("引用の外のブロックは、> の付いた印では閉じない", () => {
    expect(messages("```sh\n> ```\ndg nope\n```")).toEqual(["3: dg に nope がない"]);
  });

  it("閉じ忘れたブロックは、文書の終わりまで見る", () => {
    expect(messages("```sh\ndg nope\n\ndg gone\n")).toEqual([
      "2: dg に nope がない",
      "4: dg に gone がない",
    ]);
  });

  it("markdown のブロックは、その中の文中のコードだけを見る", () => {
    const text = "```markdown\nWhen dg refuses it, run `dg nope`.\n```";
    expect(messages(text)).toEqual(["2: dg に nope がない"]);
  });
});

describe("なくなったコマンドを説明する印", () => {
  it("行の中に書けば、その行だけを外す", () => {
    expect(messages(`- \`dg nope\` をやめた ${RETIRED_MARK}\n- \`dg gone\``)).toEqual([
      "2: dg に gone がない",
    ]);
  });

  it("すぐ上の行に書けば、表を空行まで外し、その後ろは見る", () => {
    const table = "| 前 | 今 |\n| --- | --- |\n| `dg nope` | `dg sync` |";
    expect(messages(`${RETIRED_MARK}\n\n${table}\n\n\`dg gone\``)).toEqual([
      "7: dg に gone がない",
    ]);
  });

  it.each(["sh", "markdown"])(
    "すぐ上の行に書けば、%s のブロックの全部を外し、その後ろは見る",
    (lang) => {
      const block = `\`\`\`${lang}\ndg nope\n\n\`dg nope\`\n\`\`\``;
      expect(messages(`${RETIRED_MARK}\n${block}\n\`dg gone\``)).toEqual(["7: dg に gone がない"]);
    },
  );
});
