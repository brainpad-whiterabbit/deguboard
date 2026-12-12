// 作業ブランチの名前の接頭辞を、ラベルの決まり（config の git.label_prefixes）から決める（ST-3。判断は ADR-039）。
// git もファイルも読まない：決まりの形の検査（スキーマが呼ぶ）、チケットのラベルから接頭辞を選ぶ判定、接頭辞を付けた名前の
// 組み立てと読み分けだけを置く。組み合わせは branch-prefix.test.ts が網羅する

/** 接頭辞の長さの上限（文字数） */
export const BRANCH_PREFIX_MAX = 30;

/** git.label_prefixes の接頭辞に使えない値のときの案内（ヘルプとエラーで同じ文を使う） */
export const PREFIX_VALUE_FORM = `one word in lowercase letters, digits, and hyphens, up to ${BRANCH_PREFIX_MAX} characters, with no / and not in the form of a ticket ID (such as hotfix)`;

/** 接頭辞の形：英小文字・数字・ハイフンの 1 語（`/` を含まない。名前は `<接頭辞>/<id>-<値>` の 2 段に限る） */
const PREFIX = /^[a-z0-9][a-z0-9-]*$/;

/** チケットの ID の形で始まる語（`t12`・`t12-x`）。接頭辞にすると、ブランチ名の先頭の ID を別のチケットと取り違える */
const TICKET_ID_LEAD = /^t\d+(?=-|$)/;

/** ラベルの決まりの 1 つ（git.label_prefixes の 1 項目 `<label>=<prefix>` を読んだもの） */
export interface LabelPrefix {
  label: string;
  prefix: string;
}

/**
 * ラベルの決まりの 1 項目（`<label>=<prefix>`）を読む。形に合わなければ undefined。
 * ラベルは小文字にそろえる（チケットのラベルと同じ。TK-13）。接頭辞は書いたまま確かめる（大文字は直さずに弾く）
 */
export function parseLabelPrefix(entry: string): LabelPrefix | undefined {
  const at = entry.indexOf("=");
  if (at <= 0) return undefined;
  const label = entry.slice(0, at).trim().toLowerCase();
  const prefix = entry.slice(at + 1).trim();
  if (label === "" || prefix.length > BRANCH_PREFIX_MAX) return undefined;
  if (!PREFIX.test(prefix) || TICKET_ID_LEAD.test(prefix)) return undefined;
  return { label, prefix };
}

/** ラベルの決まりの一覧（git.label_prefixes）の誤り。なければ undefined。形に合わない項目と、同じラベルの 2 つ目を弾く */
export function labelPrefixesProblem(entries: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const entry of entries) {
    const rule = parseLabelPrefix(entry);
    if (!rule)
      return `"${entry}" is not in the form <label>=<prefix>, where <prefix> is ${PREFIX_VALUE_FORM}`;
    if (seen.has(rule.label)) return `The label ${rule.label} is listed more than once`;
    seen.add(rule.label);
  }
  return undefined;
}

/** 決まりの一覧が使う接頭辞（重複なし、書いた順）。形に合わない項目は読み飛ばす */
export function prefixesOf(entries: readonly string[]): string[] {
  const prefixes = new Set<string>();
  for (const entry of entries) {
    const rule = parseLabelPrefix(entry);
    if (rule) prefixes.add(rule.prefix);
  }
  return [...prefixes];
}

/**
 * チケットの作業ブランチの接頭辞を決める。決まりの並びの順に見て、チケットが持つラベルに最初に当たったものを使う
 * （base の決まり git.label_bases と同じ見方。model/ticket-base.ts）。当たらなければ undefined（接頭辞なし）。
 * 形に合わない決まりは読み飛ばす（スキーマが弾くので、ここに来るのは手で書いたファイルだけ）
 */
export function decideBranchPrefix(
  labels: readonly string[],
  entries: readonly string[],
): string | undefined {
  const carried = new Set(labels.map((l) => l.toLowerCase()));
  for (const entry of entries) {
    const rule = parseLabelPrefix(entry);
    if (rule && carried.has(rule.label)) return rule.prefix;
  }
  return undefined;
}

/** `<id>` で始まる名前（`t12-fix`）に接頭辞を付ける（`hotfix/t12-fix`）。接頭辞がなければそのまま */
export function withBranchPrefix(prefix: string | undefined, name: string): string {
  return prefix === undefined ? name : `${prefix}/${name}`;
}

/**
 * 記録したブランチ名から、接頭辞を除いた部分（`hotfix/t12-fix` の `t12-fix`）を返す。接頭辞の形（1 語と `/`）で
 * 始まらない名前はそのまま返す。記録したときの決まりは残らないので、今の決まりではなく名前の形で読む
 */
export function withoutBranchPrefix(branch: string): string {
  const at = branch.indexOf("/");
  if (at <= 0) return branch;
  const head = branch.slice(0, at);
  const rest = branch.slice(at + 1);
  return PREFIX.test(head) && rest !== "" && !rest.includes("/") ? rest : branch;
}

/**
 * 新しく書く接頭辞のうち、同じ名前のブランチがあって使えないもの。git は `hotfix` と `hotfix/t12-x` を同時に持てない
 * （ref のファイルとディレクトリが重なる）ので、決まりを書く操作がここで止める。前から書いてある接頭辞は確かめない
 * （ほかの項目を直す書き込みを、後からできたブランチで止めない）。existing は、あるブランチの名前
 */
export function blockedPrefixes(
  previous: readonly string[],
  next: readonly string[],
  existing: Iterable<string>,
): string[] {
  const kept = new Set(prefixesOf(previous));
  const branches = new Set(existing);
  return prefixesOf(next).filter((p) => !kept.has(p) && branches.has(p));
}
