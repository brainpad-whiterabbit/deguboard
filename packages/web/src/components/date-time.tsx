// 日時の表示。経過の短い書き方（3時間）は shortSpan、月日（11/03・2025/11/03）は formatMonthDay、暦の日数の差は calendarDayDiff の 1 か所で出し、履歴とカンバン・バックログの見出しで共用する。
// 履歴の日付は今日・昨日を言葉にし、ほかは月日にする（formatShortDay）。履歴の閉じた Iteration の期間は時刻と所要時間で出す（formatPeriod）。チケット詳細の作成・更新と Plan 詳細の日時は経過と同じ手元時刻で、今年なら年を省く

import { useEffect, useState } from "react";
import { tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";

/** ISO の時刻を手元の時刻で `2026-11-01 13:48` の形に。読めなければそのまま */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 手元時刻の日時（2026-11-01 13:48）。now と同じ年なら年を省く（11-01 13:48） */
export function formatShortTime(iso: string, now: Date = new Date()): string {
  const text = formatTime(iso);
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && d.getFullYear() === now.getFullYear()
    ? text.slice(text.indexOf("-") + 1)
    : text;
}

/**
 * 経過の短い書き方：1 時間未満は分、1 日未満は時間、それより長ければ日（切り捨て）。
 * カンバンの Run の丸の横の文字（row-end.tsx）と、更新日で並べた行の相対の更新時刻（parts.tsx）で使う
 */
export function shortSpan(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return tr("{0}分", minutes);
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? tr("{0}時間", hours) : tr("{0}日", Math.floor(hours / 24));
}

/**
 * 経過の文字を 1 分ごとに描き直すための今の時刻（dg は呼ばず、描き直すだけ）。
 * カンバンの Run の丸の横の文字（row-end.tsx）と、更新日で並べた行の相対の更新時刻（parts.tsx）で使う
 */
export function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * 手元の暦の日付で、from の日から to の日まで何日あとか（同じ日は 0、時刻は見ない）。
 * 履歴の今日・昨日（formatShortDay）、閉じた Iteration の日数（formatPeriod）、カンバンの何日目（activeDay）はこれで数える
 */
export function calendarDayDiff(from: Date, to: Date): number {
  // 夏時間で 1 日が 24 時間でない日があるので、暦の日付を UTC の 0 時に置き直してから差を取る
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/**
 * 手元の暦の月日をゼロ埋めで出す（11/03）。now と違う年なら年を付ける（2025/11/03）。
 * 履歴の日付・期間と、カンバン・バックログの見出しの期間（shortPeriod）の月日はこれで出す
 */
export function formatMonthDay(d: Date, now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const md = `${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

/**
 * 履歴用の短い日付。手元の日付で now と同じ日は「今日」、前の日は「昨日」、ほかは月日（formatMonthDay。11/03・2025/11/03）。
 * 読めなければそのまま出す。now は試験で固定できるよう引数にしている
 */
export function formatShortDay(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diff = calendarDayDiff(d, now);
  if (diff === 0) return tr("今日");
  if (diff === 1) return tr("昨日");
  return formatMonthDay(d, now);
}

/**
 * 閉じた Iteration の実績の期間を、手元時刻の時刻と所要時間で出す（このリポジトリの Iteration は数時間で閉じることが多く、
 * 日付だけでは「今日 〜 今日」になって長さが読めないので）。
 * - 同じ日：`11/13 09:28–13:24 · 4 時間`（1 時間に満たなければ分で出す）
 * - 次の日に閉じた：`11/12 22:10–11/13 08:00 · 10 時間`
 * - 2 日以上あと：`11/10–11/13 · 4 日`（日数は開始の日を 1 日目に数える暦の日数。activeDay と同じ数え方）
 * - 開始の記録がない：`開始は不明 ・ 11/13 13:24 に閉じた`。閉じた日時がない端は「閉じた日は不明」
 * 日付は formatMonthDay で出す（now と違う年なら年を付ける。2025/11/13）。読めない値はそのまま出す。now は試験で固定できるよう引数にしている
 */
export function formatPeriod(
  startIso: string | null | undefined,
  endIso: string | null | undefined,
  now: Date = new Date(),
): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const parse = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const day = (d: Date) => formatMonthDay(d, now);
  const time = (d: Date) => `${p(d.getHours())}:${p(d.getMinutes())}`;
  const at = (iso: string) => {
    const d = parse(iso);
    return d ? `${day(d)} ${time(d)}` : iso;
  };
  if (!startIso) {
    return tr("開始は不明 ・ ") + (endIso ? tr("{0} に閉じた", at(endIso)) : tr("閉じた日は不明"));
  }
  if (!endIso) return tr("{0} 〜 ", at(startIso)) + tr("閉じた日は不明");
  const start = parse(startIso);
  const end = parse(endIso);
  if (!start || !end) return `${at(startIso)}–${at(endIso)}`;
  const days = calendarDayDiff(start, end);
  if (days >= 2) return `${day(start)}–${day(end)} · ${tr("{0} 日", days + 1)}`;
  const minutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  const length = minutes < 60 ? tr("{0} 分", minutes) : tr("{0} 時間", Math.round(minutes / 60));
  const ends = days === 0 ? time(end) : `${day(end)} ${time(end)}`;
  return `${day(start)} ${time(start)}–${ends} · ${length}`;
}

/** 履歴の日付。短い書き方で出し、正確な日時（2026-11-01 13:48）をツールチップに。note はツールチップの頭に足す説明 */
export function ShortDay({
  iso,
  approximate = false,
  note,
}: {
  iso: string;
  approximate?: boolean;
  note?: string;
}) {
  const exact = formatTime(iso);
  return (
    <time dateTime={iso} title={note ? tr("{0}（{1}）", note, exact) : exact}>
      {approximate ? "~" : ""}
      {formatShortDay(iso)}
    </time>
  );
}

/**
 * 閉じた Iteration の期間（formatPeriod）。ShortDay と同じく <time> で包み、閉じた日時を dateTime に、
 * 正確な開始と閉じた日時（2026-11-13 09:28 – 2026-11-13 13:24）をツールチップに置く。
 * 開始の記録がなければツールチップは閉じた日時だけ（文字が「… に閉じた」と言う）。閉じた日時がなければ、時刻 1 つだけでは
 * どちらの時刻か分からないので「2026-11-13 09:28 に開始（閉じた日は不明）」と言う。どちらもなければ文字だけで出す
 */
export function Period({
  start,
  end,
}: {
  start: string | null | undefined;
  end: string | null | undefined;
}) {
  const text = formatPeriod(start, end);
  const iso = end ?? start;
  if (!iso) return <>{text}</>;
  const title =
    start && !end
      ? tr("{0} に開始（閉じた日は不明）", formatTime(start))
      : [start, end]
          .filter((x): x is string => !!x)
          .map((x) => formatTime(x))
          .join(" – ");
  return (
    <time dateTime={iso} title={title}>
      {text}
    </time>
  );
}

/** 履歴の「<日付> に閉じた」。closed_at がなければ「閉じた日は不明」 */
export function ClosedOn({ iso }: { iso: string | null | undefined }) {
  return iso ? <>{trNode("{0} に閉じた", <ShortDay iso={iso} />)}</> : <>{tr("閉じた日は不明")}</>;
}

/** 日時。手元時刻で今年なら年を省いて出し、ISO の値はツールチップに */
export function DateTime({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={iso}>
      {formatShortTime(iso)}
    </time>
  );
}
