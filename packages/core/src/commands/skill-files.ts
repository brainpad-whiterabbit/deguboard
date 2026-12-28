// dg が配る Skill の中身と、入れてある Skill が今の dg のものと違うか・古いかの判定（AG-2）。
// dg skill install（CLI）が書くか残すかを決めるのも、dg hooks check・dg next・dg brief が古い Skill を知らせるのも、
// VS Code 拡張が起動時に古い Skill を更新するのも、ここの skillStateOf を通す（判定を 2 つ持たない）。
// 入れていない同梱の Skill を案内するのは拡張だけで（findMissingSkills）、警告は足りない Skill を知らせない。
// dg setup check（setup-check.ts）は、Skill が入っているかと古いかを skillInstallStateOf で見る（古いかの数え方は警告と同じ staleSkillsIn）。
// 警告と拡張は、そのうえで印の版を比べ（skillAgeOf）、今の dg より新しい版の dg が書いた Skill を古いと言わず、戻さない（ADR-030）。
// Skill を書くのも、dg skill install と拡張で同じ writeSkillFiles を通し、リポジトリに書いた Skill の無視の行も同じ ignoreSkills で足す。
// dg skill install と dg skill uninstall の判定と書き込みと警告の組み立て（installSkill・skillInstallWarnings・uninstallSkill・skillUninstallWarnings）もここに置き、CLI（program.ts）は引数と結果を写すだけにする（入口にロジックを書かない）。
// 公開（commands/index.ts）は入口が呼ぶものだけにする。判定の部品（skillStateOf・skillAgeOf・findStaleSkills・staleSkillWarnings）はここのテストが直接引く。
// Skill の組み立て（buildSkills）は guide を読むので、1 回の操作で 1 回にし、組み立てたものを部品に渡して使い回す（拡張の起動時の更新と案内も 1 回）。
// 名前・説明・引数の案内は guide の frontmatter から、冒頭の 1 文は SKILL_SUMMARY の en から、本文は SKILL_TEMPLATE から作る。
// 雛形をファイルにせず定数にするのは、束ねた配置（拡張の extension.cjs・同梱の dg.mjs）でも置き場所を合わせずに読めるようにするため

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  agentSkillPlaceGroups,
  agentSkillPlaces,
  DEFAULT_SKILL_AGENT,
  skillDirsOf,
  type AgentEnv,
  type SkillPlace,
} from "../agents/index.js";
import { coreVersion } from "../bundle-layout.js";
import { ensureIgnoreLines, resolveRepoPaths, trackedFiles } from "../git/index.js";
import { readGuide, readGuideMeta } from "../guide/guide.js";
import { GUIDE_TOPICS, type GuideTopic } from "../guide/topics.js";
import { shellQuote } from "../shell-quote.js";
import { stringify as stringifyYaml } from "yaml";
import { DG_PATH_NOTE_EN, skillSummary } from "./ask.js";

/** SKILL.md の本文の雛形。Skill は手順を持たず、dg guide を読ませるだけにする（正本は guide-*.md。CL-5） */
const SKILL_TEMPLATE = `# {{title}}

{{summary}}

Run \`dg guide {{topic}}\` first, and advance the target below by the steps it prints. This Skill holds no steps. The source of the steps is bundled with dg and matches its version.

- Always call \`dg\` with \`--json --actor agent\` (for example \`dg --json --actor agent ticket show t12\`). You identify as the agent. If an operation is refused (\`TRANSITION_REJECTED\`), ask a human to do it
- Read and write tickets only with \`dg\`. Do not edit the data files (under \`.git/deguboard/\`) directly
- {{dgPathNote}}

Target: $ARGUMENTS

If the target is empty, follow the "Deciding the target" section of the steps.
`;

/**
 * frontmatter の直後に置く印。書いた dg の版と、本文（印の行を除く）の sha256 を持つ。
 * ハッシュで手を加えたかを、版で今の dg より古いか新しいかを見分ける。版のない印は、版を書く前の dg が書いたもの。
 * 版を印と別の行に書かないのは、版を知らない前の拡張が、手を加えていない違う Skill と読んで上書きするため。
 * 印の行を変えれば、前の拡張は手を加えたものと読んで残す
 */
const MARKER = /^<!-- dg skill (?:v(\d+\.\d+\.\d+)\S* )?sha256:([0-9a-f]{64}) -->\n/m;

/** 印の版（major.minor.patch）とハッシュ。印がなければ undefined */
function markerOf(text: string): { version: string | undefined; hash: string } | undefined {
  const match = MARKER.exec(text);
  return match ? { version: match[1], hash: match[2]! } : undefined;
}

export interface SkillFile {
  /** Skill の名前（dg<トピック>）。置き場所は <Skill のディレクトリ>/<名前>/SKILL.md */
  name: string;
  topic: GuideTopic;
  /** 印を含む SKILL.md の中身 */
  content: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * frontmatter に description を持つトピックごとに SKILL.md を作る。印に書く版（version）は、省くと core の版。
 * 束ねた VS Code 拡張は core の版を読めないので、ビルドで埋めた版を渡す。読めない版（空など）は印に書かない
 */
export async function buildSkills(version?: string): Promise<SkillFile[]> {
  const mine = version ?? (await coreVersion());
  const tag = /^\d+\.\d+\.\d+\S*$/.test(mine) ? `v${mine} ` : "";
  const skills: SkillFile[] = [];
  for (const topic of GUIDE_TOPICS) {
    const meta = await readGuideMeta(topic);
    if (!meta.description) continue;
    const name = `dg${topic}`;
    const title = /^# (.+)$/m.exec(await readGuide(topic))?.[1] ?? name;
    const frontmatter = stringifyYaml(
      { name, description: meta.description, "argument-hint": meta["argument-hint"] ?? "" },
      { lineWidth: 0 },
    );
    const body = SKILL_TEMPLATE.replaceAll("{{title}}", title)
      .replaceAll("{{topic}}", topic)
      .replaceAll("{{summary}}", skillSummary(name, "en"))
      .replaceAll("{{dgPathNote}}", DG_PATH_NOTE_EN);
    // 整形（mise run format）で変わらない形にする。ハッシュは印の行を除いた中身から求める
    const unmarked = `---\n${frontmatter}---\n\n\n${body}`;
    skills.push({
      name,
      topic,
      content: `---\n${frontmatter}---\n\n<!-- dg skill ${tag}sha256:${sha256(unmarked)} -->\n\n${body}`,
    });
  }
  return skills;
}

/**
 * 入れてある SKILL.md と今の dg の Skill の関係。版は見ない（新旧は skillAgeOf）。
 * missing は入れていない、current は今の dg のものと中身が同じ（印の版だけが違うものも含む）、
 * stale は手を加えていないが今の dg のものと中身が違う（dg skill install が上書きする）、
 * edited は手を加えてあって今の dg のものと違う（dg skill install は残し、--force で上書きする）
 */
export type SkillState = "missing" | "current" | "stale" | "edited";

/** 印があり、印を除いた中身のハッシュが印と一致すれば、手を加えていない */
function isUnmodified(text: string): boolean {
  const marker = markerOf(text);
  return marker !== undefined && sha256(text.replace(MARKER, "")) === marker.hash;
}

/**
 * 入れてある SKILL.md の中身（なければ undefined）を、今の dg の Skill と比べる。
 * 手を加えておらず本文のハッシュが同じなら、印の版が違っても current（版を上げただけで本文の変わらない Skill を、古いと知らせも書き直しもしない）
 */
export function skillStateOf(current: string | undefined, skill: SkillFile): SkillState {
  if (current === undefined) return "missing";
  if (current === skill.content) return "current";
  if (!isUnmodified(current)) return "edited";
  return hasCurrentBody(current, skill) ? "current" : "stale";
}

/** 入れてある SKILL.md の印のハッシュが、今の dg の Skill の印と同じか（手を加えたものなら、今の本文をもとに手を加えたもので、古くはない） */
function hasCurrentBody(current: string, skill: SkillFile): boolean {
  const base = markerOf(current)?.hash;
  return base !== undefined && base === markerOf(skill.content)?.hash;
}

/**
 * 入れてある SKILL.md を書いた dg の版が、今の dg より古いか・同じか・新しいか。major.minor.patch だけを比べる。
 * 印に版のないもの（版を書く前の dg が書いた）と印のないものは older。今の dg の版が読めないときも older（中身の違いだけで見ていた前の扱いに戻る）
 */
export type SkillAge = "older" | "same" | "newer";

export function skillAgeOf(current: string, skill: SkillFile): SkillAge {
  const parts = (text: string) => markerOf(text)?.version?.split(".").map(Number);
  const theirs = parts(current);
  const mine = parts(skill.content);
  if (theirs === undefined || mine === undefined) return "older";
  for (let i = 0; i < 3; i++)
    if (theirs[i] !== mine[i]) return theirs[i]! < mine[i]! ? "older" : "newer";
  return "same";
}

/**
 * 置き場所ごとの、今の dg のものと中身が違う Skill。今の dg より新しい版の dg が書いたものは入れない
 * （古いのは今の dg の方で、知らせても書き換えても、新しい dg と書き換え合うだけになる）
 */
export interface StaleSkills extends SkillPlace {
  /** 古い版の dg が書いた、手を加えていない Skill の名前。dg skill install で更新できる */
  stale: string[];
  /** 古い版の dg が書いた、手を加えてある Skill の名前。dg skill install は残し、--force で上書きする */
  edited: string[];
  /** 今の dg と同じ版の dg が書いたが中身の違う、手を加えていない Skill の名前（版を上げずに Skill を変えた開発中の dg）。どちらが新しいかは分からない */
  sameVersion: string[];
  /** sameVersion のうち、手を加えてあるもの */
  sameVersionEdited: string[];
}

/** 同じディレクトリの置き場所を 1 つにする（先に出たものを残す）。リポジトリがホームディレクトリのときと、個人の置き場所を複数のフォルダから見るとき */
function uniquePlaces(places: readonly SkillPlace[]): SkillPlace[] {
  const seen = new Set<string>();
  return places.filter((p) => {
    if (seen.has(p.dir)) return false;
    seen.add(p.dir);
    return true;
  });
}

/**
 * 置き場所（dir）に入れてある、names の Skill の SKILL.md の中身（名前から中身へ）。読めないものは入っていないとみなして入れない。
 * 古い Skill（staleSkillsIn）と足りない Skill（findMissingSkills）は、どちらもここで置き場所を読む（読み方を 2 つ持たない）
 */
async function readInstalledSkills(
  dir: string,
  names: readonly string[],
): Promise<Map<string, string>> {
  const read = await Promise.all(
    names.map((name) =>
      readFile(join(dir, name, "SKILL.md"), "utf8").then(
        (text) => [name, text] as const,
        () => undefined,
      ),
    ),
  );
  return new Map(read.filter((r) => r !== undefined));
}

/**
 * 置き場所ごとに、入れてある dg の Skill のうち今の dg のもの（skills）と違うものを返す。
 * 違うものがない置き場所は返さない。入れていない Skill は数えない（足りない Skill は VS Code 拡張だけが案内する。findMissingSkills）。
 * 今の本文をもとに手を加えた Skill（印のハッシュが今の dg のものと同じ）も数えない。古くはなく、知らせても毎回同じ警告が出続けるだけになる。
 * 今の dg より新しい版の dg が書いた Skill も数えない。古い版と同じ版は分けて返す（skillAgeOf）。
 * 印を消した Skill はもとの版が分からないので、古いものとして edited に入れる
 */
async function staleSkillsIn(
  places: readonly SkillPlace[],
  skills: readonly SkillFile[],
): Promise<StaleSkills[]> {
  const found: StaleSkills[] = [];
  for (const place of uniquePlaces(places)) {
    const names: Omit<StaleSkills, keyof SkillPlace> = {
      stale: [],
      edited: [],
      sameVersion: [],
      sameVersionEdited: [],
    };
    const installed = await readInstalledSkills(
      place.dir,
      skills.map((s) => s.name),
    );
    for (const skill of skills) {
      const current = installed.get(skill.name);
      const state = skillStateOf(current, skill);
      if (current === undefined || (state !== "stale" && state !== "edited")) continue;
      if (state === "edited" && hasCurrentBody(current, skill)) continue;
      const age = skillAgeOf(current, skill);
      if (age === "newer") continue;
      const unmodified = state === "stale";
      if (age === "older") (unmodified ? names.stale : names.edited).push(skill.name);
      else (unmodified ? names.sameVersion : names.sameVersionEdited).push(skill.name);
    }
    if (Object.values(names).some((n) => n.length > 0)) found.push({ ...place, ...names });
  }
  return found;
}

/**
 * リポジトリ（topLevel の下）と個人（env の HOME の下）の Skill のディレクトリを見て、入れてある dg の Skill のうち今の dg のものと違うものを返す
 * （数え方は staleSkillsIn）。topLevel を省くと個人の置き場所だけを見る（リポジトリの外）
 */
export async function findStaleSkills(query: {
  topLevel?: string | undefined;
  env: AgentEnv;
}): Promise<StaleSkills[]> {
  return staleSkillsIn(agentSkillPlaces(query), await buildSkills());
}

/** dg の Skill の入り方（dg setup check が見る） */
export interface SkillInstallState {
  /** dg の Skill が 1 つ以上入っている置き場所 */
  installed: SkillPlace[];
  /** 今の dg のものと違う Skill のある置き場所（数え方は staleSkillsIn） */
  stale: StaleSkills[];
}

/**
 * リポジトリ（topLevel の下）と個人（env の HOME の下）の置き場所を見て、dg の Skill が入っているかと、入れてあるものが古いかを返す。
 * 読むだけで何も書かない。topLevel を省くと個人の置き場所だけを見る
 */
export async function skillInstallStateOf(query: {
  topLevel?: string | undefined;
  env: AgentEnv;
}): Promise<SkillInstallState> {
  const skills = await buildSkills();
  const names = skills.map((s) => s.name);
  const places = uniquePlaces(agentSkillPlaces(query));
  const installed: SkillPlace[] = [];
  for (const place of places)
    if ((await readInstalledSkills(place.dir, names)).size > 0) installed.push(place);
  return { installed, stale: await staleSkillsIn(places, skills) };
}

/** 1 つの Skill のディレクトリに dg の Skill を書いた結果 */
export interface SkillWriteResult {
  /** 新しく書いた Skill の名前 */
  written: string[];
  /** 手を加えていないので最新の中身で上書きした Skill（force で上書きしたものも含む） */
  updated: string[];
  /** すでに最新だった Skill */
  unchanged: string[];
  /** 手を加えてあるので残した Skill。force で上書きする */
  conflicts: string[];
  /** dryRun のときは、書くことになる SKILL.md の絶対パスと中身。それ以外は空の配列 */
  files: Array<{ name: string; path: string; content: string }>;
}

/**
 * dir（Skill のディレクトリ）に dg の Skill を書く。dg skill install（CLI）と、VS Code 拡張が起動時に古い Skill を更新するのが、ここを通す。
 * 手を加えていない Skill は今の dg の中身で上書きし、手を加えたものは force がなければ残す。
 * 版は見ない。dg skill install は人が打つ操作なので、新しい版の dg が書いた Skill も、打った dg のものにする（版で止めるのは、自動で書く拡張だけ）。
 * names を渡すと、その名前の Skill だけを扱う（拡張は起動時の更新では入れてある古い Skill だけを渡し、入れていない Skill は人が案内の Install を選んだときだけ渡す）。dryRun なら書かずに中身を返す。
 * skills は呼び出し側がすでに組み立てた Skill（省くとここで組み立てる）
 */
export async function writeSkillFiles(
  dir: string,
  options: {
    force: boolean;
    dryRun?: boolean;
    names?: readonly string[];
    skills?: readonly SkillFile[];
  },
): Promise<SkillWriteResult> {
  const result: SkillWriteResult = {
    written: [],
    updated: [],
    unchanged: [],
    conflicts: [],
    files: [],
  };
  const skills = (options.skills ?? (await buildSkills())).filter(
    (s) => options.names === undefined || options.names.includes(s.name),
  );
  for (const skill of skills) {
    const path = join(dir, skill.name, "SKILL.md");
    const current = await readFile(path, "utf8").catch(() => undefined);
    const state = skillStateOf(current, skill);
    if (state === "current") {
      result.unchanged.push(skill.name);
      continue;
    }
    if (state === "edited" && !options.force) {
      result.conflicts.push(skill.name);
      continue;
    }
    if (options.dryRun) result.files.push({ name: skill.name, path, content: skill.content });
    else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, skill.content, "utf8");
    }
    (state === "missing" ? result.written : result.updated).push(skill.name);
  }
  return result;
}

/**
 * リポジトリの置き場所（dir）の親の .gitignore（agent の設定のディレクトリの .gitignore）に、names の Skill ごとの無視の行（skills/<名前>/）がなければ足す。
 * Skill は各自が入れるものなので、リポジトリに書いたら追跡させない（AG-2）。dg skill install と、拡張の案内の Install（installMissingSkills）が通す。
 * dg で始まる名前で括らず名前ごとに書くのは、利用者が自分で作った dg で始まる Skill まで無視しないため（t804）。足した .gitignore の絶対パスを返し、足さなければ null
 */
export async function ignoreSkills(dir: string, names: readonly string[]): Promise<string | null> {
  const file = join(dirname(dir), ".gitignore");
  return (await ensureIgnoreLines(
    file,
    names.map((name) => `${basename(dir)}/${name}/`),
  ))
    ? file
    : null;
}

/**
 * VS Code 拡張の足りない Skill の案内で、人が Install を選んだときに names の Skill を place に書く（writeSkillFiles。手を加えた Skill は残す）。
 * リポジトリの置き場所では、書いた Skill の無視の行を ignoreSkills で足す（dg skill install と同じ。t926）。個人の置き場所は .gitignore を書かない。
 * ignoreFile は足した .gitignore の絶対パスで、足さなければ null
 */
export async function installMissingSkills(
  place: SkillPlace,
  options: { names: readonly string[]; skills?: readonly SkillFile[] },
): Promise<SkillWriteResult & { ignoreFile: string | null }> {
  const result = await writeSkillFiles(place.dir, { force: false, ...options });
  const written = [...result.written, ...result.updated];
  const ignoreFile =
    place.scope === "project" && written.length > 0 ? await ignoreSkills(place.dir, written) : null;
  return { ...result, ignoreFile };
}

/** 置き場所ごとの、VS Code 拡張が更新した Skill と、手を加えてあるので残した古い Skill */
export interface RefreshedSkills extends SkillPlace {
  /** 古い版の dg が書いた手を加えていない Skill のうち、今の dg のもので上書きした Skill の名前 */
  updated: string[];
  /** 古い版の dg が書いた、手を加えてある Skill の名前。書き換えず、dg skill install --force で上書きできることを知らせる */
  edited: string[];
}

/** 廃止した Skill と、手を加えていないとみなす中身の sha256。一致すれば消し、違えば残して知らせる */
const RETIRED_SKILLS: Record<string, string[]> = {
  deguboard: ["490a7544e6cb3b3c697b76113bd496fb7b2dd9e531e87762b08b83e5cd4e3606"],
};

/**
 * dir（Skill のディレクトリ）に残っている廃止済みの Skill を片付ける（dg skill install）。
 * 手を加えていないものは消して retired に、手を加えたものは残して retiredKept に返す。dryRun なら消さずに同じ分け方を返す
 */
export async function removeRetiredSkills(
  dir: string,
  options: { dryRun?: boolean } = {},
): Promise<{ retired: string[]; retiredKept: string[] }> {
  const result: { retired: string[]; retiredKept: string[] } = { retired: [], retiredKept: [] };
  for (const [name, hashes] of Object.entries(RETIRED_SKILLS)) {
    const path = join(dir, name, "SKILL.md");
    const current = await readFile(path, "utf8").catch(() => undefined);
    if (current === undefined) continue;
    if (!hashes.includes(sha256(current))) {
      result.retiredKept.push(name);
      continue;
    }
    if (!options.dryRun) {
      await rm(path);
      // ほかのファイルを置いていればフォルダは残す
      await rmdir(dirname(path)).catch(() => undefined);
    }
    result.retired.push(name);
  }
  return result;
}

export interface SkillInstallResult {
  /** project（リポジトリの Skill のディレクトリ）か personal（ホームディレクトリの下の Skill のディレクトリ）。エージェントの製品の呼び名に合わせる */
  scope: "project" | "personal";
  /** Skill を置いたディレクトリの絶対パス */
  dir: string;
  /** 新しく書いた Skill の名前 */
  written: string[];
  /** 手を加えていないので最新の中身で上書きした Skill（--force で上書きしたものも含む） */
  updated: string[];
  /** すでに最新だった Skill */
  unchanged: string[];
  /** 手を加えてあるので残した Skill。--force で上書きする */
  conflicts: string[];
  /** 消した廃止済みの Skill */
  retired: string[];
  /** 手を加えてあるので残した廃止済みの Skill */
  retiredKept: string[];
  /** --dry-run のとき true。書かず消さずに、書く（書いた・更新した）ことになる Skill の置き先と中身を files に返す */
  dryRun: boolean;
  /** --dry-run のときは、書くことになる SKILL.md の絶対パスと中身。それ以外は空の配列 */
  files: Array<{ name: string; path: string; content: string }>;
  /** この実行で dg の Skill を無視する行を足した .gitignore の絶対パス。足さなかった（すでにある・personal・--dry-run）なら null */
  ignoreFile: string | null;
  /** git が追跡している dg の Skill のファイル（リポジトリの最上位からの相対パス）。無視の行が効かないので警告する。personal は空 */
  tracked: string[];
}

/**
 * dg skill install：dg guide を読む薄い Skill を段階ごとに置く（AG-2）。置き場所は既定のエージェント（DEFAULT_SKILL_AGENT）の Adapter の skillDirs が決め、
 * ask が Skill の有無を見る先と同じになる（AG-5）。
 * scope が project なら cwd を含むリポジトリの最上位、personal ならホームディレクトリ（env の HOME、空か未設定なら OS のホーム）の下。
 * 手を加えていない Skill は最新の中身で上書きし、手を加えたものは force がなければ残す（writeSkillFiles）。廃止した Skill は removeRetiredSkills で片付ける。
 * project では、Skill は各自が入れるものなので、実行のたびに Skill のディレクトリの親の .gitignore に dg が入れる Skill ごとの無視の行（skills/<名前>/）がなければ足す（--dry-run では書かない）。
 * 無視の行（ignoreSkills）と追跡済みの検出は dg が入れる Skill の名前だけを見る。dg で始まる名前で括ると、利用者が自分で作った dg で始まる Skill まで無視し、git rm --cached を案内してしまう（t804）。
 * 廃止した Skill（RETIRED_SKILLS）の行は足さない。新しく入れることはなく、残っていれば消すか利用者に任せる
 */
export async function installSkill(options: {
  cwd: string;
  scope: "project" | "personal";
  env: AgentEnv;
  force: boolean;
  /** true なら何も書かず消さず、書く先と中身だけを返す */
  dryRun?: boolean;
}): Promise<SkillInstallResult> {
  const { dir, topLevel } = await skillDirFor(options);
  const dryRun = options.dryRun ?? false;
  const result: SkillInstallResult = {
    scope: options.scope,
    dir,
    written: [],
    updated: [],
    unchanged: [],
    conflicts: [],
    retired: [],
    retiredKept: [],
    dryRun,
    files: [],
    ignoreFile: null,
    tracked: [],
  };
  const skills = await buildSkills();
  if (topLevel !== undefined) {
    if (!dryRun)
      result.ignoreFile = await ignoreSkills(
        dir,
        skills.map((s) => s.name),
      );
    const names = new Set(skills.map((s) => s.name));
    const prefix = `${relative(topLevel, dir).split(sep).join("/")}/`;
    result.tracked = (await trackedFiles(topLevel, dir)).filter((p) => {
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      return p.startsWith(prefix) && slash !== -1 && names.has(rest.slice(0, slash));
    });
  }
  Object.assign(result, await writeSkillFiles(dir, { force: options.force, dryRun, skills }));
  Object.assign(result, await removeRetiredSkills(dir, { dryRun }));
  return result;
}

/** dg skill install と dg skill uninstall が Skill を書く・消す置き場所。既定のエージェントの Adapter の skillDirs が決める */
async function skillDirFor(options: {
  cwd: string;
  scope: "project" | "personal";
  env: AgentEnv;
}): Promise<{ dir: string; topLevel: string | undefined }> {
  const dirs = skillDirsOf(DEFAULT_SKILL_AGENT);
  if (!dirs) throw new Error(`The ${DEFAULT_SKILL_AGENT} Adapter has no Skill directory`);
  const topLevel =
    options.scope === "personal" ? undefined : (await resolveRepoPaths(options.cwd)).topLevel;
  return {
    dir: topLevel === undefined ? dirs.personal(options.env) : dirs.project(topLevel),
    topLevel,
  };
}

export interface SkillUninstallResult {
  /** project（リポジトリの Skill のディレクトリ）か personal（ホームディレクトリの下の Skill のディレクトリ） */
  scope: "project" | "personal";
  /** Skill を消したディレクトリの絶対パス */
  dir: string;
  /** 消した（--dry-run では消すことになる）dg の Skill の名前。廃止した Skill と、--force で消した手を加えた Skill も含む */
  removed: string[];
  /** 手を加えてあるので残した dg の Skill の名前。--force で消す */
  kept: string[];
  /** --dry-run のとき true。何も消さない */
  dryRun: boolean;
}

/**
 * dg skill uninstall：dir に入れてある dg が配る Skill（今の dg が配るものと、廃止した Skill（RETIRED_SKILLS））の SKILL.md を消す（AG-2）。
 * 名前で選ぶので、dg で始まる名前でも dg が配らない Skill（利用者が自分で作ったもの）には触れない（t804 と同じ）。
 * 手を加えていないかは、今の dg が配る Skill は印のハッシュ（どの版の dg が書いたものでも見分けられる）で、廃止した Skill は配っていたときの中身のハッシュで見る。
 * 手を加えたものは force がなければ残して kept に返す。消すのは SKILL.md だけで、ほかのファイルを置いた Skill のフォルダは残す（利用者のファイル）。
 * ignoreSkills が無視の行を足す .gitignore（agent の設定のディレクトリの .gitignore）は書き換えない。チームでコミットしているファイルで、消した人のほかはまだ Skill を使っており、行を消すと各自が入れた Skill が追跡に上がる
 */
export async function uninstallSkill(options: {
  cwd: string;
  scope: "project" | "personal";
  env: AgentEnv;
  force: boolean;
  /** true なら何も消さず、消すことになる Skill を返す */
  dryRun?: boolean;
}): Promise<SkillUninstallResult> {
  const { dir } = await skillDirFor(options);
  const dryRun = options.dryRun ?? false;
  const result: SkillUninstallResult = {
    scope: options.scope,
    dir,
    removed: [],
    kept: [],
    dryRun,
  };
  const candidates: Array<{ name: string; unmodified: (text: string) => boolean }> = [
    ...(await buildSkills()).map((s) => ({ name: s.name, unmodified: isUnmodified })),
    ...Object.entries(RETIRED_SKILLS).map(([name, hashes]) => ({
      name,
      unmodified: (text: string) => hashes.includes(sha256(text)),
    })),
  ];
  for (const { name, unmodified } of candidates) {
    const path = join(dir, name, "SKILL.md");
    const current = await readFile(path, "utf8").catch(() => undefined);
    if (current === undefined) continue;
    if (!unmodified(current) && !options.force) {
      result.kept.push(name);
      continue;
    }
    if (!dryRun) {
      await rm(path);
      // ほかのファイルを置いていればフォルダは残す
      await rmdir(dirname(path)).catch(() => undefined);
    }
    result.removed.push(name);
  }
  return result;
}

/** dg skill uninstall の結果の警告。手を加えたので残した Skill を知らせる */
export function skillUninstallWarnings(result: SkillUninstallResult): string[] {
  return result.kept.map(
    (name) =>
      `${name}: it was edited by hand, so it ${result.dryRun ? "will not be" : "was not"} removed. To remove it, add --force`,
  );
}

/** dg skill install の結果の警告。手を加えたので残した Skill と、追跡されていて無視の行が効かない Skill を知らせる */
export function skillInstallWarnings(result: SkillInstallResult): string[] {
  // tracked は <Skill のディレクトリ>/<Skill の名前>/... の形（最上位からの相対パス）。Skill のディレクトリは result.dir の末尾と一致する頭なので、
  // その次の段まで（<Skill のディレクトリ>/<Skill の名前>）を Skill ごとに 1 つ案内する
  const dirPath = result.dir.split(sep).join("/");
  const skillDirOf = (p: string) => {
    const segs = p.split("/");
    for (let k = 1; k < segs.length - 1; k++)
      if (dirPath.endsWith(`/${segs.slice(0, k).join("/")}`)) return segs.slice(0, k + 1).join("/");
    return p;
  };
  const trackedDirs = [...new Set(result.tracked.map(skillDirOf))].sort();
  return [
    ...(trackedDirs.length === 0
      ? []
      : [
          `${result.tracked.length} dg Skill file(s) are tracked by git, so the ignore lines in .gitignore do not apply to them. ` +
            `Each person installs the Skills with dg skill install. Stop tracking them at the repository root with git rm -r --cached ${trackedDirs.map(shellQuote).join(" ")} and commit (the files stay on disk)`,
        ]),
    ...result.conflicts.map(
      (name) =>
        `${name}: it was edited by hand, so it ${result.dryRun ? "will not be" : "was not"} overwritten. To overwrite it, add --force. ` +
        `Move the text you added out of SKILL.md into a document and insert it with dg config set guide.notes.${name.replace(/^dg/, "")} <path> (guide and the Skill keep receiving updates)`,
    ),
    ...result.retiredKept.map(
      (name) =>
        `${name}: this Skill is retired, but it was edited by hand, so it ${result.dryRun ? "will not be" : "was not"} removed. Remove it yourself if you do not need it`,
    ),
  ];
}

/**
 * VS Code 拡張が起動のたびに、開いている作業フォルダ（folders）を渡して呼ぶ。フォルダごとのリポジトリと個人の置き場所を見て、
 * 入れてある dg の Skill のうち、今の dg より古い版の dg が書いたもの（印に版のないものを含む）で中身の違うものを見つけ（staleSkillsIn）、
 * 手を加えていないものを writeSkillFiles（dg skill install と同じ処理）で上書きする。手を加えたものは書き換えずに返す。
 * リポジトリの外のフォルダは個人の置き場所だけを見る。フォルダがなくても個人の置き場所は見る。
 * 個人の置き場所はどのフォルダからも同じで、同じリポジトリのフォルダも重なるので、置き場所（dir）ごとに 1 回だけ見る。
 * 入れていない Skill は足さず、dg の Skill のない置き場所には書かない（Skill は任意で、各自が入れる。AG-2）。足りない Skill の案内は findMissingSkills。
 * 変えるものも知らせるものもない置き場所は返さない。
 * 新しい版の dg が書いた Skill と、同じ版の dg が書いた中身の違う Skill には触れず、知らせもしない。
 * 中身の違いだけで同梱のものに揃えると、PATH の dg（ソースから動かす dg）が拡張より新しいときに、拡張は起動のたびに Skill を古い同梱のものに戻し、
 * dg hooks check・next・brief はそれを古いと警告して、互いに書き換え合う。ソースの dg は版を上げる前に Skill を変えるので、同じ版でも止める。
 * version は印に書く今の dg の版（束ねた拡張はビルドで埋めた版を渡す。省くと core の版）。
 * skills は呼び出し側がすでに組み立てた Skill で、渡すと version は見ない（拡張は起動時に 1 回組み立てて findMissingSkills と使い回す）
 */
export async function refreshInstalledSkills(query: {
  folders: readonly string[];
  env: AgentEnv;
  version?: string;
  skills?: readonly SkillFile[];
}): Promise<RefreshedSkills[]> {
  const places = (await topLevelsOf(query.folders)).flatMap((topLevel) =>
    agentSkillPlaces({ topLevel, env: query.env }),
  );
  const skills = query.skills ?? (await buildSkills(query.version));
  const refreshed: RefreshedSkills[] = [];
  for (const found of await staleSkillsIn(places, skills)) {
    const updated =
      found.stale.length === 0
        ? []
        : (await writeSkillFiles(found.dir, { force: false, names: found.stale, skills })).updated;
    if (updated.length > 0 || found.edited.length > 0)
      refreshed.push({ scope: found.scope, dir: found.dir, updated, edited: found.edited });
  }
  return refreshed;
}

/** 作業フォルダごとのリポジトリの最上位。リポジトリの外のフォルダは undefined。フォルダがなければ [undefined]（個人の置き場所だけを見る） */
async function topLevelsOf(folders: readonly string[]): Promise<Array<string | undefined>> {
  const tops: Array<string | undefined> = [];
  for (const folder of folders)
    tops.push(
      await resolveRepoPaths(folder).then(
        (p) => p.topLevel,
        () => undefined,
      ),
    );
  if (tops.length === 0) tops.push(undefined);
  return tops;
}

/** 置き場所ごとの、入れていない同梱の dg の Skill（VS Code 拡張が起動時に案内する） */
export interface MissingSkills extends SkillPlace {
  /** 同梱の dg にあって、この置き場所にも同じ agent のほかの置き場所にも入っていない Skill の名前 */
  missing: string[];
}

/**
 * VS Code 拡張が起動のたびに、Skill の更新（refreshInstalledSkills）の後で、開いている作業フォルダ（folders）を渡して呼ぶ。
 * dg の Skill を 1 つ以上入れてある置き場所ごとに、今の dg（version の dg）が配るのに入っていない Skill を返す。
 * dg の Skill を 1 つも入れていない置き場所は返さない（Skill は任意で、入れないと決めた人に勧めない。AG-2）。
 * agent はリポジトリと個人の両方の Skill を読むので、同じ agent のほかの置き場所に入っている Skill は足りないと数えない。
 * 個人の置き場所を複数のフォルダから見るときは、どのフォルダから見ても足りないものだけを返す。
 * dg が配らない Skill（利用者が自分で作ったもの）は見ない。入れてある Skill が古いか・手を加えたかは問わない（それは refreshInstalledSkills が扱う）。
 * 足りないことは知らせるだけで、書くのは人が選んでから（拡張が writeSkillFiles に missing を names で渡す）。
 * dg hooks check・next・brief は足りない Skill を知らせない（エージェントの作業のたびに、入れないと決めた人に出し続けることになる）。
 * skills は呼び出し側がすでに組み立てた Skill で、渡すと version は見ない（refreshInstalledSkills と同じ）
 */
export async function findMissingSkills(query: {
  folders: readonly string[];
  env: AgentEnv;
  version?: string;
  skills?: readonly SkillFile[];
}): Promise<MissingSkills[]> {
  const names = (query.skills ?? (await buildSkills(query.version))).map((s) => s.name);
  const installed = new Map<string, Promise<Map<string, string>>>();
  const installedIn = (dir: string) => {
    let found = installed.get(dir);
    if (!found) {
      found = readInstalledSkills(dir, names);
      installed.set(dir, found);
    }
    return found;
  };
  const byDir = new Map<string, MissingSkills>();
  for (const topLevel of await topLevelsOf(query.folders)) {
    for (const group of agentSkillPlaceGroups({ topLevel, env: query.env })) {
      const sets = await Promise.all(group.map((p) => installedIn(p.dir)));
      const missing = names.filter((name) => !sets.some((s) => s.has(name)));
      group.forEach((place, i) => {
        if (sets[i]!.size === 0) return;
        const seen = byDir.get(place.dir);
        if (seen) seen.missing = seen.missing.filter((n) => missing.includes(n));
        else byDir.set(place.dir, { ...place, missing });
      });
    }
  }
  return [...byDir.values()].filter((m) => m.missing.length > 0);
}

/**
 * 今の dg のものと違う Skill の警告の文。手を加えていないもの（dg skill install で更新）と、手を加えたもの（--force で上書き）を分けて出す。
 * 「older」と書くのは古い版の dg が書いたものだけ。同じ版の dg が書いたものは新旧が分からないので「differ」と書く
 */
export function staleSkillWarnings(found: readonly StaleSkills[]): string[] {
  return found.flatMap((f) => {
    const install = `dg skill install${f.scope === "personal" ? " --personal" : ""}`;
    const line = (names: readonly string[], text: (list: string) => string) =>
      names.length === 0 ? [] : [text(names.join(", "))];
    return [
      ...line(
        f.stale,
        (list) =>
          `These dg Skills in ${f.dir} are older than this dg (an older version of dg wrote them): ${list}. Update them with ${install}`,
      ),
      ...line(
        f.edited,
        (list) =>
          `These dg Skills in ${f.dir} are older than this dg and were edited by hand, so ${install} keeps them: ${list}. To overwrite them with the current Skills, run ${install} --force`,
      ),
      ...line(
        f.sameVersion,
        (list) =>
          `These dg Skills in ${f.dir} differ from the Skills of this dg, though a dg of the same version wrote them (which is newer is unknown): ${list}. To replace them with the Skills of this dg, run ${install}`,
      ),
      ...line(
        f.sameVersionEdited,
        (list) =>
          `These dg Skills in ${f.dir} differ from the Skills of this dg (a dg of the same version wrote them) and were edited by hand, so ${install} keeps them: ${list}. To overwrite them with the Skills of this dg, run ${install} --force`,
      ),
    ];
  });
}

/**
 * dg hooks check・dg next・dg brief が足す、古い Skill（と、同じ版で中身の違う Skill）の警告。なければ空。
 * 知らせるだけなので、確かめられなかったとき（guide が読めないなど）は呼んだコマンドを止めずに空を返す
 */
export async function staleSkillWarningsOf(
  topLevel: string | undefined,
  env: AgentEnv,
): Promise<string[]> {
  try {
    return staleSkillWarnings(await findStaleSkills({ topLevel, env }));
  } catch {
    return [];
  }
}
