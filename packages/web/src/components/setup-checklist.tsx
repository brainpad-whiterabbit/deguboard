// 導入のチェックリスト（UI-12）。一覧を読めない間（dg init 前・Git リポジトリの外・git がない）は一覧の代わりに出し、
// 必須（フォルダ・OS・git・Git リポジトリ・ボード）を満たすといつもの画面に変わる。推奨（Skill と hooks・dg コマンド・.claude/.gitignore）が
// 欠けている間は、いつもの画面の上に帯（SetupBand）を出し、開くと項目をその場で直せる。
// 左パネルでは、タイトル行のセットアップのアイコンからもいつでも開け（app.tsx）、帯を出さないと決めていれば、そこから帯をまた出せる（BandRestore）。
// 項目は入口が確かめた結果（store.setup。core の dg setup check に、VS Code 拡張がフォルダ・OS・dg コマンドを足す）で、文言はここで id と state から組む
// （core の message は dg の出力で英語なので出さない）。満たさない項目の中身は、どの項目も次の順に並べる（guideOf と ItemGuide）：
//   1. 状態（事実の 1 文） 2. すること（文・場所・ボタン 1 つ） 3. ターミナルで行うなら（同じことをするコマンド） 4. 条件を書いた別の道
// ボタンは VS Code の中でだけ出る（拡張ホストに頼み、deguboard のターミナルで実行する）。dg serve のブラウザにはなく、コマンドをコピーするだけ（ADR-027）。
// 確かめ直しは、拡張ホストの見張りと手のボタン（store.recheckSetup）が行う。
// Skill と hooks を満たした行には、エージェントの指示を書く案内を 1 行添える（InstructionsHint。状態には数えない）。
// 必須を満たした後の末尾には「アンインストール」の節を置く（setup-uninstall.tsx。VS Code の中でだけ出る）。
// ボードの項目だけは、チームのボードが別のリポジトリにあるときのために、データのリポジトリとブランチを入れて確かめ直す道を持つ（BoardItemGuide。
// 入れた値は store.setupBoard に持ち、確かめ直しとボタンの dg init の --data-remote・--data-branch に渡す）。
// 新しくボードを作る状態では、チームで共有するか、このマシンだけに置くか（dg init --no-data-remote）も選ばせる（BoardPlace）。
// web は core から型だけを取り込む（.oxlintrc.json の no-restricted-imports）ので、DEFAULT_DATA_BRANCH と initCommandLine は core の写しを置く

import type { SetupAction, SetupBoardSource, SetupView, SetupViewItem } from "@deguboard/core";
import { useId, useState, type ReactNode } from "react";
import { failureOf } from "../client/http.js";
import { showsSetupBand, useHost, useUiState } from "../host.js";
import { msg, tr } from "../l10n.js";
import { useStore } from "../store.js";
import { SETUP_BAND_DISMISSED_KEY } from "../ui-state.js";
import { CopyableCode } from "./copyable-code.js";
import { UninstalledNotice, UninstallSection } from "./setup-uninstall.js";

/** ボタン 1 つ。recheck は確かめ直す（どの入口でも動く）。ほかは拡張ホストに頼む操作で、頼めない入口（dg serve）では出さない */
interface GuideAction {
  label: string;
  act: SetupAction | "recheck";
}

/** 満たさない項目の中身。描く順は ItemGuide が決める */
export interface Guide {
  /** 項目の行に添える短い状態（「なし」「届かない」） */
  short: string;
  /** 1. 状態：何が足りないかを事実で 1 文 */
  status: string;
  /** 状態の根拠になった出力（git のエラーなど）。そのまま出す */
  detail?: string | undefined;
  /** 2. すること：ボタンで足りないときの文 */
  todo?: string | undefined;
  /** 2. すること：操作が働く場所（git init するフォルダ） */
  place?: { label: string; path: string } | undefined;
  /** 2. すること：ボタン 1 つ */
  action?: GuideAction | undefined;
  /** 3. ターミナルで行うなら：ボタンと同じことをするコマンド（上から順に打つ） */
  commands?: readonly string[] | undefined;
  /** 4. 別の道：when の条件（「〜なら」）に当たるときだけ選ぶ。条件ごとに 1 つ */
  alts?: readonly GuideAlt[] | undefined;
  /** 判定の断り書き */
  note?: string | undefined;
}

/** 条件を書いた別の道 1 つ */
export interface GuideAlt {
  when: string;
  action?: GuideAction | undefined;
  commands?: readonly string[] | undefined;
}

/**
 * 新しく作るボードの置き場所。shared はチームで共有する（データのリモートへ push する。dg init の既定）、
 * local はこのマシンだけに置く（dg init --no-data-remote。config の git.data_remote が none になり、push しない）
 */
export type BoardPlace = "shared" | "local";

const RECHECK = msg("もう一度確かめる");

// 次の 2 つは core の写し（先頭のコメント）。core の DEFAULT_DATA_BRANCH・initCommandLine と同じ値になることは setup-checklist.test.tsx が確かめる

/** データのブランチの既定（dg init の --data-branch を省いたとき） */
export const DEFAULT_DATA_BRANCH = "deguboard";

/** 拡張のボタンが流す dg init の 1 行（core の initCommandLine の写し。値はシェルにそのまま渡せる形に囲む） */
export function initCommandLine(options: {
  remote?: string | undefined;
  dataRemote?: string | undefined;
  dataBranch?: string | undefined;
  newBoard?: boolean | undefined;
  noDataRemote?: boolean | undefined;
}): string {
  const arg = (value: string) =>
    /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
  const remote = options.remote ? ["--remote", arg(options.remote)] : [];
  // このマシンだけに置く 1 行には、データの置き場所と --new-board を付けない（dg init は --data-remote と一緒に受け付けない）。コードのリモートは付ける
  if (options.noDataRemote) return ["dg init", "--no-data-remote", ...remote].join(" ");
  return [
    "dg init",
    ...(options.newBoard ? ["--new-board"] : []),
    ...remote,
    ...(options.dataRemote ? ["--data-remote", arg(options.dataRemote)] : []),
    ...(options.dataBranch ? ["--data-branch", arg(options.dataBranch)] : []),
  ].join(" ");
}

/**
 * ボードの項目の中身。state は core の BoardState（dg init がすることを先に確かめた結果）。
 * board は人が指定したデータの置き場所で、指定していれば確かめた先はそのリポジトリ（文はデータのリポジトリと言う）。
 * place は、新しく作る状態（remote_no_board・no_remote）で人が選んだ置き場所。local なら、ボタンとコマンドは dg init --no-data-remote
 */
export function boardGuide(
  item: SetupViewItem,
  board: SetupBoardSource | null = null,
  place: BoardPlace = "shared",
): Guide {
  const init: Pick<Guide, "commands"> = { commands: item.fix };
  // 拡張のボタン localBoard と同じ 1 行（packages/vscode/src/setup.ts の setupCommands）
  const local: Pick<Guide, "action" | "commands"> = {
    action: { label: tr("このマシンだけのボードを作る"), act: "localBoard" },
    commands: [initCommandLine({ noDataRemote: true })],
  };
  switch (item.state) {
    case "remote_board":
      return {
        short: tr("未取り込み"),
        status: board
          ? tr("データのリポジトリにチームのボードがあり、このクローンにはまだ取り込んでいません。")
          : tr("リモートにチームのボードがあり、このクローンにはまだ取り込んでいません。"),
        action: { label: tr("チームのボードを取り込む"), act: "init" },
        ...init,
      };
    case "remote_no_board": {
      const status = board
        ? tr("データのリポジトリにボードはありません。")
        : tr("リモートにボードはありません。");
      if (place === "local")
        return {
          short: tr("まだない"),
          status,
          todo: tr("このマシンだけのボードを作ります。リモートには push しません。"),
          ...local,
        };
      return {
        short: tr("まだない"),
        status,
        todo: board
          ? tr("新しいボードを作り、データのリポジトリへ push します。")
          : tr("新しいボードを作り、リモートへ push します。"),
        action: { label: tr("新しいボードを作る"), act: "init" },
        ...init,
      };
    }
    case "remote_unreachable":
      return {
        short: tr("リモートに届かない"),
        status: tr(
          "リモートに届かないため、チームのボードがあるか分からず、ボードはまだ作っていません。",
        ),
        detail: item.detail,
        todo: tr(
          "ネットワーク・認証（ssh 鍵や gh auth）・リモートの URL を直してから、確かめ直します。",
        ),
        action: { label: tr(RECHECK), act: "recheck" },
        alts: [
          {
            when: tr("チームのボードがないと分かっているなら"),
            // --new-board のボードは、リモートに届くようになれば push する。push しない「このマシンだけ」と取り違えない文にする
            action: { label: tr("新しいボードを先に作る（届いたら push）"), act: "newBoard" },
            // 拡張のボタン newBoard と同じ 1 行（packages/vscode/src/setup.ts の setupCommands）
            commands: [
              initCommandLine({
                dataRemote: board?.dataRemote,
                dataBranch: board?.dataBranch,
                newBoard: true,
              }),
            ],
          },
          { when: tr("ボードを push するつもりがないなら"), ...local },
        ],
      };
    case "no_remote": {
      const status = tr(
        "このリポジトリにはコードのリモートがなく、取り込むチームのボードがありません。",
      );
      if (place === "local")
        return {
          short: tr("まだない"),
          status,
          todo: tr("このマシンだけのボードを作ります。あとでリモートを足しても push しません。"),
          ...local,
        };
      return {
        short: tr("まだない"),
        status,
        todo: tr(
          "新しいボードを作ります。あとでコードのリモートを足すと、ボードもそのリモートへ push します。",
        ),
        action: { label: tr("新しいボードを作る"), act: "init" },
        ...init,
      };
    }
    case "local_branch":
      return {
        short: tr("worktree がない"),
        status: tr("このクローンにはボードのブランチがあり、その worktree がありません。"),
        action: { label: tr("ボードの worktree を作り直す"), act: "init" },
        ...init,
      };
    case "data_remote_missing":
      return {
        short: tr("リモートがない"),
        status: tr("データのリモートに渡した名前のリモートが、このクローンにありません。"),
        todo: tr("git remote add で足すか、URL を渡してから、確かめ直します。"),
        action: { label: tr(RECHECK), act: "recheck" },
      };
    case "data_branch_invalid":
      return {
        short: tr("名前が正しくない"),
        status: tr("データのブランチに渡した名前を、dg init が受け付けません。"),
        todo: tr("名前を直してから、確かめ直します。"),
        action: { label: tr(RECHECK), act: "recheck" },
      };
    default:
      return {
        short: tr("まだない"),
        status: tr("このクローンにはまだボードがありません。"),
        action: { label: tr("ボードを用意する"), act: "init" },
        ...init,
      };
  }
}

/** dg コマンドの項目の中身。state は拡張が決める（packages/vscode/src/setup.ts の DgCommandState）。判定は拡張から見た PATH による */
function dgCommandGuide(item: SetupViewItem): Guide {
  const p = item.params ?? {};
  const note = tr(
    "この判定は拡張から見た PATH によります。シェルの設定を変えた後は、VS Code を開き直すと反映されます。",
  );
  switch (item.state) {
    case "not_on_path":
      return {
        short: tr("PATH にない"),
        status: tr(
          "{0} は張ってありますが、{1} が PATH にないため、ターミナルとエージェントから dg を呼べません。",
          p["link"] ?? "",
          p["dir"] ?? "",
        ),
        todo: tr(
          "次の 1 行をシェルの設定に足し、VS Code と、開いているターミナルとエージェントを開き直します。",
        ),
        commands: item.fix,
        note,
      };
    case "occupied":
      return {
        short: tr("PATH にない"),
        status: p["target"]
          ? tr(
              "{0} はすでにあり、deguboard の起動ファイルではなく {1} を指しているため、dg コマンドを入れられません。",
              p["link"] ?? "",
              p["target"],
            )
          : tr(
              "{0} はすでにあり、シンボリックリンクではないため、dg コマンドを入れられません。",
              p["link"] ?? "",
            ),
        todo: tr("中身を確かめ、要らなければ自分で消してから、dg コマンドを入れます。"),
        action: { label: tr("dg コマンドを入れる"), act: "installDg" },
        note,
      };
    case "major_mismatch":
      return {
        short: tr("版が違う"),
        status: tr(
          "PATH の dg（{0}）のメジャー版が、拡張の dg（{1}）と違います。",
          p["version"] ?? "",
          p["core"] ?? "",
        ),
        todo: tr("どちらかを更新してメジャー版をそろえてから、確かめ直します。"),
        action: { label: tr(RECHECK), act: "recheck" },
        note,
      };
    case "error":
      return {
        short: tr("動かない"),
        status: tr("PATH の dg が動きません（dg --version が失敗しました）。"),
        detail: item.detail,
        todo: tr("PATH の dg を直してから、確かめ直します。"),
        action: { label: tr(RECHECK), act: "recheck" },
        note,
      };
    default:
      return {
        short: tr("PATH にない"),
        status: tr("PATH に dg がなく、ターミナルとエージェントから dg を呼べません。"),
        todo: tr("拡張に同梱した dg を {0} に張ります。", p["link"] ?? "~/.local/bin/dg"),
        action: { label: tr("dg コマンドを入れる"), act: "installDg" },
        note,
      };
  }
}

/** 満たさない項目の中身を、項目の id と state から組む */
export function guideOf(
  item: SetupViewItem,
  view: SetupView,
  board: SetupBoardSource | null = null,
): Guide {
  switch (item.id) {
    case "folder":
      return {
        short: tr("開いていない"),
        status: tr("フォルダを開いていません。"),
        todo: tr("deguboard を使うリポジトリのフォルダを開きます。"),
        action: { label: tr("フォルダを開く"), act: "openFolder" },
      };
    case "os":
      return {
        short: tr("非対応"),
        status: tr("この OS（{0}）では deguboard は動きません。", item.params?.["platform"] ?? ""),
        todo:
          item.params?.["platform"] === "win32"
            ? tr("WSL 拡張で、WSL 側のフォルダ（例: ~ の下）を開き直します。")
            : tr(
                "WSL か Remote（SSH・Dev Containers）で、Linux か macOS のフォルダを開き直します。",
              ),
      };
    case "git":
      return {
        short: tr("見つからない"),
        status: tr("使える git（2.30 以上）が PATH にありません。"),
        detail: item.detail,
        todo: tr("git 2.30 以上を入れてから、確かめ直します。"),
        action: { label: tr(RECHECK), act: "recheck" },
      };
    case "repository":
      if (item.state === "no_directory")
        return {
          short: tr("フォルダがない"),
          status: tr("このフォルダがないか、フォルダではありません。"),
          place: view.cwd ? { label: tr("確かめたフォルダ"), path: view.cwd } : undefined,
          todo: tr("フォルダのパスを確かめて直してから、確かめ直します。"),
          action: { label: tr(RECHECK), act: "recheck" },
          alts: [
            {
              when: tr("別のフォルダで使うつもりなら"),
              action: { label: tr("フォルダを開き直す"), act: "openFolder" },
            },
          ],
        };
      return {
        short: tr("リポジトリではない"),
        status: tr("このフォルダは Git リポジトリではありません。"),
        place: view.cwd ? { label: tr("次のフォルダに作る"), path: view.cwd } : undefined,
        action: { label: tr("このフォルダに git init する"), act: "gitInit" },
        commands: item.fix,
        alts: [
          {
            when: tr("別のフォルダで使うつもりなら"),
            action: { label: tr("フォルダを開き直す"), act: "openFolder" },
          },
        ],
      };
    case "board":
      return boardGuide(item, board);
    case "skills_hooks": {
      // core は直すコマンドだけを返す。どちらも入っていないとき（入れるコマンドが 2 つとも並ぶ）だけ言い切り、ほかは古いものを含めて言う
      const none =
        item.fix.length === 2 &&
        item.fix.includes("dg hooks install") &&
        item.fix.includes("dg skill install");
      // 手を加えた Skill を上書きする --force は、ボタンでは実行しない（コマンドを見せ、人が選んで打つ）
      const byButton = item.fix.some((c) => !c.includes("--force"));
      return {
        short: tr("そろっていない"),
        status: none
          ? tr("このマシンに dg の Skill と hooks が入っていません。")
          : tr("このマシンの dg の Skill と hooks に、入っていないものか古いものがあります。"),
        todo: tr("入れると、Claude Code が手順を読んでチケットを進め、Run が記録されます。"),
        action: byButton
          ? { label: tr("Skill と hooks を入れる"), act: "installSkillsHooks" }
          : undefined,
        commands: item.fix,
      };
    }
    case "dg_command":
      return dgCommandGuide(item);
    case "gitignore":
      return {
        short: tr("未コミット"),
        status: tr("{0} にコミットしていない変更があります。", item.label),
        todo: tr(
          "コミットすると、各自の設定と dg の Skill が、ほかの人のクローンで追跡の候補に出なくなります。リポジトリの最上位で、次のコマンドを実行します。",
        ),
        commands: item.fix,
      };
  }
}

const LABELS: Record<SetupViewItem["id"], string | undefined> = {
  folder: msg("フォルダ"),
  os: "OS",
  git: "git",
  repository: msg("Git リポジトリ"),
  board: msg("ボード"),
  skills_hooks: msg("Skill と hooks"),
  dg_command: msg("dg コマンド"),
  // ファイルの名前（.claude/.gitignore）は core が Adapter から引くので、core の label を出す
  gitignore: undefined,
};

function labelOf(item: SetupViewItem): string {
  const label = LABELS[item.id];
  return label === undefined ? item.label : tr(label);
}

const MARKS = {
  ok: { mark: "✓", label: msg("満たしている") },
  unmet: { mark: "✗", label: msg("満たしていない") },
  recommended: { mark: "!", label: msg("推奨の項目が未完了") },
  pending: { mark: "·", label: msg("まだ確かめていない") },
} as const;

function Commands({ commands }: { commands: readonly string[] }) {
  return (
    <>
      {commands.map((command) => (
        <CopyableCode key={command} text={command} label={tr("{0} をコピー", command)} />
      ))}
    </>
  );
}

/**
 * 満たさない項目の中身を、状態 → すること → ターミナルで行うなら → 別の道 の順に描く。
 * choose は状態のすぐ後に置く選ぶもの（ボードの選択肢とデータのリポジトリの入力）、after は別の道の代わりに最後に置くもの。
 * board は人が指定したデータの置き場所で、ボタンの dg init（init・newBoard）に渡す（このマシンだけに置く localBoard には渡さない）
 */
function ItemGuide({
  guide,
  board = null,
  choose,
  after,
}: {
  guide: Guide;
  board?: SetupBoardSource | null;
  choose?: ReactNode;
  after?: ReactNode;
}) {
  const host = useHost();
  const store = useStore();
  const button = (action: GuideAction, primary: boolean) => {
    const className = primary ? "primary" : "";
    if (action.act === "recheck")
      return (
        <button
          type="button"
          className={className}
          disabled={store.checkingSetup}
          onClick={() => void store.recheckSetup()}
        >
          {action.label}
        </button>
      );
    const { setupAct } = host;
    if (!setupAct) return null;
    const act = action.act;
    const source = board && (act === "init" || act === "newBoard") ? board : undefined;
    return (
      <button
        type="button"
        className={className}
        onClick={() =>
          void setupAct(act, source).catch((error: unknown) => {
            const f = failureOf(error);
            store.notify({ kind: "error", text: f.message, detail: f.detail });
          })
        }
      >
        {action.label}
      </button>
    );
  };
  const main = guide.action ? button(guide.action, true) : null;
  // ボタンしかない別の道は、ボタンを出せない入口（dg serve）では出さない
  const alts = (guide.alts ?? [])
    .map((alt) => ({
      when: alt.when,
      other: alt.action ? button(alt.action, false) : null,
      commands: alt.commands ?? [],
    }))
    .filter((alt) => alt.other || alt.commands.length > 0);
  return (
    <div className="setup-guide">
      <p className="setup-status">{guide.status}</p>
      {guide.detail ? <pre className="setup-output">{guide.detail}</pre> : null}
      {choose}
      {guide.todo ? <p>{guide.todo}</p> : null}
      {guide.place ? (
        <>
          <p className="setup-slot">{guide.place.label}</p>
          <code className="setup-path">{guide.place.path}</code>
        </>
      ) : null}
      {main}
      {guide.commands && guide.commands.length > 0 ? (
        <>
          {/* ボタンのない入口（dg serve）とボタンのない項目では、コマンドが唯一の道なので「なら」を付けない */}
          <p className="setup-slot">
            {main ? tr("ターミナルで行うなら") : tr("ターミナルで実行する")}
          </p>
          <Commands commands={guide.commands} />
        </>
      ) : null}
      {alts.map((alt) => (
        <div className="setup-alt" key={alt.when}>
          <p className="setup-slot">{alt.when}</p>
          {alt.other}
          {alt.other && alt.commands.length > 0 ? (
            <p className="setup-slot">{tr("ターミナルで行うなら")}</p>
          ) : null}
          <Commands commands={alt.commands} />
        </div>
      ))}
      {after}
      {guide.note ? <p className="muted setup-note">{guide.note}</p> : null}
    </div>
  );
}

/** 選ばせる道 1 つ。hint は選んだときの影響の 1 行 */
interface BoardChoice {
  label: string;
  hint: string;
}

const OTHER_REPOSITORY: BoardChoice = {
  label: msg("チームのボードは別のリポジトリにある"),
  hint: msg("そのリポジトリとブランチを入れて、ボードがあるかを確かめます。"),
};

/**
 * 選ばせるボードの状態と、その道（共有する・このマシンだけに置く・別のリポジトリにある）の文。既定は共有（dg init の既定と同じ）。
 * 共有の道には、リポジトリを読める人は誰でも読めることを書く（公開のリポジトリで、気づかずにチケットと Run の記録を出さないように）。
 * コードのリモートがないときは、今はどちらもこのマシンだけに作るので、あとでリモートを足したときにどうなるかで分ける
 */
const CHOICES: Record<string, Record<BoardPlace | "other", BoardChoice>> = {
  remote_no_board: {
    shared: {
      label: msg("チームで共有する（リモートへ push）"),
      hint: msg("チケットと Run の記録がリモートに載り、リポジトリを読める人は誰でも読めます。"),
    },
    local: {
      label: msg("このマシンだけに置く（push しない）"),
      hint: msg(
        "公開のリポジトリに記録を出したくないときや、チームで使う前に試すときに選びます。あとで共有に切り替えられます。",
      ),
    },
    other: OTHER_REPOSITORY,
  },
  no_remote: {
    shared: {
      label: msg("あとでリモートを足したら、ボードも push する"),
      hint: msg(
        "コードのリモートを足すと、次の操作からボードもそのリモートに載り、リポジトリを読める人は誰でも読めます。",
      ),
    },
    local: {
      label: msg("ボードはこのマシンだけに置く"),
      hint: msg("あとでリモートを足しても push しません。あとで共有に切り替えられます。"),
    },
    other: OTHER_REPOSITORY,
  },
};

const CHOICE_ORDER = ["shared", "local", "other"] as const;

/**
 * データのリポジトリ（URL か remote 名）とブランチを入れる欄。確かめると、チェックリストがそこを確かめ直す
 * （ボードがあるか・届くか・名前が正しいかが、dg init を流す前に分かる）。applied は指定を確かめた後で、やめる道も出す
 */
function BoardSourceForm({ applied }: { applied: SetupBoardSource | null }) {
  const store = useStore();
  const [remote, setRemote] = useState(applied?.dataRemote ?? "");
  const [branch, setBranch] = useState(applied?.dataBranch ?? DEFAULT_DATA_BRANCH);
  const source: SetupBoardSource = {
    dataRemote: remote.trim(),
    ...(branch.trim() ? { dataBranch: branch.trim() } : {}),
  };
  const changed =
    applied === null ||
    source.dataRemote !== applied.dataRemote ||
    source.dataBranch !== applied.dataBranch;
  return (
    <div className="setup-source">
      <label className="setup-field">
        <span>{tr("データのリポジトリ（URL か remote 名）")}</span>
        <input
          type="text"
          value={remote}
          placeholder="git@github.com:team/kanban.git"
          spellCheck={false}
          onChange={(e) => setRemote(e.target.value)}
        />
      </label>
      <label className="setup-field">
        <span>{tr("ブランチ")}</span>
        <input
          type="text"
          value={branch}
          spellCheck={false}
          onChange={(e) => setBranch(e.target.value)}
        />
      </label>
      <button
        type="button"
        className={applied ? "" : "primary"}
        disabled={source.dataRemote === "" || !changed || store.checkingSetup}
        onClick={() => void store.chooseSetupBoard(source)}
      >
        {tr("このリポジトリを確かめる")}
      </button>
      {applied === null && source.dataRemote !== "" ? (
        <>
          {/* 確かめる前でも、ターミナルで打つ人のために、確かめた後のボタンと同じ 1 行を見せる */}
          <p className="setup-slot">{tr("ターミナルで行うなら")}</p>
          <Commands
            commands={[
              initCommandLine({ dataRemote: source.dataRemote, dataBranch: source.dataBranch }),
            ]}
          />
        </>
      ) : null}
      {applied ? (
        <button
          type="button"
          className="link"
          disabled={store.checkingSetup}
          onClick={() => void store.chooseSetupBoard(null)}
        >
          {tr("コードのリモートのボードを使う")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * ボードの項目の中身。チームのボードが別のリポジトリにあるチームのために、データの置き場所を指定する道を出す
 * （チェックリスト案の UI 案 B・D）：
 * - リモートにボードがない・コードのリモートがない：共有する（既定）・このマシンだけに置く・「チームのボードは別のリポジトリにある」を
 *   選ばせ、それぞれの下に選んだときの影響を 1 行で書く（CHOICES）
 * - リモートにボードがある：条件を書いた別の道として「データのリポジトリを指定する」を出す
 * - 指定した後：確かめた結果（データのリポジトリを見た状態）と入れた値を出し、ボタンの dg init に --data-remote・--data-branch を付ける
 */
function BoardItemGuide({ item }: { item: SetupViewItem }) {
  const store = useStore();
  const board = store.setupBoard;
  const [chosen, setChosen] = useState<BoardPlace | "other">("shared");
  const hintId = useId();
  const other = chosen === "other";
  const setOther = (on: boolean) => setChosen(on ? "other" : "shared");
  const guide = boardGuide(item, board, other ? "shared" : chosen);
  const choices = item.state === undefined ? undefined : CHOICES[item.state];
  if (board)
    return (
      <ItemGuide
        guide={guide}
        board={board}
        choose={
          <>
            <p className="setup-slot">{tr("確かめたデータのリポジトリ")}</p>
            <BoardSourceForm
              key={`${board.dataRemote}\n${board.dataBranch ?? ""}`}
              applied={board}
            />
          </>
        }
      />
    );
  if (choices) {
    const choose = (
      <fieldset className="setup-choice">
        <legend className="setup-slot">{tr("ボードの置き場所を選ぶ")}</legend>
        {CHOICE_ORDER.map((place) => (
          <div className="setup-option" key={place}>
            <label>
              <input
                type="radio"
                name="setup-board"
                checked={chosen === place}
                aria-describedby={`${hintId}-${place}`}
                onChange={() => setChosen(place)}
              />
              {tr(choices[place].label)}
            </label>
            {/* 読み上げの名前を道の名前だけにするため、影響の 1 行は label の外に置いて説明として結ぶ */}
            <p className="setup-hint" id={`${hintId}-${place}`}>
              {tr(choices[place].hint)}
            </p>
          </div>
        ))}
        {other ? <BoardSourceForm applied={null} /> : null}
      </fieldset>
    );
    // 別のリポジトリを選んだ間は、新しく作るボタンとコマンドを出さない（選んだ道の操作は欄の「確かめる」だけ）
    return (
      <ItemGuide
        guide={other ? { short: guide.short, status: guide.status } : guide}
        choose={choose}
      />
    );
  }
  if (item.state === "remote_board")
    return (
      <ItemGuide
        guide={guide}
        after={
          <div className="setup-alt">
            <p className="setup-slot">{tr("使うボードが別のリポジトリにあるなら")}</p>
            {other ? (
              <BoardSourceForm applied={null} />
            ) : (
              <button type="button" onClick={() => setOther(true)}>
                {tr("データのリポジトリを指定する")}
              </button>
            )}
          </div>
        }
      />
    );
  return <ItemGuide guide={guide} />;
}

function Item({ item, view, open }: { item: SetupViewItem; view: SetupView; open: boolean }) {
  const store = useStore();
  const kind =
    item.status === "unmet" && item.level === "recommended" ? "recommended" : item.status;
  const guide = item.status === "unmet" ? guideOf(item, view, store.setupBoard) : undefined;
  return (
    <li className={`setup-item ${kind}`}>
      <span className="setup-mark" role="img" aria-label={tr(MARKS[kind].label)}>
        {MARKS[kind].mark}
      </span>
      <span className="setup-name">
        {labelOf(item)}
        {item.status === "ok" && item.value ? (
          <span className="setup-value">{item.value}</span>
        ) : null}
        {guide ? <span className="setup-short">{guide.short}</span> : null}
      </span>
      {guide && open ? (
        item.id === "board" ? (
          <BoardItemGuide item={item} />
        ) : (
          <ItemGuide guide={guide} />
        )
      ) : null}
      {item.id === "skills_hooks" && item.status === "ok" ? <InstructionsHint /> : null}
    </li>
  );
}

/** usage.md の「Write the agent instructions」の節。拡張ホストのない入口（dg serve）は Walkthrough を開けないので、ここを開く */
export const INSTRUCTIONS_DOC_URL =
  "https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.md#write-the-agent-instructions";

/**
 * Skill と hooks を満たした後の、エージェントの指示を書く案内 1 行。Skill を通らない依頼をボードに載せるのは指示の数行で、dg はそれを書かない（usage.md）。
 * 案内だけで、項目の状態（未完了の数・帯）には数えない（CLAUDE.md・AGENTS.md の有無や中身は確かめない）。
 * VS Code の中は Walkthrough のステップを開き（拡張ホストに頼む）、dg serve は usage.md の節へのリンクにする
 */
function InstructionsHint() {
  const host = useHost();
  const store = useStore();
  const label = tr("書き方を開く");
  const { setupAct } = host;
  return (
    <p className="setup-instructions">
      {tr(
        "エージェントの指示（CLAUDE.md・AGENTS.md）に数行を書くと、Skill を通らない依頼もチケットで進みます。",
      )}{" "}
      {setupAct ? (
        <button
          type="button"
          className="link"
          onClick={() =>
            void setupAct("openInstructions").catch((error: unknown) => {
              const f = failureOf(error);
              store.notify({ kind: "error", text: f.message, detail: f.detail });
            })
          }
        >
          {label}
        </button>
      ) : (
        <a href={INSTRUCTIONS_DOC_URL} target="_blank" rel="noreferrer">
          {label}
        </a>
      )}
    </p>
  );
}

/**
 * チェックリスト。必須を満たさない間（view.ready が偽）は全項目を並べ、満たさない最初の項目だけを開く
 * （その下は、前の項目を満たすまで確かめられないので待たせる）。必須を満たした後（タイトル行のアイコンか帯から開いたとき）は、
 * 必須を 1 行にまとめ、推奨は満たした項目も ✓ と値付きで並べ（何が済んだかを読める）、満たさない項目をすべて開く。
 * 画面の中に戻るボタンは置かない（タイトル行のアイコンとタブで行き来する。app.tsx）。
 * 必須を満たした後の末尾には、閉じた節「アンインストール」を置く（setup-uninstall.tsx）。uninstall はコマンドパレットの
 * 「このリポジトリからアンインストール」から開いたときの印（ルートの値。実行のたびに変わる）で、あれば節を開いて出す。画面から外した後は、
 * 必須を満たさない間のチェックリストの上に、拡張は最後に消すことの知らせを出す
 */
export function SetupChecklist({
  view,
  uninstall,
}: {
  view: SetupView;
  uninstall?: string | undefined;
}) {
  const required = view.items.filter((i) => i.level === "required");
  const recommended = view.items.filter((i) => i.level === "recommended");
  const firstUnmet = view.items.find((i) => i.status === "unmet");
  return (
    <section className="setup" aria-labelledby="setup-title">
      {view.ready ? null : <UninstalledNotice cwd={view.cwd} requested={uninstall !== undefined} />}
      <div className="setup-head">
        <h2 id="setup-title">{view.ready ? tr("セットアップ") : tr("deguboard を始める")}</h2>
        <RecheckButton />
      </div>
      {view.ready ? (
        <>
          <ul className="setup-items">
            <li className="setup-item ok">
              <span className="setup-mark" role="img" aria-label={tr(MARKS.ok.label)}>
                {MARKS.ok.mark}
              </span>
              <span className="setup-name">{tr("必須の {0} 項目", required.length)}</span>
            </li>
          </ul>
          <h3 className="setup-group">{tr("推奨")}</h3>
          <ul className="setup-items">
            {recommended.map((item) => (
              <Item key={item.id} item={item} view={view} open />
            ))}
          </ul>
        </>
      ) : (
        <>
          <p className="muted">
            {tr(
              "上から順に確かめています。満たしていない項目を直すと、自動で確かめ直し、必須の項目をすべて満たすといつもの画面に変わります。",
            )}
          </p>
          <ul className="setup-items">
            {view.items.map((item) => (
              <Item key={item.id} item={item} view={view} open={item === firstUnmet} />
            ))}
          </ul>
        </>
      )}
      {view.ready ? <BandRestore /> : null}
      {/* コマンドパレットから開くたびに uninstall が変わるので、節を閉じた後でも、開いた形で作り直す */}
      {view.ready ? (
        <UninstallSection
          key={uninstall ?? ""}
          initiallyOpen={uninstall !== undefined}
          revision={view}
          cwd={view.cwd}
        />
      ) : null}
    </section>
  );
}

/**
 * 見出しの右の確かめ直すボタン（↻ のアイコン。題と読み上げの名前は「確かめ直す」）。確かめている間は押せず、アイコンが回る。
 * タイトル行の同期のボタンとはまとめない（同期はボードがないと動かず、タイトル行のアイコンの題は固定なので意味がずれる）
 */
function RecheckButton() {
  const store = useStore();
  const label = tr("確かめ直す");
  return (
    <button
      type="button"
      className="setup-recheck"
      aria-label={label}
      title={label}
      aria-busy={store.checkingSetup}
      disabled={store.checkingSetup}
      onClick={() => void store.recheckSetup()}
    >
      <span
        aria-hidden="true"
        className={store.checkingSetup ? "setup-recheck-icon spinning" : "setup-recheck-icon"}
      >
        ↻
      </span>
    </button>
  );
}

/**
 * 推奨の項目の帯を「このリポジトリでは出さない」にしている間だけ出す、帯をまた出すボタン。押すと、決めたことを見た目の状態から消して
 * 確かめ直す（帯を出す状態で入口に伝わり、拡張ホストが推奨だけ欠けている間の自動の確かめ直しを再開する。store.tsx の readSetup）。
 * 帯を出さない入口（host.tsx の showsSetupBand）には出さない
 */
function BandRestore() {
  const host = useHost();
  const store = useStore();
  const [dismissed, setDismissed] = useState(
    () => host.state.get<boolean>(SETUP_BAND_DISMISSED_KEY) === true,
  );
  if (!showsSetupBand(host) || !dismissed) return null;
  const restore = (): void => {
    host.state.remove(SETUP_BAND_DISMISSED_KEY);
    setDismissed(false);
    void store.recheckSetup();
  };
  return (
    <p className="setup-band-restore">
      <span className="muted">
        {tr("このリポジトリでは、推奨の項目が未完了でも帯を出さないことにしています。")}
      </span>{" "}
      <button type="button" className="link" onClick={restore}>
        {tr("帯をまた出す")}
      </button>
    </p>
  );
}

/** 推奨の満たさない項目 */
function unmetRecommended(view: SetupView): SetupViewItem[] {
  return view.items.filter((i) => i.level === "recommended" && i.status === "unmet");
}

/**
 * いつもの画面の上に出す、推奨の項目が欠けていることの帯。開くとチェックリスト（SetupChecklist）で項目をその場で直せ、
 * このリポジトリでは出さないこともできる（Claude Code を使わない人は Skill と hooks を入れないままでよい。また出すのはチェックリストの BandRestore）
 */
export function SetupBand({ view, onOpen }: { view: SetupView; onOpen: () => void }) {
  const store = useStore();
  const [dismissed, setDismissed] = useUiState(SETUP_BAND_DISMISSED_KEY, false);
  const unmet = unmetRecommended(view);
  const dismiss = (): void => {
    setDismissed(true);
    // 出さないと決めたことを入口に伝える（確かめる要求に付く。store.tsx の readSetup）。拡張ホストは、推奨だけが欠けている間の
    // 自動の確かめ直しをやめる
    void store.recheckSetup();
  };
  if (dismissed || unmet.length === 0) return null;
  return (
    <div className="setup-band" role="status">
      <span>
        {tr(
          "推奨の {0} 項目が未完了です（{1}）。",
          unmet.length,
          unmet.map(labelOf).join(tr("・")),
        )}
      </span>
      <span className="setup-band-buttons">
        <button type="button" onClick={onOpen}>
          {tr("残りの項目を開く")}
        </button>
        <button type="button" className="link" onClick={dismiss}>
          {tr("このリポジトリでは出さない")}
        </button>
      </span>
    </div>
  );
}
