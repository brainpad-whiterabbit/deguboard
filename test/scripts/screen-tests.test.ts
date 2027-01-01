// scripts/lib/screen-tests.mjs（mise run screen:related が screen:browser と screen:vscode のどれを回すか）を確かめる（t1292）。
// 選び方の理由はそのファイルの冒頭のコメント

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commands } from "../../packages/core/src/index.js";
import { planScreenRun, SCREEN_PATHS } from "../../scripts/lib/screen-tests.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const both = ["screen:browser", "screen:vscode"];

/** file（リポジトリの根からのパス）にある相対の import の specifier を、リポジトリの根からの .ts のパスにする。相対でなければ undefined */
function resolveImport(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  return path.posix.join(path.posix.dirname(file), specifier).replace(/\.js$/, ".ts");
}

/** 対象のパスの表のどれかの行に当たるか */
function isListed(file: string): boolean {
  return SCREEN_PATHS.some((entry) => entry.pattern.test(file));
}

/**
 * files が実行時に直に使うファイル（相対の import と re-export の先）。
 * 型だけの import（import type・export type）は実行時に消え、画面の中身を変えないので除く
 */
function runtimeImports(files: readonly string[]): string[] {
  const imported = new Set<string>();
  for (const from of files) {
    const source = readFileSync(path.join(repoRoot, from), "utf8");
    for (const match of source.matchAll(
      /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+["']([^"']+)["']/gm,
    )) {
      const file = resolveImport(from, match[1] ?? "");
      if (file !== undefined) imported.add(file);
    }
  }
  return [...imported];
}

/** 設定画面のブランチ戦略のグラフを組む model */
const graphModels = [
  "packages/core/src/model/branching.ts",
  "packages/core/src/model/branching-graph.ts",
];

/** 設定画面の Workflow のタブの図の並びと印の元を決めるファイル */
const workflowDiagram = "packages/core/src/workflow/diagram.ts";

/** 準備が呼ぶ・検査が画面から動かす core のコマンドの定義と、その判定と、グラフと Workflow の図の中身を決めるファイル（表に載せたもの） */
const coreFiles = [
  "packages/core/src/workflow/resolve.ts",
  workflowDiagram,
  "packages/core/src/workflow/conditions.ts",
  "packages/core/src/model/workflow.ts",
  "packages/core/src/commands/ticket.ts",
  "packages/core/src/commands/ticket-claim.ts",
  "packages/core/src/commands/iteration.ts",
  "packages/core/src/commands/epic.ts",
  "packages/core/src/commands/plan.ts",
  "packages/core/src/commands/run.ts",
  "packages/core/src/commands/setup.ts",
  "packages/core/src/commands/sync.ts",
  "packages/core/src/commands/lint.ts",
  "packages/core/src/commands/lint-judge.ts",
  "packages/core/src/commands/config.ts",
  "packages/core/src/commands/shared-data-target.ts",
  "packages/core/src/commands/label.ts",
  "packages/core/src/commands/retro.ts",
  "packages/core/src/commands/workflow.ts",
  "packages/core/src/commands/client.ts",
  "packages/core/src/commands/claim-judge.ts",
  "packages/core/src/commands/claim-setup.ts",
  "packages/core/src/commands/work-iteration-judge.ts",
  "packages/core/src/commands/run-close-judge.ts",
  "packages/core/src/commands/ticket-base.ts",
  "packages/core/src/commands/base-create-judge.ts",
  "packages/core/src/commands/run-open-judge.ts",
  "packages/core/src/commands/branching.ts",
  "packages/core/src/commands/branching-set-judge.ts",
  "packages/core/src/commands/close-base.ts",
  "packages/core/src/commands/close-base-judge.ts",
  "packages/core/src/commands/ask.ts",
  "packages/core/src/commands/history.ts",
  ...graphModels,
  "packages/core/src/model/ticket-base.ts",
  "packages/core/src/model/promote.ts",
  "packages/core/src/model/merge-method.ts",
  "packages/core/src/run/record.ts",
  "packages/core/src/git/write.ts",
  "packages/core/test/helpers/git-fixture.ts",
];

/**
 * test/vscode が導入のチェックリストとアンインストールの節から動かす、defineCommand を通らないコマンド（CLI だけの操作）の本体の関数と、
 * その定義のファイル（表に載せたもの）。画面のソースにコマンドの名前が出ないので、手で並べる
 */
const setupFunctions = [
  { name: "checkSetup", file: "packages/core/src/commands/setup-check.ts" },
  { name: "uninstall", file: "packages/core/src/commands/uninstall.ts" },
  { name: "installSkill", file: "packages/core/src/commands/skill-files.ts" },
  { name: "installHooks", file: "packages/core/src/commands/hook-settings.ts" },
];

/** dirs（リポジトリの根からのパス）の下にある、単体のテストとその補助を除く .ts・.tsx の中身 */
function sourcesIn(...dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(path.join(repoRoot, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$|test-helpers\.ts$/.test(name))
      .map((name) => readFileSync(path.join(repoRoot, dir, name), "utf8")),
  );
}

/** core のコマンドの定義（defineCommand）。id は定義の定数の名前（ほかのファイルが使わない定義は export しない）、name はコマンドの名前 */
const definitions = readdirSync(path.join(repoRoot, "packages/core/src/commands"))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .flatMap((name) => {
    const file = `packages/core/src/commands/${name}`;
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    return [
      ...source.matchAll(/^(?:export )?const (\w+) = defineCommand\(\{\s*name: "([^"]+)"/gm),
    ].map((match) => ({ id: match[1] ?? "", name: match[2] ?? "", file }));
  });

/** sources が文字列の名前で呼ぶコマンド（画面と拡張の client.run・store.run・useCommandData と、test/layout の準備の call） */
function calledCommands(sources: readonly string[]): string[] {
  const names = sources.flatMap((source) =>
    [...source.matchAll(/\b(?:run|useCommandData|call)(?:<[^()]*?>)?\(\s*"([a-z][a-z.-]*)"/g)].map(
      (match) => match[1] ?? "",
    ),
  );
  return [...new Set(names)];
}

/** sources が runCommand に定義を渡して呼ぶコマンド（test/layout と test/vscode の準備） */
function preparedCommands(sources: readonly string[]): string[] {
  const names = sources.flatMap((source) =>
    [...source.matchAll(/\brunCommand\(\s*(\w+)/g)].flatMap((match) =>
      definitions.filter((d) => d.id === match[1]).map((d) => d.name),
    ),
  );
  return [...new Set(names)];
}

/** names のコマンドのうち、定義のファイルだけを変えたときに suites がすべては選ばれないもの（定義が見つからないものも含む） */
function missedCommands(names: readonly string[], suites: readonly string[]): string[] {
  return names.filter((name) => {
    const file = definitions.find((d) => d.name === name)?.file;
    const planned = file === undefined ? [] : planScreenRun([file]).suites;
    return !suites.every((suite) => planned.includes(suite));
  });
}

describe("screen:related が回すタスクの選び方（planScreenRun）", () => {
  it.each([
    { name: "Web の画面のソース", file: "packages/web/src/components/Board.tsx", suites: both },
    { name: "Web の画面のスタイル", file: "packages/web/src/styles.css", suites: both },
    { name: "Web の入口の HTML", file: "packages/web/index.html", suites: both },
    { name: "Web の Vite の設定", file: "packages/web/vite.config.ts", suites: both },
    { name: "拡張のソース", file: "packages/vscode/src/webview.ts", suites: ["screen:vscode"] },
    {
      name: "拡張の訳",
      file: "packages/vscode/l10n/bundle.l10n.ja.json",
      suites: ["screen:vscode"],
    },
    { name: "拡張のアイコン", file: "packages/vscode/media/icon.png", suites: ["screen:vscode"] },
    { name: "拡張の manifest", file: "packages/vscode/package.json", suites: ["screen:vscode"] },
    {
      name: "拡張の manifest の訳",
      file: "packages/vscode/package.nls.ja.json",
      suites: ["screen:vscode"],
    },
    {
      name: "server のコマンドの経路",
      file: "packages/server/src/app.ts",
      suites: ["screen:browser"],
    },
    {
      name: "server の静的な配信",
      file: "packages/server/src/static.ts",
      suites: ["screen:browser"],
    },
    { name: "server の入口", file: "packages/server/src/index.ts", suites: ["screen:browser"] },
    {
      name: "test/layout の検査",
      file: "test/layout/sidebar.layout.ts",
      suites: ["screen:browser"],
    },
    {
      name: "test/layout の準備",
      file: "test/layout/setup-override.ts",
      suites: ["screen:browser"],
    },
    { name: "screen:browser の設定", file: "vitest.layout.config.ts", suites: ["screen:browser"] },
    {
      name: "test/vscode の検査",
      file: "test/vscode/sidebar.vscode.ts",
      suites: ["screen:vscode"],
    },
    { name: "test/vscode の起動", file: "test/vscode/host.ts", suites: ["screen:vscode"] },
    { name: "screen:vscode の設定", file: "vitest.vscode.config.ts", suites: ["screen:vscode"] },
    ...coreFiles.map((file) => ({ name: `core の ${file}`, file, suites: both })),
    ...setupFunctions.map(({ file }) => ({
      name: `core の ${file}`,
      file,
      suites: ["screen:vscode"],
    })),
  ])("$name を変えたら、関わるタスクを回す", ({ file, suites }) => {
    expect(planScreenRun([file])).toEqual({
      suites,
      messages: suites.map((suite) => `screen:related: running ${suite} for ${file}`),
    });
  });

  it.each([
    { name: "Web の単体のテスト", file: "packages/web/src/components/Board.test.tsx" },
    { name: "Web の snapshot", file: "packages/web/src/__snapshots__/app.test.tsx.snap" },
    { name: "拡張の単体のテスト", file: "packages/vscode/src/webview.test.ts" },
    { name: "拡張の型の宣言", file: "packages/vscode/src/globals.d.ts" },
    { name: "test/vscode の単体のテスト", file: "test/vscode/host.test.ts" },
    { name: "拡張の CLI の束ね方", file: "packages/vscode/vite.cli.config.ts" },
    { name: "server の単体のテスト", file: "packages/server/src/app.test.ts" },
    { name: "表にない core のコマンド", file: "packages/core/src/commands/gate-check.ts" },
    {
      name: "表にない Workflow のファイル",
      file: "packages/core/src/workflow/reconcile.ts",
    },
    { name: "表にない core のモデル", file: "packages/core/src/model/ticket.ts" },
    { name: "core のテスト", file: "packages/core/src/commands/ticket.test.ts" },
    { name: "文書", file: "docs/development.md" },
    { name: "mise の設定", file: "mise.toml" },
  ])("$name だけを変えたら、何も回さずにそのことを知らせる", ({ file }) => {
    expect(planScreenRun([file])).toEqual({
      suites: [],
      messages: [
        "screen:related: no changed file affects the screens; skipping screen:browser and screen:vscode",
      ],
    });
  });

  it("依存の版を上げたら（package.json と pnpm-lock.yaml の変更）、screen:browser と screen:vscode の両方を回す", () => {
    expect(planScreenRun(["package.json", "packages/web/package.json", "pnpm-lock.yaml"])).toEqual({
      suites: both,
      messages: both.map((suite) => `screen:related: running ${suite} for pnpm-lock.yaml`),
    });
  });

  it("パッケージの版だけを上げたら（全パッケージの package.json の変更）、拡張の manifest で screen:vscode だけを回す", () => {
    // release:version は pnpm-lock.yaml を変えない。screen:browser はリリースの前の verify:full が回す（docs/development.md の「リリース」）
    const manifests = readdirSync(path.join(repoRoot, "packages"))
      .map((name) => `packages/${name}/package.json`)
      .filter((file) => existsSync(path.join(repoRoot, file)));
    expect(manifests).toContain("packages/web/package.json");
    expect(planScreenRun(manifests)).toEqual({
      suites: ["screen:vscode"],
      messages: ["screen:related: running screen:vscode for packages/vscode/package.json"],
    });
  });

  it("変えたファイルがなければ何も回さない", () => {
    expect(planScreenRun([]).suites).toEqual([]);
  });

  it("タスクごとに関わるファイルを並べ、screen:browser・screen:vscode の順で回す", () => {
    expect(
      planScreenRun([
        "test/vscode/sidebar.vscode.ts",
        "docs/development.md",
        "packages/web/src/app.tsx",
        "test/layout/panel.layout.ts",
      ]),
    ).toEqual({
      suites: both,
      messages: [
        "screen:related: running screen:browser for packages/web/src/app.tsx, test/layout/panel.layout.ts",
        "screen:related: running screen:vscode for test/vscode/sidebar.vscode.ts, packages/web/src/app.tsx",
      ],
    });
  });

  it("同じファイルは 1 度だけ並べ、4 つ目からは残りの数にする", () => {
    const files = ["a", "b", "c", "d", "e"].map((name) => `packages/vscode/src/${name}.ts`);
    expect(planScreenRun([...files, "packages/vscode/src/a.ts"])).toEqual({
      suites: ["screen:vscode"],
      messages: [
        `screen:related: running screen:vscode for ${files.slice(0, 3).join(", ")}, and 2 more`,
      ],
    });
  });
});

describe("対象のパスの表（SCREEN_PATHS）", () => {
  it("表に載せた core のファイルと検査のファイルはリポジトリにある", () => {
    const listed = [
      ...coreFiles,
      ...setupFunctions.map(({ file }) => file),
      "packages/web/index.html",
      "packages/web/vite.config.ts",
      "packages/vscode/package.json",
      "packages/vscode/vite.config.ts",
      "pnpm-lock.yaml",
      "vitest.layout.config.ts",
      "vitest.vscode.config.ts",
    ];
    expect(listed.filter((file) => !existsSync(path.join(repoRoot, file)))).toEqual([]);
  });

  it("test/layout と test/vscode が直に import する core のファイルは、src/index.ts のほかはすべて表にある", () => {
    // 準備が core の内部のファイルを直に呼ぶと、そのファイルの変更で準備が壊れうる。表に足し忘れないように見る
    const imported = new Set<string>();
    for (const dir of ["test/layout", "test/vscode"]) {
      for (const name of readdirSync(path.join(repoRoot, dir))) {
        if (!name.endsWith(".ts")) continue;
        const source = readFileSync(path.join(repoRoot, dir, name), "utf8");
        for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
          const file = resolveImport(`${dir}/${name}`, match[1] ?? "");
          if (file?.startsWith("packages/core/")) imported.add(file);
        }
      }
    }
    const unlisted = [...imported].filter(
      (file) => file !== "packages/core/src/index.ts" && !isListed(file),
    );
    expect(imported.size).toBeGreaterThan(0);
    expect(unlisted).toEqual([]);
  });

  it("コマンドの定義の読み方は、登録したコマンドをすべて見つける", () => {
    // 下の検査が定義のファイルを引く元。定義の書き方が変わって読み落としたら、ここで気づく
    expect(definitions.map((d) => d.name).sort()).toEqual(commands.map((c) => c.name).sort());
  });

  it("画面が呼ぶコマンドの定義のファイルを変えたら、screen:browser と screen:vscode の両方を回す", () => {
    // どちらの検査も同じ画面を開くので、画面のソースから呼ぶコマンドを集めて漏れを見る（ask.ts と history.ts が漏れていた。t1514）
    const called = calledCommands(sourcesIn("packages/web/src"));
    // 読み方が壊れて何も見なくなったら気づけるように、呼び方ごとに今の呼び出しを 1 つずつ確かめる
    expect(called).toEqual(
      expect.arrayContaining(["ask", "ask-menu", "history", "ticket.check", "ticket.move"]),
    );
    expect(missedCommands(called, both)).toEqual([]);
  });

  it("拡張が呼ぶコマンドと、それぞれの検査の準備が呼ぶコマンドの定義のファイルを変えたら、その検査を回す", () => {
    const layout = sourcesIn("test/layout");
    const vscode = sourcesIn("test/vscode");
    const forLayout = [...calledCommands(layout), ...preparedCommands(layout)];
    const forVscode = [
      ...calledCommands(sourcesIn("packages/vscode/src")),
      ...preparedCommands(vscode),
    ];
    expect(forLayout).toEqual(expect.arrayContaining(["ticket.create", "workflow.set"]));
    expect(forVscode).toEqual(expect.arrayContaining(["sync", "label.add"]));
    expect(missedCommands(forLayout, ["screen:browser"])).toEqual([]);
    expect(missedCommands(forVscode, ["screen:vscode"])).toEqual([]);
  });

  it("導入のチェックリストとアンインストールの節が動かす関数は、表に載せたファイルが定義する", () => {
    // 関数を別のファイルに移すと、その変更で screen:vscode が回らなくなる
    const moved = setupFunctions.filter(
      ({ name, file }) =>
        !new RegExp(`^export async function ${name}\\(`, "m").test(
          readFileSync(path.join(repoRoot, file), "utf8"),
        ),
    );
    expect(moved).toEqual([]);
  });

  it("ブランチ戦略のグラフを組む model が直に使う model は、すべて表にある", () => {
    // グラフの中身を決める処理を別の model に移したり足したりすると、その変更で画面の検査が回らなくなる。表に足し忘れないように見る
    const imported = runtimeImports(graphModels);
    // 読み方が壊れて何も見なくなったら気づけるように、今の import を 1 つ確かめる
    expect(imported).toContain("packages/core/src/model/ticket-base.ts");
    expect(imported.filter((file) => !isListed(file))).toEqual([]);
  });

  it("Workflow の図の中身を決める workflow/diagram.ts が直に使う core のファイルは、すべて表にある", () => {
    // 図の並びや印の元を決める処理をほかのファイルに移すと、その変更で画面の検査が回らなくなる（グラフの model と同じ）
    const imported = runtimeImports([workflowDiagram]);
    expect(imported).toContain("packages/core/src/model/workflow.ts");
    expect(imported.filter((file) => !isListed(file))).toEqual([]);
  });

  it("どの行も、どれかのタスクを回す", () => {
    expect(SCREEN_PATHS.filter((entry) => entry.suites.length === 0)).toEqual([]);
  });
});
