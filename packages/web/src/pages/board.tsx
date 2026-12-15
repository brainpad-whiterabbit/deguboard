// カンバン（UI-2）。見出しに Iteration の札の列と Epic の札の列（バックログと同じ部品）、選んだ Iteration の見出し、
// 選んだ範囲のチケットを含む Plan の帯（実行計画）と、その範囲のチケットを状態ごとの節（todo / in_progress / review / done。中止は畳んだ節）で出す。
// 範囲は planned か active の Iteration 1 つか「すべて」（planned と active の Iteration すべて）で、Iteration に入っていないチケットはバックログで見る
// （全チケットを出すと、帯に閉じた Plan がすべて並ぶ）。Iteration の一覧の画面は置かず、札の列で選ぶ（一覧の表は縦に場所を取り、絞り込みが 2 か所に分かれる）。
// Epic の札の列は、選んでいる範囲のチケットがある開いた Epic と「なし」（件数は範囲の Epic のないチケット）。絞っている Epic は残す。
// 開いた Epic がなければ列を出さない。開いた Iteration がなければ Epic の列・進みの帯・一覧を出さず、バックログへ案内する（NoOpenIteration）。絞り込みの値はハッシュに持つ。
// VS Code の左パネルに出し、見出しは Iteration の札・Epic の札・選んでいるものの名前（active は何日目か）・目標（3 行まで）と進みの帯・状態ごとの件数に詰め、詳細は出さない。
// 担当とラベルの絞り込みは見出しの右端の漏斗で開き（開閉は host.state）、絞っている間は見出しの下に値の札（× で外す）を出す。状態の節はペイン風の見出しにする。
// 漏斗の隣の「表示」ボタン（components/view-menu.tsx）で行にラベルを出すか（値は host.state に残し、バックログと同じ値）と、
// 状態の節の中の並び順（カンバンだけの値。components/row-sort.ts）を切り替える。並びが既定と違う間は見出しの下に並びの札（× で既定に戻す）を出し、
// 更新日で並べている間は行の 2 段目に相対の更新時刻を出す。
// 行のタイトルの下のラベルの札（components/row-labels.tsx）を押すと、そのラベルで絞る（もう一度押すと外す）。
// Epic で絞っている間は、Iteration の見出しの下に選んでいる Epic の見出し（components/epic-head.tsx。× で外す）を出す。
// 左パネルの行は担当の名前の列を出さず、右端の上の段（Plan の番号の左）に担当の印（AssigneeMark。人は頭文字の丸、agent は持ち主の丸と汎用のアイコン）を出す。
// 左パネルの行の右端には、開いた Plan に入っているチケットなら Plan の番号と、todo なら着手可か待ちの相手（Plan の after とチケットの depends_on）か承認待ち（Plan が承認待ち）を出す。
// 待ちと承認待ちの行（実行中の Run がないもの）はタイトルを説明文の色で薄く出す。
// In Progress・Review・Done の行（ほかの状態は実行中の Run があるとき）の右端の下の段には、チケットの Run を 1 回 1 つの丸で並べ（row-end.tsx の RunPips）、
// 最後の Run が返事待ちか失敗・中断の行は地の色を変える。実行中の Run のない Done の行は、最後の丸の横に Run の回数を出し、地の色は変えない（showsRunCount）。
// 入っている Iteration か Epic が閉じた done・abandoned のチケットは出さない（履歴でたどる）。
// 左パネルでは、見出し（札の列・名前・目標・進みの帯・件数と、その下の絞り込みの欄と札）をまるごと上の端に貼り付け（.board-pin）、
// 貼り付いている間は目標を 1 行に縮める。状態の節の見出しは、測った見出しの高さ（--dg-board-head-h）の下に貼り付ける
// （components/sticky-band.tsx と styles.css の .board-pin）。貼り付きは左パネルの形（data-surface が sidebar）だけ。
// 貼り付いた見出しの札・漏斗・× はその場で操作でき、Iteration を切り替えたら一番上へ戻り、Epic・担当・ラベルの切り替えでは位置を保つ。
// 左パネルの行・状態の節の見出し・Iteration の見出し・選んでいる Epic の見出し・Plan の帯は、エージェントに頼める場所にする（吹き出し・Shift+F10。UI-15）。
// 節の開閉・最後に選んだ Iteration は host.state に覚える。
// 表示だけで書き込まない。チケットを進める・片付ける・やめる・done を取り消すと、Iteration の作成・閉じるは、吹き出しから
// エージェントに頼む（ADR-027）。Status を直に選んで変える操作はなく、Iteration の開始は着手（claim）の手順が行う

import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { ASK_SECTIONS, useAskSpot } from "../components/ask-menu.js";
import { AskRow, StatusBand, StatusCounts, StatusDot, DetailLink } from "../components/parts.js";
import { formatShortTime } from "../components/date-time.js";
import { EpicChipRow, EpicHighlight, useEpicHighlight } from "../components/epic-chip.js";
import { EpicFilterHead } from "../components/epic-head.js";
import { FilterToggle } from "../components/filter-toggle.js";
import {
  LabelFilterOptions,
  labelFilterText,
  labelFilterTitle,
  RowLabelsContext,
} from "../components/row-labels.js";
import {
  hasLabel,
  resolveLabelFilter,
  type LabelFilterValue,
  type LabelVocabulary,
} from "../components/label-vocab.js";
import { RowSortChip, RowViewMenu, useRowView } from "../components/view-menu.js";
import {
  BOARD_SORT_KEYS,
  DEFAULT_ROW_SORT,
  RowUpdatedContext,
  rowSortChanged,
  sortRows,
  useRowSort,
} from "../components/row-sort.js";
import { PlanBand } from "../components/plan-band.js";
import {
  scrollPageToTop,
  useRevealInStickyBox,
  useScrolledPast,
  useStickyHeight,
} from "../components/sticky-band.js";
import { activeDay, IterationGoal, shortPeriod } from "../components/iteration-parts.js";
import { openPlanByTicket } from "../components/plan-graph.js";
import {
  isWaitingReadiness,
  KanbanRowEnd,
  kanbanPlanMarks,
  kanbanReadiness,
  needsPlanSlot,
  type PlanMark,
  runTone,
  showRunPips,
  showsRunCount,
  stepLabelOf,
} from "../components/row-end.js";
import { useChangeFlash } from "../components/change-flash.js";
import { useAskCurrent, useHost, useUiState } from "../host.js";
import { ALL_ITERATIONS, hrefOf, navigate, type BoardQuery } from "../router.js";
import { useStore } from "../store.js";
import {
  BOARD_STATUSES,
  byNumber,
  claimOptions,
  matchesClaim,
  actorLabel,
  isFinished,
  ITERATION_LABELS,
  matchesEpic,
  NO_CLAIM,
  type Epic,
  type Iteration,
  type Progress,
  type Status,
  type Ticket,
  type TicketRow,
} from "../types.js";
import { tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";

/** 選んでいる範囲。all は planned と active の Iteration すべて */
type Selection = { kind: "all" } | { kind: "iteration"; iteration: Iteration };

/**
 * カンバンの iteration の値（ハッシュか最後に選んだもの）が指す範囲。ALL_ITERATIONS なら「すべて」、
 * 閉じていない（planned か active の）Iteration の ID ならその Iteration。閉じた・存在しない Iteration と、それ以外の値（古い「なし」など）は undefined。
 * カンバンの範囲（boardSelection）と、カンバンのタブの行き先に残したハッシュを使えるか（app.tsx）の両方がこれで判定する
 */
export function boardIterationSelection<I extends Pick<Iteration, "id" | "status">>(
  iterations: readonly I[],
  id: string | undefined,
): { kind: "all" } | { kind: "iteration"; iteration: I } | undefined {
  if (id === ALL_ITERATIONS) return { kind: "all" };
  const iteration = iterations.find((i) => i.id === id && i.status !== "closed");
  return iteration ? { kind: "iteration", iteration } : undefined;
}

/**
 * カンバンの範囲を決める（UI-2）。open は planned と active の Iteration（番号の順）。
 * ハッシュの iteration（query）が open の Iteration か「すべて」ならそれ、でなければ（閉じた・存在しない Iteration、古い「なし」の値）
 * 最後に選んだもの（remembered）が使えればそれ、どちらもなければ既定（active、なければ番号の小さい planned）。open が空なら「すべて」
 */
export function boardSelection(
  open: readonly Iteration[],
  query: string | undefined,
  remembered: string | undefined,
): Selection {
  const pick = (id: string | undefined): Selection | undefined => boardIterationSelection(open, id);
  // active はカンバンに 1 つ（IT-1）なので、札で選んでいなければそれを選ぶ
  const fallback = open.find((i) => i.status === "active") ?? open[0];
  return (
    pick(query) ??
    pick(remembered) ??
    (fallback ? { kind: "iteration", iteration: fallback } : { kind: "all" })
  );
}

/** 範囲（selection）のチケット。「すべて」は open の Iteration に入っているチケットだけで、Iteration に入っていないチケットは含めない */
export function ticketsInSelection<T extends Pick<Ticket, "iteration">>(
  tickets: readonly T[],
  open: readonly Pick<Iteration, "id">[],
  selection: Selection,
): T[] {
  if (selection.kind === "iteration")
    return tickets.filter((t) => t.iteration === selection.iteration.id);
  const ids = new Set(open.map((i) => i.id));
  return tickets.filter((t) => !!t.iteration && ids.has(t.iteration));
}

export function BoardPage({ query }: { query: BoardQuery }) {
  const store = useStore();
  const host = useHost();
  const [lastIteration, setLastIteration] = useUiState<string | undefined>(
    "board.iteration",
    undefined,
  );
  // 左パネルの絞り込みの欄（担当）を開いているか
  const [filtersOpen, setFiltersOpen] = useUiState("board.filters", false);

  const open = useMemo(
    () => store.iterations.filter((i) => i.status !== "closed").sort(byNumber),
    [store.iterations],
  );
  const selection = useMemo(
    () => boardSelection(open, query.iteration, lastIteration),
    [open, query.iteration, lastIteration],
  );
  // タイトル行の吹き出しは選んでいる Iteration を対象にする。「すべて」なら対象なし（UI-15）
  useAskCurrent(selection.kind === "iteration" ? [selection.iteration.id] : []);

  const select = (iteration: string) => {
    setLastIteration(iteration);
    // 担当者は Iteration ごとに顔ぶれが変わるので外す。Epic とラベルは残す
    navigate({ page: "board", iteration, epic: query.epic, label: query.label });
  };
  const setFilter = (patch: Partial<BoardQuery>) =>
    navigate({
      page: "board",
      iteration: query.iteration,
      epic: query.epic,
      assignee: query.assignee,
      label: query.label,
      ...patch,
    });
  const [view, setView] = useRowView();
  // 並び順（「表示」のメニュー）。並べた一覧を状態ごとに分けるので、節の中だけが並び替わる
  const [sort, setSort] = useRowSort("board");
  const sortChip = rowSortChanged(sort) ? (
    <RowSortChip sort={sort} onReset={() => setSort(DEFAULT_ROW_SORT)} />
  ) : null;

  const scoped = useMemo(
    () => ticketsInSelection(store.tickets, open, selection),
    [store.tickets, open, selection],
  );
  // Epic の札の列（UI-2）。開いた Epic がなければ列を出さない。札は範囲のチケットがある開いた Epic と、選んでいる Epic（チケットがなくても残す）。
  // 閉じた Epic は選んでいるときだけ残す（Epic の詳細から閉じた Epic で開いたとき）。「なし」の件数は範囲の Epic のないチケット（担当では変えない）
  // 開いた Iteration がなければ一覧の代わりに案内（NoOpenIteration）を出すので、Epic の列も出さない。
  // バックログは Iteration と関係なく開いた Epic の列を出す（ここは範囲のチケットで数える札の列なので、判定が 1 つ多い）
  const hasOpenEpic = open.length > 0 && store.epics.some((e) => e.status === "open");
  const epicChips = useMemo(() => {
    const inScope = new Set(scoped.flatMap((t) => (t.epic ? [t.epic] : [])));
    return store.epics
      .filter((e) => e.id === query.epic || (e.status === "open" && inScope.has(e.id)))
      .sort(byNumber);
  }, [store.epics, scoped, query.epic]);
  const noEpic = useMemo(() => scoped.filter((t) => !t.epic).length, [scoped]);
  const claims = useMemo(() => claimOptions(scoped), [scoped]);
  // 統合済みの名前（前の URL・統合の前に付いた行の札）は統合先で絞り、札に読み替えたことを添える（ticket list --label と同じ規則）
  const labelFilter = resolveLabelFilter(query.label ?? "", store.labelVocabulary);
  const label = labelFilter.name || undefined;
  const shownQuery: BoardQuery = { ...query, label };
  const labels = useMemo(() => labelOptions(scoped, label), [scoped, label]);
  const tickets = useMemo(
    () =>
      sortRows(
        hideClosedFinished(scoped, store.iterations, store.epics, query.epic)
          .filter((t) => matchesEpic(t, query.epic ?? ""))
          .filter((t) => matchesClaim(t, query.assignee ?? ""))
          .filter((t) => !label || hasLabel(t.labels, label)),
        sort,
      ),
    [scoped, store.iterations, store.epics, query.epic, query.assignee, label, sort],
  );
  // 漏斗の欄は担当かラベルの候補があるときだけ出す
  const hasFilterFields = claims.length > 0 || labels.length > 0;
  const rowLabels = view.labels
    ? {
        selected: label ?? "",
        // 統合済みの名前の札は統合先で絞るので、読み替えた名前で比べて、もう一度押すと外す
        onSelect: (name: string) =>
          setFilter({
            label:
              label === resolveLabelFilter(name, store.labelVocabulary).name ? undefined : name,
          }),
        vocabulary: store.labelVocabulary,
        hideProcedure: !view.procedureLabels,
      }
    : null;
  const chipTickets = useMemo(
    () => hideClosedFinished(store.tickets, store.iterations, store.epics),
    [store.tickets, store.iterations, store.epics],
  );
  const abandoned = tickets.filter((t) => t.status === "abandoned");
  const planOf = useMemo(() => openPlanByTicket(store.plans), [store.plans]);
  const planMarks = useMemo(() => kanbanPlanMarks(store.plans, planOf), [store.plans, planOf]);

  // 前回の描画から Status か Iteration が変わった行を点滅させる（UI-2。CLI やエージェントの書き込みに気づけるように）
  const flash = useChangeFlash(store.tickets, host.state, true);

  // 札に触れている間は、その Epic の行を光らせる（UI-10。Epic で絞っている間は光らせない）
  const epicHighlight = useEpicHighlight(query.epic ?? "");

  // Epic の札の列。選んだ札は Epic の絞り込みを切り替える（もう一度押すと外れる）。貼り付いた見出しで切り替えても読んでいた位置を保つ
  const epicRow = hasOpenEpic ? (
    <EpicChipRow
      epics={epicChips}
      noEpic={noEpic}
      selected={query.epic ?? ""}
      onSelect={(epic) => setFilter({ epic: query.epic === epic ? undefined : epic })}
      onHighlight={epicHighlight.onHighlight}
    />
  ) : undefined;
  // 選んでいる Epic の見出し。絞っている間だけ出し、閉じた Epic で絞ったとき（札の列に出ない）も出す。
  // 「なし」の件数と頼む対象は、絞って見えているチケット（Epic・担当の絞り込みの後）
  const epicHead = query.epic ? (
    <EpicFilterHead
      selected={query.epic}
      epic={store.epics.find((e) => e.id === query.epic)}
      tickets={tickets}
      section={ASK_SECTIONS.boardHeading}
      onClear={() => setFilter({ epic: undefined })}
    />
  ) : undefined;

  // 左パネルでは見出しをまるごと上の端に貼り付ける。見出しの直前の目印が一覧の上の端より上へ抜けたら貼り付いているとし、目標を 1 行に縮める。
  // 目印を見出しの中（進みの帯の行など）に置かないのは、貼り付いた見出しの中の要素は上へ抜けないため。
  // 目印は縮めて変わる見出しより前にあるので、縮めても目印は動かず、貼り付きの判定が揺れない
  const sidebar = host.surface === "sidebar";
  const pinned = useScrolledPast<HTMLDivElement>(0);
  // 状態の節の見出しを下げる量は、貼り付いた見出しの高さを測った値（札の折り返し・絞り込みの欄と札・目標の縮みで変わる）
  const pinRef = useStickyHeight<HTMLDivElement>("--dg-board-head-h");
  // 高さを収めて中でスクロールしている見出しで、上下へ隠れた部品へフォーカスが移ったら、一覧を動かさず見出しの中で見える所へ送る
  const revealRef = useRevealInStickyBox<HTMLDivElement>();
  const pinRefs = useCallback(
    (el: HTMLDivElement | null) => {
      pinRef(el);
      revealRef(el);
    },
    [pinRef, revealRef],
  );
  const progress = ticketProgress(tickets);
  const sectionRef = useRef<HTMLElement>(null);

  return (
    <section ref={sectionRef}>
      {sidebar ? <div className="board-pin-mark" ref={pinned.ref} /> : null}
      <div
        className={`board-pin${sidebar && pinned.past ? " is-pinned" : ""}`}
        ref={sidebar ? pinRefs : undefined}
      >
        {/* 見出しを 2 段と進みの帯に詰め、詳細は出さない */}
        <BoardHead
          open={open}
          // 札は閉じた Iteration・Epic の終わったチケットを除いて数え、Epic・担当の絞り込みでは変えない
          tickets={chipTickets}
          selection={selection}
          // 帯は絞り込み（Epic・担当）の後のチケットで数える
          progress={progress}
          // Iteration を切り替えたら一覧の中身が入れ替わるので、一番上へ戻す（Epic・担当・ラベルの切り替えは位置を保つ）
          onSelect={(iteration) => {
            if (sectionRef.current) scrollPageToTop(sectionRef.current);
            select(iteration);
          }}
          epics={epicRow}
          epicHead={epicHead}
          // 漏斗は担当とラベルの絞り込み。どちらの候補もなければ出さない
          filter={
            hasFilterFields
              ? {
                  open: filtersOpen,
                  active: !!query.assignee || !!query.label,
                  onToggle: () => setFiltersOpen(!filtersOpen),
                }
              : undefined
          }
          viewMenu={
            <RowViewMenu
              view={view}
              onChange={setView}
              sort={{ sort, keys: BOARD_SORT_KEYS, onChange: setSort }}
            />
          }
        />
        {filtersOpen && hasFilterFields ? (
          <BoardFilterFields
            id="board-filters"
            claims={claims}
            labels={labels}
            vocabulary={store.labelVocabulary}
            query={shownQuery}
            onChange={setFilter}
          />
        ) : null}
        <FilterChips
          assignee={query.assignee}
          label={labelFilter}
          sortChip={sortChip}
          onClear={setFilter}
        />
      </div>
      {open.length === 0 ? (
        <NoOpenIteration />
      ) : (
        <>
          <PlanBand scope={scoped} />
          <div className="board">
            <EpicHighlight.Provider value={epicHighlight.highlight}>
              <RowLabelsContext.Provider value={rowLabels}>
                <RowUpdatedContext.Provider value={sort.key === "updated"}>
                  {BOARD_STATUSES.map((status) => (
                    <Column
                      key={status}
                      status={status}
                      tickets={tickets.filter((t) => t.status === status)}
                      planMarks={planMarks}
                      flashing={flash.flashing}
                      // 完了は既定で畳む（開いた状態は useUiState が保つ）
                      defaultOpen={status !== "done"}
                    />
                  ))}
                  {/* 中止は切り替えではなく、あるときだけ最後の節に畳んで置く */}
                  {abandoned.length > 0 ? (
                    <Column
                      status="abandoned"
                      tickets={abandoned}
                      planMarks={planMarks}
                      flashing={flash.flashing}
                      defaultOpen={false}
                    />
                  ) : null}
                </RowUpdatedContext.Provider>
              </RowLabelsContext.Provider>
            </EpicHighlight.Provider>
          </div>
        </>
      )}
    </section>
  );
}

/** 開いた Iteration がないときの案内（UI-2）。列と帯の代わりに出し、バックログへ導く */
function NoOpenIteration() {
  return (
    <div className="empty board-empty">
      <p>{tr("開いた Iteration（planned・active）はない")}</p>
      <p>
        {trNode(
          "チケットは {0} で見る",
          <a href={hrefOf({ page: "backlog" })}>{tr("バックログ")}</a>,
        )}
      </p>
    </div>
  );
}

/**
 * 入っている Iteration か Epic のどちらかが closed の done・abandoned のチケットを除く。
 * 終わっていないチケットは Epic が閉じていても残す。絞り込みで選んだ Epic（epic）のチケットは除かない
 */
export function hideClosedFinished<T extends Ticket>(
  tickets: T[],
  iterations: Pick<Iteration, "id" | "status">[],
  epics: Pick<Epic, "id" | "status">[],
  epic?: string,
): T[] {
  const closedIterations = new Set(
    iterations.filter((i) => i.status === "closed").map((i) => i.id),
  );
  const closedEpics = new Set(epics.filter((e) => e.status === "closed").map((e) => e.id));
  return tickets.filter(
    (t) =>
      !isFinished(t.status) ||
      (!!epic && t.epic === epic) ||
      !((t.iteration && closedIterations.has(t.iteration)) || (t.epic && closedEpics.has(t.epic))),
  );
}

/**
 * カンバンの見出し（UI-2）。1 段目に Iteration の札の列（IterationChips）、2 段目に Epic の札の列（epics。開いた Epic がなければ渡さない）、
 * 3 段目に選んでいるものの名前・期間と、active なら何日目か（開始の日を 1 日目）、その下に目標（折り返して 3 行まで。超える分は「…」で省き、
 * 全文はツールチップ。目標の中の ID は詳細へのリンク。目標がない・「すべて」なら出さない）、
 * Epic で絞っている間はその下に選んでいる Epic の見出し（epicHead）、
 * 最後の段に状態ごとの色の帯と「n/m done」、その下に 1 件以上の状態の件数（帯と同じ並び・色・数え方。件数はここだけ）。
 * 右端の漏斗は担当とラベルの絞り込みを開く（filter。候補があるときだけ渡す）。絞っている間は漏斗を色付きにする。その右に「表示」ボタン（viewMenu）を置く。
 * 詳細は出さないが、選んでいる Iteration の名前は Iteration 詳細へのリンクにする（「すべて」の名前はリンクにしない）。
 * 左パネルで上の端に貼り付いている間は、目標を 1 行に縮める（styles.css の .board-pin.is-pinned）
 */
function BoardHead({
  open,
  tickets,
  selection,
  progress,
  onSelect,
  epics,
  epicHead,
  filter,
  viewMenu,
}: {
  open: Iteration[];
  /** 札の進みを数えるチケット。閉じた Iteration・Epic の終わったチケットを除き（hideClosedFinished）、Epic・担当の絞り込みとは関係なく一定 */
  tickets: readonly Ticket[];
  selection: Selection;
  progress: Progress;
  onSelect: (iteration: string) => void;
  /** Epic の札の行（EpicChipRow）。開いた Epic がなければ undefined */
  epics: ReactNode;
  /** 選んでいる Epic の見出し（EpicFilterHead）。Epic で絞っていなければ undefined */
  epicHead: ReactNode;
  filter: { open: boolean; active: boolean; onToggle: () => void } | undefined;
  /** 「表示」ボタン（RowViewMenu） */
  viewMenu: ReactNode;
}) {
  const it = selection.kind === "iteration" ? selection.iteration : undefined;
  const name = it
    ? it.name
    : open.length > 0
      ? tr("planned・active のすべて")
      : tr("開いた Iteration はない");
  const period = it ? shortPeriod(it) : undefined;
  // active だけ期間の横に何日目かを出す（planned・「すべて」は出さない）
  const day = it ? activeDay(it) : undefined;
  const goal = it?.goal.trim();
  // 選んでいる Iteration の見出し（名前・期間・何日目の段と目標の行をまとめた .head-title）から、その Iteration を頼む（「すべて」のときは出さない）。
  // 目標の中の ID のリンクは、頼む場所の中でもふつうのクリックで詳細を開く（頼む一覧は吹き出し・右クリック・キーで出す）。
  // 右クリックで Iteration の「詳細を開く」「ID をコピー」を出す
  const spot = useAskSpot(
    it
      ? {
          targets: [it.id],
          label: tr("Iteration の見出し {0}", it.id),
          section: ASK_SECTIONS.boardHeading,
          menu: it.id,
        }
      : null,
  );
  return (
    <header className="board-head sidebar-head">
      <div className="head-line">
        <IterationChips open={open} tickets={tickets} selection={selection} onSelect={onSelect} />
        {filter ? (
          <FilterToggle
            open={filter.open}
            active={filter.active}
            title={tr("担当・ラベルで絞り込む")}
            controls="board-filters"
            onToggle={filter.onToggle}
          />
        ) : null}
        {viewMenu}
      </div>
      {epics}
      <div className="head-title" {...(it ? { ...spot.props, tabIndex: 0 } : {})}>
        <div className="head-line sub muted">
          <span className="name">
            {it ? <DetailLink route={{ page: "iterations", id: it.id }}>{name}</DetailLink> : name}
          </span>
          {period ? <span className="period">{period}</span> : null}
          {day !== undefined ? <span className="period day">{tr("{0} 日目", day)}</span> : null}
        </div>
        {goal ? <IterationGoal goal={goal} className="head-goal muted" /> : null}
        {spot.overlay}
      </div>
      {epicHead}
      {open.length > 0 ? (
        <>
          <div className="head-line">
            <StatusBand progress={progress} />
          </div>
          <StatusCounts progress={progress} />
        </>
      ) : null}
    </header>
  );
}

/**
 * 範囲のチケットのラベルの候補（名前の順）。絞っているラベル（selected）は、範囲のチケットになくても残す（Iteration を移っても選んだ値を選び直せる）。
 * 名前は小文字にそろえて重ねない（絞り込みは小文字の名前で当てるので、大文字のラベルが残るチケットの名前も、絞る名前と同じ 1 つの候補にする）
 */
export function labelOptions(
  tickets: readonly Pick<Ticket, "labels">[],
  selected: string | undefined,
): string[] {
  const names = new Set(tickets.flatMap((t) => t.labels.map((l) => l.toLowerCase())));
  if (selected) names.add(selected);
  return [...names].sort();
}

/** 担当とラベルの絞り込みの欄（漏斗で開く小さな 1 行）。候補のある欄だけ出す。見出しの下に置く */
function BoardFilterFields({
  id,
  claims,
  labels,
  vocabulary,
  query,
  onChange,
}: {
  id: string;
  claims: readonly string[];
  labels: readonly string[];
  vocabulary: LabelVocabulary;
  query: BoardQuery;
  onChange: (patch: Partial<BoardQuery>) => void;
}) {
  return (
    <div className="board-filters compact" id={id}>
      {claims.length > 0 ? (
        <label>
          {trNode(
            "担当{0}",
            <select
              value={query.assignee ?? ""}
              onChange={(e) => onChange({ assignee: e.target.value || undefined })}
            >
              <option value="">{tr("すべて")}</option>
              {claims.map((c) => (
                <option key={c} value={c} title={c}>
                  {c === NO_CLAIM ? tr("なし") : actorLabel(c)}
                </option>
              ))}
            </select>,
          )}
        </label>
      ) : null}
      {labels.length > 0 ? (
        <label>
          {trNode(
            "ラベル{0}",
            <select
              value={query.label ?? ""}
              onChange={(e) => onChange({ label: e.target.value || undefined })}
            >
              <option value="">{tr("すべて")}</option>
              <LabelFilterOptions names={labels} vocabulary={vocabulary} />
            </select>,
          )}
        </label>
      ) : null}
    </div>
  );
}

/**
 * 左パネルの Iteration の札の列（UI-2）。先頭に「すべて」（planned と active の Iteration すべて。開いた Iteration がなくても出す）、
 * planned と active の Iteration を番号順に並べる。札は番号・進みの輪・done/全体で、選んでいる札は塗り、
 * active は実線、planned は破線の枠。名前・期間・目標はツールチップで読む。
 * 幅に入らなければ列だけが横にスクロールし、選んでいる札が見える位置まで寄せる
 */
function IterationChips({
  open,
  tickets,
  selection,
  onSelect,
}: {
  open: Iteration[];
  tickets: readonly Ticket[];
  selection: Selection;
  onSelect: (iteration: string) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const selected = selection.kind === "iteration" ? selection.iteration.id : ALL_ITERATIONS;
  // 選んでいる札が列の見える範囲から外れていたら、列だけを横にスクロールして寄せる（scrollIntoView は画面ごと動かすので使わない）
  useLayoutEffect(() => {
    const el = strip.current;
    const chip = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!el || !chip) return;
    // 札の幅は小数になるので、整数に丸める offsetLeft・offsetWidth ではなく矩形で測る（丸めると札の端が 1px 足らず切れる）。
    // scrollLeft は整数に丸められるので、足りない側へ切り上げて寄せる
    const view = el.getBoundingClientRect();
    const box = chip.getBoundingClientRect();
    const start = view.left + el.clientLeft;
    const end = start + el.clientWidth;
    if (box.left < start) el.scrollLeft -= Math.ceil(start - box.left);
    else if (box.right > end) el.scrollLeft += Math.ceil(box.right - end);
  }, [selected, open.length]);
  const all = ticketProgress(ticketsInSelection(tickets, open, { kind: "all" }));
  return (
    <div className="iteration-chips" role="group" aria-label="Iteration" ref={strip}>
      <button
        type="button"
        className="iteration-chip all"
        aria-pressed={selected === ALL_ITERATIONS}
        title={tr("すべて（planned と active の Iteration）")}
        onClick={() => onSelect(ALL_ITERATIONS)}
      >
        {trNode(
          "すべて{0}{1}",
          <ProgressRing progress={all} />,
          <span className="chip-count">
            {all.done}/{all.total}
          </span>,
        )}
      </button>
      {open.map((i) => {
        // core の iteration.list は進みを返さず、札は画面の都合（閉じた Epic の終わったチケットを除く）で数える対象を決めるので、
        // core の progressOf の写し（ticketProgress）で数える。core が進みを返す Epic の行（履歴）は core の値を読む
        const progress = ticketProgress(tickets.filter((t) => t.iteration === i.id));
        // 札は planned と active だけで、実績の期間は active の開始の日時だけ（planned は期間を出さない）
        const period =
          i.status === "active"
            ? tr("\n開始 {0}", i.started_at ? formatShortTime(i.started_at) : tr("不明"))
            : "";
        const goal = i.goal ? tr("\n目標 {0}", i.goal) : "";
        return (
          <button
            key={i.id}
            type="button"
            className={`iteration-chip ${i.status}`}
            aria-pressed={selected === i.id}
            title={tr(
              "{0} {1}（{2}）{3}{4}",
              i.id,
              i.name,
              tr(ITERATION_LABELS[i.status]),
              period,
              goal,
            )}
            onClick={() => onSelect(i.id)}
          >
            <code>{i.id}</code>
            <ProgressRing progress={progress} />
            <span className="chip-count">
              {progress.done}/{progress.total}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** 札の進みの小さな輪（done/全体の割合だけ線を引く）。全体が 0 なら輪の下地だけ */
function ProgressRing({ progress }: { progress: Progress }) {
  const r = 4.5;
  const length = 2 * Math.PI * r;
  const ratio = progress.total > 0 ? progress.done / progress.total : 0;
  return (
    <svg className="ring" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle
        cx="6"
        cy="6"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.3}
        strokeWidth="2"
      />
      {ratio > 0 ? (
        <circle
          cx="6"
          cy="6"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={`${length * ratio} ${length}`}
          transform="rotate(-90 6 6)"
        />
      ) : null}
    </svg>
  );
}

/**
 * 左パネルのカンバンで絞っている値の札（例「担当 eiki/agent ×」「ラベル web ×」）と、並びが既定と違う間の並びの札（「並び 更新日 ↓ ×」）。
 * × で外す（並びは既定に戻す）。絞っておらず並びも既定なら何も出さない。
 * Epic の絞り込みの札は出さない（選んでいる Epic の見出し EpicFilterHead が × を持つ）
 */
function FilterChips({
  assignee,
  label,
  sortChip,
  onClear,
}: {
  assignee: string | undefined;
  /** 絞っているラベル（resolveLabelFilter で読み替えた値。統合済みの名前で絞ったときは札に読み替えたことを添える） */
  label: LabelFilterValue;
  /** 並びが既定と違う間の並びの札（RowSortChip）。既定なら null */
  sortChip: ReactNode;
  onClear: (patch: Partial<BoardQuery>) => void;
}) {
  if (!assignee && !label.name && !sortChip) return null;
  const who = assignee === NO_CLAIM ? tr("なし") : assignee ? actorLabel(assignee) : "";
  return (
    <div className="filter-chips">
      {assignee ? (
        <span className="filter-chip" title={assignee === NO_CLAIM ? tr("担当なし") : assignee}>
          <span className="filter-chip-text">{trNode("担当 {0}", who)}</span>
          <button
            type="button"
            aria-label={tr("担当 {0} の絞り込みを外す", who)}
            onClick={() => onClear({ assignee: undefined })}
          >
            ×
          </button>
        </span>
      ) : null}
      {label.name ? (
        <span className="filter-chip" title={labelFilterTitle(label)}>
          <span className="filter-chip-text">{labelFilterText(label)}</span>
          <button
            type="button"
            aria-label={tr("ラベル {0} の絞り込みを外す", label.name)}
            onClick={() => onClear({ label: undefined })}
          >
            ×
          </button>
        </span>
      ) : null}
      {sortChip}
    </div>
  );
}

/**
 * カンバンに出ているチケットの進み。数え方は core の progressOf（EP-3）の写しで、同じ結果になることを board.test.ts で確かめる
 * （web は core の実行時のコードを取り込まない）
 */
export function ticketProgress(tickets: readonly Pick<Ticket, "status">[]): Progress {
  const by_status: Record<Status, number> = {
    todo: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    abandoned: 0,
  };
  for (const t of tickets) by_status[t.status] += 1;
  return {
    total: tickets.length - by_status.abandoned,
    done: by_status.done,
    by_status,
  };
}

/**
 * 状態ごとの節。縦に積む（UI-12）。開閉は host.state に覚える。
 * 見出しに状態の丸印と件数。枠と背景のないペイン風の見出しで、空の節は見出しの 1 行だけにする。
 * 件数は、終わった状態（isFinished）の節では塗らずに数字だけにする。
 * 左パネルでは見出しを上の端に貼り付いたカンバンの見出し（.board-pin）の下に貼り付け、次の節の見出しに押し出されて入れ替わる（styles.css。貼り付いても押せば開閉し、頼める）
 */
function Column({
  status,
  tickets,
  planMarks,
  flashing,
  defaultOpen,
}: {
  status: Status;
  tickets: TicketRow[];
  /** 行の右端に出す Plan の番号と待ち（kanbanPlanMarks） */
  planMarks: ReadonlyMap<string, PlanMark>;
  /** 点滅させるチケット */
  flashing: ReadonlySet<string>;
  defaultOpen: boolean;
}) {
  const store = useStore();
  const [open, setOpen] = useUiState(`board.section.${status}`, defaultOpen);
  const empty = tickets.length === 0;
  const steps = store.workflow?.steps;
  const stepLabel = (step: string) => stepLabelOf(steps, step);
  // 節の見出しから、節のチケットをまとめて頼む（空の節は頼む対象がないので出さない）
  const spot = useAskSpot(
    !empty
      ? {
          targets: tickets.map((t) => t.id),
          label: tr("状態の節 {0}", store.labelOf(status)),
          section: ASK_SECTIONS.boardHeading,
        }
      : null,
  );
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className={`column fold status-${status}${empty ? " is-empty" : ""}`}
      data-status={status}
    >
      <summary {...(spot.overlay ? spot.props : {})}>
        <h2>
          <StatusDot status={status} />
          <span>{store.labelOf(status)}</span>
          <span className={`section-count${isFinished(status) ? " is-plain" : ""}`}>
            {tickets.length}
          </span>
        </h2>
        {spot.overlay}
      </summary>
      {empty ? null : (
        <div className="rows">
          {tickets.map((t) => {
            const mark = planMarks.get(t.id);
            const found = store.ticketRuns?.get(t.id);
            const runs = showRunPips(t, found) ? found : undefined;
            // 新しい 3 件の外にある実行中の Run も見る（並行の Run が後から閉じて押し出しても実行中と分かる）
            const running = !!found?.running;
            return (
              <AskRow
                key={t.id}
                ticket={t}
                // Run の要約を読み終えるまで（null）は薄くしない（読み終えて実行中とわかった行が一瞬薄く出ないように）
                dimmed={
                  store.ticketRuns !== null &&
                  !running &&
                  isWaitingReadiness(kanbanReadiness(t, mark))
                }
                // Done の行（回数で締めくくる並び）は、終わったあとに最後の Run の結果で目を引かないよう地の色を付けない
                tone={runs && !showsRunCount(t, runs) ? runTone(runs) : null}
                flash={flashing.has(t.id)}
                variant="kanban"
                ask={ASK_SECTIONS.boardTicket}
                end={
                  mark || runs || t.assignee || needsPlanSlot(t, mark) ? (
                    <KanbanRowEnd ticket={t} mark={mark} runs={runs} stepLabel={stepLabel} />
                  ) : undefined
                }
              />
            );
          })}
        </div>
      )}
    </details>
  );
}
