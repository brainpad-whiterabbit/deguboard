// Workflow の図の並び（dg workflow show の diagram）と、権限の値ごとの効き方（effects）。
// 設定画面の Workflow のタブは、ここが決めた並びを描くだけにする（並びと判定を画面に持たせない。ブランチ戦略のグラフと同じ）。
// 値は持たず、sections の行のキー（WorkflowRow の key）だけを指す：値・既定・既定と違うかは、行から引く

import { assignTargetKinds } from "../commands/flow.js";
import { FLOW_TARGET_KINDS, type FlowTargetKind } from "../commands/flow-records.js";
import { STATUSES, type Status } from "../model/common.js";
import {
  BOUNDARIES,
  DECISIONS,
  EXCEPTION_MOVES,
  FLOW_BUNDLED_STAGES,
  GOVERNANCE_OPERATIONS,
  type Decision,
  type ExceptionMove,
  type GovernanceOperation,
} from "../model/workflow.js";
import { judgeDecision, type Permission } from "./conditions.js";
import {
  WORKFLOW_ROW_KEYS as K,
  exceptionMoveOf,
  wipRowStatuses,
  type ResolvedWorkflow,
} from "./resolve.js";

/** 実装の段階の中の Status。label は表示名の行のキー、wip は WIP の上限の行のキー（上限の行のない列は null） */
export interface DiagramStatus {
  kind: "status";
  status: Status;
  label: string;
  wip: string | null;
}

/** 実装の段階の中の境目。requires は条件の行のキー、decide は決める人の行のキー */
export interface DiagramBoundary {
  kind: "boundary";
  from: Status;
  to: Status;
  requires: string;
  decide: string;
}

/** 流れの段階 1 つ */
export interface DiagramStage {
  /** 段階の名前（同梱の段階か、独自の段階の名前） */
  id: string;
  /** 独自の段階が続く同梱の段階（workflow.yaml の after）。同梱の段階は null */
  after: string | null;
  /** flow.skip にあって、dg flow next が返さない段階。並びからは落とさない */
  skipped: boolean;
  /** 「入る」の値の行のキー。値を持たない段階（plan・work）は null */
  enter: string | null;
  /** 「終わり」の値の行のキー。値を持たない段階（work）は null */
  decide: string | null;
  /**
   * dg flow next がこの段階を返す流れの対象の種類。対象の種類を選ばない段階は null。
   * 割り当ては、対象が Iteration の流れでは返らない（commands/flow.ts の assignTargetKinds が規則から求める）
   */
  targets: FlowTargetKind[] | null;
  /** 実装の段階（work）だけが持つ：チケットの Status と境目を、進む順に交互に並べたもの */
  steps?: (DiagramStatus | DiagramBoundary)[];
}

/**
 * 流れの外の動き。decide は決める人の行のキー。from は動かす元になれる Status、to は行き先になれる Status
 * （動きの種類の判定 exceptionMoveOf から求める）。行き先に流れの外の列（abandoned）がある動き（abandon）は、
 * その列の表示名と上限の行のキーも持つ
 */
export interface DiagramException {
  move: ExceptionMove;
  decide: string;
  from: Status[];
  to: Status[];
  status: Omit<DiagramStatus, "kind"> | null;
}

/** カンバンの管理の操作。decide は決める人の行のキー */
export interface DiagramGovernance {
  operation: GovernanceOperation;
  decide: string;
}

/**
 * Workflow の図の並び。sections のどの行のキーも、stages（段階の enter・decide と、実装の steps）・exceptions・governance・skip の
 * どれか 1 か所にだけ出る（workflowDiagramKeys が並べ、テストが独自の段階と skip のある Workflow で確かめる）
 */
export interface WorkflowDiagram {
  /** 流れの段階を進む順に。独自の段階は after の段階の後に、書いた順で入る */
  stages: DiagramStage[];
  exceptions: DiagramException[];
  governance: DiagramGovernance[];
  /** 流れから外す段階の行のキー */
  skip: string;
}

/** 境目がつなぐ Status を進む順に（todo → in_progress → review → done） */
const FORWARD_STATUSES: readonly Status[] = [BOUNDARIES[0].from, ...BOUNDARIES.map((b) => b.to)];

/**
 * 動きの種類ごとの、元になれる Status と行き先になれる Status（Status の並びの順）。
 * 写しを持たず、Status のすべての組を動きの種類の判定（exceptionMoveOf）に当てて求めるので、判定を変えればここも変わる
 */
function exceptionEnds(move: ExceptionMove): Pick<DiagramException, "from" | "to"> {
  const pairs = STATUSES.flatMap((from) =>
    STATUSES.filter((to) => exceptionMoveOf(from, to) === move).map((to) => ({ from, to })),
  );
  return {
    from: STATUSES.filter((s) => pairs.some((p) => p.from === s)),
    to: STATUSES.filter((s) => pairs.some((p) => p.to === s)),
  };
}

/** 補った Workflow から図の並びを作る（git・ファイルを読まない） */
export function workflowDiagram(wf: ResolvedWorkflow): WorkflowDiagram {
  const withWip = new Set(wipRowStatuses(wf));
  const statusOf = (status: Status): Omit<DiagramStatus, "kind"> => ({
    status,
    label: K.label(status),
    wip: withWip.has(status) ? K.wip(status) : null,
  });
  const steps: (DiagramStatus | DiagramBoundary)[] = FORWARD_STATUSES.flatMap((s, i) => {
    const b = BOUNDARIES[i];
    return [
      { kind: "status" as const, ...statusOf(s) },
      ...(b
        ? [
            {
              kind: "boundary" as const,
              from: b.from,
              to: b.to,
              requires: K.requires(b),
              decide: K.boundaryDecide(b),
            },
          ]
        : []),
    ];
  });
  const skipped = (id: string) => wf.flow.skip.includes(id);
  // どの種類の対象でも通るなら、添えることがないので null
  const assignKinds = assignTargetKinds();
  const assignTargets = assignKinds.length === FLOW_TARGET_KINDS.length ? null : assignKinds;
  const stages = FLOW_BUNDLED_STAGES.flatMap((id): DiagramStage[] => [
    {
      id,
      after: null,
      skipped: skipped(id),
      enter: K.hasEnter(id) ? K.enter(id) : null,
      decide: K.hasDecide(id) ? K.stage(id) : null,
      targets: id === "assign" ? assignTargets : null,
      ...(id === "work" ? { steps } : {}),
    },
    // 同じ after の独自の段階は書いた順（dg flow next が返す順と同じ。commands/flow.ts の flowStageOf）
    ...wf.flow.custom
      .filter((c) => c.after === id)
      .map((c) => ({
        id: c.id,
        after: c.after,
        skipped: skipped(c.id),
        enter: K.enter(c.id),
        decide: K.stage(c.id),
        targets: null,
      })),
  ]);
  return {
    stages,
    exceptions: EXCEPTION_MOVES.map((move) => {
      const ends = exceptionEnds(move);
      // 進む順の Status（境目がつなぐ 4 つ）に入らない列（abandoned）は図の線に載らないので、そこへ動かす動きに付ける
      const outside = ends.to.find((s) => !FORWARD_STATUSES.includes(s));
      return {
        move,
        decide: K.exception(move),
        ...ends,
        status: outside ? statusOf(outside) : null,
      };
    }),
    governance: GOVERNANCE_OPERATIONS.map((operation) => ({
      operation,
      decide: K.governance(operation),
    })),
    skip: K.skip,
  };
}

/** 図が指す行のキーを、出る順にすべて並べる（null は入れない）。sections の行と突き合わせるのに使う */
export function workflowDiagramKeys(diagram: WorkflowDiagram): string[] {
  const ofStatus = (s: Omit<DiagramStatus, "kind">) => [s.label, s.wip];
  const keys: (string | null)[] = [
    ...diagram.stages.flatMap((stage) => [
      stage.enter,
      stage.decide,
      ...(stage.steps ?? []).flatMap((step) =>
        step.kind === "status" ? ofStatus(step) : [step.requires, step.decide],
      ),
    ]),
    diagram.skip,
    ...diagram.exceptions.flatMap((e) => [e.decide, ...(e.status ? ofStatus(e.status) : [])]),
    ...diagram.governance.map((g) => g.decide),
  ];
  return keys.filter((k): k is string => k !== null);
}

/** 権限の値 1 つを、人・エージェント・--auto の流れのエージェントに当てた結果 */
export interface DecisionEffect {
  decision: Decision;
  human: Permission;
  agent: Permission;
  /** 人が --auto で始めた流れの中のエージェント */
  agent_auto: Permission;
}

/**
 * 権限の 5 つの値の効き方（dg workflow show の effects）。画面は値から効き方の印を自分で決めず、ここから引く。
 * 結果は判定の関数（judgeDecision）から引くので、判定を変えればここも変わる
 */
export function decisionEffects(): DecisionEffect[] {
  return DECISIONS.map((decision) => ({
    decision,
    human: judgeDecision(decision, "human"),
    agent: judgeDecision(decision, "agent"),
    agent_auto: judgeDecision(decision, "agent", true),
  }));
}
