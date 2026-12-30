import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema, type Config } from "../model/config.js";
import { BRANCH_VALUE_MAX } from "../model/ticket.js";
import {
  composeGuide,
  fillPlaceholders,
  readGuide,
  readGuideNotes,
  readStageGuide,
} from "./guide.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dg-guide-notes-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** guide.notes だけを設定した config */
function configWith(notes: Record<string, string>): Config {
  return configSchema.parse({ guide: { notes } });
}

describe("guide.notes の文書の差し込み（CL-5）", () => {
  it("設定がなければ何も差し込まず、警告もない", async () => {
    expect(await readGuideNotes("work", configSchema.parse({}), root)).toEqual({
      text: "",
      warnings: [],
    });
  });

  it("リポジトリ内のファイルは題名の直後に差し込み、節を出すときは節の見出しの直後に差し込む", async () => {
    await writeFile(join(root, "work-notes.md"), "作業の判断の基準を書く\n");
    const config = configWith({ work: "work-notes.md" });
    const notes = await readGuideNotes("work", config, root);
    expect(notes).toEqual({ text: "作業の判断の基準を書く", warnings: [] });

    // 題名（1 行目）の次の空行を挟んで、差し込んだ文が 3 行目に来る
    const lines = (await readGuide("work", notes.text)).split("\n");
    expect(lines[0]).toBe("# Work (work)");
    expect(lines[2]).toBe("作業の判断の基準を書く");

    const section = await composeGuide("work", config, root, "Before and after claim");
    const sectionLines = section.text.split("\n");
    expect(sectionLines[0]).toBe("## Before and after claim");
    expect(sectionLines[2]).toBe("作業の判断の基準を書く");
    expect(section.warnings).toEqual([]);

    // 節を重ねると指定した順につなぎ、差し込みは最初の節の見出しの直後に 1 度だけ
    const both = await composeGuide("work", config, root, ["Before and after claim", "Flow"]);
    expect(both.sections).toEqual(["Before and after claim", "Flow"]);
    expect(both.section).toBe("Before and after claim");
    expect(both.text.split("\n")[2]).toBe("作業の判断の基準を書く");
    expect(both.text.split("作業の判断の基準を書く")).toHaveLength(2);
    expect(both.text.indexOf("## Flow")).toBeGreaterThan(
      both.text.indexOf("## Before and after claim"),
    );
  });

  it("ファイルがなければ警告を返し、guide は差し込まずに出す", async () => {
    const config = configWith({ work: "missing.md" });
    const notes = await readGuideNotes("work", config, root);
    expect(notes.text).toBe("");
    expect(notes.warnings).toHaveLength(1);
    expect(notes.warnings[0]).toContain("guide.notes.work");

    expect(await readGuide("work", notes.text)).toBe(await readGuide("work"));
    const section = await composeGuide("work", config, root, "Before and after claim");
    expect(section.text).toBe(
      (await composeGuide("work", configSchema.parse({}), root, "Before and after claim")).text,
    );
    expect(section.warnings).toHaveLength(1);
  });

  it("トピック全体は題名の直後に差し込み、節を指さないので section は null", async () => {
    await writeFile(join(root, "work-notes.md"), "作業の判断の基準を書く\n");
    const whole = await composeGuide("work", configWith({ work: "work-notes.md" }), root);
    expect(whole.section).toBeNull();
    expect(whole.topic).toBe("work");
    expect(whole.text.split("\n")[2]).toBe("作業の判断の基準を書く");
    expect(whole.warnings).toEqual([]);
  });

  it("リポジトリの外を指すパスは読まず、警告を返す", async () => {
    for (const rel of ["../outside.md", "/etc/hosts", "."]) {
      const notes = await readGuideNotes("work", configWith({ work: rel }), root);
      expect(notes.text, rel).toBe("");
      expect(notes.warnings[0], rel).toContain("guide.notes.work");
    }
  });

  it("見出し（#）を含むファイルは差し込まず、警告を返す", async () => {
    await writeFile(join(root, "bad.md"), "判断\n## 見出し\n");
    const notes = await readGuideNotes("work", configWith({ work: "bad.md" }), root);
    expect(notes.text).toBe("");
    expect(notes.warnings[0]).toContain("has a heading (#)");
  });

  it("トピックごとに別のファイルを指せ、指していないトピックには差し込まない", async () => {
    await writeFile(join(root, "plan.md"), "計画の基準\n");
    const config = configWith({ plan: "plan.md" });
    expect((await readGuideNotes("plan", config, root)).text).toBe("計画の基準");
    expect(await readGuideNotes("work", config, root)).toEqual({ text: "", warnings: [] });
  });

  it("リポジトリの最上位を指すパスは、外ではなく最上位だと警告する", async () => {
    const notes = await readGuideNotes("work", configWith({ work: "." }), root);
    expect(notes.warnings[0]).toContain("is the repository root");
    expect(notes.warnings[0]).not.toContain("outside the repository");
  });

  it("symlink の先がリポジトリの外なら読まずに警告を返す（相対パスの指定でも同じ）", async () => {
    const repo = join(root, "repo");
    await mkdir(repo);
    await writeFile(join(root, "secret.txt"), "秘密\n");
    await symlink("../secret.txt", join(repo, "link.md"));
    const notes = await readGuideNotes("review", configWith({ review: "link.md" }), repo);
    expect(notes.text).toBe("");
    expect(notes.warnings[0]).toContain("guide.notes.review");
    expect(notes.warnings[0]).toContain("is outside the repository");
  });

  it("symlink の先がリポジトリの中なら、その文書を差し込む", async () => {
    const repo = join(root, "repo");
    await mkdir(repo);
    await writeFile(join(repo, "real.md"), "判断の基準\n");
    await symlink("real.md", join(repo, "link.md"));
    const notes = await readGuideNotes("review", configWith({ review: "link.md" }), repo);
    expect(notes).toEqual({ text: "判断の基準", warnings: [] });
  });

  it("通常のファイルでないもの（ディレクトリ）と大きすぎるファイルは差し込まず、警告を返す", async () => {
    const repo = join(root, "repo");
    await mkdir(join(repo, "dir"), { recursive: true });
    const dir = await readGuideNotes("work", configWith({ work: "dir" }), repo);
    expect(dir.text).toBe("");
    expect(dir.warnings[0]).toContain("is not a regular file");

    await writeFile(join(repo, "big.md"), "x".repeat(64 * 1024 + 1));
    const big = await readGuideNotes("work", configWith({ work: "big.md" }), repo);
    expect(big.text).toBe("");
    expect(big.warnings[0]).toContain("KiB");
  });

  it("見出しの検査はコードブロックの外だけを見る", async () => {
    await writeFile(join(root, "code.md"), "判断\n```sh\n# シェルのコメント\n```\n");
    const notes = await readGuideNotes("work", configWith({ work: "code.md" }), root);
    expect(notes).toEqual({ text: "判断\n```sh\n# シェルのコメント\n```", warnings: [] });
  });
});

describe("独自の段階の手順の文書（workflow.yaml の flow の guide）", () => {
  const stage = (guide: string) => ({ id: "deploy-staging", guide });

  it("リポジトリの中の文書を書いたまま返す（見出しがあってよく、config の値は埋めない）", async () => {
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/deploy.md"), "# Deploy\n\nPush {{git.base_branch}}.\n");
    expect(await readStageGuide(stage("docs/deploy.md"), root)).toEqual({
      text: "# Deploy\n\nPush {{git.base_branch}}.",
      warnings: [],
    });
  });

  it("文書がない・読めない・リポジトリの外のときは、本文を空にして警告を返す", async () => {
    const repo = join(root, "repo");
    await mkdir(join(repo, "dir"), { recursive: true });
    await writeFile(join(root, "secret.txt"), "秘密\n");
    await symlink("../secret.txt", join(repo, "link.md"));
    const tail =
      "so the stage is returned without its steps. Fix the path in workflow.yaml or add the file";
    for (const [rel, problem] of [
      ["missing.md", "file missing.md cannot be read"],
      ["dir", "file dir is not a regular file"],
      ["../secret.txt", "../secret.txt is outside the repository"],
      ["link.md", "link.md is outside the repository"],
      ["/etc/hosts", "/etc/hosts is outside the repository"],
    ] as const) {
      const doc = await readStageGuide(stage(rel), repo);
      expect(doc.text, rel).toBe("");
      expect(doc.warnings, rel).toHaveLength(1);
      expect(doc.warnings[0], rel).toContain(`flow.deploy-staging.guide ${problem}, ${tail}`);
    }
  });
});

describe("コマンドの中の config の値（CL-5）", () => {
  /** コマンドではない、値に文字が続くコード（場所や参照の名前を文の中で見せる所）。ここにないものはコマンドと見なす */
  const PROSE_SPANS = [
    "guide-release.md: {{git.remote}}/<branch>",
    "guide-work.md: {{worktree.root}}/<branch name>",
    "guide-work.md: {{worktree.root}}/<branch name>",
  ];

  /** guide-*.md の全部の、項目を含むコード（1 行のコードと、コードブロックの行） */
  async function codeWithPlaceholders(): Promise<{ file: string; code: string }[]> {
    const dir = new URL("./", import.meta.url);
    const found: { file: string; code: string }[] = [];
    for (const file of (await readdir(dir)).filter((f) => /^guide-.+\.md$/.test(f)).sort()) {
      let fenced = false;
      for (const line of (await readFile(new URL(file, dir), "utf8")).split("\n")) {
        if (/^\s*```/.test(line)) fenced = !fenced;
        const codes = fenced ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
        for (const code of codes) if (code.includes("{{")) found.push({ file, code });
      }
    }
    return found;
  }

  const configOf = (remote: string, base_branch: string, worktreeRoot: string): Config =>
    configSchema.parse({ git: { remote, base_branch }, worktree: { root: worktreeRoot } });

  /** コマンドを sh に読ませ、引数の並びにする。読み手が置き換える `<S>` などは語に直しておく */
  function argvOf(command: string): string[] {
    const line = command.replace(/<[^<>]+>/g, "X");
    const r = spawnSync("sh", ["-c", `printf '%s\\n' ${line}`], { encoding: "utf8" });
    expect(r.stderr, command).toBe("");
    return r.stdout.trimEnd().split("\n");
  }

  it("コマンドの中の項目には印（sh: か dq:）が付いている", async () => {
    // 項目だけのコード（`{{review.mode}}` など）は、今の値を文の中で見せる所
    const unmarked = (await codeWithPlaceholders())
      .filter(({ code }) => /\{\{(?!sh:|dq:)/.test(code) && !/^\{\{[a-z_.]+\}\}$/.test(code))
      .map(({ file, code }) => `${file}: ${code}`);
    expect(
      unmarked,
      "コマンドの中なら {{sh:…}}（二重引用符の中は {{dq:…}}）と書く。文の中で見せる値なら PROSE_SPANS に足す",
    ).toEqual(PROSE_SPANS);
  });

  it("空白や記号のある値でも、すべてのコマンドを sh が同じ引数の並びとして読む", async () => {
    const nasty = { REMOTE: "my $(x) remote", BASE: "it's;`b`", ROOT: '../a "b" & <repo> c' };
    const plain = configOf("REMOTE", "BASE", "ROOT");
    const config = configOf(nasty.REMOTE, nasty.BASE, nasty.ROOT);
    const commands = (await codeWithPlaceholders()).filter(({ code }) => /\{\{(sh|dq):/.test(code));
    expect(commands.length).toBeGreaterThan(0);
    for (const { file, code } of commands) {
      const expected = argvOf(fillPlaceholders(code, plain)).map((arg) =>
        arg.replace(/REMOTE|BASE|ROOT/g, (k) =>
          nasty[k as keyof typeof nasty].replace("<repo>", "X"),
        ),
      );
      expect(argvOf(fillPlaceholders(code, config)), `${file}: ${code}`).toEqual(expected);
    }
  });

  it("worktree.root に空白があれば、audit と release の git worktree のパスを囲む", async () => {
    const config = configOf("origin", "main", "../my trees");
    const audit = (await composeGuide("audit", config, root)).text;
    expect(audit).toContain("`git worktree add --detach '../my trees'/audit-<S> origin/<base>`");
    expect(audit).toContain("`git worktree remove '../my trees'/audit-<S>`");
    const release = (await composeGuide("release", config, root)).text;
    expect(release).toContain(
      "`git worktree add --detach '../my trees'/release-<S> origin/<base>`",
    );
  });

  it("囲む必要のない値はそのまま出し、worktree.root の <repo> は囲む理由に数えない", () => {
    const text = '{{sh:worktree.root}}/x "{{dq:git.remote}}/y" {{sh:git.base_branch}}';
    expect(fillPlaceholders(text, configSchema.parse({}))).toBe(
      '../<repo>.worktrees/x "origin/y" main',
    );
    expect(fillPlaceholders(text, configOf("o", "a<repo>", "../my <repo>"))).toBe(
      `'../my <repo>'/x "o/y" 'a<repo>'`,
    );
  });
});

describe("guide work のブランチ名の案内（ST-3）", () => {
  it("値の長さの上限は claim の検査と同じ定数と合い、自分の ID だけの値をそのまま使うと書いている（t985）", async () => {
    const text = await readGuide("work");
    expect(text).toContain(`up to ${BRANCH_VALUE_MAX} characters`);
    expect(text).toContain("or that is only the ticket's own ID (`t12`), is used as is");
  });
});
