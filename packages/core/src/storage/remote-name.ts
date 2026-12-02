// config のデータの置き場所（データのリモートの名前か URL git.data_remote（省けば git.remote）とデータのブランチ名 git.data_branch）だけを読む（t770）。
// Stop のフックが dg の外の変更を確かめるために、ストアを開かずに使う。
// Store.open と同じ読み方（config-file.ts）で、チームの config.yaml を既定値に、個人の config.yaml を重ねる（読めない値の警告は捨てる）。
// チケット・Plan・Epic・Iteration・Run のファイルは読まない。
// ストアを開かずにリモートを決めるのはここの resolveConfigDataRemote だけ。今の経路（commands/context.ts の storelessContext）は静的に、
// 速い経路（fast-hook.ts）は yaml・zod を静的に読まないように動的に読む（t803）。
// 名前の決め方そのものは model/config.ts の dataRemoteNameOf（openContext も呼ぶ）で、ここは読んだ config をそれに渡すだけ

import path from "node:path";
import { resolveDataRemote, type GitRepo, type RepoPaths } from "../git/repo.js";
import { dataTargetOf, overlayLocalConfig, type DataTarget } from "../model/config.js";
import { loadLocalConfig, loadTeamConfig } from "./config-file.js";
import { CONFIG_FILE, LOCAL_CONFIG_FILE } from "./paths.js";

/**
 * config のデータのリモートの名前とデータのブランチ名（個人 > チーム > 既定 の順。どれも個人で上書きできる項目）。ストアを開かずに読む。
 * 製品のコードは resolveConfigDataRemote から呼ぶ。export するのは、git にないリモートの名前でも config の読み方（個人の設定の重ね方）を
 * 確かめられるように、テスト（git/outside.test.ts）が直接呼ぶため
 */
export async function readDataTarget(dataDir: string, localDir: string): Promise<DataTarget> {
  const [team, local] = await Promise.all([
    loadTeamConfig(path.join(dataDir, CONFIG_FILE)),
    loadLocalConfig(path.join(localDir, LOCAL_CONFIG_FILE)),
  ]);
  return dataTargetOf(overlayLocalConfig(team.config, local.raw).config);
}

/**
 * config のデータの置き場所を読み、その値（名前か URL）を結んだリモートの名前、結べなければ（なしにしたときも）null を dataRemote に入れる。
 * ストアを開かずに読む。
 * 読むだけではない：値が URL で、同じリポジトリを指すリモートが手元になければ、git remote add でリモートを足し、dg の印を git config に書く
 * （openContext の repo.dataRemote・repo.dataBranch と同じ決め方。git/repo.ts の resolveDataRemote）。
 * 読むだけの経路（Stop のフックの速い経路・storelessContext）から呼んでも足すので、足さずに決めるときは git/repo.ts の findDataRemote を使う
 */
export async function resolveConfigDataRemote(
  paths: RepoPaths,
): Promise<Pick<GitRepo, "dataRemote" | "dataBranch">> {
  const target = await readDataTarget(paths.dataDir, paths.localDir);
  return {
    // データのリモートをなしにした（git.data_remote が none）ときは、git に聞かずに null
    dataRemote: target.remote === null ? null : await resolveDataRemote(paths, target.remote),
    dataBranch: target.branch,
  };
}
