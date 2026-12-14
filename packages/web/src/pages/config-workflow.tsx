// 設定画面の「Workflow」のタブ（UI-14）。今効いている workflow.yaml を読むだけで出す。入力欄も保存の操作も置かない。
// workflow.show の sections（core が省いた値を既定で埋め、行ごとに値の種類と既定と違うかを決めたもの）を写すだけで、画面は Workflow を解釈しない
// （値の言葉をどの表で引くかも、キーの形でなく行の値の種類 kind で決める）。
// 節は workflow.yaml の最上位の項目（states・boundaries・exceptions・wip・flow・governance）、行はその下の値で、
// guide.notes.* の表と同じく名前とキーを左、値を右に置く。値は表示言語の言葉（権限の値・条件の事実・段階）と元の値を並べて出し、
// governance は「操作｜だれが」の列の見出しを付けた 2 列の表にする。既定と違う行にはほかの項目と同じ左の線と「変更あり」（title に既定の値）を、
// 独自の段階には「独自の段階」の札と after・guide を付ける。
// 変更は画面でしない：行と節の見出しの頼む吹き出しから、workflow.<key> を core の ask に渡して /dgconfig に頼む
// （エージェントが前と後の差を見せ、人の承認を得てから dg workflow set で書く。値の意味も頼んで聞く）

import { msg, shownDefaultText, tr } from "../l10n.js";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import type { WorkflowRow, WorkflowSection, WorkflowView } from "../types.js";

/** 行と節から頼むときに渡す項目の頭（core の ask の key：workflow.<key>。ASK_WORKFLOW_KEY の写しで、一致はテストが確かめる） */
export const WORKFLOW_ITEM_PREFIX = "workflow.";

/**
 * 節の名前と要約。鍵は workflow.yaml の最上位の項目（core の workflowSections の節の key）。
 * ない節は key をそのまま出す（どの節にも名前があることをテストが確かめる）
 */
const SECTIONS: Record<string, { label: string; summary: string }> = {
  states: {
    label: msg("状態"),
    summary: msg("Status の表示名。Status は 5 つで、増やせない"),
  },
  boundaries: {
    label: msg("境目"),
    summary: msg("前へ進む 3 つの境目ごとの、越える条件（requires）と決める人（decide）"),
  },
  exceptions: {
    label: msg("例外"),
    summary: msg("流れの外の動き（やめる・前へ戻す・終わったものを戻す）を決める人"),
  },
  wip: {
    label: msg("WIP の上限"),
    summary: msg("列ごとのチケットの数の上限。超えると知らせるだけで、着手は止めない"),
  },
  flow: {
    label: msg("流れの段階"),
    summary: msg(
      "流れの段階ごとの、終わりの関所を決める人と段階に入るのを決める人（enter）、流れから外す段階（skip）。独自の段階も足せる",
    ),
  },
  governance: {
    label: msg("カンバンの管理"),
    summary: msg("カンバンを管理する操作を決める人"),
  },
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
  const found = Object.hasOwn(SECTIONS, key) ? SECTIONS[key] : undefined;
  return found === undefined ? key : tr(found.label);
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

/** Workflow のタブの中身。workflow は store が読んだ workflow.show（読み終えるまでと、行を持たない前の版の cache では読み込み中を出す） */
export function WorkflowPanel({
  workflow,
  query,
}: {
  workflow: WorkflowView | null;
  query: string;
}) {
  const sections = workflow?.sections;
  if (!sections) return <p className="muted">{tr("読み込み中…")}</p>;
  const shown = workflowMatches(sections, query);
  return (
    <>
      {workflow.exists === false ? (
        <p className="config-hint config-workflow-missing muted">
          {tr("workflow.yaml がないので、どの値も既定の値")}
        </p>
      ) : null}
      {shown.length === 0 ? <p className="empty">{tr("該当する設定がない")}</p> : null}
      {shown.map((section) => (
        <section
          key={section.key}
          className="config-group config-workflow-group"
          aria-labelledby={`config-workflow-${section.key}`}
          data-section={section.key}
        >
          {/* 節の見出しからは、その項目の全体の説明と変更を頼む（項目は workflow.<項目>。候補と依頼文は core の ask が決める） */}
          <AskSpotBox
            className="config-section-head"
            targets={[]}
            label={tr("Workflow の節 {0}", section.key)}
            section={ASK_SECTIONS.configRow}
            item={`${WORKFLOW_ITEM_PREFIX}${section.key}`}
          >
            <h3 id={`config-workflow-${section.key}`}>{workflowSectionName(section.key)}</h3>
            <code className="config-key">{section.key}</code>
          </AskSpotBox>
          <div className="config-notes">
            {Object.hasOwn(SECTIONS, section.key) ? (
              <p className="config-summary muted">{tr(SECTIONS[section.key]!.summary)}</p>
            ) : null}
            {/* 権限（governance）は、どの行も「操作」と「だれが」の組なので、列の見出しを付けた 2 列の表にする（左パネルでも 2 列のまま） */}
            <table
              className={`config-notes-table${section.key === "governance" ? " config-workflow-who" : ""}`}
            >
              {section.key === "governance" ? (
                <thead>
                  <tr>
                    <th scope="col">{tr("操作")}</th>
                    <th scope="col">{tr("だれが")}</th>
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {section.rows.map((row) => (
                  <WorkflowRowView key={row.key} row={row} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </>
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

/** 値 1 つの行。左に名前とキー（頼む吹き出しつき）、右に値と札。読むだけで入力欄は置かない */
function WorkflowRowView({ row }: { row: WorkflowRow }) {
  const { value } = row;
  const raw = shownRaw(row);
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
          {value === null || (Array.isArray(value) && value.length === 0) ? (
            <span className="muted">{shownValue(row)}</span>
          ) : Array.isArray(value) ? (
            value.map((v) => <ValueItem key={v} kind={row.kind} value={v} />)
          ) : (
            <ValueItem kind={row.kind} value={String(raw)} />
          )}
          {row.custom ? (
            <span className="badge config-custom-stage">{tr("独自の段階")}</span>
          ) : row.modified ? (
            <span
              className="badge config-modified"
              title={tr(
                "既定は {0}",
                valueText(row.kind, shownDefaultText(row.default) as WorkflowRow["value"]),
              )}
            >
              {tr("変更あり")}
            </span>
          ) : null}
        </div>
        {row.custom ? (
          <p className="config-hint config-workflow-custom muted">
            <code className="config-key">after</code> <code>{row.custom.after}</code>{" "}
            <code className="config-key">guide</code> <code>{row.custom.guide}</code>
          </p>
        ) : null}
      </td>
    </tr>
  );
}
