// workflow.yaml の定義を、省いた項目を Core の既定で補った形にし、操作に当てる方針（越える条件と権限の値）を引く（ADR-003）

import { STATUSES, isForward, isTerminal, type Status } from "../model/common.js";
import {
  BOUNDARIES,
  EXCEPTION_MOVES,
  FLOW_DECIDED_STAGES,
  FLOW_ENTER_STAGES,
  FLOW_SKIP_KEY,
  GOVERNANCE_OPERATIONS,
  type Condition,
  type CustomStageDefinition,
  type Decision,
  type ExceptionMove,
  type FlowDecidedStage,
  type FlowEnterStage,
  type GovernanceOperation,
  type WorkflowDefinition,
  type WorkflowDefinitionInput,
} from "../model/workflow.js";
import { VERIFY_SCENES, type VerifyAssignment, type VerifyScene } from "../model/verify.js";
import { judgeDecisions, type Permission } from "./conditions.js";

/** 境目：越える条件（AND）と、決める人の権限の値 */
export interface Boundary {
  from: Status;
  to: Status;
  requires: readonly Condition[];
  decide: Decision;
}

export interface CustomStage extends CustomStageDefinition {
  id: string;
  /** 省いた enter は Core の既定で補う */
  enter: Decision;
}

/** 省いた項目を Core の既定で補った Workflow */
export interface ResolvedWorkflow {
  /** Status の表示名 */
  labels: Record<Status, string>;
  /** 3 つの境目（BOUNDARIES の順） */
  boundaries: readonly Boundary[];
  exceptions: Record<ExceptionMove, Decision>;
  /** 列ごとの上限。ない列は上限なし */
  wip: Partial<Record<Status, number>>;
  flow: {
    /** 段階の終わりの関所を誰が決めるか（workflow.yaml の値 1 つの書き方か decide） */
    stages: Record<FlowDecidedStage, Decision>;
    /**
     * 段階に入るのを誰が決めるか（workflow.yaml の enter）。dg flow next は値によらず中身の手より先に入る関所を返し、
     * dg checkpoint <段階> --enter がこの値で判定する
     */
    enter: Record<FlowEnterStage, Decision>;
    custom: readonly CustomStage[];
    skip: readonly string[];
  };
  governance: Record<GovernanceOperation, Decision>;
  /**
   * 場面 → config の verify の名前（回す順。書いた場面だけ。model/verify.ts）。既定は持たない：書いていない場面は何も回さない。
   * 名前が config にあるかはここでは見ない
   */
  verify: VerifyAssignment;
}

// ---- Core の既定（省いた項目の値。dg init が置く既定の workflow.yaml も同じ値を書く） ----

const DEFAULT_LABELS: Record<Status, string> = {
  todo: "Todo",
  in_progress: "In Progress",
  review: "Review",
  done: "Done",
  abandoned: "Abandoned",
};

// 着手（todo → in_progress）は ask_unless_auto にする。着手はブランチ・worktree・Run を作り、チケットをほかの人から取るので、
// エージェントが人の指示か承認（そのチケットを含む Plan の承認を含む）なしに始めない。人が --auto で始めた流れでは聞かずに始める
const DEFAULT_BOUNDARIES: readonly Boundary[] = [
  { ...BOUNDARIES[0], requires: ["deps_done"], decide: "ask_unless_auto" },
  { ...BOUNDARIES[1], requires: [], decide: "anyone" },
  { ...BOUNDARIES[2], requires: ["pr_merged"], decide: "ask_unless_auto" },
];

// abandon と reopen は人の指示があるときだけ行う動き。指示を受けたエージェントが承認者を記録して行えるよう、
// human_only でなく always_ask にする
const DEFAULT_EXCEPTIONS: Record<ExceptionMove, Decision> = {
  abandon: "always_ask",
  back: "anyone",
  reopen: "always_ask",
};

const DEFAULT_WIP: Partial<Record<Status, number>> = { in_progress: 5, review: 3 };

const DEFAULT_FLOW_STAGES: Record<FlowDecidedStage, Decision> = {
  assign: "always_ask",
  inspect: "ask_unless_auto",
  plan: "ask_unless_auto",
  audit: "always_ask",
  release: "always_ask",
  retro: "always_ask",
};

// 段階に入るのは、既定では誰でも決められる（聞かずに入る）。独自の段階の enter も、省けばこの値
const DEFAULT_ENTER: Decision = "anyone";
// 見直しとリリースは、エージェントが人に聞いてから入る。見直しはリポジトリ全体をサブエージェントで読み、リリースは利用者に見える約束を
// 確定させる手順を始めるので、作業を終えた流れがそのまま入らない。人が --auto で始めた流れでは聞かずに入る
const DEFAULT_FLOW_ENTER: Record<FlowEnterStage, Decision> = {
  assign: DEFAULT_ENTER,
  inspect: DEFAULT_ENTER,
  audit: "ask_unless_auto",
  release: "ask_unless_auto",
  retro: DEFAULT_ENTER,
};

const DEFAULT_GOVERNANCE: Record<GovernanceOperation, Decision> = {
  delete: "human_only",
  config: "always_ask",
  reassign: "always_ask",
  epic: "always_ask",
  create: "always_ask",
  labels: "always_ask",
};

/** 書いた値に、書いていない鍵の既定を足す */
function withDefaults<K extends string, V>(
  keys: readonly K[],
  defaults: Record<K, V>,
  written: { [P in K]?: V | undefined } | undefined,
): Record<K, V> {
  const out: Record<K, V> = { ...defaults };
  for (const k of keys) {
    const v = written?.[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * 定義を、省いた項目を Core の既定で補った形にする。states・boundaries・exceptions・flow・governance は書いた鍵だけを替え、
 * wip は項目ごと替える（書けば書いた列だけに上限が付く）
 */
export function resolveWorkflow(def: WorkflowDefinition): ResolvedWorkflow {
  const labels = { ...DEFAULT_LABELS };
  for (const s of STATUSES) {
    const label = def.states?.[s]?.label;
    if (label) labels[s] = label;
  }
  const boundaries = DEFAULT_BOUNDARIES.map((d) => {
    const written = def.boundaries?.find((b) => b.from === d.from && b.to === d.to);
    return written
      ? { ...d, requires: written.requires as Condition[], decide: written.decide ?? d.decide }
      : d;
  });
  const stages = { ...DEFAULT_FLOW_STAGES };
  const enter = { ...DEFAULT_FLOW_ENTER };
  const custom: CustomStage[] = [];
  let skip: string[] = [];
  const isDecided = (key: string): key is FlowDecidedStage =>
    (FLOW_DECIDED_STAGES as readonly string[]).includes(key);
  for (const [key, value] of Object.entries(def.flow ?? {})) {
    if (Array.isArray(value)) {
      if (key === FLOW_SKIP_KEY) skip = value;
    } else if (typeof value === "string") {
      // 値 1 つの書き方は decide の省略形。enter を足す前からある workflow.yaml を、書き換えずに同じ意味で読むため
      if (isDecided(key)) stages[key] = value;
    } else if ("after" in value) {
      custom.push({ id: key, ...value, enter: value.enter ?? DEFAULT_ENTER });
    } else {
      // 同梱の段階の {enter, decide}。その段階が持たない鍵（plan の enter など）は読まない（validate.ts が指摘する）
      if (isDecided(key) && value.decide !== undefined) stages[key] = value.decide;
      if (isEnterStage(key) && value.enter !== undefined) enter[key] = value.enter;
    }
  }
  return {
    labels,
    boundaries,
    exceptions: withDefaults(EXCEPTION_MOVES, DEFAULT_EXCEPTIONS, def.exceptions),
    wip: def.wip ?? DEFAULT_WIP,
    flow: { stages, enter, custom, skip },
    governance: withDefaults(GOVERNANCE_OPERATIONS, DEFAULT_GOVERNANCE, def.governance),
    // 名前 1 つの書き方は、1 つだけのリストの省略形
    verify: Object.fromEntries(
      VERIFY_SCENES.flatMap((scene) => {
        const names = def.verify?.[scene];
        return names === undefined ? [] : [[scene, typeof names === "string" ? [names] : names]];
      }),
    ),
  };
}

function isEnterStage(stage: string): stage is FlowEnterStage {
  return (FLOW_ENTER_STAGES as readonly string[]).includes(stage);
}

/**
 * 補った Workflow を workflow.yaml に書く形に戻す（dg workflow show の definition、dg init が置く既定のファイル）。
 * enter だけは、Core の既定と同じなら書かない。enter を知らない版の dg（v1.10.0 まで）は、同梱の段階の {enter, decide} も
 * 独自の段階の enter も形の誤りにして Workflow を使えなくなるので、enter を変えていないボードのファイルをその版でも読める形にする。
 * 既定と違う enter は書くしかなく、そのファイルは enter を知らない版では読めない。
 * verify は書いた場面だけを書く（既定がない）。名前が 1 つなら名前、2 つ以上ならリストで書く
 */
export function writtenForm(wf: ResolvedWorkflow): WorkflowDefinitionInput {
  return {
    states: Object.fromEntries(STATUSES.map((s) => [s, { label: wf.labels[s] }])),
    boundaries: wf.boundaries.map((b) => ({ ...b, requires: [...b.requires] })),
    exceptions: wf.exceptions,
    wip: wf.wip,
    flow: {
      // 同梱の段階は、enter が既定と違うときだけ {enter, decide}、ほかは値 1 つ（decide の省略形）で書く
      ...Object.fromEntries(
        FLOW_DECIDED_STAGES.map((s) => [
          s,
          isEnterStage(s) && wf.flow.enter[s] !== DEFAULT_FLOW_ENTER[s]
            ? { enter: wf.flow.enter[s], decide: wf.flow.stages[s] }
            : wf.flow.stages[s],
        ]),
      ),
      ...Object.fromEntries(
        wf.flow.custom.map(({ id, enter, ...stage }) => [
          id,
          enter === DEFAULT_ENTER ? stage : { enter, ...stage },
        ]),
      ),
      [FLOW_SKIP_KEY]: [...wf.flow.skip],
    },
    governance: wf.governance,
    // 場面を 1 つも書いていなければ項目ごと書かない（dg init が置く既定のファイルに、空の項目を置かない）
    ...(Object.keys(wf.verify).length > 0
      ? {
          verify: Object.fromEntries(
            Object.entries(wf.verify).map(([scene, names]) => [
              scene,
              names.length === 1 ? names[0]! : [...names],
            ]),
          ),
        }
      : {}),
  };
}

/** dg init が置く既定の workflow.yaml。6 つの項目を Core の既定の値で書く（書き換える場所が見えるように。enter は既定なので書かない） */
export function defaultWorkflowFile(): WorkflowDefinitionInput {
  return writtenForm(DEFAULT_WORKFLOW);
}

/** workflow.yaml がないとき（どの項目も省いたとき）の Workflow */
export const DEFAULT_WORKFLOW: ResolvedWorkflow = resolveWorkflow({});

/** 行の値。表示名・権限の値は文字列、越える条件と skip と場面の検証はリスト、WIP の上限は数（上限のない列は null） */
export type WorkflowRowValue = string | number | readonly string[] | null;

/**
 * 行の値の種類。name は Status の表示名（自由な文字列）、fact は越える条件の事実のリスト（! の付いた否定も）、
 * decision は権限の値、limit は WIP の上限（数か null）、stage は流れから外す段階のリスト、
 * verification は場面で回す検証の名前（config の verify の名前）のリスト
 */
export const WORKFLOW_ROW_KINDS = [
  "name",
  "fact",
  "decision",
  "limit",
  "stage",
  "verification",
] as const;
export type WorkflowRowKind = (typeof WORKFLOW_ROW_KINDS)[number];

/**
 * workflow.yaml の値 1 つ（dg workflow show の sections の行。設定画面は写すだけで、既定と違うかを自分で比べない）。
 * key は項目からの鍵を . でつないだもの（states.todo.label、exceptions.abandon、flow.assign）。配列の boundaries は
 * 境目の from と to を鍵にする（boundaries.todo.in_progress.requires）。flow の段階の行（flow.assign）は decide の値で、
 * enter を持つ段階はその次に enter の行（flow.assign.enter）が続く
 */
export interface WorkflowRow {
  key: string;
  /** 値の種類。値の読み方は key の形でなくこれで決める（独自の段階には requires のような名前も付けられ、その行 flow.requires は権限の値） */
  kind: WorkflowRowKind;
  /** 省いた値を Core の既定で補った、今効いている値 */
  value: WorkflowRowValue;
  /** Core の既定の値。独自の段階の行（decide）には既定がないので持たない */
  default?: WorkflowRowValue;
  /** 既定と違うか。独自の段階の行（decide）はいつも true */
  modified: boolean;
  /** 独自の段階（flow の同梱でない鍵）の after と guide。value はその decide。enter は次の行（flow.<名前>.enter）に出す */
  custom?: { after: string; guide: string };
}

/** workflow.yaml の最上位の項目 1 つと、その下の行 */
export interface WorkflowSection {
  /** 項目の名前（states・boundaries・exceptions・wip・flow・governance・verify） */
  key: string;
  /** 既定と違う行があるか */
  modified: boolean;
  rows: WorkflowRow[];
}

function workflowRow(
  key: string,
  kind: WorkflowRowKind,
  value: WorkflowRowValue,
  def: WorkflowRowValue,
): WorkflowRow {
  return {
    key,
    kind,
    value,
    default: def,
    modified: JSON.stringify(value) !== JSON.stringify(def),
  };
}

/**
 * sections の行のキーの作り方。行（workflowSections）と、行を指す図（workflow/diagram.ts）が同じ作り方から引く
 */
export const WORKFLOW_ROW_KEYS = {
  label: (s: Status) => `states.${s}.label`,
  requires: (b: Pick<Boundary, "from" | "to">) => `boundaries.${b.from}.${b.to}.requires`,
  boundaryDecide: (b: Pick<Boundary, "from" | "to">) => `boundaries.${b.from}.${b.to}.decide`,
  exception: (m: ExceptionMove) => `exceptions.${m}`,
  wip: (s: Status) => `wip.${s}`,
  /** 段階の行（decide の値）。同梱の段階では、hasDecide の段階だけが行を持つ */
  stage: (id: string) => `flow.${id}`,
  /** 段階に入る値の行。同梱の段階では、hasEnter の段階だけが行を持つ */
  enter: (id: string) => `flow.${id}.enter`,
  hasDecide: (id: string): id is FlowDecidedStage =>
    (FLOW_DECIDED_STAGES as readonly string[]).includes(id),
  hasEnter: isEnterStage,
  skip: `flow.${FLOW_SKIP_KEY}`,
  governance: (o: GovernanceOperation) => `governance.${o}`,
  verify: (scene: VerifyScene) => `verify.${scene}`,
} as const;

/** wip の行を持つ列：今か既定のどちらかで上限のある列（STATUSES の順） */
export function wipRowStatuses(wf: ResolvedWorkflow): Status[] {
  return STATUSES.filter((s) => wf.wip[s] !== undefined || DEFAULT_WORKFLOW.wip[s] !== undefined);
}

/**
 * 補った Workflow を、項目ごとの行にする（writtenForm と同じ項目、同じ順）。どの行も今の値と Core の既定と、違うかを持つ。
 * wip は今か既定のどちらかで上限のある列を行にする（書けば書いた列だけに上限が付くので、既定の列の上限を外すと null になる）。
 * verify は、writtenForm と違って書いていない場面も空のリストの行にする（何も回さない場面も読めて、そこから頼めるように）
 */
export function workflowSections(wf: ResolvedWorkflow): WorkflowSection[] {
  const d = DEFAULT_WORKFLOW;
  const K = WORKFLOW_ROW_KEYS;
  const rows: Record<string, WorkflowRow[]> = {
    states: STATUSES.map((s) => workflowRow(K.label(s), "name", wf.labels[s], d.labels[s])),
    boundaries: wf.boundaries.flatMap((b, i) => [
      workflowRow(K.requires(b), "fact", [...b.requires], [...d.boundaries[i]!.requires]),
      workflowRow(K.boundaryDecide(b), "decision", b.decide, d.boundaries[i]!.decide),
    ]),
    exceptions: EXCEPTION_MOVES.map((m) =>
      workflowRow(K.exception(m), "decision", wf.exceptions[m], d.exceptions[m]),
    ),
    wip: wipRowStatuses(wf).map((s) =>
      workflowRow(K.wip(s), "limit", wf.wip[s] ?? null, d.wip[s] ?? null),
    ),
    flow: [
      ...FLOW_DECIDED_STAGES.flatMap((s) => [
        workflowRow(K.stage(s), "decision", wf.flow.stages[s], d.flow.stages[s]),
        ...(isEnterStage(s)
          ? [workflowRow(K.enter(s), "decision", wf.flow.enter[s], d.flow.enter[s])]
          : []),
      ]),
      ...wf.flow.custom.flatMap((c) => [
        {
          key: K.stage(c.id),
          kind: "decision" as const,
          value: c.decide,
          modified: true,
          custom: { after: c.after, guide: c.guide },
        },
        // 独自の段階も enter には既定がある（省ける）
        workflowRow(K.enter(c.id), "decision", c.enter, DEFAULT_ENTER),
      ]),
      workflowRow(K.skip, "stage", [...wf.flow.skip], [...d.flow.skip]),
    ],
    governance: GOVERNANCE_OPERATIONS.map((o) =>
      workflowRow(K.governance(o), "decision", wf.governance[o], d.governance[o]),
    ),
    verify: VERIFY_SCENES.map((s) =>
      workflowRow(K.verify(s), "verification", [...(wf.verify[s] ?? [])], [...(d.verify[s] ?? [])]),
    ),
  };
  return Object.entries(rows).map(([key, list]) => ({
    key,
    modified: list.some((r) => r.modified),
    rows: list,
  }));
}

/** 操作に当てる方針がどこで決まったか（判定の順。operationPolicy） */
export type PolicySource = "core" | "exceptions" | "boundaries" | "flow" | "governance" | "none";

/** 操作に当てる方針：権限の値（いくつかあれば厳しいほうが効く）と、越える条件（AND） */
export interface OperationPolicy {
  source: PolicySource;
  /** 方針の名前（エラーの文に出す。例：exceptions.abandon、boundaries todo → in_progress） */
  name: string;
  decisions: readonly Decision[];
  requires: readonly Condition[];
}

/**
 * Core に固定の操作と権限の値。緩めると守りが崩れるので、workflow.yaml では変えられない（WF-7）。
 * - workflow_set：workflow.yaml の書き換え。エージェントが自分に許す範囲を聞かずに広げないように、いつも人の承認を求める
 * - hooks_uninstall：フックを外す。dg を経由しない書き込みと PR の操作を止める守り（AG-10）がなくなる
 * - uninstall：このクローンから deguboard を外す（dg uninstall）。フックも外れ、手元のデータと個人の設定が消える（commands/uninstall.ts）
 * - lower_gate：チケットの品質ゲートの段を下げる。判定する条件が減る
 * - merge_over_gate：品質ゲートを満たさない PR のマージ。dg merge は主体によらず承認者（--approved-by）を求める（commands/pr.ts）
 * - drop_created_base：dg が作ったブランチを Epic・Iteration の base から外す・別の base に変える。外れると、統合の勧めと、統合するまで
 *   閉じない守りが働かなくなる（commands/close-base-judge.ts の judgeBaseChange）
 */
export const CORE_FIXED = {
  workflow_set: "always_ask",
  hooks_uninstall: "human_only",
  uninstall: "human_only",
  lower_gate: "human_only",
  merge_over_gate: "always_ask",
  drop_created_base: "always_ask",
} as const satisfies Record<string, Decision>;
export type CoreFixedOperation = keyof typeof CORE_FIXED;

/**
 * 権限を判定する操作。Status を変える操作は move を持つ（行き先はコマンドの名前と引数だけで決まる）。
 * fixed は Core に固定の操作、stage は流れの段階の操作、governs はカンバンの管理の操作。コマンドの名前だけで決まるものは
 * commandOperation が引き、入力とデータで決まるもの（チームの設定か・担当がほかのユーザか・段が下がるか・Iteration や Epic が変わるか・dg の作った base が外れるか）は
 * コマンドが自分で付ける
 */
export interface Operation {
  /** コマンドの名前（ticket.move など） */
  command: string;
  move?: { from: Status; to: Status } | undefined;
  fixed?: CoreFixedOperation | undefined;
  stage?: FlowDecidedStage | undefined;
  /** 独自の段階の名前（関所 dg checkpoint <段階> が付ける）。値は workflow.yaml のその段階の decide */
  customStage?: string | undefined;
  /** 入る関所（dg checkpoint <段階> --enter が付ける）。stage か customStage の、decide でなく enter の値で判定する */
  enter?: boolean | undefined;
  governs?: GovernanceOperation | undefined;
}

/**
 * コマンドの名前だけで決まる、Core に固定の操作・流れの段階の操作・カンバンの管理の操作（runCommand が実行の前に判定する）。
 * 流れの段階の値のうち dg がコマンドで止められるのは、割り当て（Iteration・Epic への出し入れ）・計画（Plan の承認）・
 * リリース（Iteration を閉じる/再開する）。コマンドで止められない判断（点検の指摘を直す・見直しの指摘を起票する・リリースの手順・
 * 振り返りの改善を起票する）は、手順が呼ぶ関所（dg checkpoint <段階>）が同じ値で判定する。段階は引数で決まるので、
 * dg checkpoint は自分で判定を呼ぶ（commands/checkpoint.ts）
 */
const COMMAND_OPERATIONS: Record<string, Pick<Operation, "fixed" | "stage" | "governs">> = {
  "workflow.set": { fixed: "workflow_set" },
  "iteration.add": { stage: "assign" },
  "iteration.remove": { stage: "assign" },
  "epic.add": { stage: "assign" },
  "epic.remove": { stage: "assign" },
  "plan.approve": { stage: "plan" },
  "iteration.close": { stage: "release" },
  "iteration.reopen": { stage: "release" },
  "ticket.delete": { governs: "delete" },
  "ticket.create": { governs: "create" },
  "ticket.import": { governs: "create" },
  "epic.close": { governs: "epic" },
  "epic.reopen": { governs: "epic" },
  "label.add": { governs: "labels" },
  "label.update": { governs: "labels" },
  "label.remove": { governs: "labels" },
  "label.merge": { governs: "labels" },
};

/** コマンドの名前だけで決まる操作。なければ undefined（入力とデータで決まる操作は、コマンドの中で判定する） */
export function commandOperation(command: string): Operation | undefined {
  const found = COMMAND_OPERATIONS[command];
  return found ? { command, ...found } : undefined;
}

/**
 * 名前だけで操作が決まるコマンドのうち、エージェントには拒む（権限の値が human_only の）もの。
 * 人の承認で進められるものは入れない（エージェントが --approved-by を付けて進める）
 */
export function commandsRejectedForAgent(wf: ResolvedWorkflow): string[] {
  return Object.keys(COMMAND_OPERATIONS).filter(
    (command) =>
      judgeDecisions(operationPolicy(wf, commandOperation(command)!).decisions, "agent") ===
      "reject",
  );
}

/**
 * 例外の動きの名前。abandoned へ動かすのは abandon、終わった Status（done・abandoned）から戻すのは reopen、
 * それ以外で前へ進まない動き（review → in_progress、unclaim など）は back。前へ進む動きと同じ Status は undefined
 */
export function exceptionMoveOf(from: Status, to: Status): ExceptionMove | undefined {
  if (from === to) return undefined;
  if (to === "abandoned") return "abandon";
  if (isTerminal(from)) return "reopen";
  return isForward(from, to) ? undefined : "back";
}

/**
 * 動きの種類ごとの、元になれる Status と行き先になれる Status（STATUSES の順。dg workflow show の diagram.exceptions の from・to）。
 * 写しを持たず、Status のすべての組を exceptionMoveOf に当てて求めるので、判定を変えればここも変わる
 */
export function exceptionMoveEnds(move: ExceptionMove): { from: Status[]; to: Status[] } {
  const pairs = STATUSES.flatMap((from) =>
    STATUSES.filter((to) => exceptionMoveOf(from, to) === move).map((to) => ({ from, to })),
  );
  return {
    from: STATUSES.filter((s) => pairs.some((p) => p.from === s)),
    to: STATUSES.filter((s) => pairs.some((p) => p.to === s)),
  };
}

/** from から to へ前へ進むときに越える境目（飛ばす動きは間の境目をすべて）。前へ進まなければ空 */
export function crossedBoundaries(wf: ResolvedWorkflow, from: Status, to: Status): Boundary[] {
  if (!isForward(from, to)) return [];
  return wf.boundaries.filter(
    (b) => (b.from === from || isForward(from, b.from)) && (b.to === to || isForward(b.to, to)),
  );
}

/** 境目の並びを 1 つの方針にまとめる。条件は和（AND）、権限の値は並べて厳しいほうを効かせる */
export function boundaryPolicy(boundaries: readonly Boundary[]): OperationPolicy {
  return {
    source: "boundaries",
    name: `boundaries ${boundaries.map((b) => `${b.from} → ${b.to}`).join(", ")}`,
    decisions: boundaries.map((b) => b.decide),
    requires: [...new Set(boundaries.flatMap((b) => b.requires))],
  };
}

/**
 * チケットに当てる越える条件。ブランチなしで着手したチケット（claim --without-branch。in_progress・review で branch の記録がない）には、
 * ブランチと PR の事実の条件を当てない。PR の要らない作業ではどれも満たせず、既定の review → done（pr_merged）を
 * 人の強制なしに越えられなくなるため（ST-10）。着手していない todo には当てたままにする（着手を飛ばす誤操作を止める）
 */
export function requiresForTicket(
  requires: readonly Condition[],
  ticket: { status: Status; branch?: string | undefined },
): readonly Condition[] {
  const startedWithoutBranch =
    !ticket.branch && (ticket.status === "in_progress" || ticket.status === "review");
  if (!startedWithoutBranch) return requires;
  return requires.filter((c) => c.replace(/^!/, "") === "deps_done");
}

/** Core に固定の操作。Workflow を読まないので、workflow.yaml の値では変わらない */
export function coreFixedPolicy(op: Operation): OperationPolicy | undefined {
  if (!op.fixed) return undefined;
  return {
    source: "core",
    name: `fixed in Core, ${op.fixed}`,
    decisions: [CORE_FIXED[op.fixed]],
    requires: [],
  };
}

function flowPolicy(wf: ResolvedWorkflow, op: Operation): OperationPolicy | undefined {
  if (op.customStage !== undefined) {
    const custom = wf.flow.custom.find((c) => c.id === op.customStage);
    return {
      source: "flow",
      name: `flow.${op.customStage}.${op.enter ? "enter" : "decide"}`,
      // 定義にない段階は人だけにする（誰でもできる方針に落とさない。dg checkpoint は定義にない名前を先に断る）
      decisions: [(op.enter ? custom?.enter : custom?.decide) ?? "human_only"],
      requires: [],
    };
  }
  if (!op.stage) return undefined;
  if (op.enter)
    return {
      source: "flow",
      name: `flow.${op.stage}.enter`,
      // enter を持たない段階（plan）の入る関所はない。誰でもできる方針に落とさず、人だけにする（dg checkpoint は plan を受けない）
      decisions: [isEnterStage(op.stage) ? wf.flow.enter[op.stage] : "human_only"],
      requires: [],
    };
  return {
    source: "flow",
    name: `flow.${op.stage}`,
    decisions: [wf.flow.stages[op.stage]],
    requires: [],
  };
}

function governancePolicy(wf: ResolvedWorkflow, op: Operation): OperationPolicy | undefined {
  if (!op.governs) return undefined;
  return {
    source: "governance",
    name: `governance.${op.governs}`,
    decisions: [wf.governance[op.governs]],
    requires: [],
  };
}

function exceptionPolicy(wf: ResolvedWorkflow, op: Operation): OperationPolicy | undefined {
  const move = op.move && exceptionMoveOf(op.move.from, op.move.to);
  if (!move) return undefined;
  return {
    source: "exceptions",
    name: `exceptions.${move}`,
    decisions: [wf.exceptions[move]],
    requires: [],
  };
}

function crossingPolicy(wf: ResolvedWorkflow, op: Operation): OperationPolicy | undefined {
  const crossed = op.move ? crossedBoundaries(wf, op.move.from, op.move.to) : [];
  return crossed.length > 0 ? boundaryPolicy(crossed) : undefined;
}

/** どれにも当たらない操作（題や本文の編集など）は誰でもできる */
const ANYONE_POLICY: OperationPolicy = {
  source: "none",
  name: "none",
  decisions: ["anyone"],
  requires: [],
};

/**
 * 書き込みの操作に当てる方針を引く。Core の固定 → exceptions → boundaries → flow → governance の順に見て、
 * 最初に当てはまったものを使う。どれにも当たらなければ誰でもできる
 */
export function operationPolicy(wf: ResolvedWorkflow, op: Operation): OperationPolicy {
  return (
    coreFixedPolicy(op) ??
    exceptionPolicy(wf, op) ??
    crossingPolicy(wf, op) ??
    flowPolicy(wf, op) ??
    governancePolicy(wf, op) ??
    ANYONE_POLICY
  );
}

/** Status の動き 1 つと、人とエージェントに当てた権限（dg workflow show の moves。画面と ask が行き先を絞る） */
export interface MovePermission {
  from: Status;
  to: Status;
  /** 当てはまった方針の名前（OperationPolicy の name） */
  policy: string;
  /** 越える条件。事実は操作のときに調べるので、ここでは満たすかを見ない */
  requires: readonly Condition[];
  human: Permission;
  agent: Permission;
}

/** from と to が違うすべての動きの権限（STATUSES の順） */
export function movePermissions(wf: ResolvedWorkflow): MovePermission[] {
  return STATUSES.flatMap((from) =>
    STATUSES.filter((to) => to !== from).map((to) => {
      const policy = operationPolicy(wf, { command: "ticket.move", move: { from, to } });
      return {
        from,
        to,
        policy: policy.name,
        requires: policy.requires,
        human: judgeDecisions(policy.decisions, "human"),
        agent: judgeDecisions(policy.decisions, "agent"),
      };
    }),
  );
}
