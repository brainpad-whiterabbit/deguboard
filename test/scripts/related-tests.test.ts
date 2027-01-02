// scripts/lib/related-tests.mjs（mise run test:related が回すテストの選び方）を確かめる（t1127）。
// 選び方の理由はそのファイルの冒頭のコメント

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DATA_FILE_TESTS,
  FALLBACK_BASE_REF,
  isTestFile,
  NEARBY_TEST_LIMIT,
  parseRelatedArgs,
  planRelatedRun,
  planRelatedRunWithFrames,
  resolveBaseRef,
  selectRelatedTests,
} from "../../scripts/lib/related-tests.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const docsTest = "test/scripts/check-docs.test.ts";
const guideTests = [
  "packages/cli/src/guide.test.ts",
  "packages/cli/src/skill.test.ts",
  "packages/core/src/commands/skill-files.test.ts",
  "packages/core/src/guide/guide.test.ts",
];

// web の全ソースや core・server のソースを読む l10n.test.ts と write-commands.test.ts は、名前で対にする選び方を見る
// テストで選ばれないように、この一覧に入れず、それを確かめるテストで足す
const tests = [
  "packages/core/src/commands/hook.test.ts",
  "packages/core/src/commands/hook-settings.test.ts",
  "packages/core/src/commands/orphan-review.test.ts",
  "packages/core/src/commands/orphan-review-judge.test.ts",
  "packages/cli/src/cli.test.ts",
  "packages/web/src/components/Board.test.tsx",
  "test/scripts/gif.test.ts",
  "test/scripts/check-docs.test.ts",
  "test/lint/vitest-max-workers.test.ts",
  "packages/core/src/commands/iteration-next.test.ts",
  "packages/core/src/commands/flow.test.ts",
  "packages/core/src/commands/flow-permission.test.ts",
  "packages/web/src/l10n-screens.test.tsx",
  ...guideTests,
];

const sources = [
  "packages/core/src/commands/hook.ts",
  "packages/core/src/commands/hook-settings.ts",
  "packages/core/src/commands/hook-argv.ts",
  "packages/core/src/commands/orphan-review.ts",
  "packages/core/src/commands/orphan-review-judge.ts",
  "packages/core/src/commands/iteration.ts",
  "packages/core/src/commands/flow.ts",
  "packages/core/src/commands/flow-records.ts",
  "packages/web/src/l10n.ts",
  "packages/web/src/l10n-core.ts",
  "packages/web/src/components/Board.tsx",
  "scripts/lib/gif.mjs",
  "scripts/lib/gif.d.mts",
  "scripts/check-docs.mjs",
  "vitest.workers.ts",
];

describe("test:related が回すテストの選び方", () => {
  it("変えたテストファイルと、変えたソースと同じディレクトリで名前が対になるテストだけを選ぶ", () => {
    expect(
      selectRelatedTests(
        [
          "packages/core/src/commands/hook.ts",
          "packages/core/src/commands/orphan-review.ts",
          "packages/core/src/commands/orphan-review-judge.ts",
          "packages/core/src/commands/orphan-review-judge.test.ts",
          "packages/core/src/commands/orphan-review.test.ts",
        ],
        tests,
        sources,
      ),
    ).toEqual({
      tests: [
        "packages/core/src/commands/hook.test.ts",
        "packages/core/src/commands/orphan-review-judge.test.ts",
        "packages/core/src/commands/orphan-review.test.ts",
      ],
      unpaired: [],
      untested: [],
    });
  });

  it("名前の一部が重なるだけのテストや、import で関わるほかのパッケージのテストは選ばない", () => {
    // hook-settings.test.ts は hook-settings.ts を持つので、hook.ts を変えても選ばない
    const selected = selectRelatedTests(["packages/core/src/commands/hook.ts"], tests, sources);
    expect(selected.tests).toEqual(["packages/core/src/commands/hook.test.ts"]);
  });

  it("同じ名前のソースを持たない <名前>-*.test.ts(x) は、分けたテストとして対にする", () => {
    expect(
      selectRelatedTests(
        [
          "packages/core/src/commands/iteration.ts",
          "packages/core/src/commands/flow.ts",
          "packages/web/src/l10n.ts",
        ],
        [...tests, "packages/web/src/l10n.test.ts"],
        sources,
      ),
    ).toEqual({
      tests: [
        "packages/core/src/commands/flow-permission.test.ts",
        "packages/core/src/commands/flow.test.ts",
        "packages/core/src/commands/iteration-next.test.ts",
        "packages/web/src/l10n-screens.test.tsx",
        "packages/web/src/l10n.test.ts",
      ],
      unpaired: [],
      untested: [],
    });
  });

  describe("名前の前半が重なる 2 つのソースの分けたテストは、最も長く一致するソースだけの対にする（t1543）", () => {
    const dir = "packages/core/src/commands";
    const ticket = `${dir}/ticket.ts`;
    const claim = `${dir}/ticket-claim.ts`;
    const again = `${dir}/ticket-claim-again.test.ts`;
    const setup = `${dir}/ticket-claim-setup.test.ts`;
    const claimOwn = `${dir}/ticket-claim.test.ts`;
    const list = `${dir}/ticket-list.test.ts`;
    // - の区切りの途中まで重なるだけなので、ticket-claim.ts ではなく ticket.ts の分けたテスト
    const claimant = `${dir}/ticket-claimant.test.ts`;

    it.each([
      {
        name: "短いほうだけを変え、長いほうの分けたテストしかなければ、対になるテストがない",
        changed: [ticket],
        tests: [again, setup],
        sources: [ticket, claim],
        expected: { tests: [], unpaired: [ticket] },
      },
      {
        name: "長いほうを変えたら、その分けたテストを選ぶ",
        changed: [claim],
        tests: [again, setup],
        sources: [ticket, claim],
        expected: { tests: [again, setup], unpaired: [] },
      },
      {
        name: "両方を変えたら、長いほうの分けたテストを選び、短いほうは対になるテストがない",
        changed: [ticket, claim],
        tests: [again, setup],
        sources: [ticket, claim],
        expected: { tests: [again, setup], unpaired: [ticket] },
      },
      {
        name: "短いほうを変えたら、短いほうにだけ一致する分けたテストを選ぶ",
        changed: [ticket],
        tests: [again, claimOwn, claimant, list],
        sources: [ticket, claim],
        expected: { tests: [claimant, list], unpaired: [] },
      },
      {
        name: "長いほうを変えたら、短いほうにだけ一致する分けたテストは選ばない",
        changed: [claim],
        tests: [again, claimOwn, claimant, list],
        sources: [ticket, claim],
        expected: { tests: [again, claimOwn], unpaired: [] },
      },
      {
        name: "長いほうのソースがなければ、短いほうの分けたテストに数える",
        changed: [ticket],
        tests: [again, setup],
        sources: [ticket],
        expected: { tests: [again, setup], unpaired: [] },
      },
    ])("$name", ({ changed, tests, sources, expected }) => {
      expect(selectRelatedTests(changed, tests, sources)).toEqual({ ...expected, untested: [] });
    });
  });

  it("tsx のテストと、test/ の下の同じ名前のテストも対にする", () => {
    expect(
      selectRelatedTests(
        ["packages/web/src/components/Board.tsx", "scripts/lib/gif.mjs", "scripts/check-docs.mjs"],
        tests,
        sources,
      ).tests,
    ).toEqual([
      "packages/web/src/components/Board.test.tsx",
      "test/scripts/check-docs.test.ts",
      "test/scripts/gif.test.ts",
    ]);
  });

  it("対になるテストがないソースのファイルは unpaired に、テストを選べない文書や設定は untested に返し、型の宣言は数えない", () => {
    expect(
      selectRelatedTests(
        [
          "vitest.workers.ts",
          "packages/core/src/commands/hook-argv.ts",
          "SECURITY.md",
          "mise.toml",
          "scripts/lib/gif.d.mts",
        ],
        tests,
        sources,
      ),
    ).toEqual({
      tests: [],
      unpaired: ["vitest.workers.ts", "packages/core/src/commands/hook-argv.ts"],
      untested: ["SECURITY.md", "mise.toml"],
    });
  });

  it("guide の .md を変えたら、その .md を読むテストを選ぶ", () => {
    expect(
      selectRelatedTests(
        ["packages/core/src/guide/guide-work.md", "packages/core/src/guide/guide-choices.md"],
        tests,
        sources,
      ),
    ).toEqual({ tests: [...guideTests, docsTest], unpaired: [], untested: [] });
  });

  it("文書（CLAUDE.md・README・docs・guide の本文・Walkthrough）を変えたら、文書だけの変更でも check-docs.test.ts を選ぶ", () => {
    for (const file of [
      "CLAUDE.md",
      "README.md",
      "README.ja.md",
      "docs/development.md",
      "docs/adr/README.md",
      "docs/images/flow.svg",
      "packages/core/src/guide/guide-work.md",
      "packages/vscode/media/walkthrough/board.md",
    ]) {
      expect(selectRelatedTests([file], [docsTest], []), file).toEqual({
        tests: [docsTest],
        unpaired: [],
        untested: [],
      });
    }
    // check-docs.test.ts が写さない文書と、guide のフォルダのソースは選ばない
    for (const file of ["SECURITY.md", "packages/core/README.md"]) {
      expect(selectRelatedTests([file], [docsTest], []).tests, file).toEqual([]);
    }
    expect(selectRelatedTests(["packages/core/src/guide/topics.ts"], [docsTest], []).tests).toEqual(
      [],
    );
  });

  it("check-docs.test.ts が写す文書は、どれを変えても check-docs.test.ts を選ぶ（写すものを足したら表も直す）", () => {
    const text = readFileSync(path.join(repoRoot, docsTest), "utf8");
    const copied = [.../const COPIED = \[([^\]]*)\]/.exec(text)![1]!.matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    // 文書でないもの。check-docs.mjs は名前で対になり、ほかは文書の検査が読むコードと設定で、変えても期待の値は変わらない
    const notDocuments = [
      "scripts/check-docs.mjs",
      ".gitignore",
      "packages/cli/src",
      "packages/core/src/model/workflow.ts",
    ];
    const documents = copied.filter((entry) => !notDocuments.includes(entry));
    expect(documents.length).toBeGreaterThan(0);
    expect(copied).toEqual(expect.arrayContaining(notDocuments));
    for (const entry of documents) {
      // 拡張子のないものはフォルダなので、その下の文書で確かめる
      const file = /\.[a-z]+$/.test(entry) ? entry : `${entry}/x.md`;
      expect(selectRelatedTests([file], [docsTest], []).tests, file).toEqual([docsTest]);
    }
  });

  it("guide のフォルダの外の .md と、guide- で始まらない .md は guide のテストを選ばない", () => {
    expect(
      selectRelatedTests(
        ["docs/guide-notes/work.md", "packages/core/src/guide/README.md"],
        tests,
        sources,
      ),
    ).toEqual({ tests: [docsTest], unpaired: [], untested: [] });
  });

  it("画面の文言の表・主な画面・そのスナップショットを変えたら、l10n-screens.test.tsx を名前で対になるテストに足して選ぶ", () => {
    const screens = "packages/web/src/l10n-screens.test.tsx";
    const webTests = [
      ...tests,
      "packages/web/src/app.test.tsx",
      "packages/web/src/pages/board.test.ts",
    ];
    const webSources = [
      ...sources,
      "packages/web/src/l10n-en.ts",
      "packages/web/src/app.tsx",
      "packages/web/src/pages/board.tsx",
      "packages/web/src/pages/config-source.ts",
      "packages/web/src/pages/epics.tsx",
    ];
    expect(
      selectRelatedTests(
        [
          "packages/web/src/l10n-en.ts",
          "packages/web/src/l10n-core.ts",
          "packages/web/src/app.tsx",
          "packages/web/src/pages/board.tsx",
          "packages/web/src/pages/epics.tsx",
          "packages/web/src/__snapshots__/l10n-screens.en.txt",
          "packages/web/src/__snapshots__/l10n-screens.ja.txt",
        ],
        webTests,
        webSources,
      ),
    ).toEqual({
      tests: [
        screens,
        "packages/web/src/app.test.tsx",
        "packages/web/src/pages/board.test.ts",
      ].sort(),
      // l10n-screens.test.tsx だけで選ばれたソースは、名前で対になるテストがないことも知らせる（t1399）
      unpaired: [
        "packages/web/src/l10n-en.ts",
        "packages/web/src/l10n-core.ts",
        "packages/web/src/pages/epics.tsx",
      ],
      untested: [],
    });
    // 一つずつ変えても選ぶ
    for (const file of [
      "packages/web/src/l10n-en.ts",
      "packages/web/src/l10n-core.ts",
      "packages/web/src/app.tsx",
      "packages/web/src/pages/epics.tsx",
      "packages/web/src/pages/config-source.ts",
      "packages/web/src/__snapshots__/l10n-screens.en.txt",
    ]) {
      expect(selectRelatedTests([file], webTests, webSources).tests).toContain(screens);
    }
  });

  it("画面の文言に関わらない web のファイルと、pages の下のテストやさらに下のフォルダは l10n-screens.test.tsx を選ばない", () => {
    expect(
      selectRelatedTests(
        [
          "packages/web/src/components/Board.tsx",
          "packages/web/src/pages/board.test.ts",
          "packages/web/src/pages/x/y.tsx",
          "packages/web/src/pages/x/z.ts",
          "packages/web/src/__snapshots__/other.txt",
        ],
        [...tests, "packages/web/src/pages/board.test.ts"],
        [...sources, "packages/web/src/pages/x/y.tsx", "packages/web/src/pages/x/z.ts"],
      ),
    ).toEqual({
      tests: ["packages/web/src/components/Board.test.tsx", "packages/web/src/pages/board.test.ts"],
      unpaired: ["packages/web/src/pages/x/y.tsx", "packages/web/src/pages/x/z.ts"],
      untested: ["packages/web/src/__snapshots__/other.txt"],
    });
  });

  it("web のテストでないソースを変えたら、web の全ソースを読む l10n.test.ts と write-commands.test.ts を名前で対になるテストに足して選ぶ（t1425）", () => {
    const l10n = "packages/web/src/l10n.test.ts";
    const writeCommands = "packages/web/src/write-commands.test.ts";
    const allTests = [...tests, l10n, writeCommands, "packages/web/src/pages/config-state.test.ts"];
    const allSources = [
      ...sources,
      "packages/web/src/pages/config-state.ts",
      "packages/web/src/hooks/use-x.ts",
    ];
    expect(
      selectRelatedTests(
        ["packages/web/src/pages/config-state.ts", "packages/web/src/hooks/use-x.ts"],
        allTests,
        allSources,
      ),
    ).toEqual({
      // pages の下の .ts は画面の文言も決めるので、l10n-screens.test.tsx も選ぶ（t1446）
      tests: [
        "packages/web/src/l10n-screens.test.tsx",
        l10n,
        "packages/web/src/pages/config-state.test.ts",
        writeCommands,
      ],
      unpaired: ["packages/web/src/hooks/use-x.ts"],
      untested: [],
    });
    // web のテストと型の宣言は、変えたテストのほかに選ばない
    expect(
      selectRelatedTests(
        ["packages/web/src/pages/config-state.test.ts", "packages/web/src/vite-env.d.ts"],
        allTests,
        allSources,
      ).tests,
    ).toEqual(["packages/web/src/pages/config-state.test.ts"]);
  });

  it("core と server のテストでないソースを変えたら l10n.test.ts だけを足し、ほかのパッケージのソースとテストでは足さない（t1425）", () => {
    const l10n = "packages/web/src/l10n.test.ts";
    const allTests = [
      ...tests,
      l10n,
      "packages/web/src/write-commands.test.ts",
      "packages/server/src/app.test.ts",
    ];
    const allSources = [...sources, "packages/server/src/app.ts", "packages/cli/src/main.ts"];
    expect(
      selectRelatedTests(
        ["packages/core/src/commands/hook.ts", "packages/server/src/app.ts"],
        allTests,
        allSources,
      ).tests,
    ).toEqual(["packages/core/src/commands/hook.test.ts", "packages/server/src/app.test.ts", l10n]);
    expect(
      selectRelatedTests(
        ["packages/cli/src/main.ts", "packages/core/src/commands/hook.test.ts"],
        allTests,
        allSources,
      ).tests,
    ).toEqual(["packages/core/src/commands/hook.test.ts"]);
  });

  it("git/promotion.ts を変えたら、その読み取りのテストを選ぶ（t1446。テストが commands の下にあると名前で対にならない）", () => {
    const test = "packages/core/src/git/promotion.test.ts";
    const source = "packages/core/src/git/promotion.ts";
    expect(existsSync(path.join(repoRoot, test))).toBe(true);
    expect(existsSync(path.join(repoRoot, source))).toBe(true);
    const selected = selectRelatedTests([source], [...tests, test], [...sources, source]);
    expect(selected.tests).toEqual([test]);
    expect(selected.unpaired).toEqual([]);
  });

  it("表に載せたテストがリポジトリになければ選ばず、テストを選べないファイルとして返す", () => {
    expect(
      selectRelatedTests(
        ["packages/core/src/guide/guide-work.md"],
        ["test/scripts/gif.test.ts"],
        sources,
      ),
    ).toEqual({ tests: [], unpaired: [], untested: ["packages/core/src/guide/guide-work.md"] });
  });

  it("DATA_FILE_TESTS に載せたテストはリポジトリにある（名前を変えたら表も直す）", () => {
    const listed = DATA_FILE_TESTS.flatMap((entry) => entry.tests);
    expect(listed.filter((test) => !existsSync(path.join(repoRoot, test)))).toEqual([]);
    expect(listed.every(isTestFile)).toBe(true);
  });

  it("同じ接頭辞の下位のディレクトリにあるテストは、分けたテストとして選ばない", () => {
    // flow-x/ の下のテストは flow- で始まるが、flow.ts と同じディレクトリではない
    expect(
      selectRelatedTests(
        ["packages/core/src/commands/flow.ts"],
        [...tests, "packages/core/src/commands/flow-x/a.test.ts"],
        sources,
      ).tests,
    ).toEqual([
      "packages/core/src/commands/flow-permission.test.ts",
      "packages/core/src/commands/flow.test.ts",
    ]);
  });

  it(".cjs・.mts・.cts もソースとして対になるテストを探し、なければ unpaired に返す", () => {
    expect(
      selectRelatedTests(
        ["scripts/lib/a.cjs", "scripts/lib/b.mts", "scripts/lib/c.cts"],
        [...tests, "test/scripts/a.test.ts", "test/scripts/b.test.ts"],
        [...sources, "scripts/lib/a.cjs", "scripts/lib/b.mts", "scripts/lib/c.cts"],
      ),
    ).toEqual({
      tests: ["test/scripts/a.test.ts", "test/scripts/b.test.ts"],
      unpaired: ["scripts/lib/c.cts"],
      untested: [],
    });
  });

  it("変えたファイルがなければ何も選ばない", () => {
    expect(selectRelatedTests([], tests, sources)).toEqual({
      tests: [],
      unpaired: [],
      untested: [],
    });
  });

  it("vitest.config.ts の include に当たるファイルだけをテストファイルとみなす", () => {
    expect(isTestFile("packages/core/src/a.test.ts")).toBe(true);
    expect(isTestFile("packages/web/src/a.test.tsx")).toBe(true);
    expect(isTestFile("test/e2e/routes.test.ts")).toBe(true);
    expect(isTestFile("test/layout/panel.layout.ts")).toBe(false);
    expect(isTestFile("packages/core/dist/a.test.ts")).toBe(false);
  });
});

describe("test:related の回す・知らせる・何もしない（planRelatedRun）", () => {
  const files = [...tests, ...sources];
  const unpairedLine = (names: string) =>
    `test:related: no name-paired test for ${names} (the full tests in mise run verify:full, run before the audit and before a release, cover them)`;
  const untestedLine = (names: string) =>
    `test:related: no test selected for ${names} (neither source nor test files; the full tests in mise run verify:full, run before the audit and before a release, cover any test that reads them)`;
  const nextLine = (dirs: string) =>
    `test:related: to check them now, run the tests nearby: mise run test -- ${dirs} (or only the test file that covers your change)`;
  const nextPathLine =
    "test:related: to check them now, run the test file that covers your change: mise run test -- <path>";
  const nothingLine = "test:related: no related tests to run";

  it.each([
    {
      name: "対になるテストがあるソースだけを変えたら、知らせずに回す",
      changed: ["packages/core/src/commands/hook.ts"],
      expected: { tests: ["packages/core/src/commands/hook.test.ts"], messages: [] },
    },
    {
      name: "対になるテストがないソースもあれば、知らせてから回す",
      changed: ["packages/core/src/commands/hook.ts", "packages/core/src/commands/hook-argv.ts"],
      expected: {
        tests: ["packages/core/src/commands/hook.test.ts"],
        messages: [
          unpairedLine("packages/core/src/commands/hook-argv.ts"),
          nextLine("packages/core/src/commands/"),
        ],
      },
    },
    {
      name: "次に打つコマンドは、近くのテストのあるディレクトリを重ねずに並べる（親のディレクトリと test/ の下の同じ名前も見る）",
      changed: [
        "scripts/lib/other.mjs",
        "packages/core/src/commands/hook-argv.ts",
        "packages/core/src/commands/deep/inner.ts",
      ],
      expected: {
        tests: [],
        messages: [
          unpairedLine(
            "scripts/lib/other.mjs, packages/core/src/commands/hook-argv.ts, packages/core/src/commands/deep/inner.ts",
          ),
          nextLine("packages/core/src/commands/ test/scripts/"),
          nothingLine,
        ],
      },
    },
    {
      name: "パッケージの src の外と test/ の直下までしかテストがなければ、ディレクトリを示さずパスを選ばせる",
      changed: ["packages/vscode/vite.config.ts", "test/layout/host.ts"],
      expected: {
        tests: [],
        messages: [
          unpairedLine("packages/vscode/vite.config.ts, test/layout/host.ts"),
          nextPathLine,
          nothingLine,
        ],
      },
    },
    {
      name: "DATA_FILE_TESTS のテストだけで選ばれたソースは、そのテストを回し、名前で対になるテストがないことも知らせる",
      changed: ["packages/web/src/l10n-core.ts"],
      expected: {
        tests: ["packages/web/src/l10n-screens.test.tsx"],
        messages: [unpairedLine("packages/web/src/l10n-core.ts"), nextLine("packages/web/src/")],
      },
    },
    {
      name: "対になるテストがないソースだけなら、知らせて何もしない",
      changed: ["vitest.workers.ts"],
      expected: {
        tests: [],
        messages: [unpairedLine("vitest.workers.ts"), nextPathLine, nothingLine],
      },
    },
    {
      name: "文書だけを変えたら、知らせずに文書を読むテスト（check-docs.test.ts）を回す",
      changed: ["docs/development.md"],
      expected: { tests: [docsTest], messages: [] },
    },
    {
      name: "テストが読まない文書だけを変えたら、テストを選べないことと回すものがないことを知らせて何もしない",
      changed: ["SECURITY.md"],
      expected: { tests: [], messages: [untestedLine("SECURITY.md"), nothingLine] },
    },
    {
      name: "guide の .md を変えたら、知らせずにその .md を読むテストを回す",
      changed: ["packages/core/src/guide/guide-work.md"],
      expected: { tests: [...guideTests, docsTest], messages: [] },
    },
    {
      name: "テストを選べるソースと選べない設定を一緒に変えたら、設定のことを知らせてから回す",
      changed: ["packages/core/src/commands/hook.ts", "mise.toml"],
      expected: {
        tests: ["packages/core/src/commands/hook.test.ts"],
        messages: [untestedLine("mise.toml")],
      },
    },
    {
      name: "消した文書は知らせにも出さない",
      changed: ["docs/gone.md"],
      expected: { tests: [], messages: [nothingLine] },
    },
    {
      name: "変えたファイルがなければ、回すものがないとだけ知らせて何もしない",
      changed: [],
      expected: { tests: [], messages: [nothingLine] },
    },
    {
      name: "消したテストとソースは外し、知らせにも出さない",
      changed: ["packages/core/src/commands/gone.test.ts", "packages/core/src/commands/gone.ts"],
      expected: { tests: [], messages: [nothingLine] },
    },
    {
      name: "消したファイルと今あるファイルを一緒に変えたら、今あるほうだけで選ぶ",
      changed: ["packages/core/src/commands/gone.ts", "packages/core/src/commands/flow.ts"],
      expected: {
        tests: [
          "packages/core/src/commands/flow-permission.test.ts",
          "packages/core/src/commands/flow.test.ts",
        ],
        messages: [],
      },
    },
  ])("$name", ({ changed, expected }) => {
    expect(
      planRelatedRun(changed, [
        ...files,
        "docs/development.md",
        "SECURITY.md",
        "mise.toml",
        "packages/core/src/guide/guide-work.md",
        "packages/core/src/commands/deep/inner.ts",
        "packages/vscode/vite.config.ts",
        "scripts/lib/other.mjs",
        "test/layout/host.ts",
      ]),
    ).toEqual(expected);
  });

  describe("近くのディレクトリのテストの数の上限（t1669）", () => {
    const testsIn = (dir: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${dir}case${i}.test.ts`);
    const big = "packages/core/src/big/";
    const small = "packages/core/src/small/";
    const tooManyLine = (count: number) =>
      `${nextPathLine} (the ${count} test files nearby take too long to run while you work)`;
    const nextOf = (changed: string[], testFiles: string[]) =>
      planRelatedRun(changed, [...changed, ...testFiles]).messages[1];

    it("上限ちょうどならディレクトリを示す", () => {
      expect(nextOf([`${big}a.ts`], testsIn(big, NEARBY_TEST_LIMIT))).toBe(nextLine(big));
    });

    it("上限を超えたら、上のディレクトリにも上がらず、ディレクトリを示さずにファイルを選ばせる", () => {
      const count = NEARBY_TEST_LIMIT + 1;
      expect(
        nextOf([`${big}a.ts`], [...testsIn(big, count), ...testsIn("packages/core/src/", 1)]),
      ).toBe(tooManyLine(count));
    });

    it("1 つずつは上限に収まっても、合計が超えたらディレクトリを示さない", () => {
      expect(
        nextOf(
          [`${big}a.ts`, `${small}b.ts`],
          [...testsIn(big, NEARBY_TEST_LIMIT), ...testsIn(small, 1)],
        ),
      ).toBe(tooManyLine(NEARBY_TEST_LIMIT + 1));
    });

    it("親子のディレクトリが並んでも、同じテストを 2 度数えない", () => {
      const parent = "packages/core/src/";
      expect(
        nextOf(
          [`${parent}a.ts`, `${big}b.ts`],
          [...testsIn(parent, 1), ...testsIn(big, NEARBY_TEST_LIMIT - 1)],
        ),
      ).toBe(nextLine(`${parent} ${big}`));
    });
  });
});

describe("観点のデータで結び付くテストを足す（planRelatedRunWithFrames。t1607）", () => {
  const dir = "packages/core/src/commands";
  const hook = `${dir}/hook.test.ts`;
  const flow = `${dir}/flow.test.ts`;
  const race = `${dir}/claim-race.test.ts`;
  const e2e = "test/e2e/two-workers.test.ts";
  const l10n = "packages/web/src/l10n.test.ts";
  const layout = "test/layout/panel.layout.ts";
  const files = [
    `${dir}/hook.ts`,
    `${dir}/hook-argv.ts`,
    hook,
    flow,
    race,
    e2e,
    l10n,
    layout,
    "SECURITY.md",
  ];
  const data = {
    viewpoints: ["A1", "A2", "B1", "E3", "H3"],
    frames: [
      { id: "hooks", viewpoints: ["B1"], tests: [hook, race] },
      { id: "workers", viewpoints: ["A2"], tests: [race, e2e] },
      { id: "screens", viewpoints: ["E3"], tests: [l10n, layout, "test/e2e/gone.test.ts"] },
      { id: "empty", viewpoints: ["A1"], tests: [] },
    ],
  };
  const plan = (changed: string[], ids: string[] = []) => {
    const result = planRelatedRunWithFrames(changed, files, data, ids);
    if (result.error !== undefined) throw new Error(result.error);
    return result;
  };
  const selectedLine = (names: string) => `test:related: selected from the changed files: ${names}`;
  const nothingLine = "test:related: no related tests to run";

  it("名前で対になるテストがフレームに属せば、同じフレームのほかのテストを足し、足した理由と分けて出す", () => {
    // race は workers にも属するが、足したテストからは広げないので e2e は選ばない
    expect(plan([`${dir}/hook.ts`])).toEqual({
      tests: [race, hook, l10n],
      messages: [
        selectedLine(`${hook}, ${l10n}`),
        `test:related: added from frame hooks (holds ${hook}): ${race}`,
      ],
    });
  });

  it("変えたテストファイルが 2 つのフレームに属せば、どちらのテストも足す", () => {
    expect(plan([race]).tests).toEqual([race, hook, e2e]);
  });

  it("DATA_FILE_TESTS だけで選ばれたテストからは広げない", () => {
    const changed = [`${dir}/hook-argv.ts`];
    expect(plan(changed)).toEqual(planRelatedRun(changed, files));
    expect(plan(changed).tests).toEqual([l10n]);
  });

  it("フレームで足すものがなければ、選ぶテストも知らせも planRelatedRun と同じ", () => {
    for (const changed of [[], [flow], ["SECURITY.md"], [`${dir}/gone.test.ts`]]) {
      expect(plan(changed), changed.join()).toEqual(planRelatedRun(changed, files));
    }
  });

  it("観点の ID を渡せば、その観点を使うフレームのテストを、変えたファイルで選んだものに足す", () => {
    expect(plan([flow], ["A2"])).toEqual({
      tests: [race, flow, e2e],
      messages: [
        selectedLine(flow),
        `test:related: added from frame workers (uses viewpoint A2): ${race}, ${e2e}`,
      ],
    });
    // 変えたファイルがなくても回す
    expect(plan([], ["A2"])).toEqual({
      tests: [race, e2e],
      messages: [`test:related: added from frame workers (uses viewpoint A2): ${race}, ${e2e}`],
    });
  });

  it("同じフレームと観点の両方に当たれば、理由を 1 行に並べる", () => {
    expect(plan([hook], ["B1"]).messages).toContain(
      `test:related: added from frame hooks (holds ${hook}; uses viewpoint B1): ${race}`,
    );
  });

  it("テストのない観点は知らせ、ほかに選ぶものがなければ何も回さない", () => {
    expect(plan([], ["A1", "H3"])).toEqual({
      tests: [],
      messages: [
        "test:related: no test file yet in the frames that use viewpoint A1, H3",
        nothingLine,
      ],
    });
  });

  it("画面のテストは足さずに知らせ、データにあってリポジトリにないテストは外す", () => {
    expect(plan([], ["E3"])).toEqual({
      tests: [l10n],
      messages: [
        `test:related: added from frame screens (uses viewpoint E3): ${l10n}`,
        `test:related: not run from frame screens (uses viewpoint E3): ${layout} (screen tests; mise run screen runs them)`,
      ],
    });
  });

  it("ない観点の ID が 1 つでもあれば、テストを選ばずに失敗を返す", () => {
    expect(planRelatedRunWithFrames([hook], files, data, ["A1", "Z9", "a2"])).toEqual({
      error:
        "test:related: no viewpoint Z9, a2 in test/viewpoints.yaml (the IDs are the keys under viewpoints)",
    });
  });
});

describe("test:related の引数（parseRelatedArgs）", () => {
  it("--viewpoint の ID を重なりなく集め、残りを順のまま vitest に渡す", () => {
    expect(
      parseRelatedArgs(["-t", "名前", "--viewpoint", "A4,B1", "--viewpoint=A4", "--bail=1"]),
    ).toEqual({ ids: ["A4", "B1"], rest: ["-t", "名前", "--bail=1"] });
    expect(parseRelatedArgs([])).toEqual({ ids: [], rest: [] });
  });

  it.each([
    [["--viewpoint"]],
    [["--viewpoint="]],
    [["--viewpoint", "--bail=1"]],
    [["--viewpoint", "A4,"]],
  ])("%j は ID がないので失敗を返す", (args) => {
    expect(parseRelatedArgs(args).error).toContain("--viewpoint needs viewpoint IDs");
  });
});

describe("test:related の比べる相手（resolveBaseRef）", () => {
  const configOutput = (git: Record<string, unknown>) =>
    JSON.stringify({ ok: true, data: { git: { data_branch: "deguboard", ...git } } });
  const fallback = {
    ref: FALLBACK_BASE_REF,
    message: `test:related: cannot read git.remote and git.base_branch from dg config show (run mise run build); comparing with ${FALLBACK_BASE_REF}`,
  };

  it.each([
    {
      name: "config の git.remote と git.base_branch から決める",
      output: configOutput({ remote: "upstream", base_branch: "develop" }),
      expected: { ref: "upstream/develop" },
    },
    {
      name: "dg が動かなければ既定と比べ、そのことを知らせる",
      output: undefined,
      expected: fallback,
    },
    { name: "JSON でない出力なら既定と比べる", output: "error", expected: fallback },
    {
      name: "git.remote が空なら既定と比べる",
      output: configOutput({ remote: "", base_branch: "main" }),
      expected: fallback,
    },
    {
      name: "git.base_branch がなければ既定と比べる",
      output: configOutput({ remote: "origin" }),
      expected: fallback,
    },
  ])("$name", ({ output, expected }) => {
    expect(resolveBaseRef(output)).toEqual(expected);
  });

  it("知らせの頭は、渡したタスクの名前にする（screen:related も同じ読み方を使う）", () => {
    expect(resolveBaseRef(undefined, "screen:related").message).toBe(
      fallback.message.replace("test:related:", "screen:related:"),
    );
  });
});
