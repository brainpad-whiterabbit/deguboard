# ADR-040 長く続くブランチの統合と backport は、それぞれ専用の欄を持つチケットで進め、起票は dg next が勧めて人が承認する

- ステータス：承認

## 要約

長く続くブランチどうしの統合（feature/x → main、develop → main）は、`promote: { from, to }` を持つ統合チケットで進め、from をそのまま作業ブランチ、to を base にする。統合チケットは worktree を作らず、from を消すのは dg が作ったと記録したブランチだけで、検査は from の先端の一時の worktree で回す。1 つの変更をほかのブランチへも入れる backport は、入れ先ごとのチケットを `backport_of` で元のチケットに結んで進める。どちらも dg は自分で起票せず、`dg next` が勧めて人の承認で起票する。base をチケットごとに持つ判断は [ADR-039](ADR-039-branching.md) にある。

## 背景

[ADR-039](ADR-039-branching.md) で、チケットごとの base と、Epic・Iteration の base として dg が作る長く続くブランチ（feature ブランチ・release ブランチ）を持てるようになった。そこへ集めた変更を main へ統合する作業と、release ブランチへも同じ修正を入れる作業は、普通のチケット（base から作業ブランチを切って base へ戻す）の形に収まらない。

## 決定

### 統合は、promote 欄を持つチケットで進める

- 長く続くブランチ from を to へ統合する作業は、起票のときに `promote: { from, to }` を付けたチケット（統合チケット）にする。claim は `branch` に from をそのまま、`base` に to を記録する（出どころは promote で、ほかの出どころより先）
- 統合チケットでは、作業ブランチの名前を組み立てない・worktree を作らない・マージの後に作業ブランチを消さない・done になったときにそこを base にしている作業を付け替えない（細部は `dg ticket claim --help`）
- from を消すのは、消す設定があり、dg が作ったと記録したブランチ（Epic・Iteration の `base_created`）のときだけ
- 品質ゲートの検査は、dg が from の先端に HEAD を外した一時の worktree を作って回し、終わったら消す
- 品質ゲートの base の条件（[ADR-026](ADR-026-guard-pr-and-data.md)）は、from が to の今の先端を含まなくても、to に from にないマージコミットでないコミットがなく、from を to にマージした結果が from の先端と同じ中身なら満たす。to に自分の変更があれば、普通のチケットと同じに満たさず、下の手順で to を from に入れる（決める関数は `packages/core/src/commands/gate-judge.ts`、条件は `dg gate --help`）
- 統合の PR は、`merge.base_methods` と `merge.method` に関わらずマージコミットで入れる。`dg next` のマージ待ちの手が `dg pr merge` に `--method merge` を付ける（PR を使わない形の `dg merge` は squash しかしないので付けない）
- この扱いをするかは `promote` 欄の有無だけで決める。決めるのは git を読まない関数（`packages/core/src/model/promote.ts`）で、組み合わせはそのテストが正本

### 統合の起票は dg next が勧め、競合は from を base にしたチケットで直す

- 統合の時機（チケットがすべて done の Epic の、dg が作った base と、`git.promotions` の from に、to にない変更がある）に、done のチケットの `dg next` が起票を勧め、人の承認で起票する
- 統合の PR が to と競合したら、from に直に merge せず、from を base にした普通のチケットの作業ブランチで to を merge して直し、マージコミットの PR で from へ入れる。`dg next` がこの手順を返す
- 勧めるかと手順は git を読まない関数（`packages/core/src/commands/promote-next.ts`）とそのテスト、条件は `dg next --help` が正本

### backport は、入れ先ごとのチケットで進める

- backport は入れ先ごとに 1 枚のチケットにし、`backport_of`（元のチケット）とチケットの指定の base（入れ先）を持たせる。ほかは普通のチケットと同じに進む
- 入れ先は、元のチケットの `backport_to` に宣言する。元のチケットが done になると、まだ backport チケットのない入れ先について `dg next` が起票を勧め、人の承認で起票する
- 勧めるかは git を読まない関数（`packages/core/src/commands/backport-next.ts`）とそのテスト、条件は `dg next --help` が正本

## 理由

- 統合を from そのものを作業ブランチにするチケットで進めるのは、統合で出す PR の head が from で、照合・品質ゲート・マージが見るブランチと PR を同じにするため。from は dg が切ったブランチではなく、ほかの作業が使い続けるので、名前を付け直せず、前の統合で to に入ったままでも残りではなく、統合の後も消せない。消してよいのは、dg が作ったと記録したブランチだけ
- 統合チケットの検査を一時の worktree で回すのは、claim が worktree を作らないので回す場所がなく、検査を外すと統合のマージがいつも人の承認で検査を越えることになるため。HEAD を外すのは、from を checkout しているほかの worktree とぶつからないようにするため。終わったら消すのは、from が進むたびに古い先端の worktree が残らないようにするため
- base の条件を to の先端を含むことだけで見ないのは、統合がマージコミットで入ると、to の先端はいつも from にないマージコミットになり、2 回目からの統合のたびに to を from に入れる PR が要るため。マージの結果が from の先端と同じ中身なら、from の先端で通った検査は to に入る形を見ている。コミットの種類に加えて中身も比べるのは、マージコミットが自分の変更（手で解いた競合・足した変更・ほかのブランチのマージ）を持てるため
- 統合の PR を方法の設定に関わらずマージコミットで入れるのは、squash すると from の履歴が to に残らず、to の squash のコミットが from にない自分の変更になって、次の統合のたびに to を from に入れる PR が要るため。`merge.base_methods` は base で方法を選ぶので、普通のチケットも向かう main に merge を書けない
- 扱いを `promote` 欄だけで決めるのは、ブランチ名や base の値から統合かどうかを推し量ると、同じ名前の普通の作業を取り違え、長く続くブランチを消すため
- 統合チケットを勧めるだけにして人の承認で起票するのは、長く続くブランチをいつ統合するかがリリースの判断で、from に変更があるたびに dg が起票すると、出すつもりのない統合がカンバンに並ぶため
- 競合を from を base にしたチケットで直すのは、from に直に merge して push すると、見直しも品質ゲートも通らない変更が長く続くブランチに入るため。マージコミットで入れるのは、squash が to を取り込んだことを履歴から落とし、統合の PR が同じ所でまた競合するため
- backport を `origin` ではなく `backport_of` で結ぶのは、`origin` が不具合を生んだ変更を指し、手戻りの指標がそれを数えるため。入れ先を元のチケットに宣言するのは、どこへ入れるかが変更ごとに違い（ある修正は 1.x だけ、別の修正は 1.x と 2.x）、ブランチの組で決まる統合の流れ（`git.promotions`）のように config に置けないため

## 採らなかった案

- **統合を普通の作業ブランチで進める（to から `<id>-<値>` を切り、from を取り込んで PR を出す）**：統合のたびに from と同じ中身のブランチと worktree を作り、from に後から入った変更を取り込み直すことになる。PR の head が from でないので、マージコミットで残したい from の履歴が to に入らない
- **統合チケットの検査のために、from の worktree を人が手で用意する（か、claim が作って残す）**：from を checkout した worktree は 1 つしか持てず、そこで進む人の作業の未コミットの変更や古い HEAD で検査が止まる。検査のたびに先端で作って消せば、どこで from を使っていても同じコミットを検査できる
- **統合チケットの base の条件を、マージの結果が from の先端と同じ中身かだけで決める**：to に自分のコミット（hotfix など）が残っていても、同じ変更が別の形（cherry-pick・squash）で from にあれば通る。to の自分のコミットが from に戻らないままになり、マージコミットで残す to と from の履歴の対応がずれていくので、to の自分のコミットは先に from に入れることを条件にした
- **統合の時機に dg が統合チケットを自分で起票する（か、宣言したブランチを自分でマージする）**：統合はリリースの判断で、起票もマージも人の承認が要る操作のまま置く。勧めるだけなら、断っても何も残らない
