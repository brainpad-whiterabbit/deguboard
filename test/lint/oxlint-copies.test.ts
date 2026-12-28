// .oxlintrc.json の no-restricted-imports の写しがずれていないことを確かめる（ADR-033）。
// 同じファイルに当たる override は前の制限を上書きするので、狭い override には広い override の patterns を手で写している。
// 片方だけ直すと黙って制限が抜けるので、テストの override が、本体の patterns から相対パスの制限だけを除いた写しであることを見る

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

/** files に path を含む override の no-restricted-imports の patterns */
function patternsOf(overrides: Override[], path: string): object[] {
  const found = overrides.find((o) => o.files.includes(path));
  if (!found) throw new Error(`${path} の override がない`);
  const rule = found.rules["no-restricted-imports"] as [string, { patterns: object[] }];
  return rule[1].patterns;
}

describe(".oxlintrc.json の制限の写し", () => {
  it.each(["server", "vscode", "cli", "web"])(
    "%s のテストの override は、本体の patterns から相対パスの制限（regex）だけを除いて写す",
    async (name) => {
      const { overrides } = await readConfig();
      const main = patternsOf(overrides, `packages/${name}/**`);
      expect(patternsOf(overrides, `packages/${name}/**/*.test.ts`)).toEqual(
        main.filter((p) => !("regex" in p)),
      );
    },
  );
});
