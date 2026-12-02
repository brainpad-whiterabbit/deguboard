// 見直しの指摘の一覧から、手直しの文と PR の本文に入れる指摘を選ぶ（純粋な関数。t600）。
// 一覧は review-list.ts の readReviewFindings が読む（データのブランチの reviews/<ticket>.yaml。理由は review-list.ts のコメント）。

import type { ReviewFinding } from "../model/run.js";

/**
 * 指摘の文と同一性に使う部分（原因の種類を除く）。原因の種類は Run の数にだけ使い、手直しの文・PR の本文・照合には入れない。
 * cause のできる前に置いた一覧の指摘と、run handoff に cause なしで渡した指摘も同じ関数で扱う
 */
export type FindingBody = Omit<ReviewFinding, "cause">;

/**
 * 置いた一覧（review-list.ts の ListedRound の findings・handed）の指摘の 1 件。cause のできる前に置いた一覧の指摘は cause を持たない。
 * 置いた一覧の cause は読まない（原因ごとの数は、結果を書くときに数えて Run の review に入れる）
 */
export type StoredFinding = FindingBody & Partial<Pick<ReviewFinding, "cause">>;

/** 重い指摘（reviewOfFindings と同じ判定）：severity が heavy か、category がリポジトリの重いとみなす種類 */
export function isHeavyFinding(f: FindingBody, heavyCategories: readonly string[]): boolean {
  return f.severity === "heavy" || heavyCategories.includes(f.category);
}

/**
 * 受け入れ条件の文言に当たる指摘（category に「受け入れ条件」か "acceptance criteria"（大文字小文字は問わない）を含むもの）。
 * 一覧には印がなく、見直し役は受け入れ条件の欠けを category の名（「受け入れ条件の漏れ」や "missing acceptance criteria" など）で書く（the "Return" section of `dg guide review`）。
 * 英語の guide を読んだ見直し役も同じ語で書くので、guide の言語によらず見分ける（t489）。
 * category で決めるので、どの回の一覧でも同じ規則で決まり、dg が後から印を付け直さなくてすむ
 */
function isAcceptanceFinding(f: FindingBody): boolean {
  // "acceptance criteri" は criteria と criterion の両方に当たる。"acceptance test" など受け入れ条件でない語は拾わない
  return /受け入れ条件|acceptance criteri/i.test(f.category);
}

/**
 * 一覧を直す指摘と、直さなかった軽い指摘に分ける。
 * fix は重い指摘と、受け入れ条件の文言に当たる軽い指摘（手直しの文に入れる。the "Findings to fix" section of `dg guide review`）。
 * unfixedLight は残りの軽い指摘（参考節との食い違いを含む）。親が手直しに渡す軽い指摘は run handoff で dg に伝える（t639）ので、
 * dg pr ready は伝えられなかった残りを PR の本文に書く（「直さなかった軽い指摘」。直す役が直したかは見分けられないので、渡したものは直したかによらず外す）
 */
export function splitFindings<F extends FindingBody>(
  findings: readonly F[],
  heavyCategories: readonly string[],
): { fix: F[]; unfixedLight: F[] } {
  const fix: F[] = [];
  const unfixedLight: F[] = [];
  for (const f of findings) {
    if (isHeavyFinding(f, heavyCategories) || isAcceptanceFinding(f)) fix.push(f);
    else unfixedLight.push(f);
  }
  return { fix, unfixedLight };
}

/**
 * 指摘の 1 件を 1 行の文にする（箇条書きの記号は付けない）。場所・種類・理由・直し方を入れる。
 * 改行は空白にそろえ、1 件が 1 行に収まるようにする
 */
export function findingText(f: FindingBody): string {
  const sev = f.severity === "heavy" ? "heavy" : "light";
  const loc = f.file === null ? undefined : f.line === null ? f.file : `${f.file}:${f.line}`;
  const head = loc ? `[${sev}] ${loc} (${f.category})` : `[${sev}] ${f.category}`;
  const fixPart = f.fix === null ? "" : ` Fix: ${f.fix}`;
  return `${head}: ${f.reason}${fixPart}`.replace(/\s*\n\s*/g, " ");
}

/**
 * 指摘の同一性（手直しに渡した指摘と見直しの一覧の照合に使う）。severity は見ない（親が写した JSON の severity の揺れで外れないように）
 */
export function findingKey(f: FindingBody): string {
  return JSON.stringify([f.file, f.line, f.category, f.reason, f.fix]);
}

/**
 * 手直しに渡す指摘の一覧を、見直しの一覧と照合する。一覧にない指摘は unmatched に返す（dg run handoff は使い方の誤りにする）
 */
export function matchFindings<L extends FindingBody, H extends FindingBody>(
  list: readonly L[],
  handed: readonly H[],
): { matched: L[]; unmatched: H[] } {
  const keys = new Set(handed.map(findingKey));
  const listed = new Set(list.map(findingKey));
  return {
    matched: list.filter((f) => keys.has(findingKey(f))),
    unmatched: handed.filter((f) => !listed.has(findingKey(f))),
  };
}

/** 見直しの 1 回分の、指摘の部分（review-list.ts の ListedRound を読む側が使う形） */
export interface ReviewRoundLike {
  at: string;
  findings: readonly StoredFinding[] | null;
  /** 親が手直しに渡した軽い指摘（dg run handoff。なければ空） */
  handed?: readonly StoredFinding[] | undefined;
}

/**
 * 作業ブランチ（branch_at 以降。since がなければすべて）の見直しの回のうち、最新の回を返す。
 * 一覧なしの回（findings が null）は、それが最新なら一覧がないものとして扱う（前の回の一覧は使わない）
 */
export function latestRoundSince<T extends ReviewRoundLike>(
  rounds: readonly T[],
  since: string | undefined,
): T | undefined {
  const round = rounds.filter((r) => r.at >= (since ?? "")).at(-1);
  return round && round.findings !== null ? round : undefined;
}

/**
 * 作業ブランチの見直しの回すべてから、直さなかった軽い指摘（手直しに渡さなかったもの）の文を集める。
 * 回の順に、同じ文は 1 つにする（同じ指摘が次の回にも出るため）。一覧なしの回は何も足さない。
 * 手直しに渡した指摘（どの回の handed でも、作業ブランチの回のうち）は、直したかによらず外す（直さずに返したものは親が報告に書く）
 */
export function unfixedLightLines(
  rounds: readonly ReviewRoundLike[],
  since: string | undefined,
  heavyCategories: readonly string[],
): string[] {
  const inBranch = rounds.filter((r) => r.at >= (since ?? ""));
  const handed = new Set(inBranch.flatMap((r) => (r.handed ?? []).map(findingKey)));
  const lines = new Set<string>();
  for (const round of inBranch) {
    if (round.findings === null) continue;
    const { unfixedLight } = splitFindings(round.findings, heavyCategories);
    for (const f of unfixedLight) if (!handed.has(findingKey(f))) lines.add(findingText(f));
  }
  return [...lines];
}

/** 置いておく見直しの 1 回分（review-list.ts の ListedRound と同じ形。ここは読まない関数だけを置くので型を分ける） */
export interface KeptRound {
  at: string;
  findings: StoredFinding[] | null;
  handed?: StoredFinding[];
}

/**
 * 置いておく回を、片付いていない指摘だけにする：最新の回はそのまま、前の回は直さなかった軽い指摘（splitFindings の unfixedLight）と
 * 手直しに渡した指摘だけを残し、どちらもなくなった回は外す。回は時刻の順に並べる（同じ時刻は置いた順）。
 * 最新の回を外さないのは、一覧なしの回（数だけ）と指摘のない回が、前の回の一覧を最新として使わせないため。
 * 読む側（latestRoundSince・unfixedLightLines）が使うのは、最新の回の一覧と、前の回の直さなかった軽い指摘・手直しに渡した指摘だけなので、
 * 減らす前と同じ手直しの文と PR の本文になる。前の回の重い指摘（手直しで直したもの）はデータのブランチに残さない。
 * 重いかは書くときの review.heavy_categories で決める（後から種類を足しても、前の回に残した軽い指摘は軽いまま）
 */
export function keepUnresolved(
  rounds: readonly KeptRound[],
  heavyCategories: readonly string[],
): KeptRound[] {
  const sorted = rounds
    .map((round, n) => ({ round, n }))
    .sort((a, b) => a.round.at.localeCompare(b.round.at) || a.n - b.n)
    .map(({ round }) => round);
  const kept = sorted.flatMap((round, n): KeptRound[] => {
    if (n === sorted.length - 1) return [round];
    const findings =
      round.findings === null ? [] : splitFindings(round.findings, heavyCategories).unfixedLight;
    const handed = round.handed ?? [];
    if (findings.length === 0 && handed.length === 0) return [];
    return [{ at: round.at, findings, ...(handed.length > 0 ? { handed } : {}) }];
  });
  // 一覧なしの回だけが残るなら、置くものはない（その回は前の回の一覧を最新として使わせないためのもので、前の回がなければ要らない）
  return kept.length === 1 && kept[0]!.findings === null ? [] : kept;
}

/** チケットの見直しの片付いていない指摘（ticket show の review_findings）。指摘は 1 件 1 行の文（findingText） */
export interface UnresolvedFindings {
  /** 最新の見直しの回の時刻 */
  at: string;
  /** 最新の回の指摘。一覧なしの回（数だけ）は null */
  latest: string[] | null;
  /** latest のうち、親が手直しに渡したもの（dg run handoff） */
  handed: string[];
  /** 作業ブランチの回の、手直しに渡さなかった軽い指摘（dg pr ready が PR の本文に足すものと同じ） */
  unfixed_light: string[];
}

/** 作業ブランチ（since 以降）の回から、片付いていない指摘を文にして返す。回がなければ null */
export function unresolvedFindings(
  rounds: readonly ReviewRoundLike[],
  since: string | undefined,
  heavyCategories: readonly string[],
): UnresolvedFindings | null {
  const last = rounds.filter((r) => r.at >= (since ?? "")).at(-1);
  if (!last) return null;
  const handed = new Set((last.handed ?? []).map(findingKey));
  return {
    at: last.at,
    latest: last.findings === null ? null : last.findings.map(findingText),
    handed: (last.findings ?? []).filter((f) => handed.has(findingKey(f))).map(findingText),
    unfixed_light: unfixedLightLines(rounds, since, heavyCategories),
  };
}

/** PR の本文に書き足す節の印。dg pr ready が書き直すときは、この印の間を入れ替える（もとの本文は残す） */
export const UNFIXED_LIGHT_BEGIN = "<!-- dg:unfixed-light-findings:begin -->";
export const UNFIXED_LIGHT_END = "<!-- dg:unfixed-light-findings:end -->";

/**
 * PR の本文に「直さなかった軽い指摘」の節を書き足した本文を返す。もとの本文は残し、前に書いた節（印の間）だけ置き換える。
 * lines が空なら節を外す（前の回の節が残らないように）。節がなく lines も空なら、もとの本文をそのまま返す
 */
export function withUnfixedLight(body: string, lines: readonly string[]): string {
  const begin = body.indexOf(UNFIXED_LIGHT_BEGIN);
  const end = begin < 0 ? -1 : body.indexOf(UNFIXED_LIGHT_END, begin);
  const hadSection = begin >= 0 && end >= 0;
  const kept = (
    hadSection ? body.slice(0, begin) + body.slice(end + UNFIXED_LIGHT_END.length) : body
  ).trimEnd();
  if (lines.length === 0) return hadSection ? (kept ? `${kept}\n` : "") : body;
  const section = [
    UNFIXED_LIGHT_BEGIN,
    "## Unfixed light findings",
    "",
    ...lines.map((l) => `- ${l}`),
    UNFIXED_LIGHT_END,
  ].join("\n");
  return `${kept ? `${kept}\n\n` : ""}${section}\n`;
}
