// dg next の、backport チケット（TK-17）の起票の勧めを決める（EX-13）。git もファイルも読まない：カンバンの事実
// （元のチケットの backport 先の宣言 backport_to と base、元のチケットを backport_of に持つチケット）だけを受けて決める。
// 組み合わせは backport-next.test.ts が網羅する。勧めるだけで起票しない：起票は人の承認で行う（統合チケットの勧めと同じ。promote-next.ts）

import type { Status } from "../model/common.js";
import { shellQuote } from "../shell-quote.js";
import { suggestedCreate } from "./helpers.js";

/** 勧めを決めるカンバンの事実。どれも呼び手が索引から読んで渡す */
export interface BackportFacts {
  /** dg next を呼んだチケット（元のチケット） */
  ticket: {
    id: string;
    status: Status;
    /** チケットの base。記録がなければ既定の base（呼び手が解いて渡す） */
    base: string;
    /** backport 先の宣言（チケットの backport_to。なければ undefined） */
    backportTo?: readonly string[] | undefined;
  };
  /** backport_of がこのチケットのチケット。base はチケットに記録した値（なければ undefined） */
  backports: readonly { status: Status; base?: string | undefined }[];
}

/** 勧める backport。of は元のチケットの ID、to は入れ先のブランチ */
export interface BackportSuggestion {
  of: string;
  to: string;
}

/**
 * 起票を勧める backport を決める：done のチケットの backport 先の宣言のうち、まだ backport チケットのない入れ先。
 * - done だけ：元の変更がマージされる前は、入れ先へ写す中身が決まっていない。abandoned は入らなかった変更
 * - 元のチケットの base と同じ入れ先は外す（もう入っている）。同じ入れ先は 1 つにまとめ、宣言の順で返す
 * - abandoned でない backport チケット（base がその入れ先）がある入れ先は外す。done も数えるのは、backport が統合と違って
 *   入れ先ごとに 1 回の作業のため。abandoned を数えないのは、やめた作業は入れ先に入っておらず、宣言が残っているため
 *   （入れないと決めた入れ先は、宣言から外す）
 */
export function suggestBackports(f: BackportFacts): BackportSuggestion[] {
  const { ticket } = f;
  if (ticket.status !== "done") return [];
  const filed = new Set(
    f.backports.flatMap((t) => (t.status !== "abandoned" && t.base !== undefined ? [t.base] : [])),
  );
  const destinations = [...new Set(ticket.backportTo ?? [])];
  return destinations
    .filter((to) => to !== ticket.base && !filed.has(to))
    .map((to) => ({ of: ticket.id, to }));
}

/**
 * 勧める backport を、done の手に載せる文にする：人に聞く文（ask_human）と、承認の後にだけ呼ぶ起票のコマンド（commands）。
 * 勧めるものがなければ null。起票のコマンドは base に入れ先を付ける：claim が作業ブランチを入れ先から切り、PR を入れ先へ向ける
 */
export function backportSuggestionStep(
  suggestions: readonly BackportSuggestion[],
): { commands: string[]; ask: string } | null {
  const [first] = suggestions;
  if (first === undefined) return null;
  const branches = suggestions.map((s) => s.to).join(", ");
  return {
    ask: `${first.of} is done and declares backports (backport_to) to ${branches}, which ${suggestions.length === 1 ? "has" : "have"} no backport ticket yet. Ask a person whether to file a backport ticket for each branch (choices: file it, or not now). Only when the person approves, run the dg ticket create in commands; when declined or not answered, file nothing. Ask even in a flow that a person started with --auto: a ticket is filed on a person's decision`,
    commands: suggestions.map(
      (s) =>
        `Only after a person approves filing it: ${suggestedCreate(`Backport ${s.of} to ${s.to}`, [
          `--backport-of ${shellQuote(s.of)}`,
          `--base ${shellQuote(s.to)}`,
        ])} (a backport ticket: its work branch is cut from ${s.to} and its pull request goes into ${s.to}; bring the change of ${s.of} in there, for example with git cherry-pick)`,
    ),
  };
}

/** done の手に載せる勧め（統合チケットと backport チケット）を 1 つにまとめる。どちらもなければ null */
export function joinSuggestionSteps(
  steps: readonly ({ commands: string[]; ask: string } | null | undefined)[],
): { commands: string[]; ask: string } | null {
  const present = steps.flatMap((s) => (s ? [s] : []));
  if (present.length === 0) return null;
  return {
    commands: present.flatMap((s) => s.commands),
    ask: present.map((s) => s.ask).join(". Also: "),
  };
}
