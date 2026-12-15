// config.yaml のスキーマ。項目の全体はここが正本（requirements.md 5.10）。
// 葉でない項目は振り返りの観点（retro.perspectives）とラベルの軸（labels.axes）で、下の「各項目の文」と scope は葉の項目の話。
// 入れ子の既定は prefault で与える（Zod 4 の default は検証を短絡するため）。
// 各項目の文は described に書く：description（詳しい説明。スキーマの describe になる）と、設定画面が短く出すための
// summary（1 行の要約）・example（例の値）・empty（空のときの動き）・options（選択肢ごとの説明）。configFields が設定画面（config.show の fields）に渡す。
// 表示言語ごとの訳は web の l10n-core.ts（CONFIG_DESCRIPTIONS。鍵は文そのもの）に置き、文を書き換えたら訳の鍵も直す（web の l10n.test.ts が知らせる）。
// 項目ごとの範囲（scope）もここで決める：local の項目だけが、Git に入らない個人の設定（deguboard-local/config.yaml）で上書きできる

import { z } from "zod";
import { checkAgentNames, detectableAgentNames } from "../agents/index.js";
import { GUIDE_TOPICS } from "../guide/topics.js";
import { isSafeBranchName, slugSchema } from "./common.js";
import { NO_DATA_REMOTE } from "./data-remote.js";
import { DATA_REMOTE_NAME, looksLikeRemoteUrl } from "./remote-url.js";
import { REVIEW_MODES } from "./review-mode.js";
import { labelPrefixesProblem, PREFIX_VALUE_FORM } from "./branch-prefix.js";
import { PROMOTE_VALUE_FORM, promotionsProblem } from "./promote.js";
import { BASE_VALUE_FORM, labelBasesProblem } from "./ticket-base.js";
import { BASE_PATTERN_FORM, baseMethodsProblem, PR_MERGE_METHODS } from "./merge-method.js";

export { PR_MERGE_METHODS };

const COMMIT_MODES = ["each", "batch", "manual"] as const;
export type CommitMode = (typeof COMMIT_MODES)[number];
const PUSH_MODES = ["auto", "manual"] as const;
export type PushMode = (typeof PUSH_MODES)[number];
/** actions.test を回す時間の上限（品質ゲートの検査）。リポジトリの検査の全体（テストを含む）を回すので長めにとる */
export const ACTIONS_TEST_TIMEOUT_MS = 30 * 60_000;

/** コードのリモートの名前の既定（git.remote・dg init --remote を省いたとき） */
export const DEFAULT_REMOTE = "origin";

export { NO_DATA_REMOTE };

/**
 * データ（deguboard ブランチ）を fetch・push するリモートを指す config の値（リモートの名前か、データのリポジトリの URL）。
 * git.data_remote を省けば（空なら）git.remote と同じで、
 * NO_DATA_REMOTE なら null（データのリモートなし。呼び出し側は repo.dataRemote を null にして、リモートのないときの経路に乗せる）。
 * URL を手元のリモートの名前に結ぶのは呼び出し側（git/repo.ts の resolveDataRemote）。
 * データのリモートの値の決め方はここだけにする：openContext（init の値を重ねて渡す）と、ストアを開かない
 * storage/remote-name.ts の resolveConfigDataRemote（storelessContext と Stop のフックの速い経路）がここを呼ぶ
 */
export function dataRemoteNameOf(config: {
  git: { remote: string; data_remote: string };
}): string | null {
  if (config.git.data_remote === NO_DATA_REMOTE) return null;
  return config.git.data_remote || config.git.remote;
}

/**
 * 保存済みのデータのリモートの値（git.data_remote と、空のときの git.remote）がこのクローンで指すもの（config.show の data_remotes）。
 * url は使うリモートの名前と、認証情報を落とした URL（from_code は git.data_remote が空なので git.remote のリモートを使っている）、
 * none はデータを同期しない、missing はこのクローンにその名前のリモートがない、
 * by_url は値が URL で、同じリポジトリを指すリモートがこのクローンにない（dg が足す。足せないときは同期しない）
 */
export type DataRemoteView =
  | { kind: "url"; name: string; url: string; from_code: boolean }
  | { kind: "none" }
  | { kind: "missing"; name: string }
  | { kind: "by_url" };

/**
 * config のデータのリモートの値と、その値に当たった手元のリモート（git/repo.ts の findDataRemoteView。なければ null）から、
 * 設定画面に出すものを決める。名前か URL かの見分け（looksLikeRemoteUrl）と URL の比べ方は core だけが持ち、画面は写さない。
 * 値が空（git.remote も空）なら null
 */
export function dataRemoteViewOf(
  config: { git: { remote: string; data_remote: string } },
  found: { name: string; url: string } | null,
): DataRemoteView | null {
  const value = dataRemoteNameOf(config);
  if (value === null) return { kind: "none" };
  if (value === "") return null;
  if (found)
    return {
      kind: "url",
      name: found.name,
      url: found.url,
      from_code: config.git.data_remote === "",
    };
  return looksLikeRemoteUrl(value) ? { kind: "by_url" } : { kind: "missing", name: value };
}

/** データのリモートでのデータのブランチ名の既定（git.data_branch を省いたとき。前からのリポジトリと同じ名前） */
export const DEFAULT_DATA_BRANCH = "deguboard";

/** config が決めるデータの置き場所：データのリモートの名前か URL（なしにしたときは null）とデータのブランチ名 */
export interface DataTarget {
  remote: string | null;
  branch: string;
}

export function dataTargetOf(config: {
  git: { remote: string; data_remote: string; data_branch: string };
}): DataTarget {
  return { remote: dataRemoteNameOf(config), branch: config.git.data_branch };
}

/**
 * データのブランチ名（git.data_branch・dg init --data-branch）が使えないときの理由と勧める名前。使えれば undefined。
 * `/` を拒むのは、1 つのデータのリモートに置く各カンバンのブランチが ref の上でぶつからないように：`deguboard/webapp` は
 * ほかのカンバンの `deguboard` ブランチと同じリモートに並べられない（refs/heads/deguboard がファイルとディレクトリを兼ねられない）
 */
export function dataBranchProblem(name: string): string | undefined {
  if (name.includes("/")) {
    const suggested = name.split("/").filter(Boolean).join("-") || "deguboard-<name>";
    return `The data branch name "${name}" contains "/", which clashes in Git's refs with another board's branch in the same data repository (deguboard/webapp and deguboard cannot both exist). Use a name without "/", such as ${suggested} (deguboard-<name> is recommended)`;
  }
  if (!isSafeBranchName(name))
    return `The data branch name "${name}" cannot be used as a Git branch name. Use a name like deguboard-<name> (for example deguboard-webapp)`;
  return undefined;
}

/** 設定の 1 項目の文。description は CLI とスキーマ向けの詳しい説明（全文）で、ほかは設定画面が短く出すための文 */
interface FieldTexts {
  /** 1 行の要約 */
  summary: string;
  /** 詳しい説明。スキーマの describe になる */
  description: string;
  /** 例の値（項目の値と同じ形。配列の項目は配列） */
  example?: unknown;
  /** 空の値のときの動き。既定が空でない文字列の項目は書かない（EMPTY_RETURNS_TO_DEFAULT になる） */
  empty?: string;
  /** 選択肢ごとの説明（選択肢 → 説明） */
  options?: Record<string, string>;
}

/** スキーマ（describe を付けた後の実体）から、その項目の文を引く表。Zod の meta に入れると JSON Schema に出てしまうので、外に持つ */
const fieldTexts = new WeakMap<z.ZodType, FieldTexts>();

/** スキーマに項目の文を付ける。description は describe に入れ、残りは configFields が読む */
function described<T extends z.ZodType>(schema: T, texts: FieldTexts): T {
  const out = schema.describe(texts.description);
  fieldTexts.set(out, texts);
  return out;
}

/** 既定が空でない文字列の項目（clears_to_default）を空にしたときの動き */
const EMPTY_RETURNS_TO_DEFAULT =
  "Returns to the default (in personal settings, to the team's value)";

const LIGHT_CHECK_UNUSED = "The lighter check is not used (actions.test runs)";
const PARENT_MODEL = "The parent's model";

/** guide.notes.<topic> の項目。どの topic も同じ実体なので、要約と詳しい説明をここ 1 か所で持つ */
const noteField = described(z.string().default(""), {
  summary: "Document inserted just after the guide title. A path relative to the repository root",
  description:
    "Path of a document inserted just after the guide title (just after the section heading when a section is shown). A path relative to the repository root; paths outside the repository are not read. Empty inserts nothing. A document with headings (#) is not inserted.",
  example: "docs/notes.md",
  empty: "Inserts nothing",
});

/** Plan の難しさの段階（PL-1）。models.<tier> と models.<agent>.<tier> の鍵 */
const MODEL_TIERS = ["light", "standard", "heavy"] as const;

/**
 * models.<agent>.<tier> の項目。モデル名は製品ごとに違うので、dg next を呼んだ agent ごとに models.<tier> を上書きできる。
 * どの agent も同じ実体なので、文は段階ごとに 1 つだけ持つ（agent の名前は鍵が示す）
 */
const agentModelsSchema = z
  .looseObject(
    Object.fromEntries(
      MODEL_TIERS.map((tier) => [
        tier,
        described(z.string().default(""), {
          summary: `Model for Plan tier ${tier} when this agent calls dg next`,
          description: `Model for Plan tier ${tier} when the agent in this key calls dg next (it overrides models.${tier} for that agent). When empty, models.${tier}`,
          empty: `models.${tier} is used`,
        }),
      ]),
    ) as Record<(typeof MODEL_TIERS)[number], z.ZodDefault<z.ZodString>>,
  )
  .prefault({});

/** 指標の値の良い向き。higher は大きいほど良く、lower は小さいほど良い */
export const RETRO_GRADE_DIRECTIONS = ["higher", "lower"] as const;
export type RetroGradeDirection = (typeof RETRO_GRADE_DIRECTIONS)[number];

/**
 * 評価の基準の向きと境目の矛盾。なければ undefined。
 * 境目はその値を含む（higher なら a 以上が A、b 以上が B、ほかは C。lower なら a 以下が A、b 以下が B、ほかは C）ので、
 * A の境目は B の境目より良い側になければならない。同じ値は B の幅がなくなるので弾く
 */
export function retroGradeProblem(grade: {
  better: RetroGradeDirection;
  a: number;
  b: number;
}): string | undefined {
  if (grade.better === "higher" && grade.a <= grade.b)
    return `With better: higher, the boundary of A (${grade.a}) must be greater than the boundary of B (${grade.b})`;
  if (grade.better === "lower" && grade.a >= grade.b)
    return `With better: lower, the boundary of A (${grade.a}) must be less than the boundary of B (${grade.b})`;
  return undefined;
}

/**
 * 指標の評価の基準（任意）。良い向きと、A と B の境目の値。値を A / B / C にするのはエージェント（dg guide retro）で、dg は計算しない。
 * 基準のない指標は評価しない（良い向きのない指標もあるので、任意にする）
 */
const retroGradeSchema = z
  .looseObject({
    better: z
      .enum(RETRO_GRADE_DIRECTIONS)
      .describe("Which way is better: higher (a larger value) or lower (a smaller value)"),
    a: z
      .number()
      .describe("Boundary of A, inclusive: at least this value with higher, at most with lower"),
    b: z
      .number()
      .describe(
        "Boundary of B, inclusive: at least this value with higher, at most with lower. Anything worse is C",
      ),
  })
  .superRefine((grade, ctx) => {
    const problem = retroGradeProblem(grade);
    if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem, path: ["a"] });
  });
export type RetroGrade = z.output<typeof retroGradeSchema>;

/**
 * 振り返りの指標の定義（1 つ）。dg が実行する式ではなく、エージェントが読んで計算する数え方の文と、
 * 数字の出どころのコマンド。人が承認したものだけを `dg retro metric` が書く
 */
export const retroMetricSchema = z.looseObject({
  definition: z
    .string()
    .min(1)
    .describe("How to count the metric, as a sentence the agent reads and computes from"),
  sources: z
    .array(z.string().min(1))
    .min(1)
    .describe("Commands the numbers come from (such as dg metrics show --iteration <S>)"),
  unmeasured: z
    .string()
    .min(1)
    .optional()
    .describe("The part of the perspective's question this metric cannot measure"),
  grade: retroGradeSchema
    .optional()
    .describe(
      "Criterion that grades the value A, B, or C (the better direction and the boundaries of A and B). A metric without it is not graded",
    ),
});
export type RetroMetric = z.output<typeof retroMetricSchema>;

/** 振り返りの観点（1 つ）。名前と問いと、承認した指標の定義（指標の ID → 定義。空なら定義のない観点） */
export const retroPerspectiveSchema = z.looseObject({
  name: z.string().min(1).describe("Name of the perspective"),
  question: z.string().min(1).describe("The question the perspective answers"),
  metrics: z
    .record(slugSchema, retroMetricSchema)
    .default({})
    .describe("Approved metric definitions (metric ID → definition)"),
});
export type RetroPerspective = z.output<typeof retroPerspectiveSchema>;

/**
 * 振り返りの観点の既定。Agentic-Agile の評価の枠組み（microsoft/agentic-agile-template の docs/evaluation-framework.md）にもとづく 7 つと、
 * 規模（scale）の 8 つ。規模は良い向きのない数字（トークン・チケット数・変更行・リードタイム・ラベルの内訳）の置き場で、
 * ほかの観点の指標の評価を読む前提になるので先頭に置く。
 * どれも指標の定義は空（測りたいものと測れるものは利用者ごとに違うので、指標は決め打ちしない。推薦の指標は retro-recommended.ts）。
 * 名前と問いは英語で持ち、画面は既定のままの観点だけを表示言語に訳す（web の DEFAULT_VALUES）
 */
const DEFAULT_RETRO_PERSPECTIVES: Record<string, RetroPerspective> = {
  scale: {
    name: "Scale",
    question:
      "How large was the Iteration (tickets, changed lines, tokens, and lead time), and where did the work go?",
    metrics: {},
  },
  outcome: {
    name: "Outcome",
    question: "Was the goal met? What was finished, dropped, and carried over?",
    metrics: {},
  },
  review: {
    name: "Review effectiveness",
    question: "Did the review find defects before the merge and converge in few rounds?",
    metrics: {},
  },
  spec: {
    name: "Spec quality",
    question:
      "Did the tickets (acceptance criteria and scope) draw out a deliverable that passes without rework?",
    metrics: {},
  },
  slicing: {
    name: "Slicing",
    question:
      "Was the work divided into sizes and boundaries that can advance side by side without colliding?",
    metrics: {},
  },
  stability: {
    name: "Agent stability",
    question: "Did the agents' work finish stably, without failures, interruptions, or retries?",
    metrics: {},
  },
  cost: {
    name: "Cost",
    question: "Where were time and tokens spent, and were they worth the outcome?",
    metrics: {},
  },
  improvement: {
    name: "Improvement tracking",
    question:
      "Was the Try of the previous retrospective finished, and did the numbers it aimed at move?",
    metrics: {},
  },
};

/** ラベルの軸（1 つ）。名前と 1 行の説明 */
export const labelAxisSchema = z.looseObject({
  name: slugSchema.describe("Name of the axis (a slug, such as area)"),
  description: z
    .string()
    .min(1)
    .describe("What the axis tells about a ticket, in one line (such as which part it touches)"),
});
export type LabelAxis = z.output<typeof labelAxisSchema>;

export const configSchema = z.looseObject({
  git: z
    .looseObject({
      remote: described(z.string().min(1).default(DEFAULT_REMOTE), {
        summary: "Git remote of the code (work branches and pull requests)",
        description:
          "Git remote of the code (work branches and pull requests). The kanban data also syncs with it unless git.data_remote is set",
      }),
      data_remote: described(z.string().default(""), {
        summary: "Git remote that the kanban data is fetched from and pushed to",
        description: `Git remote that the kanban data (the deguboard branch) is fetched from and pushed to, when the data is kept in a repository other than the code's. A remote name, or the URL of the data repository. For a URL, each clone uses its remote that points to the same host and path (an https URL and an ssh or scp-style URL of one repository count as the same), and when it has none, dg adds one named ${DATA_REMOTE_NAME}; when a remote that dg added for an earlier URL has that name, it stays and the new one gets a numbered name (${DATA_REMOTE_NAME}-2). A URL that carries credentials (user:token@) is rejected. Empty uses git.remote. ${NO_DATA_REMOTE} means no data remote: the data stays on this machine and dg never fetches or pushes it, even when the code has a remote, while work branches and pull requests keep using git.remote (dg init --no-data-remote starts a board this way; on a board whose data branch is already on the data remote, only a personal setting (--local) can be ${NO_DATA_REMOTE}). When the named remote is not in a clone, or the name dg would add a URL under is a remote that dg did not add, commands that push stop and tell how to add it. A change to the team's value is committed and pushed to the current data remote right away, so that clones still using it learn of the move (a change to ${NO_DATA_REMOTE} is committed and not pushed). For how to move the data to another repository, see dg guide overview`,
        example: "deguboard-data",
        empty: "Uses git.remote",
      }),
      data_branch: described(
        z
          .string()
          .superRefine((name, ctx) => {
            const problem = dataBranchProblem(name);
            if (problem) ctx.addIssue({ code: "custom", message: problem });
          })
          .default(DEFAULT_DATA_BRANCH),
        {
          summary: "Branch of the data remote that holds this repository's kanban",
          description:
            "Branch of the data remote that holds this repository's kanban. Only this branch is fetched, integrated, and pushed, so several repositories can keep separate kanbans in one dedicated data repository, each under its own branch (deguboard-<name> is recommended). A name with / is rejected. Everyone who can read the data repository can read every kanban in it. A new clone passes it to dg init --data-branch (the config is inside the data). A change to the team's value is committed and pushed to the current branch right away, so that clones still using it learn of the move. For how to move the data, see dg guide overview",
          example: "deguboard-webapp",
        },
      ),
      base_branch: described(z.string().min(1).default("main"), {
        summary: "Default base branch of a ticket",
        description:
          "Default base branch of a ticket: the base that dg ticket claim records on a ticket when nothing else gives one (the ticket's own base, git.label_bases, the Epic's base, and the Iteration's base come first, in this order), and the base used for a ticket that has no base recorded. A ticket's work branch is cut from the ticket's base, and whether it is merged is decided against that base. Changing it first writes the previous value, as base, to the tickets in progress and in review that have none, so that work already started keeps its base",
      }),
      // ラベルの決まり（チケットの base を決める 2 番目の出どころ。model/ticket-base.ts）。チーム専用：人ごとに違うと、
      // 同じチケットの base が claim した人で変わる
      label_bases: described(
        z
          .array(z.string().min(1))
          .superRefine((entries, ctx) => {
            const problem = labelBasesProblem(entries);
            if (problem) ctx.addIssue({ code: "custom", message: problem });
          })
          .default([]),
        {
          summary: "Base branch for tickets that carry a label, as <label>=<branch>",
          description: `Rules that give a ticket its base branch by label, one per entry as <label>=<branch>, where <branch> is ${BASE_VALUE_FORM} (e.g. hotfix=release/1.x). When dg ticket claim records the ticket's base, the first entry whose label the ticket carries is used, after the ticket's own base (dg ticket update --base) and before the Epic's base, the Iteration's base, and git.base_branch. A label can be listed once. A base already recorded on a ticket does not change when the rules change`,
          example: ["hotfix=release/1.x"],
          empty: "No ticket gets its base from a label",
        },
      ),
      // ラベルの決まり（作業ブランチの名前の接頭辞。model/branch-prefix.ts）。チーム専用：人ごとに違うと、
      // 同じチケットのブランチの名前の形が claim した人で変わる
      label_prefixes: described(
        z
          .array(z.string().min(1))
          .superRefine((entries, ctx) => {
            const problem = labelPrefixesProblem(entries);
            if (problem) ctx.addIssue({ code: "custom", message: problem });
          })
          .default([]),
        {
          summary: "Work branch prefix for tickets that carry a label, as <label>=<prefix>",
          description: `Rules that put a prefix in front of a ticket's work branch name by label, one per entry as <label>=<prefix>, where <prefix> is ${PREFIX_VALUE_FORM} (e.g. hotfix=hotfix). dg ticket claim and dg ticket update --branch record the branch of a ticket that carries the label as <prefix>/<id>-<value> (hotfix/t12-fix-login) instead of <id>-<value>, using the first entry whose label the ticket carries. A label can be listed once. Writing a rule is rejected when a branch with the same name as its prefix exists in the repository or on the code remote (git cannot hold both hotfix and hotfix/t12-fix-login). A branch already recorded on a ticket does not change when the rules change`,
          example: ["hotfix=hotfix"],
          empty: "No work branch gets a prefix",
        },
      ),
      // 長く続くブランチどうしの統合の流れの宣言（model/promote.ts の parsePromotion）。dg next が統合チケットの起票を勧める
      // 根拠にだけ使う（commands/promote-next.ts）。チーム専用：人ごとに違うと、勧める統合が dg next を呼んだ人で変わる
      promotions: described(
        z
          .array(z.string().min(1))
          .superRefine((entries, ctx) => {
            const problem = promotionsProblem(entries);
            if (problem) ctx.addIssue({ code: "custom", message: problem });
          })
          .default([]),
        {
          summary: "Long-lived branches that are merged into another, as <from>=<to>",
          description: `Flows between long-lived branches, one per entry as <from>=<to>, where <from> and <to> are ${PROMOTE_VALUE_FORM} (e.g. develop=main). When <from> has changes that <to> does not have and no unfinished promote ticket merges <from> into <to>, dg next of a done ticket suggests filing one (a ticket made with dg ticket create --promote-from <from> --promote-to <to>), and a person decides whether to file it. dg files and merges nothing from this list by itself, and a promote ticket can be filed for branches that are not listed`,
          example: ["develop=main"],
          empty: "dg next suggests a promote ticket only for an Epic's base branch that dg created",
        },
      ),
    })
    .prefault({}),
  worktree: z
    .looseObject({
      root: described(z.string().min(1).default("../<repo>.worktrees"), {
        summary: "Where work worktrees go",
        description: "Where work worktrees go. A path relative to the repository",
      }),
      setup: described(z.array(z.string().min(1)).default([]), {
        summary: "Setup command run first in a new work worktree",
        description:
          "Argument array of the setup command run first in a work worktree that claim created (e.g. [mise, run, setup]). Empty runs nothing. If it fails, claim still succeeds and the warnings give the failure and the command to run by hand",
        example: ["mise", "run", "setup"],
        empty: "Runs nothing",
      }),
    })
    .prefault({}),
  commit: z
    .looseObject({
      mode: described(z.enum(COMMIT_MODES).default("batch"), {
        summary: "When ticket writes are committed",
        description:
          "each: commit on every write / batch: leave changes in the working tree; dg commit, dg sync, and immediate operations commit them together / manual: only dg commit and immediate operations",
        options: {
          each: "Commit on every write",
          batch:
            "Leave changes in the working tree; dg commit, dg sync, and immediate operations commit them together",
          manual: "Commit only on dg commit and immediate operations",
        },
      }),
    })
    .prefault({}),
  push: z
    .looseObject({
      mode: described(z.enum(PUSH_MODES).default("auto"), {
        summary: "When commits are pushed",
        description:
          "auto: push on every commit / manual: dg sync pushes (immediate operations push even in manual)",
        options: {
          auto: "Push on every commit",
          manual: "dg sync pushes (immediate operations push even in manual)",
        },
      }),
    })
    .prefault({}),
  metrics: z
    .looseObject({
      // 会話記録を読んで使用量を補う設定（MT-2）。既定で読み、止めるのはチームが false と書くか個人の環境変数
      read_transcripts: described(z.boolean().default(true), {
        summary: "Read conversation transcripts to fill in usage",
        description:
          "Whether run finish and run refresh read conversation transcripts through the Adapter to fill in usage. Machines with DEGUBOARD_NO_TRANSCRIPTS never read them, even when true",
      }),
      // 検査とテストに数えるコマンドに足すもの（MT-1。見分け方は agents/check-commands.ts）
      check_commands: described(z.array(z.string().min(1)).default([]), {
        summary: "More commands counted as checks and tests in a Run's check_seconds",
        description: `Commands counted, besides the defaults, as checks and tests when a Run is closed: the seconds they ran in the foreground are recorded in the Run's check_seconds (dg metrics show adds them up). The defaults are always counted: actions.test, actions.light_test, actions.pre_review_test, and dg gate --only check. One command per entry, as its words separated by spaces (e.g. mise run test). A Bash command counts when one of its parts (split at && || ; | and newlines), after leading VAR=value assignments, starts with the words of an entry, so mise run test does not count mise run test:related. Counted only for Runs of ${checkAgentNames().join(", ")}, from the conversation record (metrics.read_transcripts); the command strings are not recorded`,
        example: ["mise run test"],
        empty: "Only the defaults are counted",
      }),
    })
    .prefault({}),
  notify: z
    .looseObject({
      approvals: described(z.boolean().default(true), {
        summary: "Notify in VS Code when Plans awaiting approval or tickets in review increase",
        description:
          "Whether the VS Code extension shows a notification when Plans awaiting approval or tickets in review increase (the count is always shown)",
      }),
    })
    .prefault({}),
  actions: z
    .looseObject({
      test: described(z.array(z.string().min(1)).default([]), {
        summary: "Command run by the quality gate's check",
        description:
          "Argument array of the command that the quality gate's check (dg gate, dg pr ready, dg pr merge) runs (e.g. [mise, run, check]). When empty, the gate's check does not judge (the repo's own checks are confirmed instead)",
        example: ["mise", "run", "check"],
        empty: "The gate's check does not judge",
      }),
      light_test: described(z.array(z.string().min(1)).default([]), {
        summary: "Lighter check run instead of actions.test when only light paths changed",
        description:
          "Argument array of the lighter check the quality gate's check runs instead of actions.test when every file changed since the last commit whose actions.test passed (the diff against base when there is none) falls under actions.light_paths (e.g. [mise, run, check:light]). When this or actions.light_paths is empty, actions.test always runs. When actions.test is empty, the lighter check does not run either",
        example: ["mise", "run", "check:light"],
        empty: LIGHT_CHECK_UNUSED,
      }),
      light_paths: described(z.array(z.string().min(1)).default([]), {
        summary: "Globs of files the lighter check is enough for",
        description:
          "Globs of files the lighter check (actions.light_test) is enough for (relative to the repository top; * and ? do not cross /, ** crosses directories; e.g. docs/**). If even one file changed since the last commit whose actions.test passed (or against base, when there is none) falls outside, actions.test runs",
        example: ["docs/**"],
        empty: LIGHT_CHECK_UNUSED,
      }),
      // 見直しの前と手直しの後の検査（dg gate --only check）。選び方は commands/gate-check.ts の planCheck
      pre_review_test: described(z.array(z.string().min(1)).default([]), {
        summary: "Check run by dg gate --only check, before the review, instead of actions.test",
        description:
          "Argument array of the check that dg gate --only check (run before the push: before the review and after a fix) runs instead of actions.test (e.g. [mise, run, check:pre-review]). When only files under actions.light_paths changed, actions.light_test still runs instead. Passing it does not count as actions.test: the check of dg pr ready and dg pr merge runs actions.test. When empty, dg gate --only check runs actions.test. When actions.test is empty, this check does not run either",
        example: ["mise", "run", "check:pre-review"],
        empty: "dg gate --only check runs actions.test",
      }),
    })
    .prefault({}),
  work: z
    .looseObject({
      parallel: described(z.number().int().min(1).max(10).default(3), {
        summary: "Most tickets of a Plan advanced at the same time (1 to 10)",
        description:
          "Most tickets of a Plan advanced at the same time with a subagent each (dg guide parallel). An integer from 1 to 10",
      }),
    })
    .prefault({}),
  merge: z
    .looseObject({
      method: described(z.enum(PR_MERGE_METHODS).default("squash"), {
        summary: "Merge method dg pr merge uses by default",
        description:
          "Merge method dg pr merge uses when --method is omitted, the ticket is not a promote ticket (whose pull request always goes in with a merge commit), and no entry of merge.base_methods matches the ticket's base (squash, merge, or rebase)",
        options: {
          squash: "Squash the PR's commits into one commit",
          merge: "Make a merge commit",
          rebase: "Rebase the PR's commits onto the base branch",
        },
      }),
      // 向き先のパターンごとの方法（model/merge-method.ts）。チーム専用：人ごとに違うと、同じ base へのマージの形が
      // マージした人で変わる
      base_methods: described(
        z
          .array(z.string().min(1))
          .superRefine((entries, ctx) => {
            const problem = baseMethodsProblem(entries);
            if (problem) ctx.addIssue({ code: "custom", message: problem });
          })
          .default([]),
        {
          summary: "Merge method by the base branch's name, as <pattern>=<method>",
          description: `Rules that choose the merge method by the ticket's base branch (the branch the PR merges into), one per entry as <pattern>=<method>, where <pattern> is ${BASE_PATTERN_FORM} and <method> is squash, merge, or rebase (e.g. feature/*=squash, main=merge). When --method is omitted, dg pr merge uses the first entry whose pattern matches the whole base name, and merge.method when none matches; a promote ticket is merged with a merge commit whatever the entries say. A pattern can be listed once. dg merge (review.mode local) always squashes: it refuses a ticket whose base matches an entry with merge or rebase, before anything is judged`,
          example: ["feature/*=squash", "main=merge"],
          empty: "merge.method applies to every base",
        },
      ),
      delete_branch: described(z.boolean().default(false), {
        summary: "Delete the work branch when dg pr merge merges",
        description:
          "Whether dg pr merge also deletes the remote and local work branch when --delete-branch is omitted, and whether dg sync deletes the worktree and work branch that remain when it moves a ticket to done",
      }),
      // 個人で上書きできる：触れるのはその人の clone のローカルの base だけで、PR の流れと記録は変わらない（LOCAL_KEYS）
      update_base: described(z.boolean().default(true), {
        summary: "Fast-forward the local base branch after a PR is merged",
        description:
          "Whether dg pr merge, after it merges, and dg sync, when it moves a ticket to done, fetch the base branch and fast-forward the local base branch to it (in the worktree that has it checked out, or only the ref when none has). When it cannot be fast-forwarded, nothing is changed and warnings give the reason and the command to do it by hand. false leaves the local base branch untouched. dg merge (review.mode local) always advances it as part of the merge",
      }),
    })
    .prefault({}),
  review: z
    .looseObject({
      // PR を使う形か使わない形か。gh を呼ぶかはこの値だけで決める（model/review-mode.ts）。
      // チーム専用：人ごとに形が違うと、同じチケットを PR の条件で通す人と PR なしで通す人に分かれる
      mode: described(z.enum(REVIEW_MODES).default("pr"), {
        summary: "Whether review and merge go through GitHub pull requests",
        description:
          "pr: review, the quality gate, and merge go through a GitHub pull request, which dg reads and advances with gh / local: no pull request is used, for a repository with no remote or with a remote that is not GitHub. dg never calls gh: reconcile uses only the Git facts, and dg gate judges the tip of the work branch instead of a pull request (dg gate --help). dg pr ready and dg pr merge are refused: in their place, dg ready moves a ticket to review and dg merge squashes its work branch into the base branch on this machine, after the same quality gate (dg merge --help). dg does not switch to local by itself when gh fails",
        options: {
          pr: "Review and merge through a GitHub pull request, read with gh",
          local: "No pull request: dg never calls gh, and the gate judges the work branch's tip",
        },
      }),
      heavy_categories: described(z.array(z.string().min(1)).default([]), {
        summary: "Review finding categories always treated as heavy",
        description:
          "Review finding categories (run review-result --findings-file) treated as heavy regardless of severity. Empty by default, so the reviewer's severity is kept",
        empty: "The reviewer's severity is kept",
      }),
    })
    .prefault({}),
  lint: z
    .looseObject({
      require_iteration: described(z.boolean().default(false), {
        summary: "Have dg lint flag tickets worked on outside an Iteration",
        description:
          "Whether dg lint flags tickets that moved past todo or abandoned without being in an Iteration (except done tickets in closed Epics). When it is true, dg ticket claim, and dg ticket move from todo to in_progress or review, add a ticket with no Iteration to one (see dg ticket claim --help)",
      }),
    })
    .prefault({}),
  models: z
    .looseObject({
      light: described(z.string().default(""), {
        summary: "Model for Plan tier light and for research",
        description:
          "Model for Plan tier light (docs, settings, and wording only) and for research within implementation. When empty, the parent's model",
        example: "haiku",
        empty: PARENT_MODEL,
      }),
      standard: described(z.string().default(""), {
        summary: "Model for Plan tier standard",
        description:
          "Model for Plan tier standard (anything that is not light or heavy). When empty, the parent's model",
        example: "sonnet",
        empty: PARENT_MODEL,
      }),
      heavy: described(z.string().default(""), {
        summary: "Model for Plan tier heavy",
        description:
          "Model for Plan tier heavy (design decisions, data shapes, multiple packages, bugs of unknown cause). When empty, the parent's model",
        example: "opus",
        empty: PARENT_MODEL,
      }),
      // agent ごとの上書き（models.<agent>.<tier>）。鍵は、呼んだ agent を判定できる Adapter だけから作る。
      // 判定できない agent（detect を持たない Adapter）の鍵は dg next が決して引かず、設定しても黙って無視されるため
      ...Object.fromEntries(detectableAgentNames().map((agent) => [agent, agentModelsSchema])),
    })
    .prefault({}),
  guide: z
    .looseObject({
      notes: z
        .looseObject(Object.fromEntries(GUIDE_TOPICS.map((topic) => [topic, noteField])))
        .prefault({}),
    })
    .prefault({}),
  priority: z
    .looseObject({
      high: described(
        z
          .string()
          .default(
            "User-visible bugs, documents that mislead users, exploitable vulnerabilities, license omissions, failing checks, and anything blocking other tickets",
          ),
        {
          summary: "Criteria for priority high",
          description:
            "Criteria for priority high. Used when creating and reviewing tickets, and by the priority marks and selection hints on screen",
        },
      ),
      medium: described(
        z
          .string()
          .default(
            "New features and improvements, missing or unstable tests, inconsistencies in internal docs, convention violations that do no harm yet, and dependencies that are far out of date",
          ),
        {
          summary: "Criteria for priority medium (the default)",
          description:
            "Criteria for priority medium (the default). Used when creating and reviewing tickets, and by the priority marks and selection hints on screen",
        },
      ),
      low: described(
        z
          .string()
          .default(
            "Unused code and dependencies, duplicated settings, inconsistent wording, and investigation and study that are not urgent",
          ),
        {
          summary: "Criteria for priority low",
          description:
            "Criteria for priority low. Used when creating and reviewing tickets, and by the priority marks and selection hints on screen",
        },
      ),
    })
    .prefault({}),
  retro: z
    .looseObject({
      // 観点ごとの入れ子で、葉の項目ではない。configFields（設定画面と config.set の項目）には出さず、
      // dg retro perspective・dg retro metric・dg retro remove が書く。
      // 既定は観点の一覧ごと（チームが 1 つでも書けば、書いた一覧がそのまま全体になる）
      perspectives: z
        .record(slugSchema, retroPerspectiveSchema)
        .default(() => structuredClone(DEFAULT_RETRO_PERSPECTIVES))
        .describe(
          "Perspectives of the retrospective (perspective ID → name, question, and approved metric definitions). Written by dg retro perspective, dg retro metric, and dg retro remove",
        ),
    })
    .prefault({}),
  labels: z
    .looseObject({
      // 軸の一覧で、葉の項目ではない。configFields（設定画面と config.set の項目）には出さず、dg label axis set・remove が書く。
      // 既定を持たない（default を付けない）：書いていない（まだ決めていない）・[]（使わないと決めた）・一覧（使う）の
      // 3 つの状態を読み分ける（model/label-axes.ts の labelAxesState。既定の軸を効かせない理由もその冒頭が指す ADR）
      axes: z
        .array(labelAxisSchema)
        .superRefine((axes, ctx) => {
          const seen = new Set<string>();
          for (const [index, axis] of axes.entries()) {
            if (seen.has(axis.name))
              ctx.addIssue({
                code: "custom",
                message: `The axis ${axis.name} is listed more than once`,
                path: [index, "name"],
              });
            seen.add(axis.name);
          }
        })
        .optional()
        .describe(
          "Axes the labels of a ticket follow (name and one-line description each). Not written: not decided yet. An empty list: decided not to use axes. Written by dg label axis set and dg label axis remove",
        ),
    })
    .prefault({}),
});
export type Config = z.output<typeof configSchema>;

/** 既定値だけの config */
export function defaultConfig(): Config {
  return configSchema.parse({});
}

/** 設定の 1 項目の型。画面はこれで入力欄（選択欄・チェック・数・テキスト・リスト）を選ぶ */
export type ConfigFieldType = "enum" | "boolean" | "number" | "string" | "list";

/**
 * 項目の範囲。team はチームの config.yaml だけで決まり、local は個人の設定（deguboard-local/config.yaml）で上書きできる。
 * 値は「個人 > チーム > 既定」の順に読む
 */
export type ConfigScope = "team" | "local";

/**
 * 個人で上書きできる項目。マシンの配置・作業の好み・使えるモデル・自分のマシンで許すことのように、人ごとに違ってよいもの。
 * 逆に、PR のマージ・記録に関わる項目はここに入れず、チーム専用にする。
 * 個人で外せると、同じチームでも PR の流れと記録の形が人ごとに変わり、チームで揃わなくなるため
 */
const LOCAL_KEYS: ReadonlySet<string> = new Set([
  "git.remote",
  "git.data_remote",
  "git.data_branch",
  "worktree.root",
  "commit.mode",
  "push.mode",
  ...MODEL_TIERS.map((tier) => `models.${tier}`),
  // agent ごとのモデル名も、使えるモデルが人ごとに違うので個人で上書きできる
  ...detectableAgentNames().flatMap((agent) =>
    MODEL_TIERS.map((tier) => `models.${agent}.${tier}`),
  ),
  "notify.approvals",
  // 同時に回せる数はマシンの重さと契約の上限で人ごとに違う
  "work.parallel",
  // マージの後に自分の clone のローカルの base を進めるか。PR のマージと記録は変わらないので、人ごとに違ってよい
  "merge.update_base",
]);

/** 項目（ドット区切りの名前）の範囲。スキーマにない名前は team（個人のファイルでは無視する） */
export function configScopeOf(key: string): ConfigScope {
  return LOCAL_KEYS.has(key) ? "local" : "team";
}

/** 設定の 1 項目（葉）。key は config.set に渡すドット区切りの名前 */
export interface ConfigField {
  key: string;
  type: ConfigFieldType;
  /** enum のときの選択肢 */
  options?: string[] | undefined;
  /** 選択肢ごとの説明（選択肢 → 説明）。選択肢のある項目（enum と、選択肢の配列）が持つ */
  option_descriptions?: Record<string, string> | undefined;
  /** 1 行の要約。設定画面が常に出す */
  summary: string;
  /** スキーマの describe（詳しい説明の全文） */
  description: string;
  /** 例の値（項目の値と同じ形）。例のある項目だけ */
  example?: unknown;
  /** 空の値のときの動き。空にできる項目（配列と文字列）だけ */
  empty?: string | undefined;
  default: unknown;
  scope: ConfigScope;
  /**
   * 空の値（空文字・null・省略）を渡すと、値を消して既定（--local ならチームの値）に戻す項目か。
   * 既定が空でない文字列の項目（priority.* など）だけ true。config.set の空の値の扱いと、設定画面の確認の文は、この値で決める
   * （既定が空の文字列は空のまま、配列は空の配列にし、選択肢は空を弾く）
   */
  clears_to_default: boolean;
}

/** default・prefault・optional の包みを外した中身 */
function unwrap(schema: z.ZodType): z.ZodType {
  let s = schema;
  while (s instanceof z.ZodDefault || s instanceof z.ZodPrefault || s instanceof z.ZodOptional)
    s = s.unwrap() as z.ZodType;
  return s;
}

function fieldOf(key: string, schema: z.ZodType, fallback: unknown): ConfigField {
  const inner = unwrap(schema);
  const texts = fieldTexts.get(schema);
  const field: ConfigField = {
    key,
    type: "string",
    summary: texts?.summary ?? "",
    description: schema.description ?? "",
    default: fallback,
    scope: configScopeOf(key),
    clears_to_default: false,
  };
  if (inner instanceof z.ZodEnum) {
    field.type = "enum";
    field.options = inner.options.map(String);
  } else if (inner instanceof z.ZodBoolean) field.type = "boolean";
  else if (inner instanceof z.ZodNumber) field.type = "number";
  else if (inner instanceof z.ZodArray) field.type = "list";
  else field.clears_to_default = typeof fallback === "string" && fallback !== "";
  if (texts?.options) field.option_descriptions = texts.options;
  if (texts?.example !== undefined) field.example = texts.example;
  const empty = texts?.empty ?? (field.clears_to_default ? EMPTY_RETURNS_TO_DEFAULT : undefined);
  if (empty !== undefined) field.empty = empty;
  return field;
}

/**
 * config.yaml の葉の項目を、スキーマの並びのまま既定値・説明・範囲つきで出す。
 * 鍵が利用者の決める入れ子（retro.perspectives）と、入れ子の一覧（labels.axes）は 1 つの入力欄に収まらないので出さない（専用のコマンドが書く）。
 * ここに出ない項目は個人の設定でも読まない（overlayLocalConfig がスキーマにない項目として無視する）
 */
export function configFields(): ConfigField[] {
  const defaults = defaultConfig() as Record<string, unknown>;
  const fields: ConfigField[] = [];
  // 入れ子は葉まで開く（guide.notes.<topic> は 2 段の下にある）
  const walk = (key: string, schema: z.ZodType, value: unknown): void => {
    const inner = unwrap(schema);
    if (inner instanceof z.ZodRecord) return;
    if (inner instanceof z.ZodArray && unwrap(inner.element as z.ZodType) instanceof z.ZodObject)
      return;
    if (inner instanceof z.ZodObject) {
      const values = (value ?? {}) as Record<string, unknown>;
      for (const [leaf, child] of Object.entries(inner.shape))
        walk(`${key}.${leaf}`, child as z.ZodType, values[leaf]);
    } else fields.push(fieldOf(key, schema, value));
  };
  for (const [top, schema] of Object.entries(configSchema.shape))
    walk(top, schema as z.ZodType, defaults[top]);
  return fields;
}

/** 入れ子の値を `commit.mode` のようなドット区切りの葉に開く。入れ子でない値（配列も）は葉 */
export function flattenConfig(value: unknown, prefix = ""): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return prefix ? { [prefix]: value } : {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    Object.assign(out, flattenConfig(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

/** 最上位の項目の新しい値を組み立てる。`commit.mode` のように入れ子なら、今の値を写して葉だけ置き換える。葉を undefined にすると、その葉と空になった入れ子を消す */
export function nestedConfigValue(current: unknown, keys: string[], leaf: unknown): unknown {
  if (keys.length === 0) return leaf;
  const [head, ...rest] = keys as [string, ...string[]];
  const base =
    typeof current === "object" && current !== null && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  const child = nestedConfigValue(base[head], rest, leaf);
  if (child === undefined) delete base[head];
  else base[head] = child;
  return Object.keys(base).length === 0 ? undefined : base;
}

/** スキーマの全項目の名前（最初に使うときに作る） */
let knownKeys: Set<string> | undefined;

/**
 * 個人の設定（deguboard-local/config.yaml の中身）をチームの値に重ねる。
 * 上書きできる項目（scope が local）で、スキーマに合う値だけを重ね、ほかは理由を集めて無視する
 */
export function overlayLocalConfig(
  team: Config,
  local: unknown,
): { config: Config; local: Record<string, unknown>; ignored: { key: string; reason: string }[] } {
  const ignored: { key: string; reason: string }[] = [];
  const applied: Record<string, unknown> = {};
  let config: Record<string, unknown> = { ...team };
  knownKeys ??= new Set(configFields().map((f) => f.key));
  for (const [key, value] of Object.entries(flattenConfig(local))) {
    if (!knownKeys.has(key)) {
      ignored.push({ key, reason: "Not in the schema" });
      continue;
    }
    if (configScopeOf(key) !== "local") {
      ignored.push({ key, reason: "Team-only setting (change it in the team's config.yaml)" });
      continue;
    }
    const [top, ...rest] = key.split(".") as [string, ...string[]];
    const probe = configSchema.safeParse({
      ...config,
      [top]: nestedConfigValue(config[top], rest, value),
    });
    if (!probe.success) {
      ignored.push({ key, reason: `Invalid value: ${z.prettifyError(probe.error)}` });
      continue;
    }
    config = probe.data;
    applied[key] = value;
  }
  return { config: config as Config, local: applied, ignored };
}
