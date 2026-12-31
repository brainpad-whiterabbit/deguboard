// .oxlintrc.json の no-restricted-imports の写しがずれていないことを確かめる（ADR-033）。
// 同じファイルに当たる override は前の制限を上書きするので、狭い override には広い override の patterns を手で写している。
// 片方だけ直すと黙って制限が抜けるので、テストの override が、本体の patterns から相対パスの制限だけを除いた写しであることと、
// core の *-judge.ts の override が、本体の patterns をすべて含むことを見る。
// web の paths も core の入口（package.json の exports）を手で写しているので、揃っていることを見る

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface Override {
  files: string[];
  rules: Record<string, unknown>;
}

/** 行の頭から始まるコメントを除いて読む（.oxlintrc.json は行頭の // だけを使う。行末のコメントは消せず JSON として読めなくなるので書かない） */
async function readConfig(): Promise<{ overrides: Override[] }> {
  const text = await readFile(join(ROOT, ".oxlintrc.json"), "utf8");
  return JSON.parse(text.replaceAll(/^\s*\/\/.*$/gm, "")) as { overrides: Override[] };
}

interface Restriction {
  paths?: { name: string }[];
  patterns: object[];
}

/** files に path を含む override の no-restricted-imports の中身 */
function restrictionOf(overrides: Override[], path: string): Restriction {
  const found = overrides.find((o) => o.files.includes(path));
  if (!found) throw new Error(`${path} の override がない`);
  return (found.rules["no-restricted-imports"] as [string, Restriction])[1];
}

describe(".oxlintrc.json の制限の写し", () => {
  it.each(["server", "vscode", "cli", "web"])(
    "%s のテストの override は、本体の patterns から相対パスの制限（regex）だけを除いて写す",
    async (name) => {
      const { overrides } = await readConfig();
      const main = restrictionOf(overrides, `packages/${name}/**`).patterns;
      expect(restrictionOf(overrides, `packages/${name}/**/*.test.ts`).patterns).toEqual(
        main.filter((p) => !("regex" in p)),
      );
    },
  );

  it("core の *-judge.ts の override は、本体の patterns をすべて写してから制限を足す", async () => {
    const { overrides } = await readConfig();
    const main = restrictionOf(overrides, "packages/core/**").patterns;
    const judge = restrictionOf(overrides, "packages/core/**/*-judge.ts").patterns;
    const gitJudge = restrictionOf(overrides, "packages/core/src/git/*-judge.ts").patterns;
    expect(judge.slice(0, main.length)).toEqual(main);
    expect(gitJudge.slice(0, judge.length)).toEqual(judge);
  });

  // 書き忘れた入口は patterns の否定（!@deguboard/core）に当たり、web からの値の import が黙って通る
  it("web の paths は、core の package.json の exports の入口をすべて並べる", async () => {
    const { overrides } = await readConfig();
    const core = JSON.parse(await readFile(join(ROOT, "packages/core/package.json"), "utf8")) as {
      name: string;
      exports: Record<string, unknown>;
    };
    const entries = Object.keys(core.exports).map((key) => core.name + key.slice(1));
    const names = (restrictionOf(overrides, "packages/web/**").paths ?? []).map((p) => p.name);
    expect(names.toSorted()).toEqual(entries.toSorted());
  });
});
