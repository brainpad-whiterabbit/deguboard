// 設定画面の「Workflow」のタブ（UI-14）。今効いている workflow.yaml を読むだけで出す。入力欄も保存の操作も置かない。
// 流れの段階とチケットの Status・境目は縦の図にし、その下に流れの外の動きとカンバンの管理を、同じ形の線のない行で置く。
// 行の並びは workflow.show の diagram、値は sections の行（core が省いた値を既定で埋め、値の種類と既定と違うかを決めたもの）、
// 誰が決めるかの印は effects から引くだけで、画面は Workflow を解釈しない（値の言葉をどの表で引くかも、キーの形でなく行の種類 kind で決める）。
// 検証を回す場面も、回る場所の行にする。割り当てた検証の名前とコマンドは閉じたままでも出し（SceneChecks）、コマンドは設定のタブの
// その項目の欄へ移るボタンにする（コマンドの編集は、保存の前に確かめる設定のタブに残す）。
// 行は最初すべて閉じ、開くとその場所の値ごとに種類・キー・値と頼む吹き出しを出す（FlowRowBox）。
// 検索は行を消さず、当たらない行を薄くし（図の線のつながりを残すため）、当たった行の数を図の上に 1 文で出す。
// 値は表示言語の言葉（権限の値・条件の事実・段階）と元の値を並べて出し、既定と違う行には左の線と「変更あり」を、独自の段階には「独自の段階」の札を付ける。
// 変更は画面でしない：値と節の見出しの頼む吹き出しから、workflow.<key> を core の ask に渡して /dgconfig に頼む
// （エージェントが前と後の差を見せ、人の承認を得てから dg workflow set で書く。値の意味も頼んで聞く）

import { useState, type ReactNode } from "react";
import { msg, shownDefaultText, tr, trCore } from "../l10n.js";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import type {
  AssignedVerification,
  DecisionEffect,
  Status,
  WorkflowDiagram,
  WorkflowRow,
  WorkflowView,
} from "../types.js";

/** 行と節から頼むときに渡す項目の頭（core の ask の key：workflow.<key>。ASK_WORKFLOW_KEY の写しで、一致はテストが確かめる） */
export const WORKFLOW_ITEM_PREFIX = "workflow.";

/**
 * 節の名前。鍵は workflow.yaml の最上位の項目（core の workflowSections の節の key）。図が兼ねる節の名前は検索だけが使う。
 * ない節は key をそのまま出す（どの節にも名前があることをテストが確かめる）
 */
const SECTION_NAMES: Record<string, string> = {
  states: msg("チケットの Status"),
  boundaries: msg("境目"),
  exceptions: msg("流れの外の動き"),
  wip: msg("WIP の上限"),
  flow: msg("流れの段階"),
  governance: msg("カンバンの管理"),
  verify: msg("検証"),
};

/**
 * 値の名前。鍵は core の workflowSections の行の key。流れの外の動き・カンバンの管理・流れから外す段階・検証の場面では画面の行の名前になり、
 * ほかの値（図の行が Status や境目の名前で出すもの）では検索だけが使う。段階の値（flow.<段階>）はここに置かず、STAGE_WORDS から作る
 * （core が返すどの値にも名前があることをテストが確かめる）
 */
const ROW_NAMES: Record<string, string> = {
  "states.todo.label": msg("todo の表示名"),
  "states.in_progress.label": msg("in_progress の表示名"),
  "states.review.label": msg("review の表示名"),
  "states.done.label": msg("done の表示名"),
  "states.abandoned.label": msg("abandoned の表示名"),
  "boundaries.todo.in_progress.requires": msg("着手（todo → in_progress）の条件"),
  "boundaries.todo.in_progress.decide": msg("着手（todo → in_progress）を決める人"),
  "boundaries.in_progress.review.requires": msg("見直しに出す（in_progress → review）の条件"),
  "boundaries.in_progress.review.decide": msg("見直しに出す（in_progress → review）を決める人"),
  "boundaries.review.done.requires": msg("完了（review → done）の条件"),
  "boundaries.review.done.decide": msg("完了（review → done）を決める人"),
  "exceptions.back": msg("前へ戻す"),
  "exceptions.reopen": msg("終わりから戻す"),
  "wip.todo": msg("todo の列の上限"),
  "wip.in_progress": msg("in_progress の列の上限"),
  "wip.review": msg("review の列の上限"),
  "wip.done": msg("done の列の上限"),
  "wip.abandoned": msg("abandoned の列の上限"),
  "flow.skip": msg("流れから外す段階"),
  "governance.delete": msg("チケットの削除"),
  "governance.config": msg("チームの設定の変更"),
  "governance.reassign": msg("ほかのユーザの担当の変更"),
  "governance.epic": msg("Epic を閉じる・再開する"),
  "governance.create": msg("チケットを起票する"),
  "governance.labels": msg("ラベルの語彙の変更"),
  "verify.push": msg("push の前の検証"),
  "verify.review": msg("見直しの前の検証"),
  "verify.ready": msg("ready の前の検証"),
  "verify.merge": msg("マージの前の検証"),
  "verify.audit": msg("リポジトリの見直しの前の検証"),
  "verify.release": msg("リリースの PR の検証"),
  "verify.publish": msg("公開の前の検証"),
};

/** 節の名前（今の言語）。知らない節は key */
export function workflowSectionName(key: string): string {
  return lookup(SECTION_NAMES, key) ?? key;
}

/** 段階の値の行。flow.<段階> は終わりの関所（decide）、flow.<段階>.enter は段階に入る値。段階の名前には . が入らない */
const STAGE_ROW = /^flow\.([^.]+)(\.enter)?$/;

/** 値の名前（今の言語）。段階の値は段階の名前（独自の段階は ID）で、その enter は「<名前>に入る」。ほかの知らない値は key の最後の部分 */
export function workflowRowName(key: string): string {
  // 画面の文の「やめる」は操作の取り消し（Cancel）の訳を持つので、チケットをやめる動きは core の候補の名前（Abandon）の訳で出す
  if (key === "exceptions.abandon") return trCore("Abandon");
  const name = lookup(ROW_NAMES, key);
  if (name !== undefined) return name;
  const [, stage, enter] = STAGE_ROW.exec(key) ?? [];
  if (stage === undefined) return key.split(".").at(-1) ?? key;
  const word = lookup(STAGE_WORDS, stage);
  if (enter === undefined) return word ?? stage;
  return word === undefined ? tr("{0} に入る", stage) : tr("{0}に入る", word);
}

/**
 * 権限の値の言葉。鍵は core の DECISIONS（どの値にも言葉があることをテストが確かめる）。
 * 値は人とエージェントにどう効くかを短く言う（判定の正本は core の workflow/conditions.ts）
 */
const DECISION_WORDS: Record<string, string> = {
  human_only: msg("人だけ"),
  always_ask: msg("エージェントはいつも人に聞く"),
  ask_unless_auto: msg("エージェントは --auto のほかは人に聞く"),
  anyone: msg("だれでも"),
  // 人も --override で越えられる（エージェントだけと言い切ると、人にできることが隠れる）
  agent_only: msg("エージェントだけ（人は --override で越える）"),
};

/** 越える条件（requires）の事実の言葉。鍵は core の FACT_NAMES（どの事実にも言葉があることをテストが確かめる）。! の付いた否定は「否定：」を前に付ける */
const FACT_WORDS: Record<string, string> = {
  deps_done: msg("依存先が終わった"),
  branch_exists: msg("ブランチがある"),
  branch_pushed: msg("ブランチを push した"),
  branch_merged: msg("ブランチがマージされた"),
  pr_open: msg("PR が開いている"),
  pr_draft: msg("PR が下書き"),
  pr_merged: msg("PR がマージされた"),
};

/** 同梱の段階の名前。図の行・流れから外す段階（skip）の値・段階の値の名前（workflowRowName）が使う。鍵は core の FLOW_BUNDLED_STAGES。独自の段階は ID のまま */
const STAGE_WORDS: Record<string, string> = {
  assign: msg("割り当て"),
  inspect: msg("点検"),
  plan: msg("計画"),
  work: msg("実装"),
  audit: msg("リポジトリの見直し"),
  release: msg("リリース"),
  retro: msg("振り返り"),
};

/**
 * 段階を通る流れの対象の種類の添え書き。鍵は core が返す種類（diagram の段階の targets）を「,」でつないだもの。
 * どの場合に通るかは core が段階の規則から求める。core の返す組み合わせに文があることを、テストが core の値で確かめる
 */
const TARGETS_NOTES: Record<string, string> = {
  "tickets,plan": msg("チケットか Plan から始めたときだけ通る"),
};

function targetsNote(targets: readonly string[] | null): string | undefined {
  return targets ? lookup(TARGETS_NOTES, targets.join(",")) : undefined;
}

/** 境目の名前。鍵は「前の Status.次の Status」（core の BOUNDARIES）。どの境目にも名前があることをテストが確かめる */
const BOUNDARY_NAMES: Record<string, string> = {
  "todo.in_progress": msg("着手"),
  "in_progress.review": msg("見直しに出す"),
  "review.done": msg("完了にする"),
};

/** 誰が決めるかの印の種類。形（styles.css の色だけに頼らない）と短い言葉を、値ごとに変える */
export type WorkflowMark = "people" | "ask" | "auto" | "free" | "agent";

/** 印の短い言葉（図の列）と、「印の意味」に出す説明 */
const MARK_WORDS: Record<WorkflowMark, { short: string; meaning: string }> = {
  people: { short: msg("人だけ"), meaning: msg("人だけができる") },
  ask: { short: msg("人に聞く"), meaning: msg("エージェントはいつも人に聞く") },
  auto: {
    short: msg("auto 以外"),
    meaning: msg("人に聞く。--auto で始めた流れでは聞かない"),
  },
  free: { short: msg("聞かない"), meaning: msg("だれでも聞かずにできる") },
  agent: {
    short: msg("AI だけ"),
    meaning: msg("エージェントだけ（人は --override で越える）"),
  },
};

/**
 * 権限の値の印。値の名前でなく、core が返した効き方（workflow.show の effects）から決める。
 * 効き方のない値（この画面が知らない版の値）は undefined で、図は元の値を出す
 */
export function workflowMarkOf(effect: DecisionEffect | undefined): WorkflowMark | undefined {
  if (effect === undefined) return undefined;
  if (effect.agent === "reject") return "people";
  if (effect.human !== "allow") return "agent";
  if (effect.agent === "allow") return "free";
  return effect.agent_auto === "allow" ? "auto" : "ask";
}

/** 行の値の印。権限の値でない行と、効き方のない値は undefined */
function markOfRow(row: WorkflowRow, effects: readonly DecisionEffect[]): WorkflowMark | undefined {
  if (row.kind !== "decision") return undefined;
  return workflowMarkOf(effects.find((e) => e.decision === row.value));
}

/** 表から言葉を引く（今の言語）。表にない値は undefined */
function lookup(table: Record<string, string>, value: string): string | undefined {
  const word = Object.hasOwn(table, value) ? table[value] : undefined;
  return word === undefined ? undefined : tr(word);
}

/**
 * 行の値 1 つの言葉（今の言語）。どの表で引くかは、値でも行の key の形でもなく、core が行に付けた値の種類（kind）で決める
 * （表示名に anyone と書いても訳さず、requires という名前の独自の段階の行も権限の値として引く）。
 * 表示名（name）・WIP の上限（limit）・検証の名前（verification）は言葉を持たず、undefined で、元の値だけを出す
 */
export function workflowValueWord(kind: WorkflowRow["kind"], value: string): string | undefined {
  switch (kind) {
    case "fact": {
      const negated = value.startsWith("!");
      const word = lookup(FACT_WORDS, negated ? value.slice(1) : value);
      return word === undefined || !negated ? word : tr("否定：{0}", word);
    }
    case "stage":
      return lookup(STAGE_WORDS, value);
    case "decision":
      return lookup(DECISION_WORDS, value);
    default:
      return undefined;
  }
}

/** 値 1 つの文：言葉があれば「言葉（元の値）」、なければ元の値 */
function itemText(kind: WorkflowRow["kind"], value: string): string {
  const word = workflowValueWord(kind, value);
  return word === undefined ? value : tr("{0}（{1}）", word, value);
}

/** 値の短い書き方。リストは値ごとの文を「、」でつなぎ、空のリストは「空」、上限のない列（null）は「上限なし」 */
function valueText(kind: WorkflowRow["kind"], value: WorkflowRow["value"] | undefined): string {
  if (value === null || value === undefined) return tr("上限なし");
  if (Array.isArray(value))
    return value.length === 0 ? tr("空") : value.map((v) => itemText(kind, v)).join(tr("、"));
  return itemText(kind, String(value));
}

/**
 * 行に出す値。既定のままの値は、訳のある既定（Status の表示名）なら表示言語の訳で出す（UI-11）。
 * 既定のままかは core の modified で決め、画面では比べない
 */
function shownRaw(row: WorkflowRow): WorkflowRow["value"] {
  return row.modified ? row.value : (shownDefaultText(row.value) as WorkflowRow["value"]);
}

function shownValue(row: WorkflowRow): string {
  return valueText(row.kind, shownRaw(row));
}

/** 画面の行 1 つの中身 */
interface FlowItem {
  id: string;
  /** その行に見えている言葉：名前と、右の列の印でない言葉。検索が当てる */
  names: readonly (string | undefined)[];
  /** 名前の下に小さく添える文 */
  note?: string | undefined;
  values: readonly FlowValue[];
}

/**
 * 検索語が行に当たるか（大文字小文字は区別しない。検索語が空ならどの行も当たる）。行に見えている言葉と、中の値の種類・節の名前・名前・キー・値・
 * 印の短い言葉・独自の段階の after と guide を見る
 */
function itemMatches(item: FlowItem, query: string, effects: readonly DecisionEffect[]): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hit = (s: string | undefined) => s !== undefined && s.toLowerCase().includes(q);
  // どのキーにも付く workflow. の中の文字（flow・work など）で全行に当てないよう、頭から打ったときだけ付けた形で比べる
  const hitKey = (key: string) =>
    hit(key) || (q.startsWith("workflow") && hit(`${WORKFLOW_ITEM_PREFIX}${key}`));
  return (
    [...item.names, item.note].some(hit) ||
    item.values.some(({ part, row }) => {
      const mark = markOfRow(row, effects);
      return (
        hitKey(row.key) ||
        [
          part,
          workflowSectionName(row.key.split(".")[0]!),
          workflowRowName(row.key),
          shownValue(row),
          mark && tr(MARK_WORDS[mark].short),
          row.custom?.after,
          row.custom?.guide,
        ].some(hit)
      );
    })
  );
}

/** Workflow のタブの中身。workflow は store が読んだ workflow.show（読み終えるまでは null で、読み込み中を出す） */
export function WorkflowPanel({
  workflow,
  query,
  onOpenField,
}: {
  workflow: WorkflowView | null;
  query: string;
  /** 設定のタブの項目（鍵）の欄へ移る */
  onOpenField(key: string): void;
}) {
  if (!workflow) return <p className="muted">{tr("読み込み中…")}</p>;
  const { exists } = workflow;
  return (
    <>
      {exists ? null : (
        <p className="config-hint config-workflow-missing muted">
          {tr("workflow.yaml がないので、どの値も既定の値")}
        </p>
      )}
      <WorkflowFlow workflow={workflow} query={query} onOpenField={onOpenField} />
    </>
  );
}

/** 節の見出し。その項目の全体の説明と変更を頼む吹き出しを付ける（項目は workflow.<項目>。候補と依頼文は core の ask が決める） */
function SectionHead({ id, title }: { id: string; title: string }) {
  return (
    <AskSpotBox
      className="config-section-head"
      targets={[]}
      label={tr("Workflow の節 {0}", id)}
      section={ASK_SECTIONS.configRow}
      item={`${WORKFLOW_ITEM_PREFIX}${id}`}
    >
      <h3 id={`config-workflow-${id}`}>{title}</h3>
      <code className="config-key">{id}</code>
    </AskSpotBox>
  );
}

/** 行を開くと出る値 1 つ。part はその場所での値の種類（入る・終わり・条件・決める人など） */
interface FlowValue {
  part: string;
  row: WorkflowRow;
}

/** 検証を回す場面（core の図の並びの 1 つ） */
type DiagramScene = WorkflowDiagram["stages"][number]["scenes"][number];

/** 線の 1 行分の形。trunk は流れの線、ticket は実装から分かれたチケットの線、node はその行の点 */
interface FlowRail {
  trunk: "line" | "cut";
  ticket?: boolean;
  node?: "trunk" | "ticket";
  /** チケットの線が分かれる（out）・流れに戻る（in）曲線 */
  curve?: "out" | "in";
}

/**
 * 流れの図と、その下の行。図は段階を縦の 1 本の線に並べ、実装の下にチケットの Status と境目を、分かれて戻るもう 1 本の線で出す。
 * 決まった順番のない流れの外の動きと、カンバンの管理の操作は、同じ形の線のない行にする
 */
function WorkflowFlow({
  workflow: { sections, diagram, effects, verifications },
  query,
  onOpenField,
}: {
  workflow: WorkflowView;
  query: string;
  onOpenField(key: string): void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const byKey = new Map(sections.flatMap((s) => s.rows.map((r) => [r.key, r] as const)));
  const values = (...pairs: [part: string, key: string | null][]): FlowValue[] =>
    pairs.flatMap(([part, key]) => {
      const row = key === null ? undefined : byKey.get(key);
      return row ? [{ part, row }] : [];
    });
  /** 値の行。行を持たない場所（null）は undefined */
  const rowOf = (key: string | null | undefined) => (key ? byKey.get(key) : undefined);
  /** 決める人の印と短い言葉。値を持たない場所は「—」 */
  const gate = (title: string, key: string | null) => (
    <GateCell title={title} row={rowOf(key)} effects={effects} />
  );

  /** 検証を回す場面の行。割り当てた検証を、書いた順（回す順）に持つ */
  const sceneItem = ({ scene, verify }: DiagramScene) => {
    const names = rowOf(verify)?.value;
    const checks = (Array.isArray(names) ? names : []).flatMap(
      (name) => verifications.find((v) => v.name === name) ?? [],
    );
    return {
      id: `scene-${scene}`,
      names: [
        workflowRowName(verify),
        ...(checks.length === 0 ? [tr("回さない")] : checks.flatMap((c) => [c.name, checkText(c)])),
      ],
      values: values([tr("検証"), verify]),
      checks,
    };
  };

  const stages = diagram.stages.map((stage) => ({
    stage,
    id: `stage-${stage.id}`,
    names: [lookup(STAGE_WORDS, stage.id), stage.id, stage.skipped ? tr("外した段階") : undefined],
    // 対象の種類を選ぶ段階（割り当て）には、通る場合を添える。種類は core が段階の規則から求めて返す
    note: targetsNote(stage.targets),
    values: values(
      [tr("入る"), stage.enter],
      [tr("終わり"), stage.decide],
      // 外した段階は、外している値もその行から読めて頼めるようにする
      ...(stage.skipped ? [[tr("外す段階"), diagram.skip] as [string, string]] : []),
    ),
    scenes: stage.scenes.map(sceneItem),
    steps: (stage.steps ?? []).map((step) =>
      step.kind === "status"
        ? {
            step,
            id: `status-${step.status}`,
            names: [statusName(rowOf(step.label)), limitText(rowOf(step.wip)), tr("チケットごと")],
            values: values([tr("表示名"), step.label], [tr("上限"), step.wip]),
          }
        : step.kind === "scene"
          ? { step, ...sceneItem(step) }
          : {
              step,
              id: `boundary-${step.from}-${step.to}`,
              names: [boundaryName(step.from, step.to), tr("チケットごと")],
              note: conditionText(rowOf(step.requires)),
              values: values([tr("決める人"), step.decide], [tr("条件"), step.requires]),
            },
    ),
  }));
  const skip: FlowItem = {
    id: "skip",
    names: [workflowRowName(diagram.skip), skipText(rowOf(diagram.skip))],
    values: values([tr("外す段階"), diagram.skip]),
  };
  /** Status の表示名。流れの外の動きに、行き先か元の Status（core が動きの種類の判定から求めて返す）を添えるのに使う */
  const labels = new Map(
    [
      ...diagram.stages.flatMap((s) => s.steps ?? []).filter((s) => s.kind === "status"),
      ...diagram.exceptions.flatMap((e) => e.status ?? []),
    ].map((s) => [s.status, statusName(rowOf(s.label))] as const),
  );
  /** Status の表示名を「・」（英語は or）で並べる */
  const named = (statuses: readonly Status[]) =>
    statuses.map((s) => labels.get(s) ?? s).reduce((a, b) => tr("{0}・{1}", a, b));
  const moveNote = (e: WorkflowDiagram["exceptions"][number]): string =>
    ({
      abandon: `→ ${named(e.to)}`,
      back: tr("↑ 前の Status へ"),
      reopen: tr("↑ {0} から", named(e.from)),
    })[e.move];
  const exceptions = diagram.exceptions.map((e) => ({
    decide: e.decide,
    id: `exception-${e.move}`,
    names: [workflowRowName(e.decide)],
    note: moveNote(e),
    // 流れの外の列（abandoned）の表示名と上限は図の線に載らないので、そこへ動かす行の中に出す
    values: values(
      [tr("決める人"), e.decide],
      [tr("表示名"), e.status?.label ?? null],
      [tr("上限"), e.status?.wip ?? null],
    ),
  }));
  const governance = diagram.governance.map((g) => ({
    decide: g.decide,
    id: `governance-${g.operation}`,
    names: [workflowRowName(g.decide)],
    values: values([tr("決める人"), g.decide]),
  }));

  const items: FlowItem[] = [
    ...stages.flatMap((s) => [s, ...s.scenes, ...s.steps]),
    skip,
    ...exceptions,
    ...governance,
  ];
  const hits = new Set(items.filter((i) => itemMatches(i, query, effects)).map((i) => i.id));
  const ids = items.filter((i) => i.values.length > 0).map((i) => i.id);
  const allOpen = ids.every((id) => open.has(id));
  const box = (r: FlowItem) => ({
    id: r.id,
    note: r.note,
    values: r.values,
    dim: !hits.has(r.id),
    open: open.has(r.id),
    onToggle: () =>
      setOpen((now) => {
        const next = new Set(now);
        if (!next.delete(r.id)) next.add(r.id);
        return next;
      }),
  });

  /** 検証を回す場面の行。割り当てがなければ、右の列に「回さない」と出す */
  const sceneRow = (s: ReturnType<typeof sceneItem>, rail: FlowRail) => (
    <FlowRowBox
      {...box(s)}
      rail={rail}
      name={s.names[0]}
      end={s.checks.length === 0 ? <span className="muted">{tr("回さない")}</span> : null}
      below={
        s.checks.length === 0 ? null : <SceneChecks checks={s.checks} onOpenField={onOpenField} />
      }
    />
  );

  /** 図の下の節。列の見出しと、線のない行 */
  const list = (id: string, rows: readonly (FlowItem & { decide: string })[]) => (
    <FlowSection id={id} title={workflowSectionName(id)}>
      <FlowHeads name="" end={tr("決める人")} />
      <ul>
        {rows.map((r) => (
          <li key={r.id}>
            <FlowRowBox
              {...box(r)}
              name={<span className="config-name">{r.names[0]}</span>}
              end={gate(tr("決める人"), r.decide)}
            />
          </li>
        ))}
      </ul>
    </FlowSection>
  );
  const tools = (
    <>
      <div className="config-flow-tools">
        <span className="muted">{tr("エージェントがそこで人に聞くか")}</span>
        <button
          type="button"
          className="config-flow-all"
          onClick={() =>
            setOpen((now) =>
              allOpen
                ? new Set([...now].filter((id) => !ids.includes(id)))
                : new Set([...now, ...ids]),
            )
          }
        >
          {allOpen ? tr("すべて閉じる") : tr("すべて開く")}
        </button>
      </div>
      <MarkLegend effects={effects} />
      <p className="config-hint muted">
        {tr("行を押すと値とキーが開く。承認した Plan のチケットの着手は聞き直さない")}
      </p>
    </>
  );

  return (
    <div className="config-flow">
      {/* 検索の結果の 1 文。後から足した role=status は読み上げられないことがあるので、検索していない間も空のまま置く
          （高さも空けておき、検索を始めても図が下がらないようにする） */}
      <p className="config-flow-hits" role="status">
        {query.trim() === ""
          ? null
          : hits.size === 0
            ? tr("該当する設定がない")
            : tr("{0} 行が当たった", hits.size)}
      </p>
      <FlowSection id="flow" title={tr("流れの段階とチケットの Status")} tools={tools}>
        <FlowHeads name="" enter={tr("入る")} end={tr("終わり")} />
        <ol className="config-flow-stages">
          {stages.map(({ stage, scenes, steps, ...r }) => {
            const trunk = stage.skipped ? "cut" : "line";
            return (
              <li key={r.id} data-stage={stage.id} data-skipped={stage.skipped || undefined}>
                <FlowRowBox
                  {...box(r)}
                  rail={{ trunk, node: "trunk" }}
                  name={<StageName id={stage.id} />}
                  {...(stage.skipped
                    ? { end: <span className="muted">{tr("外した段階")}</span> }
                    : {
                        enter: gate(tr("入る"), stage.enter),
                        end: gate(tr("終わり"), stage.decide),
                      })}
                />
                {scenes.length > 0 ? (
                  <ul aria-label={tr("検証")}>
                    {scenes.map((s) => (
                      <li key={s.id}>{sceneRow(s, { trunk })}</li>
                    ))}
                  </ul>
                ) : null}
                {steps.length > 0 ? (
                  <>
                    <FlowHeads
                      rail={{ trunk, curve: "out" }}
                      name={tr("チケットごと")}
                      // Status の行は列の上限、境目の行は決める人を同じ列に出す
                      end={tr("上限・決める人")}
                    />
                    <ol className="config-flow-steps" aria-label={tr("チケットごと")}>
                      {steps.map(({ step, ...s }) => (
                        <li key={s.id} data-step={s.id}>
                          {step.kind === "scene" ? (
                            sceneRow(sceneItem(step), { trunk, ticket: true })
                          ) : step.kind === "status" ? (
                            <FlowRowBox
                              {...box(s)}
                              rail={{ trunk, ticket: true, node: "ticket" }}
                              name={
                                <span className="config-name">{statusName(rowOf(step.label))}</span>
                              }
                              end={<span className="muted">{limitText(rowOf(step.wip))}</span>}
                            />
                          ) : (
                            <FlowRowBox
                              {...box(s)}
                              rail={{ trunk, ticket: true }}
                              name={boundaryName(step.from, step.to)}
                              end={gate(tr("決める人"), step.decide)}
                            />
                          )}
                        </li>
                      ))}
                    </ol>
                    <FlowHeads
                      rail={{ trunk, curve: "in" }}
                      name={tr("流れに戻る")}
                      enter={tr("入る")}
                      end={tr("終わり")}
                    />
                  </>
                ) : null}
              </li>
            );
          })}
        </ol>
        <FlowRowBox
          {...box(skip)}
          name={<span className="muted">{workflowRowName(diagram.skip)}</span>}
          end={<span className="muted">{skipText(rowOf(diagram.skip))}</span>}
        />
      </FlowSection>
      {list("exceptions", exceptions)}
      {list("governance", governance)}
    </div>
  );
}

/** 節 1 つ：見出し（節の全体を頼む吹き出しつき）と、その下の行。tools は見出しと行の間に置く */
function FlowSection({
  id,
  title,
  tools,
  children,
}: {
  id: string;
  title: string;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="config-group" aria-labelledby={`config-workflow-${id}`} data-section={id}>
      <SectionHead id={id} title={title} />
      {tools}
      <div className="config-flow-body">{children}</div>
    </section>
  );
}

/**
 * 行 1 つ：左に線、名前と右の列（enter と end。enter がなければ名前が 2 列を取る）、押すと下に値を開く。
 * 値のない行は押せない。rail を渡さない行は線を引かない（流れの線に載らない行）。
 * 印は中の値から決める：既定と違う値があれば左の線と「変更あり」、独自の段階なら「独自の段階」で、どちらも閉じたまま見える。
 * dim（検索に当たらない行）は文字だけを薄くし、流れの線はそのまま残す。
 * below は閉じていても名前の下に出すもの（行の頭はボタンなので、中にボタンのあるものは頭の外に置く）
 */
function FlowRowBox({
  id,
  name,
  note,
  enter,
  end,
  below,
  values,
  rail,
  dim,
  open,
  onToggle,
}: {
  id: string;
  name: ReactNode;
  /** 名前の下に小さく添える文 */
  note?: string | undefined;
  enter?: ReactNode;
  end: ReactNode;
  below?: ReactNode;
  values: readonly FlowValue[];
  rail?: FlowRail;
  dim: boolean;
  open: boolean;
  onToggle(): void;
}) {
  const custom = values.some((v) => v.row.custom);
  const modified = values.some((v) => v.row.modified && !v.row.custom);
  const headClass = `config-flow-head${enter === undefined ? " wide" : ""}`;
  const head = (
    <>
      <span className="config-flow-name">
        {name}
        {custom ? (
          <>
            {" "}
            <span className="badge config-custom-stage">{tr("独自の段階")}</span>
          </>
        ) : null}
        {modified ? (
          <>
            {" "}
            <span className="badge config-modified">{tr("変更あり")}</span>
          </>
        ) : null}
        {note === undefined ? null : <small className="config-flow-note muted">{note}</small>}
      </span>
      {enter === undefined ? null : <span className="config-flow-cell">{enter}</span>}
      {end === null ? null : <span className="config-flow-cell">{end}</span>}
    </>
  );
  const listId = `config-flow-values-${id}`;
  return (
    <div
      className={`config-flow-row${rail ? "" : " no-rail"}${custom || modified ? " modified" : ""}${dim ? " dim" : ""}`}
      data-row={id}
    >
      {rail ? <Rail {...rail} /> : null}
      {values.length === 0 ? (
        <div className={headClass}>{head}</div>
      ) : (
        <button
          type="button"
          className={headClass}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={onToggle}
        >
          {head}
        </button>
      )}
      {below}
      {open && values.length > 0 ? (
        <ul className="config-flow-values" id={listId}>
          {values.map((v) => (
            <FlowValueItem key={v.row.key} {...v} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** 検証のコマンドを 1 行にした文。コマンドがわからなければその理由。空白を含む引数は、区切りと見分けられるよう引用符で囲む */
function checkText({ state, command }: AssignedVerification): string {
  if (command) return command.map((w) => (/^\S+$/.test(w) ? w : JSON.stringify(w))).join(" ");
  return state === "unreadable"
    ? tr("config.yaml を読めないので、コマンドがわからない")
    : tr("config.yaml に定義がない");
}

/** 場面に割り当てた検証の名前とコマンド。コマンドを押すと設定のタブのその項目の欄へ移る。移る先のない検証は理由だけを出す */
function SceneChecks({
  checks,
  onOpenField,
}: {
  checks: readonly AssignedVerification[];
  onOpenField(key: string): void;
}) {
  return (
    <ul className="config-flow-checks">
      {checks.map((c) => {
        const key = c.config_key;
        return (
          <li key={c.name} data-check={c.name}>
            <code className="config-key">{c.name}</code>{" "}
            {key === null ? (
              <span className="error">{checkText(c)}</span>
            ) : (
              <button
                type="button"
                className="link"
                title={tr("設定のタブの {0} を開く", key)}
                onClick={() => onOpenField(key)}
              >
                <code>{checkText(c)}</code>
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 開いた行の値 1 つ：種類・キー・値（既定と違えば既定も）と、その値を頼む吹き出し */
function FlowValueItem({ part, row }: FlowValue) {
  return (
    <li data-key={`${WORKFLOW_ITEM_PREFIX}${row.key}`}>
      <AskSpotBox
        className="config-flow-value"
        targets={[]}
        label={tr("Workflow の項目 {0}", row.key)}
        section={ASK_SECTIONS.configRow}
        item={`${WORKFLOW_ITEM_PREFIX}${row.key}`}
        pinned
      >
        <span className="config-flow-part muted">{part}</span>
        <code className="config-key">{row.key}</code>
        <div className="config-flow-now">
          <RowValue row={row} />
          {row.modified && !row.custom ? (
            <small className="config-flow-default muted">{defaultText(row)}</small>
          ) : null}
          <CustomStage row={row} />
        </div>
      </AskSpotBox>
    </li>
  );
}

/** 列の見出しの行。値のセルごとに読み上げの見出しがあるので、ここは読み上げない */
function FlowHeads({
  rail,
  name,
  enter,
  end,
}: {
  rail?: FlowRail;
  name: string;
  enter?: string;
  end: string;
}) {
  return (
    <div className="config-flow-row config-flow-heads" aria-hidden="true">
      {rail ? <Rail {...rail} /> : null}
      <div className={`config-flow-head${enter === undefined ? " wide" : ""}`}>
        <span>{name}</span>
        {enter === undefined ? null : <span>{enter}</span>}
        <span>{end}</span>
      </div>
    </div>
  );
}

/** 行の左の線と点。線は行の高さいっぱいに伸び、点と曲線は行の頭（30px）に置く */
function Rail({ trunk, ticket, node, curve }: FlowRail) {
  return (
    <span className="config-flow-rail" aria-hidden="true">
      <i className={`config-flow-trunk${trunk === "cut" ? " cut" : ""}`} />
      {ticket ? <i className="config-flow-ticket" /> : null}
      {node || curve ? (
        <svg width="50" height="30">
          {curve ? (
            <path
              className="config-flow-curve"
              d={curve === "out" ? "M15.5 0C15.5 20 39 10 39 30" : "M39 0C39 20 15.5 10 15.5 30"}
            />
          ) : null}
          {node ? (
            <circle
              className={`config-flow-node ${node}${trunk === "cut" && node === "trunk" ? " cut" : ""}`}
              cx={node === "trunk" ? 15.5 : 39}
              cy="15"
              r="6"
            />
          ) : null}
        </svg>
      ) : null}
    </span>
  );
}

/** 段階の名前。同梱の段階には ID も添える（独自の段階は ID が名前） */
function StageName({ id }: { id: string }) {
  const word = lookup(STAGE_WORDS, id);
  return (
    <>
      <span className="config-name">{word ?? id}</span>
      {word === undefined ? null : (
        <>
          {" "}
          <code className="config-key">{id}</code>
        </>
      )}
    </>
  );
}

/** Status の表示名（表示名の行の値） */
function statusName(row: WorkflowRow | undefined): string {
  return row ? shownValue(row) : "";
}

function boundaryName(from: string, to: string): string {
  return lookup(BOUNDARY_NAMES, `${from}.${to}`) ?? `${from} → ${to}`;
}

/** 境目を越える条件の文。条件がなければ undefined */
function conditionText(requires: WorkflowRow | undefined): string | undefined {
  const facts = Array.isArray(requires?.value) ? requires.value : [];
  if (facts.length === 0) return undefined;
  return tr("条件：{0}", facts.map((f) => workflowValueWord("fact", f) ?? f).join(tr("、")));
}

/** 列の上限の文。上限の行のない列も、既定の上限を外した列（null）も、効き方は同じなので「上限なし」 */
function limitText(row: WorkflowRow | undefined): string {
  return row === undefined || row.value === null
    ? tr("上限なし")
    : tr("上限 {0}", String(row.value));
}

/** 流れから外す段階の名前の並び */
function skipText(row: WorkflowRow | undefined): string {
  const ids = Array.isArray(row?.value) ? row.value : [];
  return ids.length === 0
    ? tr("なし")
    : ids.map((id) => workflowValueWord("stage", id) ?? id).join(tr("、"));
}

/** 決める人の値を持たない場所 */
function NoValue() {
  return (
    <span className="muted">
      <span aria-hidden="true">—</span>
      <span className="config-flow-sr">{tr("値なし")}</span>
    </span>
  );
}

/** 決める人の列のセル。列の見出しは離れた行にあるので、読み上げには見出しの言葉も渡す */
function GateCell({
  title,
  row,
  effects,
}: {
  title: string;
  row: WorkflowRow | undefined;
  effects: readonly DecisionEffect[];
}) {
  const mark = row && markOfRow(row, effects);
  return (
    <>
      <span className="config-flow-sr">{title} </span>
      {row === undefined ? (
        <NoValue />
      ) : mark === undefined ? (
        <code>{String(row.value)}</code>
      ) : (
        <span className="config-flow-gate" data-mark={mark}>
          <MarkIcon mark={mark} />
          <span>{tr(MARK_WORDS[mark].short)}</span>
        </span>
      )}
    </>
  );
}

/** 印。色が見分けられなくても区別できるよう、値ごとに形を変える */
function MarkIcon({ mark }: { mark: WorkflowMark }) {
  return (
    <svg
      className={`config-flow-mark ${mark}`}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      {mark === "people" ? (
        <rect className="fill" x="2" y="2" width="12" height="12" />
      ) : mark === "agent" ? (
        <rect x="3" y="3" width="10" height="10" />
      ) : mark === "free" ? (
        <circle cx="8" cy="8" r="4.5" />
      ) : (
        <>
          <path className={mark === "ask" ? "fill" : ""} d="M8 1L15 8L8 15L1 8Z" />
          {mark === "auto" ? <path className="fill" d="M8 1V15L1 8Z" /> : null}
        </>
      )}
    </svg>
  );
}

/** 印の意味。core が返した権限の値の順に、印・短い言葉・説明・元の値を並べる */
function MarkLegend({ effects }: { effects: readonly DecisionEffect[] }) {
  return (
    <details className="config-flow-legend">
      <summary>{tr("印の意味")}</summary>
      <ul>
        {effects.map((e) => {
          const mark = workflowMarkOf(e);
          if (mark === undefined) return null;
          return (
            <li key={e.decision} data-mark={mark}>
              <MarkIcon mark={mark} /> <strong>{tr(MARK_WORDS[mark].short)}</strong>{" "}
              <span>{tr(MARK_WORDS[mark].meaning)}</span> <code>{e.decision}</code>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/**
 * 値 1 つ。言葉があれば言葉と元の値（code）を並べて出す。元の値は title でなく文として出すので、
 * キーボードでも読み上げでも届く
 */
function ValueItem({ kind, value }: { kind: WorkflowRow["kind"]; value: string }) {
  const word = workflowValueWord(kind, value);
  if (word === undefined) return <code>{value}</code>;
  return (
    <span className="config-workflow-item">
      <span className="config-workflow-word">{word}</span> <code>{value}</code>
    </span>
  );
}

/** 行の値。リストは値ごとに並べ、空のリストは「空」、上限のない列は「上限なし」 */
function RowValue({ row }: { row: WorkflowRow }) {
  const { value } = row;
  if (value === null || (Array.isArray(value) && value.length === 0))
    return <span className="muted">{shownValue(row)}</span>;
  if (Array.isArray(value))
    return value.map((v) => <ValueItem key={v} kind={row.kind} value={v} />);
  return <ValueItem kind={row.kind} value={String(shownRaw(row))} />;
}

/** 既定と違う行に添える既定の値 */
function defaultText(row: WorkflowRow): string {
  return tr(
    "既定は {0}",
    valueText(row.kind, shownDefaultText(row.default) as WorkflowRow["value"]),
  );
}

/** 独自の段階の、続く段階（after）と手順の文書（guide）。ほかの行では何も出さない */
function CustomStage({ row }: { row: WorkflowRow }) {
  if (!row.custom) return null;
  return (
    <p className="config-hint config-workflow-custom muted">
      <code className="config-key">after</code> <code>{row.custom.after}</code>{" "}
      <code className="config-key">guide</code> <code>{row.custom.guide}</code>
    </p>
  );
}
