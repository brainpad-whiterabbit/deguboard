// dg lint の References のパスの拾い方と指摘の判定（model/reference-paths.ts）。ファイルも git も読まない

import { describe, expect, it } from "vitest";
import {
  openTicketReferences,
  referencePathCandidates,
  referencePathFindings,
  referencePaths,
} from "./reference-paths.js";

const body = (refs: string, heading = "References") =>
  `## Summary\n\ns\n\n## Acceptance criteria\n\n- [ ] a\n\n## ${heading}\n\n${refs}\n`;
const texts = (refs: string) => referencePaths(body(refs)).map((r) => r.text);

describe("referencePaths", () => {
  it("斜線を含み拡張子か末尾の斜線で終わる語と、斜線がなく決まった拡張子で終わる語をパスとして拾う", () => {
    expect(
      texts(
        [
          "- packages/core/src/commands/setup.ts（lint）",
          "- docs/requirements.md の UI-14",
          "- .github/workflows/publish-extension.yml",
          "- scripts/（新しいスクリプト）",
          "- mise.toml（tasks.gifs）",
          "- README.md, README.ja.md",
          "- .oxfmtrc.json",
          "- packages/cli/src/__snapshots__/guide.test.ts.snap",
        ].join("\n"),
      ),
    ).toEqual([
      "packages/core/src/commands/setup.ts",
      "docs/requirements.md",
      ".github/workflows/publish-extension.yml",
      "scripts/",
      "mise.toml",
      "README.md",
      "README.ja.md",
      ".oxfmtrc.json",
      "packages/cli/src/__snapshots__/guide.test.ts.snap",
    ]);
  });

  it("日本語の区切り（、・括弧）とアンカー・末尾の句点・先頭の ./ を外して読む", () => {
    expect(
      texts(
        [
          "- docs/usage.md・docs/usage.ja.md（Quality gate levels・品質ゲートの段）",
          "- docs/usage.md#write-the-agent-instructions",
          "- 経緯は ./docs/how-it-works.md.",
          "- packages/web/src/pages/config.tsx、packages/web/src/l10n-en.ts",
        ].join("\n"),
      ),
    ).toEqual([
      "docs/usage.md",
      "docs/usage.ja.md",
      "docs/how-it-works.md",
      "packages/web/src/pages/config.tsx",
      "packages/web/src/l10n-en.ts",
    ]);
  });

  it("バッククォートで囲んだコマンド・チケット ID・設定や関数の名前・要件と ADR の番号はパスとみなさない", () => {
    expect(
      texts(
        [
          "- `dg metrics show --help`（retries、tools.errors）、`dg config show`（guide.notes.plan）",
          "- `mise run dg -- ticket show t1` と `git show packages/core/src/x.ts`",
          "- t1036、t1280・t1281",
          "- 要件 RN-10・SY-6・5.10、requirements IT-4",
          "- ticket.update・requireIteration・config.set・lint.require_iteration",
          "- todo/in_progress の扱い、UI/UX",
          "- v1.2.3、e.g.、Node.js",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("括弧の中は斜線のある語だけをパスとして拾い、斜線のない名前は前のパスの説明として拾わない", () => {
    expect(
      texts(
        [
          "- scripts/record-gifs.mjs（retro.gif の見本の出力）",
          "- docs/usage.md（docs/usage.ja.md と同じ節、(README.md) も）、mise.toml",
        ].join("\n"),
      ),
    ).toEqual(["scripts/record-gifs.mjs", "docs/usage.md", "docs/usage.ja.md", "mise.toml"]);
  });

  it("空白のないバッククォートの中は外して読む", () => {
    expect(texts("- `packages/core/src/run/record.ts`（`putReviewRound`）")).toEqual([
      "packages/core/src/run/record.ts",
    ]);
  });

  it("URL・npm のパッケージ・グロブ・占位・絶対パスとホーム・上のディレクトリ・オプションは拾わない", () => {
    expect(
      texts(
        [
          "- 検討：https://claude.ai/artifact/HTG5CZntce1XwBZz7opc39/page.html",
          "- packages/cli/package.json（@modelcontextprotocol/sdk）",
          "- packages/*/package.json、docs/{a,b}.md、<id>/x.md、$HOME/x.md",
          "- /tmp/x.md、~/.claude/settings.json、../other/x.md、--body-file",
        ].join("\n"),
      ),
    ).toEqual(["packages/cli/package.json"]);
  });

  it("コードブロックの中は拾わない", () => {
    expect(texts("```\npackages/a.ts\n```\n- packages/b.ts")).toEqual(["packages/b.ts"]);
  });

  it("斜線のない名前は、同じ行の前のパスのディレクトリと最上位の 2 つを候補にし、行が変われば最上位だけにする", () => {
    const refs = referencePaths(
      body(
        [
          "- packages/core/src/guide/guide-work.md、guide-plan.md",
          "- scripts/、install-vsix.mjs",
          "- CLAUDE.md",
        ].join("\n"),
      ),
    );
    expect(refs.map((r) => r.candidates)).toEqual([
      ["packages/core/src/guide/guide-work.md"],
      ["packages/core/src/guide/guide-plan.md", "guide-plan.md"],
      ["scripts/"],
      ["scripts/install-vsix.mjs", "install-vsix.mjs"],
      ["CLAUDE.md"],
    ]);
  });

  it("パスの直後の (new)（全角の括弧も可）をこれから作るファイルの印として読み、同じパスは 1 つにまとめる", () => {
    const refs = referencePaths(
      body(
        [
          "- packages/core/src/model/new-a.ts (new)",
          "- packages/core/src/model/new-b.ts（new）、packages/core/src/model/old.ts",
          "- packages/core/src/model/old.ts（New ではない）",
          "- packages/core/src/model/new-a.ts",
        ].join("\n"),
      ),
    );
    expect(refs.map((r) => [r.text, r.planned])).toEqual([
      ["packages/core/src/model/new-a.ts", true],
      ["packages/core/src/model/new-b.ts", true],
      ["packages/core/src/model/old.ts", false],
    ]);
  });

  it("References の節がない本文からは何も拾わない", () => {
    expect(referencePaths("## Summary\n\npackages/a.ts\n")).toEqual([]);
  });
});

describe("referencePathFindings", () => {
  const existing = new Set([
    "packages/core/src/commands/setup.ts",
    "scripts",
    "mise.toml",
    "packages/core/src/guide/guide-work.md",
    "packages/core/src/guide/guide-plan.md",
  ]);
  const refs = [
    "- packages/core/src/commands/setup.ts",
    "- packages/core/src/commands/gone.ts、packages/core/src/model/made.ts (new)",
    "- scripts/、mise.toml、CLAUDE.md",
    "- packages/core/src/guide/guide-work.md、guide-plan.md",
    "- `dg lint --help`、t1290",
  ].join("\n");

  it("todo・in_progress・review のチケットで、印のないパスのどの候補もないものを、チケットごとに 1 件にまとめて指摘する", () => {
    const findings = referencePathFindings(
      openTicketReferences([
        { id: "t1", status: "todo", body: body(refs) },
        { id: "t2", status: "in_progress", body: body("- docs/none.md", "参考") },
        { id: "t3", status: "review", body: body("- mise.toml") },
      ]),
      existing,
    );
    expect(findings.map((f) => [f.ticket, f.missing])).toEqual([
      ["t1", ["packages/core/src/commands/gone.ts", "CLAUDE.md"]],
      ["t2", ["docs/none.md"]],
    ]);
    expect(findings[0]?.code).toBe("lint_reference_missing");
    expect(findings[0]?.message).toBe(
      "## References names paths that are not in the repository: packages/core/src/commands/gone.ts, CLAUDE.md. Fix the path, or write (new) right after a path that the ticket will create",
    );
  });

  it("done・abandoned のチケットと、References のないチケットは指摘しない", () => {
    expect(
      referencePathFindings(
        openTicketReferences([
          { id: "t1", status: "done", body: body("- docs/none.md") },
          { id: "t2", status: "abandoned", body: body("- docs/none.md") },
          { id: "t3", status: "todo", body: "## Summary\n\ndocs/none.md\n" },
        ]),
        existing,
      ),
    ).toEqual([]);
  });

  it("解析するのは todo・in_progress・review のチケットだけで、1 件ずつ ID とパスを返す", () => {
    const refs = openTicketReferences([
      { id: "t1", status: "todo", body: body("- a/b.md") },
      { id: "t2", status: "done", body: body("- d/e.md") },
      { id: "t3", status: "review", body: "## Summary\n\ns\n" },
    ]);
    expect(refs.map((t) => [t.id, t.paths.map((r) => r.text)])).toEqual([
      ["t1", ["a/b.md"]],
      ["t3", []],
    ]);
  });

  it("あるかを調べる候補は、指摘するチケットのものだけを重ねずに返す", () => {
    expect(
      referencePathCandidates(
        openTicketReferences([
          { id: "t1", status: "todo", body: body("- a/b.md、c.md\n- a/b.md") },
          { id: "t2", status: "done", body: body("- d/e.md") },
        ]),
      ),
    ).toEqual(["a/b.md", "a/c.md", "c.md"]);
  });
});
