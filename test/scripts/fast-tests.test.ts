// scripts/lib/fast-tests.mjs（mise run verify:fast が回すテストの選び方と、git を使うテストの見分け方）を確かめる（t1625）。
// 一番守りたいのは、回すべきテストが黙って抜けないこと：外すのは git を使う印があるテストだけで、見分けられないテストは回す。
// 見分け方の理由はそのファイルの冒頭のコメント

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GIT_HELPERS,
  classifyTest,
  isE2eTest,
  planFastRun,
} from "../../scripts/lib/fast-tests.mjs";
import { isTestFile } from "../../scripts/lib/related-tests.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURE = "packages/core/test/helpers/git-fixture.ts";
// このテスト自身の字面に印が出ないよう、入力の import の語とモジュールの名前は組み立てて書く
const IMPORT = ["im", "port"].join("");
// このテスト自身が「子プロセスを起こす」と見分けられないよう、モジュールの名前は組み立てて書く
const CHILD = ["node", "child_process"].join(":");

/** ファイルの表から read を作る。表にないファイルは、ないもの（undefined）として返す */
function reader(files: Record<string, string>): (file: string) => string | undefined {
  return (file) => files[file];
}

/** git の fixture と、それを通す補助のファイルを置いた表 */
const support = {
  [FIXTURE]: `${IMPORT} { runGit } from "../../src/git/run.js";`,
  "packages/core/test/helpers/commands-context.ts": `${IMPORT} { createFixture } from "./git-fixture.js";`,
  "packages/core/test/helpers/workflow.ts": `${IMPORT} { resolveWorkflow } from "../../src/workflow/resolve.js";`,
};

describe("git を使うテストの見分け方（classifyTest）", () => {
  it.each([
    {
      name: "git の fixture を直接 import する",
      file: "packages/core/src/commands/gate.test.ts",
      text: `${IMPORT} { createFixture } from "../../test/helpers/git-fixture.js";`,
    },
    {
      name: "補助のファイルを通して git の fixture を import する",
      file: "packages/core/src/commands/pr.test.ts",
      text: `${IMPORT} {\n  initializedFixture,\n  type Ctx,\n} from "../../test/helpers/commands-context.js";`,
    },
    {
      name: "別のパッケージから補助のファイルを通して import する",
      file: "packages/cli/src/cli.test.ts",
      text: `${IMPORT} { initializedFixture } from "../../core/test/helpers/commands-context.js";`,
    },
    {
      name: "子プロセスで git を直に起こす",
      file: "test/scripts/x.test.ts",
      text: `${IMPORT} { execFileSync } from "${CHILD}";\nexecFileSync("git", ["init", "-q"], { cwd: dir });`,
    },
    {
      name: "子プロセスを起こす関数を包んで git を起こす",
      file: "packages/vscode/src/x.test.ts",
      text: `${IMPORT} { execFile } from "${CHILD}";\nconst run = promisify(execFile);\nawait run('git', ["init"]);`,
    },
  ])("$name と、git を使うと見分ける", ({ file, text }) => {
    expect(classifyTest(file, reader({ ...support, [file]: text })).kind).toBe("git");
  });

  it.each([
    {
      name: "子プロセスで dg やスクリプトを起こす（中で git を呼ぶかは字面から分からない）",
      file: "test/scripts/x.test.ts",
      text: `${IMPORT} { execFile } from "${CHILD}";\nexecFile(process.execPath, [script]);`,
    },
    {
      name: "補助のファイルが子プロセスを起こす",
      file: "test/vscode/x.test.ts",
      text: `${IMPORT} { launch } from "./host.js";`,
      extra: { "test/vscode/host.ts": `${IMPORT} { spawn } from "${CHILD}";\nspawn(code, args);` },
    },
    {
      name: "補助のファイルの import を解決できない",
      file: "packages/core/src/x.test.ts",
      text: `${IMPORT} { helper } from "../test/helpers/gone.js";`,
    },
    {
      name: "import() の先が文字列でない",
      file: "packages/web/src/x.test.ts",
      text: `const mod = await ${IMPORT}(target);`,
    },
    {
      name: "テストファイルを読めない",
      file: "packages/core/src/unreadable.test.ts",
      text: undefined,
    },
  ])("$name と、見分けられないとする", ({ file, text, extra }) => {
    const files = { ...support, ...extra, ...(text === undefined ? {} : { [file]: text }) };
    expect(classifyTest(file, reader(files)).kind).toBe("unknown");
  });

  it.each([
    {
      name: "製品コードだけを import する（製品コードの import はたどらない）",
      text: `${IMPORT} { judgeGate } from "./gate-judge.js";\n${IMPORT} { runGit } from "../git/run.js";`,
    },
    {
      name: "git を使わない補助のファイルだけを import する",
      text: `${IMPORT} { TEST_WORKFLOW } from "../../test/helpers/workflow.js";`,
    },
    {
      name: "git の fixture から型だけを import する",
      text: `${IMPORT} type { Fixture } from "../../test/helpers/git-fixture.js";`,
    },
    {
      name: "子プロセスを起こさずに、文字列の git を引数に渡す",
      text: `expect(groupOf("git.remote", KEYS)).toBe("git");\ncoreItem("git", "required");`,
    },
    {
      name: "コメントにだけ git の fixture の import と git の呼び出しがある",
      text: `// ${IMPORT} { createFixture } from "../../test/helpers/git-fixture.js";\n/* ${IMPORT} { execFile } from "${CHILD}";\n execFile("git", []) */\n${IMPORT} { a } from "./a.js";`,
    },
  ])("$name と、git なしとする", ({ text }) => {
    const file = "packages/core/src/commands/x.test.ts";
    expect(classifyTest(file, reader({ ...support, [file]: text })).kind).toBe("none");
  });

  it("git を使う印は、見分けられない印より先に見る（子プロセスで dg と git の両方を起こすテスト）", () => {
    const file = "test/scripts/x.test.ts";
    const text = `${IMPORT} { execFile, execFileSync } from "${CHILD}";\nconst mod = await ${IMPORT}(name);\nexecFileSync("git", ["init"]);`;
    expect(classifyTest(file, reader({ [file]: text })).kind).toBe("git");
  });
});

describe("verify:fast が回すテスト（planFastRun）", () => {
  const files = {
    ...support,
    "packages/core/src/commands/gate-judge.test.ts": `${IMPORT} { judgeGate } from "./gate-judge.js";`,
    "packages/core/src/commands/gate.test.ts": `${IMPORT} { createFixture } from "../../test/helpers/git-fixture.js";`,
    "packages/core/src/commands/pr.test.ts": `${IMPORT} { initializedFixture } from "../../test/helpers/commands-context.js";`,
    "test/e2e/routes.test.ts": `${IMPORT} { createFixture } from "../../packages/core/test/helpers/git-fixture.js";`,
    "test/scripts/link-dg.test.ts": `${IMPORT} { execFile } from "${CHILD}";\nexecFile(process.execPath, [script]);`,
  };
  const tests = [...Object.keys(files).filter((file) => file.endsWith(".test.ts")), "gone.test.ts"];

  it("git なし・見分けられない・E2E・変えたファイルに関わるテストを回し、git を使うほかのテストだけを外す", () => {
    const plan = planFastRun(tests, ["packages/core/src/commands/pr.test.ts"], reader(files));
    expect(plan.run).toEqual([
      "gone.test.ts",
      "packages/core/src/commands/gate-judge.test.ts",
      "packages/core/src/commands/pr.test.ts",
      "test/e2e/routes.test.ts",
      "test/scripts/link-dg.test.ts",
    ]);
    const names = Object.fromEntries(
      Object.entries(plan.groups).map(([group, entries]) => [
        group,
        entries.map((entry) => entry.file),
      ]),
    );
    expect(names).toEqual({
      none: ["packages/core/src/commands/gate-judge.test.ts"],
      // 読めないテストと、子プロセスの中身が分からないテストは、回す側に入る
      unknown: ["gone.test.ts", "test/scripts/link-dg.test.ts"],
      e2e: ["test/e2e/routes.test.ts"],
      related: ["packages/core/src/commands/pr.test.ts"],
      skipped: ["packages/core/src/commands/gate.test.ts"],
    });
  });

  it("回すものと外すものを合わせると、渡したテストの全部になる（どちらにも入らないテストを作らない）", () => {
    const plan = planFastRun(tests, [], reader(files));
    const skipped = plan.groups.skipped.map((entry) => entry.file);
    expect([...plan.run, ...skipped].sort()).toEqual(tests.toSorted());
    expect(plan.run.filter((file) => skipped.includes(file))).toEqual([]);
  });

  it("回す数・分け方ごとの数・外す数と、外したテストを回す検査を 1 行で知らせる", () => {
    expect(
      planFastRun(tests, ["packages/core/src/commands/pr.test.ts"], reader(files)).message,
    ).toBe(
      "verify:fast: running 5 of 6 test files (1 without git, 2 that cannot be told apart, 1 E2E, 1 using git and related to the changed files); skipping 1 that use git and are not related (mise run verify:full runs them; node scripts/test-fast.mjs --list names each file)",
    );
  });

  it("E2E は、git を使わなくても変えたファイルに関わらなくても E2E に数える", () => {
    expect(isE2eTest("test/e2e/routes.test.ts")).toBe(true);
    expect(isE2eTest("test/scripts/e2e.test.ts")).toBe(false);
    const plan = planFastRun(["test/e2e/a.test.ts"], [], reader({ "test/e2e/a.test.ts": "" }));
    expect(plan.groups.e2e.map((entry) => entry.file)).toEqual(["test/e2e/a.test.ts"]);
  });
});

describe("実際のリポジトリのテストの分け方", () => {
  /** リポジトリのテストファイル（vitest.config.ts の include に当たるもの） */
  function listTests(dir: string): string[] {
    return readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        return ["node_modules", "dist"].includes(entry.name) ? [] : listTests(file);
      }
      return isTestFile(file) ? [file] : [];
    });
  }
  const read = (file: string): string | undefined => {
    const full = path.join(repoRoot, file);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };
  const tests = [...listTests("packages"), ...listTests("test")];
  const plan = planFastRun(tests, [], read);
  const filesOf = (group: keyof typeof plan.groups) =>
    plan.groups[group].map((entry) => entry.file);

  it("GIT_HELPERS に載せた補助のファイルはリポジトリにある（名前を変えたら表も直す）", () => {
    expect(GIT_HELPERS.filter((file) => !existsSync(path.join(repoRoot, file)))).toEqual([]);
  });

  it("判定のテストは回し、git の fixture を使う結合テストは外し、E2E は回す", () => {
    expect(filesOf("none")).toContain("packages/core/src/commands/gate-judge.test.ts");
    expect(filesOf("skipped")).toContain("packages/core/src/commands/gate.test.ts");
    expect(filesOf("e2e")).toEqual(tests.filter(isE2eTest).sort());
    expect(plan.run).toEqual(expect.arrayContaining(tests.filter(isE2eTest)));
  });

  it("外すテストには、どれも git を使う印がある（印のないテストを外さない）", () => {
    const reasons = plan.groups.skipped.map((entry) => entry.reason);
    expect(
      reasons.filter(
        (reason) =>
          !reason.startsWith("imports the git fixture ") &&
          !reason.endsWith(" starts git as a child process"),
      ),
    ).toEqual([]);
  });

  it("このテスト自身と、選び方のほかのテストは git なしで回る", () => {
    expect(filesOf("none")).toEqual(
      expect.arrayContaining([
        "test/scripts/fast-tests.test.ts",
        "test/scripts/related-tests.test.ts",
        "test/scripts/check-tasks.test.ts",
      ]),
    );
  });
});
