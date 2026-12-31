// dg guide <topic>：エージェント向けの手順を出す（CL-5）。本文を組むのは Core の composeGuide（ADR-030）。ここは config を読んで Core の結果を写すだけ

import {
  composeGuide,
  DeguboardError,
  defaultConfig,
  directoryProblem,
  openContext,
  type Config,
  type GuideText,
} from "@deguboard/core";

export { GUIDE_TOPICS, fillPlaceholders, readGuide, readGuideMeta } from "@deguboard/core";
export type { GuideMeta, GuideTopic } from "@deguboard/core";

/**
 * 初期化前でも読めるよう、config が取れなければ既定値で埋める。repoTop は guide.notes の相対パスの基準（初期化前は cwd）。
 * フォルダがないのはパスの誤りなので、設定した値と guide.notes の抜けた手順だと気づけるよう warnings に載せる（t1599）
 */
async function loadGuideConfig(
  cwd: string,
): Promise<{ config: Config; repoTop: string; initialized: boolean; warnings: string[] }> {
  try {
    const ctx = await openContext({ cwd });
    return { config: ctx.config, repoTop: ctx.repo.topLevel, initialized: true, warnings: [] };
  } catch (error) {
    if (
      error instanceof DeguboardError &&
      (error.code === "NOT_INITIALIZED" || error.code === "GIT_ERROR")
    ) {
      const problem = await directoryProblem(cwd);
      return {
        config: defaultConfig(),
        repoTop: cwd,
        initialized: false,
        warnings:
          problem === undefined
            ? []
            : [
                `The guide uses the default settings, without the settings and guide.notes of your board. ${problem}`,
              ],
      };
    }
    throw error;
  }
}

/**
 * sections を省くか空ならトピック全体。節を 1 つか並べて指すと、その節の本文だけを指した順につなぐ（組み方は composeGuide）。
 * dg flow next の guide.command（--section の重ね指定）で同じ本文を読み直せる
 */
export async function renderGuide(
  topic: string,
  cwd: string,
  sections: string | readonly string[] = [],
): Promise<GuideText & { initialized: boolean }> {
  const { config, repoTop, initialized, warnings } = await loadGuideConfig(cwd);
  const guide = await composeGuide(topic, config, repoTop, sections);
  return { ...guide, warnings: [...warnings, ...guide.warnings], initialized };
}
