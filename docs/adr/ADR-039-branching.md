# ADR-039 base はチケットごとに持ち、優先順で決めて claim で記録する（ブランチ戦略のモードは github-flow と feature の 2 つ）

- ステータス：承認

## 要約

base（作業ブランチの元で、マージの向き先になるブランチ）は、リポジトリに 1 つではなくチケットごとに持つ。claim が、チケットの指定＞Epic の base＞Iteration の base＞既定（`git.base_branch`）の順で最初にあるものを選び、チケットに記録する。ラベルは base を決めない。記録した base は、後で config・Epic・Iteration を変えても動かない。作業ブランチを切る元も、品質ゲート・マージ・照合・片付けの判定も、記録した base で行う。ブランチ戦略のモードは dg が 2 つ持ち、config の `git.branching.mode` で選ぶ：github-flow（既定）と、Epic か Iteration（`git.branching.unit`）ごとの `feature/<ID>` にチケットを集める feature。feature では、作業ブランチを切る claim が、base の書いていない単位の Epic・Iteration にその名前を base として書いて作る。人が書いた base が先で、claim が書いた base はモードを戻しても残る。積み上げる PR は、前のチケットの作業ブランチを base に指定して表し、前のチケットが done になったら、照合が後のチケットの base を前の base へ付け替える。マージの方法は base で変えず、`merge.method` の 1 つにする。作業ブランチの名前はいつも `<id>-<値>` で、接頭辞を付けない。長く続くブランチどうしの統合は、専用の欄を持つチケットで進める（[ADR-040](ADR-040-promote.md)）。

## 背景

base は config の `git.base_branch` の 1 つだけで、どのチケットもそこから作業ブランチを切り、そこへマージする前提だった。feature ブランチに集めてから統合する進め方、release ブランチへの hotfix、develop と main を分ける進め方では、チケットによって向き先が違い、1 つの値では表せない。

## 決定

### base はチケットが持ち、優先順で決める

- チケットは `base`（ブランチ名）と `base_from`（決めた出どころ）を持つ。Epic と Iteration も `base` を持てる
- チケットの指定（`--base`）＞Epic の base＞Iteration の base＞既定の順に見て、最初にあるものを使う。チケットのラベルは見ない
- 前の版がラベルの決まり（`git.label_bases`）から記録した `base_from: label` は、記録した base としてそのまま読む（`BASE_SOURCES` に読むためだけに残す）
- 決めるのは git もファイルも読まない関数（`packages/core/src/model/ticket-base.ts` の `decideTicketBase`）で、組み合わせはそのテストが正本。項目の形はスキーマ（`packages/core/src/model/`）が正本

### claim で記録し、後から動かさない

- claim が、そのときの値で決めた base と出どころをチケットに書く。後で config・Epic・Iteration の base を変えても、記録は変わらない。変えるのは `dg ticket update --base` と、積み上げた作業の付け替え（下）だけ
- todo に戻すと、決まりから記録した base は消え、次の claim が決め直す。チケットの指定は残る
- 既定（`git.base_branch`）を変える書き込みは、base の記録がない作業中のチケットに、前の値を同じコミットで書き込む

### 切る元と判定は、記録した base で行う

- claim は記録した base の先端から作業ブランチと worktree を切る。品質ゲート・マージ・照合・マージの後の片付けとローカルの base の早送りは、どれもそのチケットの base を読む。base の記録がないチケットは、既定を base として読む
- リポジトリは base を持たない。base を読む git の関数は、base を決めた repo（`packages/core/src/git/repo.ts` の `BaseRepo`）だけを受け、コマンドはチケットから作って渡す（`packages/core/src/commands/ticket-base.ts` の `repoOfTicket`）

### Epic・Iteration の base は、最初の claim が作って記録する

- 出どころが Epic・Iteration の base がコードのリモートにないとき、その base を使う最初の claim が、既定の base の先端から作って push し、Epic・Iteration の `base_created` に記録する。既にあるブランチは使うだけで、記録しない
- 作れないときは claim を拒む（細部は `dg ticket claim --help`）。チケットの指定と既定の base は作らない
- 作るかを決めるのは git を読まない関数（`packages/core/src/commands/base-create-judge.ts` の `decideBaseCreation`）で、組み合わせはそのテストが正本

### 積み上げた作業は、前のチケットが done になったら照合が付け替える

- 前のチケットの作業ブランチを、後のチケットの base に指定できる。claim はその先端から切り、PR はそのブランチへ向ける
- 照合（`dg sync`）は、done のチケットの作業ブランチを base にしている終わっていないチケットの base を、前のチケットの base に書き換え、PR の向き先を変えてから、新しい base を作業ブランチへ merge で取り込む。競合したら何も取り込まずに警告する。出どころ（`base_from`）は変えない
- 前のチケットのマージは、終わっていないチケットが base にしている作業ブランチを消さない。消すのは、付け替えた後の照合
- 付け替えるかを決めるのは git を読まない関数（`packages/core/src/commands/reconcile-judge.ts` の `decideBaseRetargets`）で、組み合わせはそのテストが正本。進まなかった手順の扱いは `dg sync --help`

### 作業ブランチの名前に接頭辞を付けない

- 作業ブランチの名前はいつも `<id>-<値>`。ラベルで名前の前に接頭辞を付ける決まりは持たず、`--branch` の値は `/` を拒む
- 前の版がラベルの決まり（`git.label_prefixes`）から記録した `<接頭辞>/<id>-<値>` は、記録した名前としてそのまま読む

### マージの方法は base で変えない

- `--method` を省いた `dg pr merge` は、どの base へも `merge.method` でマージする。統合チケットだけは、この設定に関わらずマージコミットで入れる（[ADR-040](ADR-040-promote.md)）
- PR を使わない形の `dg merge` は、統合チケットも含めて squash だけを作り、`merge.method` を見ない
- 決めるのは `packages/core/src/model/merge-method.ts` の `decideMergeMethod` で、組み合わせはそのテストが正本

### ブランチ戦略のモードは github-flow と feature の 2 つで、config が選ぶ

- モードはチームの config の `git.branching.mode`、feature の単位（Epic か Iteration）は `git.branching.unit` で選ぶ
- feature では、作業ブランチを切る claim だけが、チケットの単位から `feature/<ID>`（名前の形は固定）を導く。人が書いた base（チケットの指定・Epic・Iteration。単位でないほうも含む）が先で、導いた base はどれもないときだけ、既定の前に使う
- 導いた base を使う claim は、その名前を単位の Epic・Iteration の `base` に書く。後のチケットは書いてある base として読むので、モードを戻しても同じブランチに集まる。ブランチの作成と記録は、人が書いた base と同じ（上の節）
- 導くかを決めるのは git を読まない関数（`packages/core/src/model/ticket-base.ts` の `derivedBaseOf`）、Epic・Iteration に何を書くかは `packages/core/src/commands/base-create-judge.ts` の `decideGroupBaseWrite` で、組み合わせはそれぞれのテストが正本。導かない場合は `dg ticket claim --help`、モードのコマンドは `dg config branching --help`

## 理由

- チケットごとに持つのは、向き先がチケットの性質（どの機能のまとまりか・どのリリースへの修正か）で決まるため。リポジトリやブランチ戦略の単位では、hotfix と通常の作業が同じ時期に並ぶことを表せない
- 出どころをチケットの指定・Epic・Iteration にするのは、向き先を決める単位が、すでにあるチケットのまとまりと重なるため。feature ブランチは Epic、release ブランチは Iteration に当たり、新しい概念を足さずに書ける。hotfix のような例外の 1 枚は、チケットの指定で書く
- 細かい単位を先に見るのは、広い決まりの例外を狭い側で書けるようにするため
- claim で記録するのは、作業ブランチを切った元と、マージの向き先を同じにするため。作業の途中で決まりが変わって向き先だけが動くと、別のブランチから切った変更を、関係のないブランチへ入れることになる。既定を変える書き込みが前の値を書き込むのも、記録する前の版で claim したチケットを、変えた後の既定へ動かさないため
- リポジトリから base を外して base を決めた repo の型に分けるのは、判定を 1 つでも既定の base のまま残すと、チケットの base へマージした変更を照合が見つけない・別の base との差分で検査を選ぶ、という食い違いが黙って起きるため。型で分ければ、どのチケットの base で読むかを決めていない呼び出しはコンパイルで止まる
- 出どころも記録するのは、todo に戻したときに、人が付けた指定（残す）と決まりからの記録（決め直す）を見分けるため
- Epic・Iteration の base を claim が作るのは、feature ブランチや release ブランチが、そのまとまりの作業を始めるときに初めて要るブランチで、Epic・Iteration に名前を書いた人の意図が「ここへ集める」と決まっているため。手で作る 1 手を忘れると、切る元のない作業ブランチと向き先のない PR ができる。チケットの指定と既定の base は、いくつものまとまりが長く共有するブランチ（release/1.x・develop）で、名前の誤りを黙って新しいブランチにしないよう、作らない
- 作ったことを記録するのは、統合の後に dg が消してよいブランチを、人が用意したブランチと見分けるため。記録のないブランチは dg が消さない
- 作れないときに claim を止めるのは、base のないまま始めると、起点の記録のない作業ブランチになり、照合とマージの判定が不明のまま進むため
- 積み上げた作業の base を照合が付け替えるのは、前の作業ブランチがマージの後に消え、後のチケットが切る元もマージの向き先もなくすため。前の変更は前の base に入ったので、後のチケットの行き先は前の base になる。ブランチを消す前に PR の向き先を変えるのは、向いているブランチを先に消すと GitHub がその PR を閉じるため。マージがブランチを残して照合に任せるのも同じ理由で、マージの中で付け替えないのは、base を書き換える判定と手順を照合の 1 か所に置くため
- merge で取り込むのは、push 済みの作業ブランチの履歴を書き換えず、見直した SHA を残すため（base を取り込んだだけのマージコミットは、前の見直しを数える）。squash でマージされた前の変更は両側で同じ中身なので、merge でも競合しない。競合を照合が解かないのは、どちらの変更を残すかを決められるのが、その作業を知る側だけのため
- 作業ブランチの名前を `<id>-<値>` の 1 つの形にするのは、ブランチからチケットを ID で探せ、claim した人やエージェントで名前の形が揃うため
- マージの方法を base で変えないのは、履歴を残したいのが長く続くブランチどうしの統合だけで、それは統合チケットかどうかで決まり、base の名前を見なくてよいため。`dg merge` が `merge.method` を見ないのは、`dg pr merge` だけに効く値として約束してきたため
- モードを github-flow と feature の 2 つにするのは、チームが選ぶ進め方が「既定の base へ直接入れる」か「まとまりごとのブランチに集めてから統合する」かのどちらかにほぼ収まり、後者は Epic・Iteration・統合チケットという今あるまとまりだけで表せるため
- feature をモードとして持つのは、Epic・Iteration を作るたびに人が base の名前を書く進め方では、書き忘れたまとまりのチケットが黙って既定の base へ向かうため
- 導いた名前を claim が Epic・Iteration の base に書くのは、モードを変えた後も、始めたまとまりの作業を同じブランチに集め続けるため。書いておけば、後の claim・画面・統合の勧めは、人が書いた base と同じ 1 つの読み方で済む
- 人が書いた base を導いた base より先に見るのは、書いた値がそのまとまりの向き先を名指しした意図で、導いた名前はモードの既定に過ぎないため。単位でないほうに書いた base も同じで、release ブランチへ入れる Iteration の作業を、Epic の feature ブランチへ黙って向けない
- 作業ブランチを切る claim だけが導くのは、ブランチを作るのがその claim だけで、作れない操作が導くと、ないブランチを base に記録するため
- 単位を 1 つだけ選ぶのは、両方に feature ブランチを作ると、Epic と Iteration の両方に入るチケットの向き先が 2 つになり、どちらへ統合するかを決める規則が要るため

## 採らなかった案

- **ブランチ戦略を dg に組み込まず、モードを記録しない値の呼び名にする（前の判断）**：base を書き忘れたまとまりのチケットが、黙って既定の base へ向かった（上の理由）。戦略を 2 つに絞ったので、組み込んでも選択肢がチームごとの違いを吸えない問題は残らない
- **git-flow・環境ブランチなど、ほかの戦略もモードとして持つ（`git.branching.mode: git-flow`）**：戦略の名前は同じでも、ブランチの名前・統合の向き・hotfix の扱いはチームごとに違い、選択肢がその違いを吸えない。release ブランチや hotfix の 1 枚は、今の出どころで書ける（上の理由）
- **feature ブランチの名前をチームが決める（`feature/<slug>` や接頭辞の設定）**：決める項目が増え、ブランチからまとまりを ID で引けなくなる。別の名前は、人が base に書けば先に使う
- **導いた base を Epic・Iteration に書かず、claim のたびに導く**：モードを戻した後のチケットだけが既定の base へ向かい、1 つのまとまりの変更が 2 つのブランチに分かれる
- **base を記録せず、判定のたびに決め直す**：config・Epic・Iteration を変えると、作業中のチケットの向き先がその場で動き、切った元とも PR の向き先とも食い違う。どの値で判定したかも後から追えない
- **ラベルの決まりで base を決め（`git.label_bases`）、作業ブランチに接頭辞を付ける（`git.label_prefixes`。`hotfix/t12-x`）**：戦略を 2 つに絞った（上の決定）ので、ラベルごとに向き先を分ける決まりも、git-flow の `hotfix/` のような名前に合わせる決まりも要らない。例外の 1 枚はチケットの指定で書ける
- **積み上げた作業を、前のチケットのマージの後に rebase で付け替える**：push 済みのブランチを force push で書き換え、見直した SHA が消えて見直しをやり直す。作業中の worktree とも食い違う
- **`--branch` の値に `/` を許し、接頭辞を claim する側が書く**：名前の形が揃わず、`feat/x` のように ID のない名前や、ID が先頭にない名前を受けることになる
- **base の名前のパターンごとの決まり（`merge.base_methods`）でマージの方法を選ぶ**：戦略を 2 つに絞ったので、向き先ごとに方法を分ける決まりは要らない。統合の履歴は統合チケットのマージコミットで残り、例外の 1 回は `--method` で選べる
