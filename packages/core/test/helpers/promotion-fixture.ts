// 長く続くブランチの統合（from を to へ入れる）のテストが使う、origin のブランチを進める手順

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { git, type Fixture } from "./git-fixture.js";

/** branch の先端に、file を content にしたコミットを積んで origin へ push する（checkout は main に戻す）。積んだ先端を返す */
export async function pushFileOn(
  f: Fixture,
  branch: string,
  file: string,
  content: string,
): Promise<string> {
  await git(f.cloneA, ["fetch", "-q", "origin"]);
  await git(f.cloneA, ["checkout", "-q", "--detach", `origin/${branch}`]);
  await writeFile(path.join(f.cloneA, file), content);
  await git(f.cloneA, ["add", file]);
  await git(f.cloneA, ["commit", "-q", "-m", `${branch}: ${file}`]);
  await git(f.cloneA, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  const tip = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
  await git(f.cloneA, ["checkout", "-q", "main"]);
  return tip;
}

/** 長く続くブランチ develop を、main の今の先端に作って push する */
export async function developFromMain(f: Fixture): Promise<void> {
  await git(f.cloneA, ["push", "-q", "origin", "main:refs/heads/develop"]);
}

/** origin の main に develop をマージコミットで入れて push する。amend は、マージコミットに足す変更（file を content に） */
export async function mergeDevelopIntoMain(f: Fixture, amend?: { file: string; content: string }) {
  await git(f.cloneA, ["fetch", "-q", "origin"]);
  await git(f.cloneA, ["checkout", "-q", "--detach", "origin/main"]);
  await git(f.cloneA, ["merge", "-q", "--no-ff", "-m", "develop を統合", "origin/develop"]);
  if (amend) {
    await writeFile(path.join(f.cloneA, amend.file), amend.content);
    await git(f.cloneA, ["add", amend.file]);
    await git(f.cloneA, ["commit", "-q", "--amend", "--no-edit"]);
  }
  await git(f.cloneA, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  await git(f.cloneA, ["checkout", "-q", "main"]);
}
