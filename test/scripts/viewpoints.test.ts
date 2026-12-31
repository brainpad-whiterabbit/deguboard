// 観点・フレーム・テストファイル・要件の ID の対応の検査（scripts/lib/viewpoints.mjs）が、食い違いを種類ごとに場所つきで見つけることと、
// 移行の途中の数だけでは落とさないことを確かめる（t1606）。食い違いのない一覧から 1 か所だけ変えて確かめる。
// 最後に scripts/check-viewpoints.mjs（mise run check:viewpoints）の経路の代表と、検査を呼ぶタスクを見る

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkViewpoints, isFrameTestFile } from "../../scripts/lib/viewpoints.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const TEXT = `viewpoints:
  A1:
    requirements: [ST-1, ST-2]
  A2:
    requirements: [ST-3]
  G1:
    requirements: []
    checks: 引用が壊れない
  H3:
    requirements: []
    checks: OS が違っても同じ結果になる
    no_frames_yet: true
containers:
  rules:
    viewpoints: [A1, A2]
test_types:
  security:
    viewpoints: [G1, H3]
frames:
  transition:
    container: rules
    viewpoints: [A1, A2]
    tests: [packages/core/src/a.test.ts]
  input:
    test_type: security
    viewpoints: [G1]
    tests: []
`;
const REQUIREMENTS = "- ST-1 約束\n- ST-2 約束\n- ST-3 約束\n";
const TESTS = ["packages/core/src/a.test.ts"];

/** 一覧の from を to に変えて検査する。from がないか 2 か所以上あればテストの誤り */
function check(from = "", to = "", requirementsText = REQUIREMENTS, testFiles = TESTS) {
  if (from !== "") expect(TEXT.split(from)).toHaveLength(2);
  return checkViewpoints({ text: TEXT.replace(from, to), requirementsText, testFiles });
}

describe("checkViewpoints", () => {
  it("食い違いがなければ何も指摘しない（no_frames_yet の観点はフレームになくてよい）", () => {
    expect(check().findings).toEqual([]);
  });

  it.each([
    [
      "コンテナがない観点を指す",
      "viewpoints: [A1, A2]\ntest_types",
      "viewpoints: [A1, A2, Z9]\ntest_types",
      15,
      "コンテナ rules が指す観点 Z9 がない",
    ],
    [
      "テストタイプがない観点を指す",
      "[G1, H3]",
      "[G1, H3, Z9]",
      18,
      "テストタイプ security が指す観点 Z9 がない",
    ],
    ["フレームがない観点を指す", "[G1]\n", "[G1, Z9]\n", 26, "フレーム input が指す観点 Z9 がない"],
    [
      "観点がない要件を指す",
      "[ST-3]",
      "[ST-3, ST-9]",
      5,
      "観点 A2 が指す要件 ST-9 が docs/requirements.md にない",
    ],
    [
      "フレームがないテストファイルを指す",
      "tests: []",
      "tests: [packages/core/src/gone.test.ts]",
      27,
      "フレーム input が指すテストファイル packages/core/src/gone.test.ts がない",
    ],
    [
      "コンテナが受け持たない観点をフレームが使う",
      "[A1, A2]\n    tests",
      "[A1, A2, G1]\n    tests",
      22,
      "フレーム transition が使う観点 G1 を、コンテナ rules が受け持っていない",
    ],
    [
      "テストタイプが受け持たない観点をフレームが使う",
      "[G1]\n",
      "[G1, A1]\n",
      26,
      "フレーム input が使う観点 A1 を、テストタイプ security が受け持っていない",
    ],
    [
      "コンテナが受け持つ観点がそのコンテナのフレームに出てこない",
      "[A1, A2]\n    tests",
      "[A1]\n    tests",
      15,
      "コンテナ rules が受け持つ観点 A2 が、rules のどのフレームにも出てこない",
    ],
    [
      "テストタイプが受け持つ観点がフレームに出てこない",
      "    no_frames_yet: true\n",
      "",
      17,
      "テストタイプ security が受け持つ観点 H3 が、security のどのフレームにも出てこない",
    ],
    [
      "フレームができたのに no_frames_yet が残っている",
      "[G1]\n",
      "[G1, H3]\n",
      9,
      "観点 H3 を使うフレームがあるのに no_frames_yet が残っている（消す）",
    ],
    [
      "1 つの要件を 2 つの観点に書く",
      "[ST-3]",
      "[ST-3, ST-1]",
      5,
      "要件 ST-1 が観点 A1 と A2 にある（主に当たる 1 つに書く）",
    ],
    [
      "requirements が空の観点に checks がない",
      "    checks: 引用が壊れない\n",
      "",
      6,
      "観点 G1 の requirements が空なのに checks がない",
    ],
    [
      "requirements のある観点に checks がある",
      "    requirements: [ST-3]\n",
      "    requirements: [ST-3]\n    checks: 余分\n",
      4,
      "観点 A2 に requirements と checks の両方がある（checks は requirements が空のときだけ書く）",
    ],
    [
      "フレームに container と test_type の両方がある",
      "    test_type: security\n    viewpoints: [G1]\n",
      "    test_type: security\n    container: rules\n    viewpoints: []\n",
      24,
      "フレーム input に container と test_type のどちらか一方だけを書く",
    ],
    [
      "一覧の項目がない（綴りの誤り）",
      "    tests: []\n",
      "    test: []\n",
      24,
      "input の tests がないか、一覧でない",
    ],
  ])("%s", (_name, from, to, line, message) => {
    expect(check(from, to).findings).toContainEqual({ line, message });
  });

  it("フレームがないコンテナとテストタイプを指す", () => {
    expect(check("container: rules", "container: gone").findings).toContainEqual({
      line: 21,
      message: "フレーム transition が指すコンテナ gone がない",
    });
    expect(check("test_type: security", "test_type: gone").findings).toContainEqual({
      line: 25,
      message: "フレーム input が指すテストタイプ gone がない",
    });
  });

  it("要件が docs/requirements.md から消えると、指していた観点の場所を出す", () => {
    const { findings } = check("", "", "- ST-2 約束\n- ST-3 約束\n- ST-10 約束\n");
    expect(findings).toEqual([
      { line: 3, message: "観点 A1 が指す要件 ST-1 が docs/requirements.md にない" },
    ]);
  });

  it("YAML として読めなければ、場所を出して指摘する", () => {
    const { findings } = check("  A2:", "  A1:");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ line: 4 });
    expect(findings[0]?.message).toContain("YAML として読めない");
  });

  it("移していないテストファイルとフレーム、どの観点にも当たらない要件は、返すだけで指摘しない", () => {
    const result = check("", "", `${REQUIREMENTS}- NF-3 約束\n`, [
      ...TESTS,
      "test/layout/panel.layout.ts",
    ]);
    expect(result).toEqual({
      findings: [],
      unassignedTests: ["test/layout/panel.layout.ts"],
      framesWithoutTests: 1,
      unassignedRequirements: ["NF-3"],
    });
  });
});

describe("isFrameTestFile", () => {
  it.each([
    ["packages/web/src/app.test.tsx", true],
    ["test/e2e/routes.test.ts", true],
    ["test/layout/panel.layout.ts", true],
    ["test/vscode/sidebar.vscode.ts", true],
    ["test/layout/serve.ts", false],
    ["packages/core/src/a.ts", false],
  ])("%s は %s", (file, expected) => {
    expect(isFrameTestFile(file)).toBe(expected);
  });
});

describe("check-viewpoints.mjs", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "check-viewpoints-"));
    await execFileAsync("git", ["init", "-q"], { cwd: dir });
    await write("test/viewpoints.yaml", TEXT);
    await write("docs/requirements.md", REQUIREMENTS);
    await write("packages/core/src/a.test.ts", "");
    await write("packages/core/src/b.test.ts", "");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(rel: string, text: string) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }

  /** 一時ディレクトリを根として検査を動かす */
  function run(): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((done) => {
      execFile(
        process.execPath,
        [join(ROOT, "scripts/check-viewpoints.mjs"), dir],
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          done({ code, stdout, stderr });
        },
      );
    });
  }

  it("食い違いがなければ、数とどの観点にも当たらない要件を出して通る", async () => {
    await write("docs/requirements.md", `${REQUIREMENTS}- NF-3 約束\n`);
    const result = await run();
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(
      "どのフレームにも属さないテストファイル 1 件、テストファイルのないフレーム 1 件、どの観点にも当たらない要件 1 件（NF-3）",
    );
  });

  it("食い違いがあれば、ファイルと行を出して落ちる", async () => {
    await rm(join(dir, "packages/core/src/a.test.ts"));
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "test/viewpoints.yaml:23: フレーム transition が指すテストファイル packages/core/src/a.test.ts がない",
    );
  });
});

describe("検査を呼ぶところ", () => {
  it("mise run check・check:pre-review・check:light が check:viewpoints を回す", async () => {
    const mise = await readFile(join(ROOT, "mise.toml"), "utf8");
    const runOf = (task: string) =>
      new RegExp(`^\\[tasks\\.${task}\\]\\n(?:.*\\n)*?run = \\[([^\\]]*)\\]`, "m").exec(mise)?.[1];
    for (const task of ["check", '"check:pre-review"', '"check:light"']) {
      expect(runOf(task)).toContain('"pnpm run check:viewpoints"');
    }
    const scripts = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).scripts;
    expect(scripts["check:viewpoints"]).toBe("node scripts/check-viewpoints.mjs");
  });
});
