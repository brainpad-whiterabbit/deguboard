// Ticket の frontmatter（tickets/t12.md。requirements.md 5.4）

import { z } from "zod";
import {
  isoDateTime,
  isTerminal,
  RETIRED_PROJECT_KEYS,
  STATUSES,
  statusSchema,
  type Status,
} from "./common.js";
import { epicIdSchema, iterationIdSchema, ticketIdSchema, type TicketId } from "./id.js";
import { FINDING_CAUSES } from "./run.js";

export const PRIORITIES = ["low", "medium", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

/**
 * 品質ゲートの段（TK-9）。high は見直しを含むすべての条件、low は見直しを除く条件、free は PR が開いていることと
 * 衝突しないことだけを判定する。段の既定と、段ごとに何を判定するかはこのファイルの gateLevelOf・gateScopeOf で決まり、
 * 判定の手順は commands/gate.ts の judgeGateWithVerify（条件を決めるのは commands/gate-judge.ts）。チケットに gate がなければ high
 */
export const GATE_LEVELS = ["high", "low", "free"] as const;
export type GateLevel = (typeof GATE_LEVELS)[number];
const DEFAULT_GATE_LEVEL: GateLevel = "high";

/** 段が判定する条件の範囲（PR の条件 pr・mergeable は段によらず判定するので含めない） */
export interface GateScope {
  /** 見直し（review・fix_rounds）。見直しの Run を要る手として扱うかも、これで決まる */
  review: boolean;
  /** 受け入れ条件（merge の前だけ判定する。段が free なら判定しない） */
  acceptance: boolean;
  /** 場面の検証（ready・マージの場面の条件 verify）。free は回さない */
  verify: boolean;
}

const GATE_SCOPES: Record<GateLevel, GateScope> = {
  high: { review: true, acceptance: true, verify: true },
  low: { review: false, acceptance: true, verify: true },
  free: { review: false, acceptance: false, verify: false },
};

/** チケットの段（gate）。省いたチケットは DEFAULT_GATE_LEVEL（high）。ticket がなければ既定 */
export function gateLevelOf(ticket: Pick<Ticket, "gate"> | undefined): GateLevel {
  return ticket?.gate ?? DEFAULT_GATE_LEVEL;
}

/**
 * 段を下げる変更か（high → low → free の向き。判定する条件が減る）。下げるのは Core の固定で人に限る
 * （workflow/resolve.ts の CORE_FIXED の lower_gate）。同じ段と上げる変更は偽
 */
export function lowersGate(before: GateLevel, after: GateLevel): boolean {
  return GATE_LEVELS.indexOf(after) > GATE_LEVELS.indexOf(before);
}

/** 段ごとに判定する条件の範囲。gate-judge.ts・next.ts・brief.ts・flow.ts は段をここに渡して使う */
export function gateScopeOf(level: GateLevel): GateScope {
  return GATE_SCOPES[level];
}

/**
 * `--branch` に渡せる値の長さの上限（`<id>-` を付ける前の値。ST-3）。claim と update の検査とヘルプ・dg next の案内が
 * ここから引き、guide-work.md の文はこれと合うことをテストが確かめる
 */
export const BRANCH_VALUE_MAX = 50;

/** `--branch` の値に使える文字と長さの案内。claim と update のヘルプ（ticket-claim.ts・ticket.ts）と dg next の案内（next.ts）が同じ文を使う */
export const BRANCH_VALUE_FORM = `in lowercase letters, digits, and hyphens, up to ${BRANCH_VALUE_MAX} characters`;

/**
 * チケットが前に持っていたキー。読むときは値に出さず、書くたびにファイルから消す（Store の retired）。
 * workflow はチケットごとに Workflow を選んでいたときの名前（Workflow はカンバンに 1 つ。requirements.md 5.8）。
 * full_check は、どのコマンドの結果かを持たなかった検査の記録（今は verify_runs が場面・名前・コマンドを持つ）
 */
export const RETIRED_TICKET_KEYS = [...RETIRED_PROJECT_KEYS, "workflow", "full_check"] as const;

const commitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "a commit SHA");

/** dg merge が手元でマージした記録（チケットの `merged`）。前の版が足しうる項目は looseObject で残す */
const mergeRecordSchema = z.looseObject({
  /** base に入れた squash のコミット */
  commit: commitSha,
  /** マージした作業ブランチの先端（品質ゲートが判定したコミット）。片付けが、消すブランチの先端と比べる */
  head: commitSha,
  /** マージした時刻 */
  at: isoDateTime,
  /** マージした主体の ID */
  by: z.string(),
  /** 承認者（--approved-by の人。--auto のときは進めたエージェント）。承認の要らない値でマージしたときはない */
  approved_by: z.string().optional(),
  /** --auto で聞かずにマージしたか（承認者がエージェントであることを、人の承認と読み違えないため） */
  auto: z.literal(true).optional(),
  /** 人の承認で越えた、満たさない品質ゲートの条件。越えなければない */
  overridden: z.array(z.string()).optional(),
});
export type MergeRecord = z.output<typeof mergeRecordSchema>;

// スキーマにないキーは looseObject で残す（DT-2）。前の版の任意フィールドの値も、スキーマにないキーとして残る
const ticketFrontmatter = z.looseObject({
  id: ticketIdSchema,
  title: z.string().min(1),
  status: statusSchema,
  priority: z.enum(PRIORITIES).default("medium"),
  labels: z.array(z.string()).default([]),
  /** 品質ゲートの段（TK-9）。省くと high として判定する */
  gate: z.enum(GATE_LEVELS).optional(),
  iteration: iterationIdSchema.optional(),
  epic: epicIdSchema.optional(),
  depends_on: z.array(ticketIdSchema).default([]),
  /** 起票者。`eiki` か `eiki/agent`（TK-7）。古いファイルにはない */
  created_by: z.string().optional(),
  /** 担当者。claim で付き、todo / abandoned で消える（ST-3、ST-8） */
  assignee: z.string().optional(),
  /** 旧名。読むときに assignee へ読み替え、assignee を書く操作が消す */
  claimed_by: z.string().optional(),
  branch: z.string().optional(),
  /** `branch` を記録した時刻。照合はこれより前にマージされた PR を根拠にしない（ST-6）。古いファイルにはない */
  branch_at: isoDateTime.optional(),
  /**
   * claim が作業ブランチを切った起点のコミットの SHA（TK-10）。照合は先端がこれと同じブランチをマージ済みにしない（ST-4）。
   * claim が記録し、`branch` を変えるか消す操作が消す。古いファイルにはない。統合チケット（promote）は切らないので、
   * claim のときの from の先端を記録する（前の統合で to に入ったままの from を、照合がこのチケットのマージと読まないように）
   */
  branch_base: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "branch_base is a commit SHA")
    .optional(),
  /**
   * チケットの base（作業ブランチの元で、マージの向き先になるブランチの名前。TK-15）。`ticket create`・`ticket update` の `--base` が指定として付け、
   * claim が優先順（model/ticket-base.ts の decideTicketBase）で決めた値を記録する。記録した値は、後で config・Epic・Iteration を
   * 変えても動かない（done になったチケットの作業ブランチを指す base だけは、照合が前のチケットの base へ書き換える。ST-11）。
   * 統合チケット（promote）は、claim がいつも promote.to を記録する。
   * 前の版で claim したチケットにはなく、ないときは config の git.base_branch
   */
  base: z.string().min(1).optional(),
  /**
   * `base` を決めた出どころ（model/ticket-base.ts の BASE_SOURCES）。ticket は指定で、ほかは claim が決まりから記録したもの。
   * 文字列で読む（新しい版の dg が足した出どころで、古い版の読みを止めない）
   */
  base_from: z.string().min(1).optional(),
  /**
   * 統合チケットの、統合する元と先のブランチ（TK-16）。起票のときに付け、あるチケットは claim が `branch` に from、`base` に to を
   * 記録する。特別な扱い（名前を組み立てない・前の作業の残りを検査しない・worktree を作らない・dg が作った記録のない from を消さない）は、
   * この欄があるかだけで決める（model/promote.ts の workHandlingOf）
   */
  promote: z.object({ from: z.string().min(1), to: z.string().min(1) }).optional(),
  /**
   * dg merge（PR を使わない形。commands/merge.ts）が手元で squash マージした記録（TK-14）。照合はこの記録のコミットが base に
   * 入っていれば done にする（ST-4）：squash のコミットは作業ブランチの先端を親に持たず、祖先かどうかではマージを取れないため。
   * PR を使う形で PR のコメントに残す承認者と越えた条件も、PR がないのでここに置く。`branch` を変えるか消す操作が消す
   */
  merged: mergeRecordSchema.optional(),
  pr: z.number().int().positive().optional(),
  /**
   * マージされた `pr` の追加・削除の行数（MT-6）。照合がマージを見たときと `dg metrics lines` が記録し、`pr` を消す・変える操作が消す。
   * `dg metrics show` が 1 行あたりのトークンの分母にする。PR の要らない作業とマージ前のチケットにはない
   */
  lines: z
    .object({ additions: z.number().int().min(0), deletions: z.number().int().min(0) })
    .optional(),
  /**
   * ready・マージの場面の検証を、dg pr ready・dg pr merge・dg ready・dg merge が実際に回して通った記録（TK-18）。検証の名前ごとに
   * 最後の 1 回を持つ：回した場面・名前・そのときのコマンド・検証したコミット・かかった秒数・終わった時刻（決めるのは
   * commands/gate-check.ts の recordedVerifyRuns）。作業をやり直しても消さない（どのコミットの値かは commit が言う）。
   * コマンドを持つのは、名前の指すコマンドは後から変えられ、読む側（audit の手順）が別のコマンドの結果を全体の検証と
   * 取り違えないようにするため。Run の check_seconds は「回数 × 1 回の時間」なので、検証が重くなったのか回す回数が増えたのかを
   * 分けられない。ここは 1 回の時間だけを持つ。
   * scene は enum にしない：場面を足した版の dg が書いた記録で、前の版がチケットを読めなくならないように
   */
  verify_runs: z
    .array(
      z.looseObject({
        scene: z.string().min(1),
        name: z.string().min(1),
        command: z.array(z.string().min(1)).min(1),
        commit: z.string().min(1),
        seconds: z.number().int().min(0),
        at: isoDateTime,
      }),
    )
    .optional(),
  /**
   * 不具合を直すチケットの、元のチケット（TK-12）。どのチケットの変更から出た不具合かを、起票する人かエージェントが付ける。
   * 本文に書かれた ID（`metrics sources` の refs）は書いてあることしか伝えないので、見直しをすり抜けた不具合を
   * 読み手の判断なしに数えられるよう、項目で持つ。不具合を直すチケットでなければない
   */
  origin: z.array(ticketIdSchema).optional(),
  /** 元のチケットの変更が不具合を生んだ原因の種類（TK-12）。見直しの指摘の原因（run.ts の FINDING_CAUSES）と同じ種類で、合わせて数えられる */
  origin_cause: z.enum(FINDING_CAUSES).optional(),
  /**
   * 前の版が backport チケットに記録した、元のチケット（TK-17）。元のチケットの変更を、このチケットの base（入れ先のブランチ）へも
   * 入れる作業に付いていた。dg はもう書かず、判定にも使わない（あるチケットも普通のチケットと同じに扱う）。スキーマに残すのは、
   * 記録のあるチケットを読め、ほかの書き込みで欄を失わないようにするため。`origin`（不具合を生んだ変更）とは別で、手戻りに数えない
   */
  backport_of: ticketIdSchema.optional(),
  /**
   * 前の版が元のチケットに記録した、変更をマージの後に入れるほかのブランチ（backport 先の宣言。TK-17）。dg はもう書かず、
   * ここから勧めも起票もしない。残す理由は backport_of と同じ
   */
  backport_to: z.array(z.string().min(1)).optional(),
  provisional: z.boolean().optional(),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
// やめた project・workflow・full_check は値に出さない（RETIRED_TICKET_KEYS）
export const ticketSchema = ticketFrontmatter.transform(
  ({ claimed_by, project: _project, workflow: _workflow, full_check: _fullCheck, ...t }) => {
    const assignee = t.assignee ?? claimed_by;
    return assignee === undefined ? t : { ...t, assignee };
  },
);
export type Ticket = z.output<typeof ticketSchema>;

/** チケットの集まりの進み（Epic・Plan の進捗、カンバンの見出し）。done の件数、abandoned を除く件数、Status ごとの件数（EP-3） */
export interface Progress {
  total: number;
  done: number;
  by_status: Record<Status, number>;
}

/** 進みを数える。数え方はここだけに置く（web は core の実行時のコードを取り込まないので写し、テストで同じ結果になることを確かめる） */
export function progressOf(tickets: readonly Pick<Ticket, "status">[]): Progress {
  const by_status = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const t of tickets) by_status[t.status] += 1;
  return { total: tickets.length - by_status.abandoned, done: by_status.done, by_status };
}

/**
 * depends_on の残りの待ちの相手（WF-2）。done・abandoned でない依存先を depends_on の順で返す。
 * statusOf は依存先の Status を引き、見つからない依存先（undefined）も待ちに数える。deps_done・ticket.show の pending_deps・Plan の待ち（PL-6）はここだけを使う
 */
export function pendingDeps(
  ticket: Pick<Ticket, "depends_on">,
  statusOf: (id: TicketId) => Status | undefined,
): TicketId[] {
  return ticket.depends_on.filter((id) => {
    const status = statusOf(id);
    return status === undefined || !isTerminal(status);
  });
}

/**
 * チケットと Epic の本文の節の名前（TK-3・EP-1）。en は雛形が書く名前、ja は前の版の雛形が書いた名前で、
 * 読む側は両方を同じ節として読む（既存の本文は書き換えない）。節の名前を字のまま読む処理は core も web もここから引く
 */
export const BODY_HEADINGS = {
  summary: { en: "Summary", ja: "概要" },
  acceptance: { en: "Acceptance criteria", ja: "受け入れ条件" },
  references: { en: "References", ja: "参考" },
} as const;

export type BodySection = keyof typeof BODY_HEADINGS;

/** 正規表現の特殊文字を逃がす */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 節の見出し行（`## <英語か日本語の名前>`、行末の空白は許す）に合う正規表現。flags に m を渡すと本文の中の行を探せる。
 * 英語の名前は大文字と小文字を区別しない
 */
export function bodyHeadingPattern(section: BodySection, flags = ""): RegExp {
  const { en, ja } = BODY_HEADINGS[section];
  return new RegExp(
    `^## (?:${escapeRegExp(en)}|${escapeRegExp(ja)})[ \\t]*$`,
    flags.includes("i") ? flags : `${flags}i`,
  );
}

/** 本文に節の見出しがあるか（lint の節の欠け） */
export function hasBodySection(body: string, section: BodySection): boolean {
  return bodyHeadingPattern(section, "m").test(body);
}

/** 節ごとの見出し行（`## Acceptance criteria` か `## 受け入れ条件` など）。節の切り出しで使う */
const SECTION_HEADINGS = Object.fromEntries(
  Object.keys(BODY_HEADINGS).map((s) => [s, bodyHeadingPattern(s as BodySection, "m")]),
) as Record<BodySection, RegExp>;
/** チェックリストの 1 行。[1] が印、[2] が文 */
const CHECK_ITEM = /^- \[([ xX])\] (.*\S)[ \t]*$/gm;

/**
 * 本文の雛形（TK-3）。`## Summary` に summary を、`## Acceptance criteria` に acceptance の項目をチェックリストで置く。
 * 項目がなければ空の `- [ ] ` を 1 行置く（lint が空として指摘する）
 */
export function ticketBodyTemplate(summary = "", acceptance: readonly string[] = []): string {
  const items = acceptance.length === 0 ? ["- [ ] "] : acceptance.map((a) => `- [ ] ${a.trim()}`);
  const h = BODY_HEADINGS;
  return `## ${h.summary.en}\n\n${summary}\n\n## ${h.acceptance.en}\n\n${items.join("\n")}\n`;
}

/**
 * 本文から節（見出しの次の行から、次の `## ` 見出しの手前か末尾まで）を返す。見出しがなければ undefined。
 * 受け入れ条件の読み書きも References のパスの拾い方（reference-paths.ts）も、節の切り出しはここを通す
 */
export function bodySection(body: string, section: BodySection): string | undefined {
  const range = bodySectionRange(body, section);
  return range && body.slice(range.start, range.end);
}

/** 節の本文の位置（見出しの次の文字から、次の見出しの手前か末尾まで） */
function bodySectionRange(
  body: string,
  section: BodySection,
): { start: number; end: number } | undefined {
  const m = SECTION_HEADINGS[section].exec(body);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  const next = /^## /m.exec(body.slice(start));
  return { start, end: next ? start + next.index : body.length };
}

/**
 * 受け入れ条件の節の項目を items で置き換えた本文を返す。他の節は変えない。
 * 同じ文の項目が済み（`- [x]`）なら印を保つ（TK-5）。節がなければ末尾に足す。
 * 足す見出しは英語の名前で、本文が日本語の `## 概要` で書かれていれば日本語の名前にそろえる
 */
export function replaceAcceptance(body: string, items: readonly string[]): string {
  const range = bodySectionRange(body, "acceptance");
  const current = range ? body.slice(range.start, range.end) : "";
  const checked = new Set(
    [...current.matchAll(CHECK_ITEM)].filter((m) => m[1] !== " ").map((m) => m[2]),
  );
  const lines = items.map((raw) => {
    const text = raw.trim();
    return `- [${checked.has(text) ? "x" : " "}] ${text}`;
  });
  const section = `\n\n${lines.join("\n")}\n`;
  if (!range) {
    const sep = body === "" ? "" : body.endsWith("\n") ? "\n" : "\n\n";
    const ja = new RegExp(`^## ${BODY_HEADINGS.summary.ja}[ \\t]*$`, "m").test(body);
    return `${body}${sep}## ${BODY_HEADINGS.acceptance[ja ? "ja" : "en"]}${section}`;
  }
  // 次の節が続くなら空行で区切る
  const tail = range.end < body.length ? "\n" : "";
  return body.slice(0, range.start) + section + tail + body.slice(range.end);
}

/** 受け入れ条件の 1 項目。index は 1 始まりで、文のない行（雛形の `- [ ] `）は数えない */
export interface AcceptanceItem {
  index: number;
  text: string;
  checked: boolean;
}

/** 節の中のチェックリストの 1 行。[1] が印、[2] が文（空のこともある）。CRLF の本文は行末の \r を文に入れない */
const CHECK_LINE = /^- \[([ xX])\] (.*?)\r?$/;

/** 節を行に割り、文のある項目に番号を振る。節がなければ undefined */
function scanAcceptance(body: string) {
  const range = bodySectionRange(body, "acceptance");
  if (!range) return undefined;
  const lines = body.slice(range.start, range.end).split("\n");
  const items: (AcceptanceItem & { line: number })[] = [];
  lines.forEach((line, i) => {
    const m = CHECK_LINE.exec(line);
    const text = m?.[2]?.trim();
    if (!m || !text) return;
    items.push({ index: items.length + 1, text, checked: m[1] !== " ", line: i });
  });
  return { range, lines, items };
}

/**
 * `## 受け入れ条件` の節の項目を番号・文・済みで返す（TK-3）。
 * 節がなければ undefined、節はあるが項目がなければ []（lint の missing / empty の区別に使う）
 */
export function parseAcceptance(body: string): AcceptanceItem[] | undefined {
  return scanAcceptance(body)?.items.map(({ line: _line, ...item }) => item);
}

/**
 * 番号で指した項目の印だけを `[x]` か `[ ]` に書き換えた本文を返す（TK-5）。
 * 他の行・他の節は変えない。節がないか範囲外の番号は何もしない（検査は呼び手）
 */
export function setAcceptance(body: string, indexes: readonly number[], checked: boolean): string {
  const scan = scanAcceptance(body);
  if (!scan) return body;
  const targets = new Set(indexes);
  const lines = [...scan.lines];
  for (const item of scan.items) {
    if (!targets.has(item.index)) continue;
    lines[item.line] = lines[item.line]!.replace(/^- \[[ xX]\]/, `- [${checked ? "x" : " "}]`);
  }
  return body.slice(0, scan.range.start) + lines.join("\n") + body.slice(scan.range.end);
}
