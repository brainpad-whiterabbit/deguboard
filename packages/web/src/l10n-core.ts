// 画面が引く core の文の訳の表（UI-11・t649）。鍵は core の文そのもの（可変の部分は {0}・{1}）で、値は表示言語ごとの訳。
// 表示言語の訳がない言語では core の文のまま出す（l10n.ts の trCore・trCoreMessage・configDescription）。
// CORE_LABELS は core の頼むの候補の名前と Plan の承認の状態の英語の文を鍵に、ja に日本語の訳を持つ。候補の名前は dg ask・ask-menu が CLI・MCP にも返す dg の出力なので、
// ADR-001 の「言語」の節（dg が出す文は英語で持つ）に当たり、画面の定型の文として表示言語で出すのは web の役目にする（t834）。CORE_MESSAGES は core のエラー・警告と dg serve の HTTP のエラーの英語の文を鍵に、ja に日本語の訳を持つ（t651・t948）。
// CORE_MESSAGES が訳す範囲は、画面が出す操作（カードの移動 ticket.move・属性の編集 ticket.update（Iteration を含む）・受け入れ条件の印 ticket.check・
// 設定の保存 config.set・config.unset・config.branching.set）と Plan と Run の表示に core が返すエラーと警告と、dg serve の HTTP のエラーに限る（UI-11・t1232）。
// 画面が出さない core の文（CLI だけの操作の文・画面が渡さない入力（--auto・--approved-by・--override・branch・pr など）でだけ届く文・ヘルプ）と、
// core の決まった文でない部分（git・gh の出力・スキーマの検査の詳細・OS のエラーの文・思わぬ例外の文）は訳さない。
// 範囲の中でまだ訳さず英語のまま出す既知の例外：git・gh の実行ファイルが見つからないときの文（core の git/run.ts の `<file> not found`。
// 鍵にすると {0} not found になり、not found で終わる git の出力にも合ってしまう）。
// 画面の操作に core が新しい拒否や警告を足したら、ここに鍵を足す。鍵の {0} 以外の部分は core のソースにひと続きで書いてあること
// （l10n.test.ts が確かめる）。core が部品をつないで組む文は、core の側で場合ごとの 1 つの文字列に分けてから鍵にする（t1248）。
// CONFIG_DESCRIPTIONS は設定の項目の文（説明・要約・空のときの動き・選択肢ごとの説明）の英語の文を鍵にし、値に ja の訳を持つ（英語の表示では鍵の英語の文をそのまま出す）。
// DEFAULT_VALUES は dg の既定の値（core が持つ文）を鍵に、既定のままの値を出すときの訳を持つ（l10n.ts の shownDefault）。
// 鍵が core の候補の名前・Plan の承認の状態・エラーと警告の文・設定の項目の文・既定の値に合うことと、訳の揃いは l10n.test.ts が確かめる。
// 画面のコードの文言（tr の鍵）の英訳は l10n-en.ts に置く

import type { Language } from "./l10n.js";

/** core の文を鍵に、表示言語ごとの訳を持つ表 */
export type CoreTextTable = Readonly<Record<string, Readonly<Partial<Record<Language, string>>>>>;

/**
 * core が返す決まった文（エージェントに頼むの候補の名前・Plan の承認の状態）の訳（trCore）。鍵は core の英語の文で、文の中の ID は {0} にした形にする。
 * 鍵と core の候補の名前が過不足なく揃うことは l10n.test.ts が確かめる
 */
export const CORE_LABELS: CoreTextTable = {
  "Create tickets in {0}": { ja: "起票して {0} に入れる" },
  "Create follow-up tickets": { ja: "続きを起票する" },
  "Create tickets for {0}": { ja: "起票して {0} に足す" },
  "Create bug or follow-up tickets": { ja: "不具合・続きを起票する" },
  "Recreate tickets": { ja: "起票し直す" },
  "Create tickets": { ja: "起票する" },
  "Create Iteration": { ja: "Iteration を作る" },
  "Create Epic": { ja: "Epic を作る" },
  Change: { ja: "変える" },
  Split: { ja: "分ける" },
  "Remove from {0}": { ja: "{0} から外す" },
  "Iteration/Epic": { ja: "Iteration・Epic" },
  "Change name and goal": { ja: "名前・目標を変える" },
  "Change title and summary": { ja: "題・概要を変える" },
  "Assign carried-over tickets": { ja: "持ち越しを割り当てる" },
  "Add or remove tickets": { ja: "チケットを足す・外す" },
  Assign: { ja: "割り当てる" },
  Replan: { ja: "組み直す" },
  Plan: { ja: "計画を立てる" },
  Approve: { ja: "承認する" },
  "Run Plan": { ja: "Plan を進める" },
  "Work on": { ja: "進める" },
  "Run to completion": { ja: "最後まで進める" },
  "Verify and wrap up": { ja: "確かめて片付ける" },
  "Check what it's waiting on": { ja: "待ちを確かめる" },
  Check: { ja: "点検する" },
  Release: { ja: "リリースする" },
  Discuss: { ja: "検討する" },
  "Undo done": { ja: "done を取り消す" },
  "Ask for status": { ja: "様子を聞く" },
  Explain: { ja: "説明する" },
  Retrospect: { ja: "振り返る" },
  "Explain or change settings": { ja: "設定を説明・変更する" },
  "Free-form": { ja: "自由に" },
  Reopen: { ja: "再開する" },
  Resume: { ja: "再開する" },
  Abandon: { ja: "やめる" },
  Close: { ja: "閉じる" },
  "Awaiting approval": { ja: "承認待ち" },
  Approved: { ja: "承認済み" },
  Closed: { ja: "閉じた" },
};

/** 設定の guide.notes.* の項目が共通に持つ説明（core の鍵の英語の文） */
const GUIDE_NOTES_TEXT =
  "Path of a document inserted just after the guide title (just after the section heading when a section is shown). A path relative to the repository root; paths outside the repository are not read. Empty inserts nothing. A document with headings (#) is not inserted.";

/**
 * 設定画面の項目の文の訳（configDescription）。鍵は core の英語の文で、ja に日本語の訳を持つ。
 * 前半は詳しい説明（core の configSchema の describe。項目の要約が説明と同じ文の項目は、この 1 行が要約の訳も兼ねる）、
 * 後半は設定画面が短く出すための文（要約 summary・空のときの動き empty・選択肢ごとの説明 option_descriptions）。例（example）は値なので訳さない。
 * core の文と過不足なく揃うこと（文を書き換えたら鍵も直す）は l10n.test.ts が確かめる
 */
export const CONFIG_DESCRIPTIONS: CoreTextTable = {
  // git.remote
  "Git remote of the code (work branches and pull requests). The kanban data also syncs with it unless git.data_remote is set":
    {
      ja: "コードのリモート（作業ブランチと PR）。git.data_remote を設定しなければ、カンバンのデータもここと同期する",
    },
  // git.data_remote
  "Git remote that the kanban data (the deguboard branch) is fetched from and pushed to, when the data is kept in a repository other than the code's. A remote name, or the URL of the data repository. For a URL, each clone uses its remote that points to the same host and path (an https URL and an ssh or scp-style URL of one repository count as the same), and when it has none, dg adds one named deguboard-data; when a remote that dg added for an earlier URL has that name, it stays and the new one gets a numbered name (deguboard-data-2). A URL that carries credentials (user:token@) is rejected. Empty uses git.remote. none means no data remote: the data stays on this machine and dg never fetches or pushes it, even when the code has a remote, while work branches and pull requests keep using git.remote (dg init --no-data-remote starts a board this way; on a board whose data branch is already on the data remote, only a personal setting (--local) can be none). When the named remote is not in a clone, or the name dg would add a URL under is a remote that dg did not add, commands that push stop and tell how to add it. A change to the team's value is committed and pushed to the current data remote right away, so that clones still using it learn of the move (a change to none is committed and not pushed). For how to move the data to another repository, see dg guide overview":
    {
      ja: "カンバンのデータ（deguboard ブランチ）を fetch・push するリモート。データをコードとは別のリポジトリに置くときに書く。リモートの名前か、データのリポジトリの URL。URL なら、各クローンはホストとパスが同じリモートを使い（同じリポジトリの https の URL と ssh・scp 形式の URL は同じとみなす）、なければ dg が deguboard-data の名前で足す。その名前が、前の URL で dg が足したリモートなら、それを残して番号を付けた名前（deguboard-data-2）で足す。認証情報（user:token@）を含む URL は拒む。空なら git.remote を使う。none はデータのリモートなし：コードにリモートがあっても、データは手元だけに置き、dg は fetch も push もしない。作業ブランチと PR は git.remote のまま（dg init --no-data-remote がこの形で始める。データのブランチがデータのリモートにあるボードでは、none にできるのは個人の設定（--local）だけ）。名指ししたリモートがクローンにないか、URL を足す名前が dg の足していないリモートでふさがっていると、push するコマンドは止まって足し方を示す。チームの値の変更は、すぐコミットして今のデータのリモートへ push する（そのリモートを使うクローンに移ったことを知らせるため。none への変更はコミットして push しない）。別のリポジトリへ移す手順は dg guide overview",
    },
  // git.data_branch
  "Branch of the data remote that holds this repository's kanban. Only this branch is fetched, integrated, and pushed, so several repositories can keep separate kanbans in one dedicated data repository, each under its own branch (deguboard-<name> is recommended). A name with / is rejected. Everyone who can read the data repository can read every kanban in it. A new clone passes it to dg init --data-branch (the config is inside the data). A change to the team's value is committed and pushed to the current branch right away, so that clones still using it learn of the move. For how to move the data, see dg guide overview":
    {
      ja: "データのリモートで、このリポジトリのカンバンを置くブランチ。このブランチだけを fetch・取り込み・push するので、1 つの専用のデータのリポジトリに、リポジトリごとのブランチで別々のカンバンを置ける（deguboard-<名前> を勧める）。/ を含む名前は拒む。データのリポジトリを読める人は、そこのどのカンバンも読める。新しいクローンは dg init --data-branch で渡す（config はデータの中にある）。チームの値の変更は、すぐコミットして今のブランチへ push する（そのブランチを使うクローンに移ったことを知らせるため）。移す手順は dg guide overview",
    },
  // git.base_branch
  "Default base branch of a ticket: the base that dg ticket claim records on a ticket when nothing else gives one (the ticket's own base, git.label_bases, the Epic's base, and the Iteration's base come first, in this order), and the base used for a ticket that has no base recorded. A ticket's work branch is cut from the ticket's base, and whether it is merged is decided against that base. Changing it first writes the previous value, as base, to the tickets in progress and in review that have none, so that work already started keeps its base":
    {
      ja: "チケットの base の既定。ほかに base を決めるものがないとき、dg ticket claim がチケットに記録する base（チケットの指定、git.label_bases、Epic の base、Iteration の base の順に先に見る）で、base の記録がないチケットに使う base でもある。チケットの作業ブランチはチケットの base から切り、「マージ済み」もその base で判定する。変えるときは、base の記録がない in_progress と review のチケットに、前の値を base として先に書き込む（始めた作業の base を保つため）",
    },
  // git.label_bases
  "Rules that give a ticket its base branch by label, one per entry as <label>=<branch>, where <branch> is a branch name without the remote name (such as release/1.x) (e.g. hotfix=release/1.x). When dg ticket claim records the ticket's base, the first entry whose label the ticket carries is used, after the ticket's own base (dg ticket update --base) and before the Epic's base, the Iteration's base, and git.base_branch. A label can be listed once. A base already recorded on a ticket does not change when the rules change":
    {
      ja: "ラベルでチケットの base のブランチを決める決まり。1 項目に 1 つ、<label>=<branch> の形で書く（<branch> はリモートの名前を付けないブランチ名。例 hotfix=release/1.x）。dg ticket claim がチケットの base を記録するとき、チケットが持つラベルに最初に当たった項目を使う。チケットの指定（dg ticket update --base）の次、Epic の base・Iteration の base・git.base_branch の前に見る。同じラベルは 1 回だけ書ける。チケットに記録済みの base は、決まりを変えても変わらない",
    },
  // git.label_prefixes
  "Rules that put a prefix in front of a ticket's work branch name by label, one per entry as <label>=<prefix>, where <prefix> is one word in lowercase letters, digits, and hyphens, up to 30 characters, with no / and not in the form of a ticket ID (such as hotfix) (e.g. hotfix=hotfix). dg ticket claim and dg ticket update --branch record the branch of a ticket that carries the label as <prefix>/<id>-<value> (hotfix/t12-fix-login) instead of <id>-<value>, using the first entry whose label the ticket carries. A label can be listed once. Writing a rule is rejected when a branch with the same name as its prefix exists in the repository or on the code remote (git cannot hold both hotfix and hotfix/t12-fix-login). A branch already recorded on a ticket does not change when the rules change":
    {
      ja: "ラベルでチケットの作業ブランチの名前に接頭辞を付ける決まり。1 項目に 1 つ、<label>=<prefix> の形で書く（<prefix> は英小文字・数字・ハイフンの 1 語で 30 文字まで。/ を含めず、チケットの ID の形にしない。例 hotfix=hotfix）。dg ticket claim と dg ticket update --branch は、そのラベルを持つチケットのブランチを <id>-<value> ではなく <prefix>/<id>-<value>（hotfix/t12-fix-login）で記録し、チケットが持つラベルに最初に当たった項目を使う。同じラベルは 1 回だけ書ける。接頭辞と同じ名前のブランチがリポジトリかコードのリモートにあるときは、決まりを書く操作を拒む（git は hotfix と hotfix/t12-fix-login を同時に持てない）。チケットに記録済みのブランチは、決まりを変えても変わらない",
    },
  // git.promotions
  "Flows between long-lived branches, one per entry as <from>=<to>, where <from> and <to> are branch names without the remote name (such as develop and main), and they must differ (e.g. develop=main). When <from> has changes that <to> does not have and no unfinished promote ticket merges <from> into <to>, dg next of a done ticket suggests filing one (a ticket made with dg ticket create --promote-from <from> --promote-to <to>), and a person decides whether to file it. dg files and merges nothing from this list by itself, and a promote ticket can be filed for branches that are not listed":
    {
      ja: "長く続くブランチどうしの統合の流れ。1 項目に 1 つ、<from>=<to> の形で書く（<from> と <to> はリモートの名前を付けない、互いに違うブランチ名。例 develop=main）。<from> に <to> にない変更があり、<from> を <to> へ統合する終わっていない統合チケットがないとき、done のチケットの dg next が統合チケット（dg ticket create --promote-from <from> --promote-to <to> で作るチケット）の起票を勧め、起票するかは人が決める。dg がこの一覧から自分で起票やマージをすることはなく、一覧にないブランチの統合チケットも起票できる",
    },
  // worktree.root
  "Where work worktrees go. A path relative to the repository": {
    ja: "作業 worktree の置き場所。リポジトリからの相対パス",
  },
  // worktree.setup
  "Argument array of the setup command run first in a work worktree that claim created (e.g. [mise, run, setup]). Empty runs nothing. If it fails, claim still succeeds and the warnings give the failure and the command to run by hand":
    {
      ja: "claim が作った作業 worktree で最初に回す準備のコマンドの引数配列（例 [mise, run, setup]）。空なら何も回さない。失敗しても claim は成功し、warnings に失敗と手で回すコマンドを出す",
    },
  // commit.mode
  "each: commit on every write / batch: leave changes in the working tree; dg commit, dg sync, and immediate operations commit them together / manual: only dg commit and immediate operations":
    {
      ja: "each: 書き込みのたびにコミット / batch: 作業ツリーに残し、dg commit・dg sync・即時の操作がまとめてコミット / manual: dg commit と即時の操作だけ",
    },
  // push.mode
  "auto: push on every commit / manual: dg sync pushes (immediate operations push even in manual)":
    {
      ja: "auto: コミットのたびに push / manual: dg sync が push する（即時の操作は manual でも push する）",
    },
  // metrics.read_transcripts
  "Whether run finish and run refresh read conversation transcripts through the Adapter to fill in usage. Machines with DEGUBOARD_NO_TRANSCRIPTS never read them, even when true":
    {
      ja: "run finish・run refresh が Adapter で会話記録を読んで使用量を補うか。DEGUBOARD_NO_TRANSCRIPTS のマシンでは true でも読まない",
    },
  // metrics.check_commands
  "Commands counted, besides the defaults, as checks and tests when a Run is closed: the seconds they ran in the foreground are recorded in the Run's check_seconds (dg metrics show adds them up). The defaults are always counted: actions.test, actions.light_test, actions.pre_review_test, and dg gate --only check. One command per entry, as its words separated by spaces (e.g. mise run test). A Bash command counts when one of its parts (split at && || ; | and newlines), after leading VAR=value assignments, starts with the words of an entry, so mise run test does not count mise run test:related. Counted only for Runs of claude-code, from the conversation record (metrics.read_transcripts); the command strings are not recorded":
    {
      ja: "Run を閉じるときに、既定のほかに検査とテストに数えるコマンド。前景で回していた秒数を Run の check_seconds に残す（dg metrics show が足す）。既定の actions.test・actions.light_test・actions.pre_review_test・dg gate --only check はいつも数える。1 項目に 1 つのコマンドを、空白で区切った語で書く（例：mise run test）。Bash のコマンドの部分（&& || ; | と改行で分ける）のどれかが、先頭の VAR=value の代入を除いて、項目の語で始まれば数える。そのため mise run test は mise run test:related を数えない。数えるのは claude-code の Run だけで、会話記録から数える（metrics.read_transcripts）。コマンドの文字列は記録しない",
    },
  // notify.approvals
  "Whether the VS Code extension shows a notification when Plans awaiting approval or tickets in review increase (the count is always shown)":
    {
      ja: "承認待ちの Plan や review のチケットが増えたとき、VS Code 拡張が通知を出すか（件数の表示は常に出る）",
    },
  // actions.test
  "Argument array of the command that the quality gate's check (dg gate, dg pr ready, dg pr merge) runs (e.g. [mise, run, check]). When empty, the gate's check does not judge (the repo's own checks are confirmed instead)":
    {
      ja: "品質ゲート（dg gate・dg pr ready・dg pr merge）の検査が呼ぶコマンドの引数配列（例 [mise, run, check]）。空なら品質ゲートの検査は判定しない（リポジトリの規約の検査で確かめる）",
    },
  // actions.light_test
  "Argument array of the lighter check the quality gate's check runs instead of actions.test when every file changed since the last commit whose actions.test passed (the diff against base when there is none) falls under actions.light_paths (e.g. [mise, run, check:light]). When this or actions.light_paths is empty, actions.test always runs. When actions.test is empty, the lighter check does not run either":
    {
      ja: "前回 actions.test が通ったコミットから変わったファイル（前回がなければ base との差分）がすべて actions.light_paths に入るとき、品質ゲートの検査が actions.test の代わりに回す軽い検査のコマンドの引数配列（例 [mise, run, check:light]）。空なら、または actions.light_paths が空なら、いつも actions.test を回す。actions.test が空なら軽い検査も回さない",
    },
  // actions.light_paths
  "Globs of files the lighter check (actions.light_test) is enough for (relative to the repository top; * and ? do not cross /, ** crosses directories; e.g. docs/**). If even one file changed since the last commit whose actions.test passed (or against base, when there is none) falls outside, actions.test runs":
    {
      ja: "軽い検査（actions.light_test）で済ませるファイルの glob（リポジトリの最上位からの相対パス。* と ? は / をまたがず、** は階層をまたぐ。例 docs/**）。前回 actions.test が通ったコミットから変わったファイル（前回がなければ base との差分）に 1 つでも外のファイルがあれば actions.test を回す",
    },
  // actions.pre_review_test
  "Argument array of the check that dg gate --only check (run before the push: before the review and after a fix) runs instead of actions.test (e.g. [mise, run, check:pre-review]). When only files under actions.light_paths changed, actions.light_test still runs instead. Passing it does not count as actions.test: the check of dg pr ready and dg pr merge runs actions.test. When empty, dg gate --only check runs actions.test. When actions.test is empty, this check does not run either":
    {
      ja: "dg gate --only check（push の前、つまり見直しの前と手直しの後に回す）が actions.test の代わりに回す検査のコマンドの引数配列（例 [mise, run, check:pre-review]）。変わったファイルが actions.light_paths に入るものだけなら、これまでどおり actions.light_test を回す。通っても actions.test が通ったことにはならず、dg pr ready・dg pr merge の検査は actions.test を回す。空なら dg gate --only check は actions.test を回す。actions.test が空ならこの検査も回さない",
    },
  // work.parallel
  "Most tickets of a Plan advanced at the same time with a subagent each (dg guide parallel). An integer from 1 to 10":
    {
      ja: "Plan のチケットを、1 件ずつサブエージェントで同時に進める数の上限（dg guide parallel）。1〜10 の整数",
    },
  // merge.method
  "Merge method dg pr merge uses when --method is omitted, the ticket is not a promote ticket (whose pull request always goes in with a merge commit), and no entry of merge.base_methods matches the ticket's base (squash, merge, or rebase)":
    {
      ja: "dg pr merge が --method を省き、チケットが統合チケットでなく（統合チケットの PR はいつもマージコミットで入れる）、merge.base_methods のどの項目もチケットの base に当たらないときのマージの方法（squash・merge・rebase）",
    },
  // merge.base_methods
  "Rules that choose the merge method by the ticket's base branch (the branch the PR merges into), one per entry as <pattern>=<method>, where <pattern> is a branch name without the remote name, where * stands for any run of characters, / included (such as feature/* or main) and <method> is squash, merge, or rebase (e.g. feature/*=squash, main=merge). When --method is omitted, dg pr merge uses the first entry whose pattern matches the whole base name, and merge.method when none matches; a promote ticket is merged with a merge commit whatever the entries say. A pattern can be listed once. dg merge (review.mode local) always squashes: it refuses a ticket whose base matches an entry with merge or rebase, before anything is judged":
    {
      ja: "チケットの base のブランチ（PR のマージ先）でマージの方法を選ぶ決まり。1 項目に 1 つ、<pattern>=<method> の形で書く（<pattern> はリモートの名前を付けないブランチ名で、* は / を含む任意の文字の並びに当たる。例 feature/* や main。<method> は squash・merge・rebase。例 feature/*=squash、main=merge）。dg pr merge は --method を省いたとき、パターンが base の名前の全体に当たる最初の項目を使い、どれにも当たらなければ merge.method を使う。統合チケットは決まりに関わらずマージコミットでマージする。同じパターンは 1 回だけ書ける。dg merge（review.mode が local）は常に squash する：merge か rebase の項目に base が当たるチケットは、何も判定する前に拒む",
    },
  // merge.delete_branch
  "Whether dg pr merge also deletes the remote and local work branch when --delete-branch is omitted, and whether dg sync deletes the worktree and work branch that remain when it moves a ticket to done":
    {
      ja: "dg pr merge が --delete-branch を省いたとき、リモートとローカルの作業ブランチも消すか。dg sync がチケットを done にしたとき、残った worktree と作業ブランチを消すか",
    },
  // merge.update_base
  "Whether dg pr merge, after it merges, and dg sync, when it moves a ticket to done, fetch the base branch and fast-forward the local base branch to it (in the worktree that has it checked out, or only the ref when none has). When it cannot be fast-forwarded, nothing is changed and warnings give the reason and the command to do it by hand. false leaves the local base branch untouched. dg merge (review.mode local) always advances it as part of the merge":
    {
      ja: "dg pr merge がマージした後と、dg sync がチケットを done にしたときに、base を取り込んでローカルの base をそこまで早送りするか（base を checkout した worktree があればそこで、なければ ref だけを進める）。早送りにならないときは何も変えず、理由と手で進めるコマンドを warnings に出す。false ならローカルの base に触れない。dg merge（review.mode が local）は、マージの中でいつも進める",
    },
  // review.mode
  "pr: review, the quality gate, and merge go through a GitHub pull request, which dg reads and advances with gh / local: no pull request is used, for a repository with no remote or with a remote that is not GitHub. dg never calls gh: reconcile uses only the Git facts, and dg gate judges the tip of the work branch instead of a pull request (dg gate --help). dg pr ready and dg pr merge are refused: in their place, dg ready moves a ticket to review and dg merge squashes its work branch into the base branch on this machine, after the same quality gate (dg merge --help). dg does not switch to local by itself when gh fails":
    {
      ja: "pr：見直し・品質ゲート・マージを GitHub の PR で進め、dg が gh で PR を読んで進める / local：PR を使わない。リモートのないリポジトリや GitHub 以外のリモート向け。dg は gh を呼ばず、照合は Git の事実だけで動き、dg gate は PR の代わりに作業ブランチの先端を判定する（dg gate --help）。dg pr ready と dg pr merge は拒み、代わりに、同じ品質ゲートを判定して、dg ready がチケットを review に進め、dg merge が作業ブランチを手元で base のブランチに squash でマージする（dg merge --help）。gh が失敗しても、dg が自分で local に切り替えることはない",
    },
  // review.heavy_categories
  "Review finding categories (run review-result --findings-file) treated as heavy regardless of severity. Empty by default, so the reviewer's severity is kept":
    {
      ja: "見直しの指摘（run review-result --findings-file）のうち、severity によらず重いとみなす category。既定は空で、見直し役の severity のまま",
    },
  // lint.require_iteration
  "Whether dg lint flags tickets that moved past todo or abandoned without being in an Iteration (except done tickets in closed Epics). When it is true, dg ticket claim, and dg ticket move from todo to in_progress or review, add a ticket with no Iteration to one (see dg ticket claim --help)":
    {
      ja: "dg lint が、Iteration に入らずに todo・abandoned 以外に進んだチケットを指摘するか（閉じた Epic の done は除く）。true なら、dg ticket claim と、todo から in_progress・review への dg ticket move が、Iteration のないチケットを Iteration に入れる（dg ticket claim --help を見る）",
    },
  // models.light
  "Model for Plan tier light (docs, settings, and wording only) and for research within implementation. When empty, the parent's model":
    {
      ja: "Plan の段階 light（文書・設定・文言だけ）と、実装の中の調べものに使うモデル。空なら親のモデル",
    },
  // models.standard
  "Model for Plan tier standard (anything that is not light or heavy). When empty, the parent's model":
    {
      ja: "Plan の段階 standard（light・heavy に当たらないもの）に使うモデル。空なら親のモデル",
    },
  // models.heavy
  "Model for Plan tier heavy (design decisions, data shapes, multiple packages, bugs of unknown cause). When empty, the parent's model":
    {
      ja: "Plan の段階 heavy（設計の判断・データの形・複数パッケージ・原因の分からない不具合）に使うモデル。空なら親のモデル",
    },
  // models.<agent>.light（どの agent も同じ説明）
  "Model for Plan tier light when the agent in this key calls dg next (it overrides models.light for that agent). When empty, models.light":
    {
      ja: "この鍵の agent が dg next を呼んだときに、Plan の段階 light に使うモデル（その agent では models.light より優先する）。空なら models.light",
    },
  // models.<agent>.standard
  "Model for Plan tier standard when the agent in this key calls dg next (it overrides models.standard for that agent). When empty, models.standard":
    {
      ja: "この鍵の agent が dg next を呼んだときに、Plan の段階 standard に使うモデル（その agent では models.standard より優先する）。空なら models.standard",
    },
  // models.<agent>.heavy
  "Model for Plan tier heavy when the agent in this key calls dg next (it overrides models.heavy for that agent). When empty, models.heavy":
    {
      ja: "この鍵の agent が dg next を呼んだときに、Plan の段階 heavy に使うモデル（その agent では models.heavy より優先する）。空なら models.heavy",
    },
  // priority.high
  "Criteria for priority high. Used when creating and reviewing tickets, and by the priority marks and selection hints on screen":
    {
      ja: "優先度 high の判断基準。起票・見直しと画面の優先度の印・選択の説明が使う",
    },
  // priority.medium
  "Criteria for priority medium (the default). Used when creating and reviewing tickets, and by the priority marks and selection hints on screen":
    {
      ja: "優先度 medium（既定）の判断基準。起票・見直しと画面の優先度の印・選択の説明が使う",
    },
  // priority.low
  "Criteria for priority low. Used when creating and reviewing tickets, and by the priority marks and selection hints on screen":
    {
      ja: "優先度 low の判断基準。起票・見直しと画面の優先度の印・選択の説明が使う",
    },
  // guide.notes.*（どの項目も同じ説明）
  [GUIDE_NOTES_TEXT]: {
    ja: "guide の題名の直後（節を出すときは節の見出しの直後）に差し込む文書のパス。リポジトリの最上位からの相対パスで、リポジトリの外は読まない。空なら差し込まない。見出し（#）を含む文書は差し込まない",
  },

  // --- 要約（summary）。説明と同じ文の項目（git.base_branch）は上の行が兼ねる ---
  // git.remote
  "Git remote of the code (work branches and pull requests)": {
    ja: "コードのリモート（作業ブランチと PR）",
  },
  // git.data_remote
  "Git remote that the kanban data is fetched from and pushed to": {
    ja: "カンバンのデータを fetch・push するリモート",
  },
  // git.data_branch
  "Branch of the data remote that holds this repository's kanban": {
    ja: "データのリモートで、このリポジトリのカンバンを置くブランチ",
  },
  // git.base_branch
  "Default base branch of a ticket": {
    ja: "チケットの base の既定",
  },
  // git.label_bases
  "Base branch for tickets that carry a label, as <label>=<branch>": {
    ja: "ラベルを持つチケットの base のブランチ（<label>=<branch> の形）",
  },
  // git.label_prefixes
  "Work branch prefix for tickets that carry a label, as <label>=<prefix>": {
    ja: "ラベルを持つチケットの作業ブランチの接頭辞（<label>=<prefix> の形）",
  },
  // git.promotions
  "Long-lived branches that are merged into another, as <from>=<to>": {
    ja: "ほかのブランチへ統合する長く続くブランチ（<from>=<to> の形）",
  },
  // worktree.root
  "Where work worktrees go": { ja: "作業 worktree の置き場所" },
  // worktree.setup
  "Setup command run first in a new work worktree": {
    ja: "新しい作業 worktree で最初に回す準備のコマンド",
  },
  // commit.mode
  "When ticket writes are committed": { ja: "チケットの書き込みをいつコミットするか" },
  // push.mode
  "When commits are pushed": { ja: "コミットをいつ push するか" },
  // metrics.read_transcripts
  "Read conversation transcripts to fill in usage": { ja: "会話記録を読んで使用量を補う" },
  // metrics.check_commands
  "More commands counted as checks and tests in a Run's check_seconds": {
    ja: "Run の check_seconds で、検査とテストに数えるコマンドに足すもの",
  },
  // notify.approvals
  "Notify in VS Code when Plans awaiting approval or tickets in review increase": {
    ja: "承認待ちの Plan や review のチケットが増えたら VS Code で通知する",
  },
  // actions.test
  "Command run by the quality gate's check": {
    ja: "品質ゲートの検査が回すコマンド",
  },
  // actions.light_test
  "Lighter check run instead of actions.test when only light paths changed": {
    ja: "変更が軽いパスだけのとき、actions.test の代わりに回す検査",
  },
  // actions.light_paths
  "Globs of files the lighter check is enough for": {
    ja: "軽い検査で済ませてよいファイルの glob",
  },
  // actions.pre_review_test
  "Check run by dg gate --only check, before the review, instead of actions.test": {
    ja: "dg gate --only check が見直しの前に、actions.test の代わりに回す検査",
  },
  // work.parallel
  "Most tickets of a Plan advanced at the same time (1 to 10)": {
    ja: "Plan のチケットを同時に進める数の上限（1〜10）",
  },
  // merge.method
  "Merge method dg pr merge uses by default": { ja: "dg pr merge の既定のマージの方法" },
  // merge.base_methods
  "Merge method by the base branch's name, as <pattern>=<method>": {
    ja: "base のブランチ名ごとのマージの方法（<pattern>=<method> の形）",
  },
  // merge.delete_branch
  "Delete the work branch when dg pr merge merges": {
    ja: "dg pr merge でマージしたら作業ブランチも消す",
  },
  // merge.update_base
  "Fast-forward the local base branch after a PR is merged": {
    ja: "PR がマージされたら、ローカルの base を早送りする",
  },
  // review.mode
  "Whether review and merge go through GitHub pull requests": {
    ja: "見直しとマージを GitHub の PR で進めるか",
  },
  // review.heavy_categories
  "Review finding categories always treated as heavy": {
    ja: "いつも重いとみなす見直しの指摘の category",
  },
  // lint.require_iteration
  "Have dg lint flag tickets worked on outside an Iteration": {
    ja: "Iteration に入らずに進んだチケットを dg lint が指摘する",
  },
  // models.light
  "Model for Plan tier light and for research": {
    ja: "Plan の段階 light と調べものに使うモデル",
  },
  // models.standard
  "Model for Plan tier standard": { ja: "Plan の段階 standard に使うモデル" },
  // models.heavy
  "Model for Plan tier heavy": { ja: "Plan の段階 heavy に使うモデル" },
  // models.<agent>.*
  "Model for Plan tier light when this agent calls dg next": {
    ja: "この agent が dg next を呼んだときに、Plan の段階 light に使うモデル",
  },
  "Model for Plan tier standard when this agent calls dg next": {
    ja: "この agent が dg next を呼んだときに、Plan の段階 standard に使うモデル",
  },
  "Model for Plan tier heavy when this agent calls dg next": {
    ja: "この agent が dg next を呼んだときに、Plan の段階 heavy に使うモデル",
  },
  // priority.high
  "Criteria for priority high": { ja: "優先度 high の判断基準" },
  // priority.medium
  "Criteria for priority medium (the default)": { ja: "優先度 medium（既定）の判断基準" },
  // priority.low
  "Criteria for priority low": { ja: "優先度 low の判断基準" },
  // guide.notes.*（どの項目も同じ要約）
  "Document inserted just after the guide title. A path relative to the repository root": {
    ja: "guide の題名の直後に差し込む文書。リポジトリの最上位からの相対パス",
  },

  // --- 空のときの動き（empty） ---
  // 既定が空でない文字列の項目（git.*・worktree.root・priority.*）
  "Returns to the default (in personal settings, to the team's value)": {
    ja: "既定に戻る（個人の設定ではチームの値に戻る）",
  },
  // git.data_remote
  "Uses git.remote": { ja: "git.remote を使う" },
  // git.label_bases
  "No ticket gets its base from a label": { ja: "ラベルから base を決めるチケットはない" },
  // git.label_prefixes
  "No work branch gets a prefix": { ja: "作業ブランチに接頭辞を付けない" },
  // git.promotions
  "dg next suggests a promote ticket only for an Epic's base branch that dg created": {
    ja: "dg next が統合チケットを勧めるのは、dg が作った Epic の base のブランチだけ",
  },
  // merge.base_methods
  "merge.method applies to every base": { ja: "どの base にも merge.method を使う" },
  // worktree.setup
  "Runs nothing": { ja: "何も回さない" },
  // metrics.check_commands
  "Only the defaults are counted": { ja: "既定のコマンドだけを数える" },
  // actions.test
  "The gate's check does not judge": {
    ja: "品質ゲートの検査を判定しない",
  },
  // actions.light_test・actions.light_paths
  "The lighter check is not used (actions.test runs)": {
    ja: "軽い検査を使わない（actions.test を回す）",
  },
  // actions.pre_review_test
  "dg gate --only check runs actions.test": {
    ja: "dg gate --only check は actions.test を回す",
  },
  // review.heavy_categories
  "The reviewer's severity is kept": { ja: "見直し役の severity のまま" },
  // models.*
  "The parent's model": { ja: "親のモデル" },
  // models.<agent>.*
  "models.light is used": { ja: "models.light を使う" },
  "models.standard is used": { ja: "models.standard を使う" },
  "models.heavy is used": { ja: "models.heavy を使う" },
  // guide.notes.*
  "Inserts nothing": { ja: "差し込まない" },

  // --- 選択肢ごとの説明（option_descriptions） ---
  // commit.mode（each・batch・manual）
  "Commit on every write": { ja: "書き込みのたびにコミットする" },
  "Leave changes in the working tree; dg commit, dg sync, and immediate operations commit them together":
    { ja: "作業ツリーに残し、dg commit・dg sync・即時の操作でまとめてコミットする" },
  "Commit only on dg commit and immediate operations": {
    ja: "dg commit と即時の操作のときだけコミットする",
  },
  // push.mode（auto・manual）
  "Push on every commit": { ja: "コミットのたびに push する" },
  "dg sync pushes (immediate operations push even in manual)": {
    ja: "dg sync が push する（即時の操作は manual でも push する）",
  },
  // merge.method（squash・merge・rebase）
  "Squash the PR's commits into one commit": { ja: "PR のコミットを 1 つにまとめる" },
  "Make a merge commit": { ja: "マージコミットを作る" },
  "Rebase the PR's commits onto the base branch": {
    ja: "PR のコミットを base のブランチに積み直す",
  },
  // review.mode（pr・local）
  "Review and merge through a GitHub pull request, read with gh": {
    ja: "GitHub の PR で見直してマージする（gh で読む）",
  },
  "No pull request: dg never calls gh, and the gate judges the work branch's tip": {
    ja: "PR を使わない：dg は gh を呼ばず、ゲートは作業ブランチの先端を判定する",
  },
};

/**
 * core が返すエラー・警告の決まった文の訳（trCoreMessage）。鍵は core の文の可変の部分（ID・項目名・値）を {0}・{1} にした形。
 * 範囲はファイルの冒頭のとおり、画面の操作に core が返すエラー・警告と dg serve の HTTP のエラー（server）で、設定の保存の拒否・本文の保存の拒否・
 * Plan と Run の警告・dg が Run を閉じた理由・読めないファイルの理由・作業中のチケットの Iteration の拒否と警告・Workflow と Core の固定の拒否・
 * 参照の拒否・属性の編集と受け入れ条件の印の拒否・Run を閉じた警告・書き込みの取り込みと push の警告とエラー・データのリモートがないときの警告・
 * データの置き場所が変わったときと履歴を共有しないときのエラー・git の失敗の枠の文・入口の拒否・
 * 途中の rebase のエラーと警告・dg の外の変更・書き込みのロック・自動で解いた競合・Run を閉じるときの使用量の警告・
 * git.data_remote を none にしたときの知らせと拒否を置く。表にない文（ファイルの冒頭の既知の例外を含む）は core の文のまま出す。
 * 鍵の {0} 以外の部分が core か server のソースにあることと、server の JSON のエラーの文がどれも鍵にあることは l10n.test.ts が確かめる（文言が変われば気づく）
 */
export const CORE_MESSAGES: CoreTextTable = {
  // 設定の保存の拒否（config.set・config.unset）
  "key is empty": { ja: "key が空" },
  "{0} cannot be set in personal settings": { ja: "{0} は個人の設定に書けない" },
  "This item is team-only. Drop --local and change the team's config.yaml": {
    ja: "チーム専用の項目。--local を外してチームの config.yaml を変える",
  },
  "Not in the schema. Items you can override: {0}": {
    ja: "スキーマにない項目。上書きできる項目：{0}",
  },
  "Invalid value for {0}": { ja: "{0} の値が正しくない" },
  "A value is required. Options: {0}": { ja: "値を省けない。選択肢：{0}" },
  "The config update does not match the schema": { ja: "config の更新がスキーマに合わない" },
  "Items that cannot be set in personal settings": { ja: "個人の設定に書けない項目" },
  // 接頭辞の拒否（config.set・config.branching.set）。理由の文は core が別に組むので、文の {1} として訳す（core の文を部品に分けない）
  "git.label_prefixes cannot use the prefix {0}: {1}": {
    ja: "git.label_prefixes は接頭辞 {0} に使えない：{1}",
  },
  "a branch with the same name exists, and git cannot hold both {0} and {1}/<id>-<value>": {
    ja: "同じ名前のブランチがあり、git は {0} と {1}/<id>-<value> を両方持てない",
  },
  // base の記録の警告（config.set・config.branching.set の git.base_branch を変えたとき）
  "Recorded the previous git.base_branch ({0}) as the base of the tickets in progress or in review that had none: {1}. To move one to another base, use dg ticket update <ticket> --base":
    {
      ja: "前の git.base_branch（{0}）を、作業中・レビュー中で base がなかったチケットの base として記録した：{1}。別の base に移すには dg ticket update <ticket> --base を使う",
    },
  // ブランチ戦略のモードを選んで書くときの拒否（config.branching.set。画面は選んだモードの値だけを渡すので、ほかのモードの値の拒否は届かない）
  "The values of the mode {0} do not make valid settings": {
    ja: "モード {0} の値は、正しい設定にならない",
  },
  "The values of the mode {0} would not read back as {1}": {
    ja: "モード {0} の値は、書いた後に {1} と読み取れない",
  },
  "Check {0} (dg config branching set --dry-run shows the values a mode writes)": {
    ja: "{0} を確かめる（dg config branching set --dry-run がモードの書く値を出す）",
  },
  "branching mode {0} needs at least one branch": {
    ja: "モード {0} にはブランチが 1 つ以上要る",
  },
  "Give at least one with {0}": { ja: "{0} で 1 つ以上渡す" },
  // 本文の保存の拒否（ticket.update の expected_body）
  "The body of {0} changed after it was read. Nothing was written. Read it again, then apply the change again":
    {
      ja: "{0} の本文は読んだ後に変わった。何も書いていない。読み直してから、変更をもう一度入れる",
    },
  // Plan の警告（plan.show）
  "{0} not found (deleted)": { ja: "{0} が見つからない（削除された）" },
  // Run の警告（run.list・metrics.show）
  "deguboard-local/{0}: {1}": { ja: "deguboard-local/{0}: {1}" },
  "Tickets {0} not found, so the Epic and Iteration of those Runs are unknown": {
    ja: "チケット {0} が見つからないので、その Run の Epic・Iteration は分からない",
  },
  // dg とフックが Run を閉じるときに書く error（run.ts。Run の結果の理由として出す。前の版が日本語で書いた error は表になく、そのまま出る）
  "Left open in another session (closed as left over from a session that ended)": {
    ja: "別のセッションで開いたままだった（落ちたセッションの残りとみなして閉じた）",
  },
  "No PR when the sub-agent ended": { ja: "サブエージェントが終わったとき PR がない" },
  "No commit pushed to the work branch after the Run started, when the sub-agent ended": {
    ja: "サブエージェントが終わったとき、Run の開始より後に作業ブランチへ push したコミットがない",
  },
  "No commit on the local work branch after the Run started, when the sub-agent ended": {
    ja: "サブエージェントが終わったとき、Run の開始より後にローカルの作業ブランチへのコミットがない",
  },
  "Still open when the session ended": { ja: "セッションが終わったとき開いたままだった" },
  "Returned to todo by ticket unclaim": { ja: "ticket unclaim で todo に戻した" },
  "Went back to todo during reconcile": { ja: "照合のとき todo に戻っていた" },
  "Became claimed by another actor during reconcile": {
    ja: "照合のとき、ほかの主体が claim していた",
  },
  "The reviewer ended without recording a result (write it with dg run review-result)": {
    ja: "見直し役が結果を記録せずに終わった（dg run review-result で書く）",
  },
  // 読めないファイルの理由（readDoc）
  "Cannot read the file": { ja: "ファイルを読めない" },
  "Cannot parse JSON": { ja: "JSON を読めない" },
  "Not a JSON object": { ja: "JSON のオブジェクトでない" },
  "Missing frontmatter (---) at the start": { ja: "先頭に frontmatter（---）がない" },
  "Missing the closing --- of the frontmatter": { ja: "frontmatter を閉じる --- がない" },
  "Cannot parse YAML": { ja: "YAML を読めない" },
  "Does not match the schema": { ja: "スキーマに合わない" },
  "The ID {0} in the file name differs from the id {1} inside": {
    ja: "ファイル名の ID {0} と中の id {1} が違う",
  },
  // 作業中のチケットの Iteration は active、の拒否と警告（IT-4・IT-2。core の work-iteration-judge.ts・work-iteration.ts）。
  // カードの移動（ticket.move）と属性の編集で Iteration を変えたとき（ticket.update）に返す（claim の経路の鍵も、作業に進める ticket.move が同じ拒否に届くので置く）。
  // 拒否の文は枠・Iteration の状態・できないこと・規則・出口を入れ子に引くので、可変の部分も下の鍵で訳す。
  // trCoreMessage は表の順に最初に合った鍵を使い、{0} はどんな文にも合うので、出口の文は長い形（and reopen・and start が続く）を短い形より先に置く
  "{0} is in {1} ({2}), so {3} ({4}). Ask a person which to do: {5}, and then try again": {
    ja: "{0} は {1}（{2}）にあるので、{3}（{4}）。どれにするかを人に聞いてから、やり直す：{5}",
  },
  "{0} is {1} and {2} is {3}, so {4} cannot be added to {5} ({6}). Ask a person which to do: {7}, and then try again":
    {
      ja: "{0} は {1} で {2} は {3} なので、{4} を {5} に入れられない（{6}）。どれにするかを人に聞いてから、やり直す：{7}",
    },
  "planned, and {0} is active": { ja: "planned で、{0} が active" },
  "closed, and {0} is active": { ja: "closed で、{0} が active" },
  "work on it cannot start": { ja: "作業を始められない" },
  "it cannot go back to work": { ja: "作業に戻せない" },
  "{0}, and --override does not pass this": { ja: "{0}。--override でも越えられない" },
  "a ticket in progress or in review must be in the active Iteration": {
    ja: "作業中か review のチケットは active の Iteration に入っていなければならない",
  },
  "move {0} into {1} ({2}), or close {3} (dg iteration close {4}) and reopen {5} (dg iteration reopen {6})":
    {
      ja: "{0} を {1} に移す（{2}）か、{3} を閉じて（dg iteration close {4}）{5} を再開する（dg iteration reopen {6}）",
    },
  "move {0} into {1} ({2}), or close {3} (dg iteration close {4}) and start {5} (dg iteration start {6})":
    {
      ja: "{0} を {1} に移す（{2}）か、{3} を閉じて（dg iteration close {4}）{5} を開始する（dg iteration start {6}）",
    },
  "move {0} into {1} ({2}), or close {3} (dg iteration close {4})": {
    ja: "{0} を {1} に移す（{2}）か、{3} を閉じる（dg iteration close {4}）",
  },
  "start {0} (dg iteration start {1}), or move {2} into the Iteration to work in ({3})": {
    ja: "{0} を開始する（dg iteration start {1}）か、{2} を作業する Iteration に移す（{3}）",
  },
  "move {0} into the Iteration to work in ({1}), or reopen {2} (dg iteration reopen {3})": {
    ja: "{0} を作業する Iteration に移す（{1}）か、{2} を再開する（dg iteration reopen {3}）",
  },
  "add it to {0}, the active Iteration ({1}), or close {2} (dg iteration close {3}) and start {4} (dg iteration start {5})":
    {
      ja: "active の Iteration の {0} に入れる（{1}）か、{2} を閉じて（dg iteration close {3}）{4} を開始する（dg iteration start {5}）",
    },
  "start {0} first (dg iteration start {1})": {
    ja: "先に {0} を開始する（dg iteration start {1}）",
  },
  "Started {0} (active)": { ja: "{0} を開始した（active）" },
  "{0} left {1}, because {2} is closed and a closed Iteration keeps only done and abandoned tickets. To plan it again, add it to another Iteration ({3})":
    {
      ja: "{0} を {1} から外した。{2} は閉じていて、閉じた Iteration には done と abandoned のチケットだけを残すため。計画し直すには、別の Iteration に入れる（{3}）",
    },
  // Workflow と Core の固定の拒否（core の permission.ts）。Status の選択（ticket.move）・属性の編集（ticket.update）・設定の保存（config.set・config.unset）が返す。
  // 主語（The Workflow・dg）・操作の句（what）・値の組（flow.decide: human_only など。訳さない）を入れ子に引く
  "{0}. workflow.yaml cannot change this value": {
    ja: "{0}。この値は workflow.yaml では変えられない",
  },
  "{0} limits {1} to a person ({2})": { ja: "{0} は {1}を人に限る（{2}）" },
  "{0} leaves {1} to an agent ({2})": { ja: "{0} は {1}をエージェントに任せる（{2}）" },
  "The conditions for {0} are not met: {1} (requires of {2})": {
    ja: "{0}の条件を満たさない：{1}（{2} の requires）",
  },
  "Ask a person to run the command (without --actor agent)": {
    ja: "人にコマンドを実行してもらう（--actor agent を付けずに）",
  },
  'A person can force it with --override "reason"': {
    ja: '人は --override "理由" で強制できる',
  },
  'To go ahead anyway, run the command from the dg CLI with --override "reason" (the board cannot pass it)':
    {
      ja: 'それでも進めるには、dg の CLI から --override "理由" を付けてコマンドを実行する（カンバンの画面からは渡せない）',
    },
  'Only a person can go ahead without them, with --override "reason"': {
    ja: '条件を満たさずに進められるのは人だけで、--override "理由" を付ける',
  },
  "The Workflow": { ja: "Workflow" },
  "moving {0} from {1} to {2}": { ja: "{0} を {1} から {2} に移すこと" },
  "moving {0} into or out of an Epic": { ja: "{0} を Epic に出し入れすること" },
  "moving {0} into or out of an Iteration": { ja: "{0} を Iteration に出し入れすること" },
  "changing the assignee of {0} from {1}": { ja: "{0} の担当を {1} から替えること" },
  "changing the team's setting {0}": { ja: "チームの設定 {0} を変えること" },
  "changing the team's settings {0}": { ja: "チームの設定 {0} を変えること" },
  "{0} has errors and cannot be read. See dg workflow validate": {
    ja: "{0} に誤りがあって読めない。dg workflow validate で確かめる",
  },
  // 参照の拒否（core の storage/store.ts の require。チケット・Epic・Iteration・Plan を開く・属性に選ぶときに返る）
  "ticket {0} not found": { ja: "チケット {0} が見つからない" },
  "epic {0} not found": { ja: "Epic {0} が見つからない" },
  "iteration {0} not found": { ja: "Iteration {0} が見つからない" },
  "plan {0} not found": { ja: "Plan {0} が見つからない" },
  // 属性の編集の拒否と警告（ticket.update。core の ticket.ts・model/labels.ts）
  "Epic {0} is closed, so tickets cannot be added": {
    ja: "Epic {0} は閉じているので、チケットを入れられない",
  },
  "Iteration {0} is closed": { ja: "Iteration {0} は閉じている" },
  "This would create a dependency cycle": { ja: "依存が循環する" },
  "depends_on would form a cycle with after in an open Plan: {0}. Remove that depends_on or change the after":
    {
      ja: "depends_on が開いた Plan の after と循環する：{0}。その depends_on を外すか、after を変える",
    },
  "The label {0} was merged into {1}, so {2} is written instead. Use {3} from now on": {
    ja: "ラベル {0} は {1} に統合されたので、代わりに {2} を書いた。これからは {3} を使う",
  },
  "The label {0} was merged into {1}, so {2} is used for the filter instead. Use {3} from now on": {
    ja: "ラベル {0} は {1} に統合されたので、代わりに {2} で絞り込んだ。これからは {3} を使う",
  },
  // 受け入れ条件の印の拒否（ticket.check。core の ticket.ts）
  "The body of {0} changed after it was read. Read it again, then check the items again": {
    ja: "{0} の本文は読んだ後に変わった。読み直してから、項目にもう一度印を付ける",
  },
  // 鍵に日本語を書かないので、節の日本語の名前（受け入れ条件）は {1} で受ける
  "The body of {0} has no ## Acceptance criteria (or ## {1}) section": {
    ja: "{0} の本文に ## Acceptance criteria（か ## {1}）の節がない",
  },
  "{0} has no items in its acceptance criteria": { ja: "{0} の受け入れ条件に項目がない" },
  "{0} has no acceptance criteria items numbered {1} (1 to {2})": {
    ja: "{0} の受け入れ条件に {1} 番の項目がない（1〜{2}）",
  },
  // Status の移動に付随して Run を閉じたことの警告（core の run.ts。where は this operation か reconcile）
  "Closed the implementation Run {0} of {1} with {2} (finished_at {3})": {
    ja: "{1} の実装の Run {0} を {2} で閉じた（finished_at {3}）",
  },
  "Closed the fix Run {0} of {1} with {2} (finished_at {3})": {
    ja: "{1} の手直しの Run {0} を {2} で閉じた（finished_at {3}）",
  },
  "{0}: the implementation Run {1} was already closed (another operation or another machine closed it first), so it is not closed in {2}":
    {
      ja: "{0}：実装の Run {1} は既に閉じていた（ほかの操作か別のマシンが先に閉じた）ので、{2}では閉じない",
    },
  "{0}: the fix Run {1} was already closed (another operation or another machine closed it first), so it is not closed in {2}":
    {
      ja: "{0}：手直しの Run {1} は既に閉じていた（ほかの操作か別のマシンが先に閉じた）ので、{2}では閉じない",
    },
  "this operation": { ja: "この操作" },
  reconcile: { ja: "照合" },
  // 書き込みの取り込みと push の警告とエラー（core の git/write.ts・git/repo.ts。画面の書き込みはどれもここを通る）。
  // 競合の文は戻し方（CONFLICT_REMEDY）を入れ子に引く。「cannot push ({0}). {1}」は「cannot push ({0})」より先に置く
  // （後ろの鍵は ) で終わるどの文にも合い、戻し方まで {0} に入れてしまう）
  "Committed the pending changes first": { ja: "まとめ待ちの変更を先にコミットした" },
  "Cannot fetch from the remote: {0}": { ja: "リモートから fetch できない：{0}" },
  "Conflicts with remote changes, so the change cannot be applied. {0}": {
    ja: "リモートの変更と競合するので、変更を入れられない。{0}",
  },
  "Conflicts with remote changes. The local commit is kept ({0}). {1}": {
    ja: "リモートの変更と競合する。手元のコミットは残した（{0}）。{1}",
  },
  "Conflicts with remote changes, so it cannot push ({0}). {1}": {
    ja: "リモートの変更と競合するので、push できない（{0}）。{1}",
  },
  "Conflicts with remote changes, so it cannot push ({0})": {
    ja: "リモートの変更と競合するので、push できない（{0}）",
  },
  "Conflicts: {0}": { ja: "競合：{0}" },
  'Do not choose yourself. Show each conflicted field with its local and remote values (data.conflict_fields of dg sync) and ask the human, as a choice, whether to take remote (the remote values) or local (the local values), then call dg sync --resolve <remote|local> once with the chosen side (only the conflicted fields take that side\'s value, and the taken and discarded values are returned in data.resolved. It is not chosen automatically even with --auto. See "When sync stops" in dg guide overview)':
    {
      ja: "自分では選ばない。競合した項目ごとに手元とリモートの値を示し（dg sync の data.conflict_fields）、remote（リモートの値）と local（手元の値）のどちらを取るかを選択肢で人に聞いてから、選んだ側で dg sync --resolve <remote|local> を 1 回呼ぶ（競合した項目だけがその側の値になり、取った値と捨てた値は data.resolved に返る。--auto でも自動では選ばない。dg guide overview の「When sync stops」を見る）",
    },
  "Cannot reach the remote, so your change was not applied and its commit was discarded. The pending changes committed before it stay locally, and the next dg sync sends them. Retry the same operation when the remote is reachable":
    {
      ja: "リモートに届かないので、変更は入れずにそのコミットを捨てた。先にコミットしたまとめ待ちの変更は手元に残り、次の dg sync が送る。リモートに届くようになったら同じ操作をやり直す",
    },
  "Cannot reach the remote, so your change was not applied and its commit was discarded. Retry the same operation when the remote is reachable":
    {
      ja: "リモートに届かないので、変更は入れずにそのコミットを捨てた。リモートに届くようになったら同じ操作をやり直す",
    },
  "Cannot push, so the commit is kept locally. The next dg sync sends it again ({0})": {
    ja: "push できないので、コミットを手元に残した。次の dg sync がもう一度送る（{0}）",
  },
  "The push was rejected {0} times, so the change could not be applied": {
    ja: "push が {0} 回拒否されたので、変更を入れられなかった",
  },
  "The push was rejected {0} times. The commit is kept locally and the next dg sync sends it again":
    {
      ja: "push が {0} 回拒否された。コミットは手元に残り、次の dg sync がもう一度送る",
    },
  "Could not push. The commit is kept locally and the next dg sync sends it again ({0})": {
    ja: "push できなかった。コミットは手元に残り、次の dg sync がもう一度送る（{0}）",
  },
  "Set user.name and user.email in git (used as the author of claims and records)": {
    ja: "git の user.name と user.email を設定する（claim と記録の作者に使う）",
  },
  "The data remote {0} (config's git.data_remote) is not in this clone, so the data cannot be fetched or pushed. Add it with git remote add {1} <URL of the data repository>, then run the command again":
    {
      ja: "データのリモート {0}（config の git.data_remote）がこのクローンにないので、データを fetch も push もできない。git remote add {1} <データのリポジトリの URL> で足してから、コマンドをもう一度実行する",
    },
  // git.data_remote に書いた URL を手元のリモートに結べなかったとき（core の model/remote-url.ts の dataRemoteMissingText）。
  // 足す名前がふさがっている・認証情報を含む、のそれぞれにエラーと警告（下の「済んだ操作の警告」の並び）がある
  "No remote of this clone points to {0} (config's git.data_remote), and dg did not add one because the name it would use ({1}, or the next numbered one) is already a remote with another URL that dg did not add, so the data cannot be fetched or pushed. Add it under another name with git remote add <name> {2}, then run the command again":
    {
      ja: "このクローンに {0}（config の git.data_remote）を指すリモートがなく、dg が足すときの名前（{1} か、その次の番号の名前）は dg の足していない別の URL のリモートなので、dg は足さなかった。データを fetch も push もできない。git remote add <name> {2} で別の名前で足してから、コマンドをもう一度実行する",
    },
  "No remote of this clone points to {0} (config's git.data_remote), and dg does not add a remote from a URL that carries credentials, so the data cannot be fetched or pushed. Write the URL without the credentials (dg config set git.data_remote {1}) and keep them in git's credential helper, then run the command again":
    {
      ja: "このクローンに {0}（config の git.data_remote）を指すリモートがなく、dg は認証情報を含む URL からリモートを足さない。データを fetch も push もできない。認証情報を除いた URL を書き（dg config set git.data_remote {1}）、認証情報は git の credential helper に置いてから、コマンドをもう一度実行する",
    },
  // 取り込んだ config がデータの置き場所を変えていたときのエラー（DATA_REMOTE_CHANGED。core の git/write.ts の stopIfDataRemoteChanged）。
  // 変わったもの（データのリモート・データのブランチ・両方）は core が句で入れるので、下の 3 つの鍵で入れ子に訳す
  "The config just fetched from {0} turned the data remote off (git.data_remote is none: the data is kept on each machine only), so nothing was pushed to {1}. Run the command again: it writes on this machine only, and nothing is fetched or pushed. Local commits are kept. If the team still shares the board on {2}, tell the human: dg config set git.data_remote <remote> --local points this clone back at it":
    {
      ja: "{0} から今取り込んだ config がデータのリモートをなしにした（git.data_remote が none：データはそれぞれのマシンだけに置く）ので、{1} には何も push しなかった。コマンドをもう一度実行する：このマシンだけに書き、fetch も push もしない。手元のコミットは残る。チームがまだ {2} でボードを共有しているなら、人に伝える：dg config set git.data_remote <remote> --local でこのクローンをそこに向け直せる",
    },
  "The config just fetched from {0} changed {1} to {2} (the data is moving), so nothing was pushed to {3}. Run the command again: it fetches from and pushes to {4}. Local commits are kept and are sent then":
    {
      ja: "{0} から今取り込んだ config が{1}を {2} に変えた（データを移している）ので、{3} には何も push しなかった。コマンドをもう一度実行する：{4} から fetch し、そこへ push する。手元のコミットは残り、そのとき送る",
    },
  "the data remote and the data branch": { ja: "データのリモートとデータのブランチ" },
  "the data remote": { ja: "データのリモート" },
  "the data branch": { ja: "データのブランチ" },
  // 手元とデータのリモートのブランチが履歴を共有しないときのエラー（DATA_HISTORY_UNRELATED。core の git/sync.ts。取り込む書き込みが止まる）
  'The local kanban and {0} share no history, and both hold data: {1} holds another kanban (for example, another repository\'s kanban in a shared data repository). Nothing was taken in or pushed, and the local commits are kept. Do not merge the two yourself; tell the human. To give this kanban its own branch on {2}, the human runs dg init --data-branch <branch> (for example deguboard-<repository>; it points this clone at that branch), then dg sync, then dg config set git.data_branch <branch> to record it for the team (see "Data in another repository" in dg guide overview)':
    {
      ja: "手元のカンバンと {0} は履歴を共有せず、どちらもデータを持つ：{1} は別のカンバンを持っている（たとえば、共有のデータのリポジトリにある別のリポジトリのカンバン）。何も取り込まず、push もしていない。手元のコミットは残る。2 つを自分でマージせず、人に伝える。このカンバンに {2} の専用のブランチを持たせるには、人が dg init --data-branch <branch> を実行し（たとえば deguboard-<repository>。このクローンをそのブランチに向ける）、次に dg sync、次に dg config set git.data_branch <branch> を実行してチームに記録する（dg guide overview の「Data in another repository」を見る）",
    },
  // git の失敗の枠の文（core の git/sync.ts・git/run.ts）。fetch と push の時間切れは上の警告とエラーの可変の部分に入るので入れ子に訳す。
  // 終了コードの後ろの git の出力（{2}）は訳さない。出力が空の形（: で終わる）も鍵にする
  "git {0} did not finish in {1} seconds": { ja: "git {0} が {1} 秒で終わらなかった" },
  "{0} {1} did not finish in time": { ja: "{0} {1} が時間内に終わらなかった" },
  "{0} failed (exit {1}): {2}": { ja: "{0} が失敗した（終了コード {1}）：{2}" },
  "{0} failed (exit {1}): ": { ja: "{0} が失敗した（終了コード {1}）" },
  // 入口の拒否（core の commands/define.ts・commands/local.ts・commands/context.ts・git/repo.ts）と、書き込みの検査の拒否
  // （storage/documents.ts・storage/store.ts・run/record.ts）。後ろに付くスキーマの検査の詳細（detail）は訳さない
  "Invalid input for {0}": { ja: "{0} の入力が正しくない" },
  "There is no command {0}": { ja: "{0} というコマンドはない" },
  "deguboard is not initialized. Run dg init": {
    ja: "deguboard が初期化されていない。dg init を実行する",
  },
  "git not found. Install git 2.30 or later": { ja: "git が見つからない。git 2.30 以降を入れる" },
  "{0} is not inside a Git repository. dg keeps the board in a Git repository: create one with git init (or move into an existing one), then run dg again":
    {
      ja: "{0} は Git のリポジトリの中にない。dg はボードを Git のリポジトリに置く：git init で作って（か、既にあるリポジトリに移って）から、dg をもう一度実行する",
    },
  "The update to {0} does not match the schema": { ja: "{0} の更新がスキーマに合わない" },
  "The location of personal settings is unknown": { ja: "個人の設定の場所が分からない" },
  "Cannot read the record of running Run {0} ({1})": {
    ja: "実行中の Run {0} の記録を読めない（{1}）",
  },
  "Running Run {0} not found": { ja: "実行中の Run {0} が見つからない" },
  // 名指ししたデータのリモートがないまま済んだ操作（読むだけ・手元にだけ書く）の警告（core の commands/define.ts）
  "The data remote {0} (config's git.data_remote) is not in this clone, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Add it with git remote add {1} <URL of the data repository>":
    {
      ja: "データのリモート {0}（config の git.data_remote）がこのクローンにないので、ここのデータは同期していない（fetch も push もせず、push するコマンドは止まる）。git remote add {1} <データのリポジトリの URL> で足す",
    },
  "No remote of this clone points to {0} (config's git.data_remote), and dg did not add one because the name it would use ({1}, or the next numbered one) is already a remote with another URL that dg did not add, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Add it under another name with git remote add <name> {2}":
    {
      ja: "このクローンに {0}（config の git.data_remote）を指すリモートがなく、dg が足すときの名前（{1} か、その次の番号の名前）は dg の足していない別の URL のリモートなので、dg は足さなかった。ここのデータは同期していない（fetch も push もせず、push するコマンドは止まる）。git remote add <name> {2} で別の名前で足す",
    },
  "No remote of this clone points to {0} (config's git.data_remote), and dg does not add a remote from a URL that carries credentials, so the data here is not synced (nothing is fetched or pushed, and commands that push stop). Write the URL without the credentials (dg config set git.data_remote {1}) and keep them in git's credential helper":
    {
      ja: "このクローンに {0}（config の git.data_remote）を指すリモートがなく、dg は認証情報を含む URL からリモートを足さない。ここのデータは同期していない（fetch も push もせず、push するコマンドは止まる）。認証情報を除いた URL を書き（dg config set git.data_remote {1}）、認証情報は git の credential helper に置く",
    },
  // 途中の rebase（core の git/rebase.ts・commands/define.ts）。書く操作はエラーで止まり、読む操作は警告を受ける。
  // 人が始めた rebase の文は、後ろに扱い方（REBASE_REMEDY）を付けるので入れ子に訳す
  "A rebase that an earlier dg left halfway (it was stopped or timed out) could not be aborted, so dg does not write. {0}":
    {
      ja: "前の dg が途中で残した rebase（止められたか時間切れになった）を中止できなかったので、dg は書き込まない。{0}",
    },
  "A rebase started outside dg is in progress in the deguboard worktree, so dg does not write. {0}":
    {
      ja: "dg の外で始めた rebase が deguboard の worktree で途中なので、dg は書き込まない。{0}",
    },
  "A rebase that an earlier dg left halfway (it was stopped or timed out) remains in the deguboard worktree, so what was read may be halfway. The next dg command that writes aborts it":
    {
      ja: "前の dg が途中で残した rebase（止められたか時間切れになった）が deguboard の worktree に残っているので、読んだものは途中の状態かもしれない。次に書き込む dg のコマンドが中止する",
    },
  "A rebase started outside dg is in progress in the deguboard worktree, so what was read may be halfway, and dg commands that write stop. {0}":
    {
      ja: "dg の外で始めた rebase が deguboard の worktree で途中なので、読んだものは途中の状態かもしれず、書き込む dg のコマンドは止まる。{0}",
    },
  'Do not continue or abort it yourself; tell the human. If the human is resolving a conflict by the steps in "When sync stops" in dg guide overview, they finish it with git rebase --continue in the deguboard worktree and make the current state the baseline with dg adopt. Otherwise they cancel it with git rebase --abort':
    {
      ja: "自分では続けも中止もせず、人に伝える。人が dg guide overview の「When sync stops」の手順で競合を解いているところなら、人が deguboard の worktree で git rebase --continue で終え、dg adopt で今の状態を基準にする。そうでなければ、人が git rebase --abort で取り消す",
    },
  // dg の外の変更（core の git/outside.ts・commands/define.ts。SY-7）。書く操作はエラー（message に戻し方、detail に変更の一覧）で止まり、
  // 読む操作は警告（一覧と戻し方）を受ける。一覧は「未コミットの変更・コミットごと・履歴の書き換え」を「. 」でつなぐので、
  // 後ろに続きのある形（. {1}）を続きのない形より先に置き、続きを入れ子に訳す。ファイルの並び（, で区切る）は CORE_MESSAGE_LISTS の印で項目ごとに訳す。
  // 「{0} (a dg change was reverted)」はこの括弧で終わるどの文にも合うので、一覧の鍵（Uncommitted changes）より後ろに置く
  "The data repository has changes made outside dg, so {0} does not write. {1}": {
    ja: "データのリポジトリに dg の外で行った変更があるので、{0} は書き込まない。{1}",
  },
  "The data repository has changes made outside dg ({0}). Write the data (.git/deguboard/) only with dg commands. {1}":
    {
      ja: "データのリポジトリに dg の外で行った変更がある（{0}）。データ（.git/deguboard/）は dg のコマンドだけで書く。{1}",
    },
  "Write the data (.git/deguboard/) only with dg commands. {0}": {
    ja: "データ（.git/deguboard/）は dg のコマンドだけで書く。{0}",
  },
  'Once you have confirmed that the changes outside dg are correct, take them in with dg adopt (it makes the current state the baseline after running the checks). Changes written by an older dg (an old VS Code extension or CLI) also look like outside changes, so in that case align the versions and then take them in with dg adopt. To discard them, the human reverts the uncommitted changes in the deguboard worktree with git restore --staged --worktree (delete added files; pending dg changes are reverted too), removes the commits made outside dg with git reset --keep {0}, and then makes the current state the baseline with dg adopt (for how agents handle this, see "Changes outside dg" in dg guide overview)':
    {
      ja: "dg の外の変更が正しいと確かめたら、dg adopt で取り込む（検査を回してから、今の状態を基準にする）。古い dg（古い VS Code 拡張か CLI）が書いた変更も外の変更に見えるので、そのときは版を揃えてから dg adopt で取り込む。捨てるときは、人が deguboard の worktree で未コミットの変更を git restore --staged --worktree で戻し（足したファイルは消す。まとめ待ちの dg の変更も戻る）、dg の外で作ったコミットを git reset --keep {0} で除いてから、dg adopt で今の状態を基準にする（エージェントの扱いは dg guide overview の「Changes outside dg」を見る）",
    },
  "Uncommitted changes: {0}. {1}": { ja: "未コミットの変更：{0}。{1}" },
  "Uncommitted changes: {0}": { ja: "未コミットの変更：{0}" },
  'Commit {0} "{1}": {2}. {3}': { ja: "コミット {0}「{1}」：{2}。{3}" },
  'Commit {0} "{1}": {2}': { ja: "コミット {0}「{1}」：{2}" },
  "The baseline commit {0} is not an ancestor of the current HEAD (history was discarded or rewritten outside dg)":
    {
      ja: "基準のコミット {0} が今の HEAD の祖先でない（dg の外で履歴が捨てられたか書き換えられた）",
    },
  "{0} (a dg change was reverted)": { ja: "{0}（dg の変更が戻された）" },
  "(no file changes)": { ja: "（ファイルの変更なし）" },
  // 書き込みのロックを待ち切れなかったエラー（core の git/lock.ts）。{2} はロックを確かめられなかった理由（OS のエラーの文で、訳さない）
  "Another dg is writing ({0}). If it is left over, delete it (also {1}.break). {2}": {
    ja: "ほかの dg が書き込んでいる（{0}）。残ったままのものなら消す（{1}.break も）。{2}",
  },
  "Another dg is writing ({0}). If it is left over, delete it (also {1}.break)": {
    ja: "ほかの dg が書き込んでいる（{0}）。残ったままのものなら消す（{1}.break も）",
  },
  // 取り込みで自動で解いた競合の知らせ（core の git/sync.ts。SY-4）。書き込みの結果の形と、dg sync の形（data.resolved を案内する）。
  // 項目の並び（; で区切る）は CORE_MESSAGE_LISTS の印で項目ごとに訳す
  "Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken): {0}.":
    {
      ja: "競合ではなく、自動で解いた（両側が同じ状態に着き、それに付く時刻だけが違うので、早いほうの時刻を採った）：{0}。",
    },
  "Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken; full values in data.resolved): {0}.":
    {
      ja: "競合ではなく、自動で解いた（両側が同じ状態に着き、それに付く時刻だけが違うので、早いほうの時刻を採った。値の全体は data.resolved）：{0}。",
    },
  "{0} {1} (taken {2}, discarded {3})": { ja: "{0} の {1}（採った値 {2}、捨てた値 {3}）" },
  // Run を閉じるときに会話記録から使用量と待ちを取れなかった警告（core の run.ts が「Run <ID>: 」を付け、中の文は agents/index.ts と
  // agents/adapters/ が書く）。「Run {0}: {1}」は中の文の鍵（Run {0} not found in …）より先に置く
  // （後ろの鍵は「Run r1: Run r1 not found in …」の全体にも合い、ID に「r1: Run r1」を入れてしまう）
  "Run {0}: {1}": { ja: "Run {0}: {1}" },
  "There is no Adapter for agent {0} (only {1} can be imported). Usage is left as null": {
    ja: "agent {0} の Adapter がない（取り込めるのは {1} だけ）。使用量は null のまま",
  },
  "metrics.read_transcripts is false, so the conversation record is not read. Usage is left as null":
    {
      ja: "metrics.read_transcripts が false なので、会話記録を読まない。使用量は null のまま",
    },
  "DEGUBOARD_NO_TRANSCRIPTS is set, so the conversation record is not read. Usage is left as null":
    {
      ja: "DEGUBOARD_NO_TRANSCRIPTS が設定されているので、会話記録を読まない。使用量は null のまま",
    },
  "Cannot read the waits from the {0} conversation record ({1}). waited_seconds is left as null": {
    ja: "{0} の会話記録から待ちを読めない（{1}）。waited_seconds は null のまま",
  },
  "Cannot read the {0} conversation record ({1}). Usage is left as null": {
    ja: "{0} の会話記録を読めない（{1}）。使用量は null のまま",
  },
  "The Claude Code conversation record has no session {0} for Run {1} (the record is on another machine, or it was deleted). Usage is left as null":
    {
      ja: "Claude Code の会話記録に、Run {1} のセッション {0} がない（記録が別のマシンにあるか、消された）。使用量は null のまま",
    },
  "Run {0} not found in the Claude Code conversation record. Usage is left as null": {
    ja: "Claude Code の会話記録に Run {0} が見つからない。使用量は null のまま",
  },
  "The Claude Code conversation record has an input of an unknown form, so the waits are not counted. waited_seconds of Run {0} is left as null":
    {
      ja: "Claude Code の会話記録に知らない形の入力があるので、待ちを数えない。Run {0} の waited_seconds は null のまま",
    },
  "The Claude Code conversation record has no responses in the period of Run {0}. Usage is left as null":
    {
      ja: "Claude Code の会話記録に、Run {0} の期間の応答がない。使用量は null のまま",
    },
  "Cannot read the file in the conversation record location of Run {0} (deguboard-local/transcripts/) (the record is on another machine, or it was deleted). Usage is left as null":
    {
      ja: "Run {0} の会話記録の場所（deguboard-local/transcripts/）のファイルを読めない（記録が別のマシンにあるか、消された）。使用量は null のまま",
    },
  "Cannot read the file in the conversation record location of Run {0} (deguboard-local/transcripts/). Usage is left as null":
    {
      ja: "Run {0} の会話記録の場所（deguboard-local/transcripts/）のファイルを読めない。使用量は null のまま",
    },
  "Run {0} not found in the Codex conversation record. Usage is left as null": {
    ja: "Codex の会話記録に Run {0} が見つからない。使用量は null のまま",
  },
  "The Codex conversation record has no usage (token_count) in the period of Run {0}. Usage is left as null":
    {
      ja: "Codex の会話記録に、Run {0} の期間の使用量（token_count）がない。使用量は null のまま",
    },
  "Cannot get {0} from the Codex conversation record. Left as null": {
    ja: "Codex の会話記録から {0} を取れない。null のまま",
  },
  "Run {0} not found in the Copilot session record. Usage is left as null": {
    ja: "Copilot のセッションの記録に Run {0} が見つからない。使用量は null のまま",
  },
  "The Copilot session record has no usage (session.usage_record) in the period of Run {0}. Usage is left as null":
    {
      ja: "Copilot のセッションの記録に、Run {0} の期間の使用量（session.usage_record）がない。使用量は null のまま",
    },
  "Cannot get {0} from the Copilot session record. Left as null": {
    ja: "Copilot のセッションの記録から {0} を取れない。null のまま",
  },
  // git.data_remote を none にしたときの知らせと拒否（config.set。core の commands/data-remote-none.ts）。{0} の none は値なので訳さない。
  // 共有に戻すコマンド（run {1}）のうち、チームの値に添える括弧の説明は下の鍵で入れ子に訳す
  "The board's data stays on this machine: dg does not fetch or push it (git.data_remote is {0}), and work branches and pull requests still use the code's remote. git push --all and git push --mirror still send the local deguboard branch to a remote, so do not use them in this repository. To share the board later, run {1}, then dg sync: the whole history of the data, including the Run records, is pushed":
    {
      ja: "ボードのデータはこのマシンだけに置く：dg は fetch も push もしない（git.data_remote が {0}）。作業ブランチと PR はコードのリモートを使い続ける。git push --all と git push --mirror は手元の deguboard ブランチをリモートへ送るので、このリポジトリでは使わない。後でボードを共有するには、{1} を実行してから dg sync を実行する：Run の記録を含むデータの履歴が丸ごと push される",
    },
  "dg config set git.data_remote \"\" (the code's remote; or a remote's name or the data repository's URL)":
    {
      ja: 'dg config set git.data_remote ""（コードのリモート。リモートの名前かデータのリポジトリの URL でもよい）',
    },
  "This clone no longer fetches or pushes the board's data, but the team's board is still on {0} (the data branch there is not deleted): a claim made here does not keep the others from claiming the same ticket, and what is written here does not reach them. To share again, run {1}, then dg sync: it takes in the team's changes and pushes what was committed here meanwhile":
    {
      ja: "このクローンはボードのデータを fetch も push もしなくなったが、チームのボードは {0} に残っている（そこのデータのブランチは消していない）：ここでの claim は、ほかの人が同じチケットを claim するのを止めず、ここで書いたものはほかの人に届かない。もう一度共有するには、{1} を実行してから dg sync を実行する：チームの変更を取り込み、その間にここでコミットしたものを push する",
    },
  "The team's git.data_remote cannot be {0}: the board's data branch is on {1}, and the clones that sync with it would stop syncing without a word":
    {
      ja: "チームの git.data_remote は {0} にできない：ボードのデータのブランチが {1} にあり、そこと同期するクローンが黙って同期をやめてしまう",
    },
  "To keep the data on this machine only from now on, set it for this clone alone: dg config set git.data_remote {0} --local. The data branch already on the remote stays there; deleting it is a person's decision (git push <remote> --delete <branch>)":
    {
      ja: "これからデータをこのマシンだけに置くには、このクローンだけに設定する：dg config set git.data_remote {0} --local。リモートに既にあるデータのブランチは残る。消すかどうかは人が決める（git push <remote> --delete <branch>）",
    },
  // 認証情報を含む URL を git.data_remote に書く config.set の拒否（core の commands/setup.ts の rejectRemoteCredentials）
  "git.data_remote cannot hold a URL that carries credentials (a user name and token or password before @): the config is a plain file, and the team's one is shared with everyone who can read the data":
    {
      ja: "git.data_remote には、認証情報（@ の前の利用者名とトークンかパスワード）を含む URL を書けない：config は平文のファイルで、チームの config はデータを読める全員に共有される",
    },
  "Write the URL without them ({0}) and keep the credentials in git's credential helper, or use an SSH URL":
    {
      ja: "認証情報を除いた URL（{0}）を書き、認証情報は git の credential helper に置くか、SSH の URL を使う",
    },
  // dg serve の HTTP のエラー（packages/server/src/app.ts・static.ts。画面は client/http.ts の ClientError で出す）
  "Refused a request for the host name {0}. dg serve accepts only localhost, an IP address, or the name given with --host":
    {
      ja: "ホスト名 {0} への要求を断った。dg serve が受け入れるのは localhost・IP アドレス・--host で指定した名前だけ",
    },
  "Refused a request from the origin {0}. dg serve accepts only requests from its own origin": {
    ja: "オリジン {0} からの要求を断った。dg serve が受け入れるのは自分のオリジンからの要求だけ",
  },
  "Refused a POST with the content type {0}. Send application/json": {
    ja: "Content-Type が {0} の POST を断った。application/json で送る",
  },
  "Refused a request whose URL cannot be read: {0}": {
    ja: "URL を読めない要求を断った: {0}",
  },
  "The request body is not JSON": { ja: "要求の本文が JSON ではない" },
  "No API at {0}": { ja: "{0} という API はない" },
  "The request body is too large": { ja: "要求の本文が大きすぎる" },
  // 同じ Status への移動の拒否（ticket.move）。「 is already 」を含むどの文にも合うので、表の最後に置く
  "{0} is already {1}": { ja: "{0} は既に {1}" },
};

/**
 * CORE_MESSAGES の鍵のうち、可変の部分が core の並べた一覧（項目の数が決まらず 1 つの鍵にできない）であるもの。
 * arg はその部分の番号、separator は core が項目をつなぐ区切り。trCoreMessage はここに挙げた部分だけを区切りで切って項目ごとに訳す。
 * ほかの可変の部分（コミットの題のような人の値）と表にない文（git の出力）は切らない：切れ端が広い鍵（{0} (a dg change was reverted) など）に
 * 合うと、英語と日本語の混ざった文になる
 */
export const CORE_MESSAGE_LISTS: Readonly<Record<string, { arg: number; separator: string }>> = {
  "Uncommitted changes: {0}. {1}": { arg: 0, separator: ", " },
  "Uncommitted changes: {0}": { arg: 0, separator: ", " },
  'Commit {0} "{1}": {2}. {3}': { arg: 2, separator: ", " },
  'Commit {0} "{1}": {2}': { arg: 2, separator: ", " },
  "Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken): {0}.":
    { arg: 0, separator: "; " },
  "Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken; full values in data.resolved): {0}.":
    { arg: 0, separator: "; " },
};

/**
 * dg の既定の値の訳（shownDefault・shownDefaultText・storedDefault。UI-11）。鍵は core が持つ既定の文そのもので、値は表示言語ごとの訳。
 * 画面は値が既定と同じときか、既定そのものを添えるとき（「既定は …」）だけここを引くので、書き換えた値は鍵と同じ文でない限り訳さず、訳のない言語では既定の文のまま出す。
 * 既定の値を訳して出す項目は、ここに鍵を足すだけでよい（判定と引き方は l10n.ts の 1 か所）。
 * 優先度の判断基準（config の priority.*）と振り返りの既定の観点（retro.perspectives）の名前と問いは core が英語で持つので、日本語の訳を置く
 * （名前と問いの両方が既定のままの観点だけを訳す。判定は l10n.ts の isDefaultPerspective）。
 * ラベルの軸の候補の説明（core の LABEL_AXIS_CANDIDATES）も英語で持つので日本語の訳を置く（名前と説明が候補のままの軸だけを訳す。
 * 判定は設定画面の shownLabelAxes。軸の名前は ID なので訳さない）。
 * Run の step の表示名と Status の既定の表示名は core が英語で持つので日本語の訳を置く（判定は l10n.ts の shownWorkflow）。
 * 鍵が core の既定の文にあることは l10n.test.ts が確かめる
 */
export const DEFAULT_VALUES: CoreTextTable = {
  // priority.high
  "User-visible bugs, documents that mislead users, exploitable vulnerabilities, license omissions, failing checks, and anything blocking other tickets":
    {
      ja: "利用者に見える不具合・利用者を誤らせる文書・悪用できる脆弱性・ライセンスの漏れ・検査が通らない・ほかのチケットを止めている",
    },
  // priority.medium
  "New features and improvements, missing or unstable tests, inconsistencies in internal docs, convention violations that do no harm yet, and dependencies that are far out of date":
    {
      ja: "機能の追加と改善・テストの抜けと不安定なテスト・内部の文書の食い違い・今は害のない規約違反・大きく古い依存",
    },
  // priority.low
  "Unused code and dependencies, duplicated settings, inconsistent wording, and investigation and study that are not urgent":
    {
      ja: "使われていないコードと依存・設定の重複・言い回しの揺れ・急がない調査と検討",
    },
  // retro.perspectives.scale（名前・問い）
  Scale: { ja: "規模" },
  "How large was the Iteration (tickets, changed lines, tokens, and lead time), and where did the work go?":
    {
      ja: "Iteration はどれだけの大きさだったか（チケット・変更行・トークン・リードタイム）。作業はどこに向かったか",
    },
  // retro.perspectives.outcome
  Outcome: { ja: "成果" },
  "Was the goal met? What was finished, dropped, and carried over?": {
    ja: "目標は達成できたか。終えたもの・やめたもの・持ち越したものは何か",
  },
  // retro.perspectives.review
  "Review effectiveness": { ja: "見直しの効き目" },
  "Did the review find defects before the merge and converge in few rounds?": {
    ja: "見直しは不具合をマージの前に見つけ、少ない回数で収束したか",
  },
  // retro.perspectives.spec
  "Spec quality": { ja: "仕様の質" },
  "Did the tickets (acceptance criteria and scope) draw out a deliverable that passes without rework?":
    {
      ja: "チケット（受け入れ条件と範囲）は、作り直しなしで通る成果を引き出せたか",
    },
  // retro.perspectives.slicing
  Slicing: { ja: "分け方" },
  "Was the work divided into sizes and boundaries that can advance side by side without colliding?":
    {
      ja: "作業は、互いにぶつからずに並べて進められる大きさと境目に分けられたか",
    },
  // retro.perspectives.stability
  "Agent stability": { ja: "エージェントの安定" },
  "Did the agents' work finish stably, without failures, interruptions, or retries?": {
    ja: "エージェントの働きは、失敗・中断・やり直しなく安定して終わったか",
  },
  // retro.perspectives.cost
  Cost: { ja: "コスト" },
  "Where were time and tokens spent, and were they worth the outcome?": {
    ja: "時間とトークンはどこに使われ、成果に見合っていたか",
  },
  // retro.perspectives.improvement
  "Improvement tracking": { ja: "改善の追跡" },
  "Was the Try of the previous retrospective finished, and did the numbers it aimed at move?": {
    ja: "前の振り返りの Try は終わり、ねらった数字は動いたか",
  },
  // ラベルの軸の候補の説明（core の LABEL_AXIS_CANDIDATES）：area・kind・impact・platform・audience
  "Which part of the product the ticket touches": { ja: "チケットが製品のどの部分を触るか" },
  "What kind of change the ticket makes": { ja: "チケットがどんな種類の変更をするか" },
  "What reaches the users of the product": { ja: "製品の利用者に何が届くか" },
  "Which environment the ticket is about": { ja: "チケットがどの環境の話か" },
  "Who the change is for": { ja: "誰のための変更か" },
  // Run の step の表示名（core の RUN_STEPS）
  Investigate: { ja: "調査" },
  Implement: { ja: "実装" },
  Review: { ja: "見直し" },
  Fix: { ja: "手直し" },
  Merge: { ja: "マージ" },
  // Status の既定の表示名（core の DEFAULT_LABELS）。Review は step の表示名と同じ鍵なので、同じ「見直し」で出る
  Todo: { ja: "未着手" },
  "In Progress": { ja: "作業中" },
  Done: { ja: "完了" },
  Abandoned: { ja: "中止" },
};
