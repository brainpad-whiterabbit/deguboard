// 設定画面の「Workflow」のタブ（UI-14）。今効いている workflow.yaml を読むだけで出す。入力欄も保存の操作も置かない。
// 流れの段階とチケットの Status・境目は縦の図にし、その下に例外とカンバンの管理の一覧（表）を置く。
// 図の並びは workflow.show の diagram、値は sections の行（core が省いた値を既定で埋め、値の種類と既定と違うかを決めたもの）、
// 誰が決めるかの印は effects から引くだけで、画面は Workflow を解釈しない（値の言葉をどの表で引くかも、キーの形でなく行の種類 kind で決める）。
// 図の行は最初すべて閉じ、開くとその場所の値ごとに種類・キー・値と頼む吹き出しを出す（FlowRowBox）。
// 値は表示言語の言葉（権限の値・条件の事実・段階）と元の値を並べて出し、既定と違う行には左の線と「変更あり」を、独自の段階には「独自の段階」の札を付ける。
// 変更は画面でしない：値と節の見出しの頼む吹き出しから、workflow.<key> を core の ask に渡して /dgconfig に頼む
// （エージェントが前と後の差を見せ、人の承認を得てから dg workflow set で書く。値の意味も頼んで聞く）

import { useState, type ReactNode } from "react";
import { msg, shownDefaultText, tr } from "../l10n.js";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import type {
  DecisionEffect,
  WorkflowDiagram,
  WorkflowRow,
  WorkflowSection,
  WorkflowView,
} from "../types.js";

/** 行と節から頼むときに渡す項目の頭（core の ask の key：workflow.<key>。ASK_WORKFLOW_KEY の写しで、一致はテストが確かめる） */
export const WORKFLOW_ITEM_PREFIX = "workflow.";

/**
 * 節の名前。鍵は workflow.yaml の最上位の項目（core の workflowSections の節の key）。図が兼ねる節の名前は検索だけが使う。
 * ない節は key をそのまま出す（どの節にも名前があることをテストが確かめる）
 */
const SECTION_NAMES: Record<string, string> = {
  states: msg("状態"),
  boundaries: msg("境目"),
  exceptions: msg("例外"),
  wip: msg("WIP の上限"),
  flow: msg("流れの段階"),
  governance: msg("カンバンの管理"),
};

/** 図の下に一覧で出す節の要約 */
const SECTION_SUMMARIES: Record<"exceptions" | "governance", string> = {
  exceptions: msg("流れの外の動き（やめる・前へ戻す・終わったものを戻す）を決める人"),
  governance: msg("カンバンを管理する操作を決める人"),
};

/**
 * 行の名前。鍵は core の workflowSections の行の key。flow の段階の行は終わりの関所の値（decide）で、.enter の行は段階に入る値。
 * ない行（独自の段階）は key の最後の部分をそのまま出す
 * （core が返すどの行にも名前があることをテストが確かめる）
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
  "exceptions.abandon": msg("やめる（abandoned へ動かす）"),
  "exceptions.back": msg("前の Status へ戻す"),
  "exceptions.reopen": msg("終わったチケットを戻す"),
  "wip.todo": msg("todo の列の上限"),
  "wip.in_progress": msg("in_progress の列の上限"),
  "wip.review": msg("review の列の上限"),
  "wip.done": msg("done の列の上限"),
  "wip.abandoned": msg("abandoned の列の上限"),
  "flow.assign": msg("割り当て"),
  "flow.assign.enter": msg("割り当てに入る"),
  "flow.check": msg("点検"),
  "flow.check.enter": msg("点検に入る"),
  "flow.plan": msg("計画"),
  "flow.audit": msg("リポジトリの見直し"),
  "flow.audit.enter": msg("リポジトリの見直しに入る"),
  "flow.release": msg("リリース"),
  "flow.release.enter": msg("リリースに入る"),
  "flow.retro": msg("振り返り"),
  "flow.retro.enter": msg("振り返りに入る"),
  "flow.skip": msg("流れから外す段階"),
  "governance.delete": msg("チケットの削除"),
  "governance.config": msg("チームの設定の変更"),
  "governance.reassign": msg("ほかのユーザの担当の変更"),
  "governance.epic": msg("Epic を閉じる・再開する"),
  "governance.create": msg("チケットを起票する"),
  "governance.labels": msg("ラベルの語彙の変更"),
};

/** 節の名前（今の言語）。知らない節は key */
export function workflowSectionName(key: string): string {
  return lookup(SECTION_NAMES, key) ?? key;
}

/** 独自の段階の enter の行（flow.<名前>.enter）。段階の名前には . が入らない */
const CUSTOM_ENTER_ROW = /^flow\.([^.]+)\.enter$/;

/** 行の名前（今の言語）。知らない行（独自の段階）は key の最後の部分で、その enter の行は「<名前> に入る」 */
export function workflowRowName(key: string): string {
  const name = Object.hasOwn(ROW_NAMES, key) ? ROW_NAMES[key] : undefined;
  if (name !== undefined) return tr(name);
  const stage = CUSTOM_ENTER_ROW.exec(key)?.[1];
  return stage === undefined ? (key.split(".").at(-1) ?? key) : tr("{0} に入る", stage);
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

/** 流れから外す段階（skip）に書ける同梱の段階の言葉。鍵は core の FLOW_BUNDLED_STAGES。独自の段階は名前のまま */
const STAGE_WORDS: Record<string, string> = {
  assign: msg("割り当て"),
  check: msg("点検"),
  plan: msg("計画"),
  work: msg("実装"),
  audit: msg("リポジトリの見直し"),
  release: msg("リリース"),
  retro: msg("振り返り"),
};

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

/** 表から言葉を引く（今の言語）。表にない値は undefined */
function lookup(table: Record<string, string>, value: string): string | undefined {
  const word = Object.hasOwn(table, value) ? table[value] : undefined;
  return word === undefined ? undefined : tr(word);
}

/**
 * 行の値 1 つの言葉（今の言語）。どの表で引くかは、値でも行の key の形でもなく、core が行に付けた値の種類（kind）で決める
 * （表示名に anyone と書いても訳さず、requires という名前の独自の段階の行も権限の値として引く）。
 * 表示名（name）と WIP の上限（limit）は言葉を持たず、undefined。知らない種類と、種類のない行（前の版の画面が残した cache）も undefined で、元の値だけを出す
 */
export function workflowValueWord(
  kind: WorkflowRow["kind"] | undefined,
  value: string,
): string | undefined {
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

/**
 * 検索語で節と行を絞る（大文字小文字は区別しない）。節の名前か key に当たればその節の行をすべて、
 * そうでなければ名前・key（workflow. を付けた形でも）・値・独自の段階の after と guide に当たった行だけを出す。行のない節は出さない。検索語が空ならすべて
 */
export function workflowMatches(
  sections: readonly WorkflowSection[],
  query: string,
): WorkflowSection[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...sections];
  const hit = (s: string | undefined) => s !== undefined && s.toLowerCase().includes(q);
  return sections.flatMap((section) => {
    if (hit(workflowSectionName(section.key)) || hit(section.key)) return [section];
    const rows = section.rows.filter((r) =>
      [
        workflowRowName(r.key),
        `${WORKFLOW_ITEM_PREFIX}${r.key}`,
        shownValue(r),
        r.custom?.after,
        r.custom?.guide,
      ].some(hit),
    );
    return rows.length > 0 ? [{ ...section, rows }] : [];
  });
}

/** Workflow のタブの中身。workflow は store が読んだ workflow.show（読み終えるまでと、図の並びを持たない前の版の cache では読み込み中を出す） */
export function WorkflowPanel({
  workflow,
  query,
}: {
  workflow: WorkflowView | null;
  query: string;
}) {
  const { sections, diagram, effects } = workflow ?? {};
  if (!sections || !diagram || !effects) return <p className="muted">{tr("読み込み中…")}</p>;
  /** 検索に当たった行。図も一覧も、並びは diagram から引き、ここに当たった行だけを出す */
  const rows = new Map(
    workflowMatches(sections, query).flatMap((s) => s.rows.map((r) => [r.key, r] as const)),
  );
  const listed = (keys: (string | null | undefined)[]) =>
    keys.flatMap((k) => (k ? (rows.get(k) ?? []) : []));
  return (
    <>
      {workflow!.exists === false ? (
        <p className="config-hint config-workflow-missing muted">
          {tr("workflow.yaml がないので、どの値も既定の値")}
        </p>
      ) : null}
      {rows.size === 0 ? <p className="empty">{tr("該当する設定がない")}</p> : null}
      <WorkflowFlow
        sections={sections}
        diagram={diagram}
        effects={effects}
        shown={query.trim() ? new Set(rows.keys()) : null}
      />
      <WorkflowTable
        id="exceptions"
        // 流れの外の列（abandoned）の表示名と上限は図の線に載らないので、そこへ動かす行の下に出す
        rows={listed(diagram.exceptions.flatMap((e) => [e.decide, e.status?.label, e.status?.wip]))}
      />
      <WorkflowTable id="governance" rows={listed(diagram.governance.map((g) => g.decide))} />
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

/** 図の下の一覧（例外・カンバンの管理）。行がなければ何も出さない */
function WorkflowTable({
  id,
  rows,
}: {
  id: keyof typeof SECTION_SUMMARIES;
  rows: readonly WorkflowRow[];
}) {
  if (rows.length === 0) return null;
  const who = id === "governance";
  return (
    <section
      className="config-group config-workflow-group"
      aria-labelledby={`config-workflow-${id}`}
      data-section={id}
    >
      <SectionHead id={id} title={workflowSectionName(id)} />
      <div className="config-notes">
        <p className="config-summary muted">{tr(SECTION_SUMMARIES[id])}</p>
        {/* 権限（governance）は、どの行も「操作」と「だれが」の組なので、列の見出しを付けた 2 列の表にする（左パネルでも 2 列のまま） */}
        <table className={`config-notes-table${who ? " config-workflow-who" : ""}`}>
          {who ? (
            <thead>
              <tr>
                <th scope="col">{tr("操作")}</th>
                <th scope="col">{tr("だれが")}</th>
              </tr>
            </thead>
          ) : null}
          <tbody>
            {rows.map((row) => (
              <WorkflowRowView key={row.key} row={row} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 図の行を開くと出る値 1 つ。part はその場所での値の種類（入る・終わり・条件・決める人など） */
export interface FlowValue {
  part: string;
  row: WorkflowRow;
}

/** 線の 1 行分の形。trunk は流れの線、ticket は実装から分かれたチケットの線、node はその行の点 */
interface FlowRail {
  trunk: "line" | "cut";
  ticket?: boolean;
  node?: "trunk" | "ticket";
  /** チケットの線が分かれる（out）・流れに戻る（in）曲線 */
  curve?: "out" | "in";
}

/**
 * 流れの図：段階を縦の 1 本の線に並べ、実装の下にチケットの Status と境目を、分かれて戻るもう 1 本の線で出す。
 * shown は検索に当たった行のキー（検索していなければ null）で、どの値も当たらない行は出さない
 */
function WorkflowFlow({
  sections,
  diagram,
  effects,
  shown,
}: {
  sections: readonly WorkflowSection[];
  diagram: WorkflowDiagram;
  effects: readonly DecisionEffect[];
  shown: ReadonlySet<string> | null;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const byKey = new Map(sections.flatMap((s) => s.rows.map((r) => [r.key, r] as const)));
  const values = (...pairs: [part: string, key: string | null][]): FlowValue[] =>
    pairs.flatMap(([part, key]) => {
      const row = key === null ? undefined : byKey.get(key);
      return row ? [{ part, row }] : [];
    });
  const visible = (r: { values: readonly FlowValue[] }) =>
    shown === null || r.values.some((v) => shown.has(v.row.key));
  /** 決める人の印と短い言葉。値を持たない場所は「—」 */
  const gate = (title: string, key: string | null) => (
    <GateCell title={title} row={key === null ? undefined : byKey.get(key)} effects={effects} />
  );

  const skip = {
    id: "skip",
    values: values([tr("外す段階"), diagram.skip]),
  };
  const stages = diagram.stages
    .map((stage) => ({
      stage,
      id: `stage-${stage.id}`,
      values: values(
        [tr("入る"), stage.enter],
        [tr("終わり"), stage.decide],
        // 外した段階は、外している値もその行から読めて頼めるようにする
        ...(stage.skipped ? [[tr("外す段階"), diagram.skip] as [string, string]] : []),
      ),
      steps: (stage.steps ?? [])
        .map((step) =>
          step.kind === "status"
            ? {
                step,
                id: `status-${step.status}`,
                values: values([tr("表示名"), step.label], [tr("上限"), step.wip]),
              }
            : {
                step,
                id: `boundary-${step.from}-${step.to}`,
                values: values([tr("決める人"), step.decide], [tr("条件"), step.requires]),
              },
        )
        .filter(visible),
    }))
    .filter((s) => visible(s) || s.steps.length > 0);
  const skipShown = visible(skip);
  if (stages.length === 0 && !skipShown) return null;

  const ids = [...stages.flatMap((s) => [s, ...s.steps]), ...(skipShown ? [skip] : [])]
    .filter((r) => r.values.length > 0)
    .map((r) => r.id);
  const allOpen = ids.every((id) => open.has(id));
  const box = (r: { id: string; values: readonly FlowValue[] }) => ({
    id: r.id,
    values: r.values,
    open: open.has(r.id),
    onToggle: () =>
      setOpen((now) => {
        const next = new Set(now);
        if (!next.delete(r.id)) next.add(r.id);
        return next;
      }),
  });

  return (
    <section
      className="config-group config-flow"
      aria-labelledby="config-workflow-flow"
      data-section="flow"
    >
      <SectionHead id="flow" title={tr("流れの段階とチケットの Status")} />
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
      <div className="config-flow-body">
        <FlowHeads name="" enter={tr("入る")} end={tr("終わり")} />
        <ol className="config-flow-stages">
          {stages.map(({ stage, steps, ...r }) => {
            const trunk = stage.skipped ? "cut" : "line";
            return (
              <li key={r.id} data-stage={stage.id} data-skipped={stage.skipped || undefined}>
                <FlowRowBox
                  {...box(r)}
                  rail={{ trunk, node: "trunk" }}
                  name={<StageName id={stage.id} />}
                  // 割り当てには、通る場合を添える（Iteration から始めた流れは割り当てを返さない）
                  note={
                    stage.id === "assign" ? tr("チケットか Plan から始めたときだけ通る") : undefined
                  }
                  {...(stage.skipped
                    ? { end: <span className="muted">{tr("外した段階")}</span> }
                    : {
                        enter: gate(tr("入る"), stage.enter),
                        end: gate(tr("終わり"), stage.decide),
                      })}
                />
                {steps.length > 0 ? (
                  <>
                    <FlowHeads
                      rail={{ trunk, curve: "out" }}
                      name={tr("チケットごと")}
                      end={tr("決める人")}
                    />
                    <ol className="config-flow-steps" aria-label={tr("チケットごと")}>
                      {steps.map(({ step, ...s }) => (
                        <li key={s.id} data-step={s.id}>
                          {step.kind === "status" ? (
                            <FlowRowBox
                              {...box(s)}
                              rail={{ trunk, ticket: true, node: "ticket" }}
                              name={<StatusName row={byKey.get(step.label)} />}
                              end={
                                step.wip === null ? (
                                  <NoValue />
                                ) : (
                                  <LimitText row={byKey.get(step.wip)} />
                                )
                              }
                            />
                          ) : (
                            <FlowRowBox
                              {...box(s)}
                              rail={{ trunk, ticket: true }}
                              name={
                                lookup(BOUNDARY_NAMES, `${step.from}.${step.to}`) ??
                                `${step.from} → ${step.to}`
                              }
                              note={conditionText(byKey.get(step.requires))}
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
        {skipShown ? (
          <FlowRowBox
            {...box(skip)}
            name={<span className="muted">{workflowRowName(diagram.skip)}</span>}
            end={<SkipText row={byKey.get(diagram.skip)} />}
          />
        ) : null}
      </div>
    </section>
  );
}

/**
 * 図の行 1 つ：左に線、名前と右の列（enter と end。enter がなければ名前が 2 列を取る）、押すと下に値を開く。
 * 値のない行は押せない。rail を渡さない行は線を引かない（流れの線に載らない値の行）。
 * 印は中の値から決める：既定と違う値があれば左の線と「変更あり」、独自の段階なら「独自の段階」で、どちらも閉じたまま見える
 */
export function FlowRowBox({
  id,
  name,
  note,
  enter,
  end,
  values,
  rail,
  open,
  onToggle,
}: {
  id: string;
  name: ReactNode;
  /** 名前の下に小さく添える文 */
  note?: string | undefined;
  enter?: ReactNode;
  end: ReactNode;
  values: readonly FlowValue[];
  rail?: FlowRail;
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
      <span className="config-flow-cell">{end}</span>
    </>
  );
  const listId = `config-flow-values-${id}`;
  return (
    <div
      className={`config-flow-row${rail ? "" : " no-rail"}${custom || modified ? " modified" : ""}`}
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

function StatusName({ row }: { row: WorkflowRow | undefined }) {
  return <span className="config-name">{row ? shownValue(row) : ""}</span>;
}

/** 境目を越える条件の文。条件がなければ undefined */
function conditionText(requires: WorkflowRow | undefined): string | undefined {
  const facts = Array.isArray(requires?.value) ? requires.value : [];
  if (facts.length === 0) return undefined;
  return tr("条件：{0}", facts.map((f) => workflowValueWord("fact", f) ?? f).join(tr("、")));
}

/** 列の上限 */
function LimitText({ row }: { row: WorkflowRow | undefined }) {
  if (!row) return <NoValue />;
  return (
    <span className="muted">
      {row.value === null ? tr("上限なし") : tr("上限 {0}", String(row.value))}
    </span>
  );
}

/** 流れから外す段階の名前の並び */
function SkipText({ row }: { row: WorkflowRow | undefined }) {
  const ids = Array.isArray(row?.value) ? row.value : [];
  return (
    <span className="muted">
      {ids.length === 0
        ? tr("なし")
        : ids.map((id) => workflowValueWord("stage", id) ?? id).join(tr("、"))}
    </span>
  );
}

/** 値を持たない場所 */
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
  const mark = row && workflowMarkOf(effects.find((e) => e.decision === row.value));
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

/** 図の下の一覧の行。左に名前とキー（頼む吹き出しつき）、右に値と札。読むだけで入力欄は置かない */
function WorkflowRowView({ row }: { row: WorkflowRow }) {
  return (
    <tr
      className={`config-field config-note${row.modified ? " modified" : ""}`}
      data-key={`${WORKFLOW_ITEM_PREFIX}${row.key}`}
    >
      <AskSpotBox
        as="th"
        scope="row"
        targets={[]}
        label={tr("Workflow の項目 {0}", row.key)}
        section={ASK_SECTIONS.configRow}
        item={`${WORKFLOW_ITEM_PREFIX}${row.key}`}
      >
        <span className="config-name">{workflowRowName(row.key)}</span>
        <code className="config-key">{row.key}</code>
      </AskSpotBox>
      <td>
        <div className="config-field-head config-workflow-value">
          <RowValue row={row} />
          {row.modified ? (
            <span className="badge config-modified" title={defaultText(row)}>
              {tr("変更あり")}
            </span>
          ) : null}
        </div>
      </td>
    </tr>
  );
}
