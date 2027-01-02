// 検査のタスク（mise.toml と package.json の scripts）が、名前のとおりのものを回すことを確かめる（t1621）。
// コロンのない lint・screen はその種類の全部を、verify:* は決めた検査を回す。タスクを書き換えて黙って検査が外れるのを防ぐ。
// 検査そのものは動かさず、pnpm run の呼び出しをたどって、最後に動くコマンドの並びを比べる

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const mise = readFileSync(join(ROOT, "mise.toml"), "utf8");
const scripts = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }
).scripts;

/** mise.toml のタスク 1 つの定義（次の空行まで）。なければ落ちる */
function taskOf(name: string): string {
  const header = [`[tasks."${name}"]`, `[tasks.${name}]`];
  const block = mise.split(/\n\n/).find((part) => {
    const lines = part.split("\n");
    return header.some((line) => lines.includes(line));
  });
  if (block === undefined) throw new Error(`mise.toml に ${name} がない`);
  return block;
}

/** pnpm run の呼び出しを package.json の scripts でたどり、最後に動くコマンドを順に返す */
function expand(command: string): string[] {
  return command.split(" && ").flatMap((part) => {
    const script = /^pnpm run (\S+)$/.exec(part)?.[1];
    if (script === undefined) return [part];
    const body = scripts[script];
    if (body === undefined) throw new Error(`package.json に ${script} がない`);
    return expand(body);
  });
}

/** タスクの run（1 つの文字列か配列）が最後に動かすコマンド */
function commandsOf(name: string): string[] {
  const run = /^run = (\[[^\]]*\]|".*")/m.exec(taskOf(name))?.[1] ?? "";
  return [...run.matchAll(/"([^"]*)"/g)].flatMap((match) => expand(match[1] ?? ""));
}

const LINT_DOCS = [
  "node scripts/check-docs.mjs",
  "node --disable-warning=ExperimentalWarning scripts/check-doc-commands.mjs",
];
const LINT = [
  "oxlint",
  ...LINT_DOCS,
  "node scripts/check-exports.mjs",
  "node scripts/check-viewpoints.mjs",
];
const FORMAT = "oxfmt --check";
const TYPECHECK = expand("pnpm run typecheck");
const SCREEN = [
  "vitest run --config vitest.layout.config.ts",
  "vitest run --config vitest.vscode.config.ts",
];

describe("検査のタスクが回すもの", () => {
  it.each([
    ["lint:code", ["oxlint"]],
    ["lint:docs", LINT_DOCS],
    ["lint:exports", ["node scripts/check-exports.mjs"]],
    ["lint:viewpoints", ["node scripts/check-viewpoints.mjs"]],
    ["lint", LINT],
    // test はパスを渡したときだけ回す（test-paths.test.ts）。全部を回すのは test:all で、verify:full と同じ lock を取る
    ["test", ["node scripts/test-paths.mjs"]],
    ["test:all", ["sh scripts/test-locked.sh vitest run"]],
    ["test:e2e", ["vitest run test/e2e/"]],
    ["screen", SCREEN],
    // 画面のテストは dist を開くので build のあとに置く。scan は入れない（コードが同じでも結果が変わるので、公開の直前に別に回す）
    [
      "verify:full",
      [
        FORMAT,
        ...LINT,
        ...TYPECHECK,
        "sh scripts/test-locked.sh vitest run",
        ...expand("pnpm run build"),
        ...SCREEN,
      ],
    ],
    ["scan", ["pnpm audit --prod"]],
    // テストの段は全体のテストと同じ lock に入れ、画面のテストと依存の脆弱性の検査は入れない
    [
      "verify:fast",
      [FORMAT, ...LINT, ...TYPECHECK, "sh scripts/test-locked.sh node scripts/test-fast.mjs"],
    ],
    // 書式が崩れていれば最初に落ちるように、書式を先頭に置く
    [
      "verify:related",
      [
        FORMAT,
        ...LINT,
        ...TYPECHECK,
        "node scripts/test-related.mjs",
        "node scripts/test-screens.mjs",
      ],
    ],
  ])("%s", (task, commands) => {
    expect(commandsOf(task)).toEqual(commands);
  });

  it.each(["lint", "screen"])("%s は、同じ種類のコロン付きのタスクを残さず回す", (kind) => {
    // screen:related は変更に関わる分を選ぶだけで、回すものは screen:browser と screen:vscode
    const parts = Object.keys(scripts).filter(
      (name) => name.startsWith(`${kind}:`) && name !== "screen:related",
    );
    expect(commandsOf(kind).toSorted()).toEqual(parts.flatMap(commandsOf).toSorted());
  });
});
