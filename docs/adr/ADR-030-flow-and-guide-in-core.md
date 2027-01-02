# ADR-030 Iteration の流れもコードが判定し、guide の節は Core が返し、カスタマイズは Workflow と config と guide.notes に限る

- ステータス：承認

## 要約

Iteration の流れ（段階・次の 1 手・止まる判定・承認の要否）は `dg flow next` が返し、`dg guide` は各手のやり方だけを書く。承認の要否は Workflow の権限の値から決め、`--auto` は「値が `ask_unless_auto` の場面を聞かずに進める」の 1 つの意味にして、各コマンドが受けて判定する。コマンドで止められない判断は関所（`dg checkpoint`）が段階の値で判定して Iteration に根拠付きで記録し、`dg flow next` はその記録で段階を終えたかを決める。段階に入るのを誰が決めるか（`enter`）は終わりの関所の値（`decide`）と分けて書き、`enter` を持つ段階は、値によらず、入る関所を通るまで中身の手を返さない。利用者が手続きを変える入口は Workflow の値と独自の段階、config の項目、`guide.notes` の枠に限る。Skill の印は書いた dg の版を持ち、VS Code 拡張の更新と dg の警告は版で新旧を比べる。

この ADR が決めるのは Iteration の流れ全体と guide の節・カスタマイズで、1 枚のチケットの手続き（段階・次の 1 手・修正ループ・品質ゲート・brief）は [ADR-011](ADR-011-procedure-in-code.md) が決める。

## 背景

1 枚のチケットの手続きは Core が持つ（ADR-011）が、Iteration の流れ全体（割り当て → 点検 → 計画 → 作業 → 見直し → リリース）と guide の読み込み・カスタマイズには次の問題があった。

- 段階の判定と `--auto` で選んでよい判断が文のままだと、LLM が読んで守るので、段階の飛ばしや止まり損ねが確率的に起きる
- 「割り当てを終えた・点検した・見直しを終えた」は Git にもチケットのデータにもなく、会話の中にしかない
- 親とサブエージェントは、要る節が 1 つでも guide のトピック全体を読み直す。`dg next`・`dg brief` が節の本文を返すには guide-*.md を Core から読む必要があるが、Core は CLI に依存しない（[ADR-033](ADR-033-architecture.md)）
- 利用者が手続きを変える入口が定まっていない（config の値は guide の文に埋まるだけで、効くかは LLM 次第）

## 決定

### 流れの段階と承認の要否はコードが持つ

- Iteration（かチケットの束）の流れの段階、次の 1 手、止まる判定、承認の要否は Core のコマンド（`dg flow next`）が返す。`dg guide all` は段階の順と判定の規則を書かず、返った手の行い方だけを書く
- 承認の要否は、Workflow の権限の値（[ADR-003](ADR-003-status-and-workflow.md)）をエージェントに当てて決める。段階ごとの値は `flow`（assign・inspect・plan・audit・release・retro）に、作業の段階のマージは review → done の境目の `decide` に書く。既定を決める原則は [ADR-003 の「既定の値は、操作の重さで決める」](ADR-003-status-and-workflow.md#既定の値は操作の重さで決める)、値は `core/workflow/resolve.ts` が正本で、`dg workflow show` が出す
- `flow` の値のうち、コマンドで止められる操作（割り当て・Plan の承認・Iteration を閉じる・再開する）は dg がそのコマンドで判定する。止められない場面は、手順が関所を呼んで同じ値で判定する（次の節）。操作と値の対応は `dg workflow show --help` と `core/workflow/resolve.ts` が正本
- 段階の値は、その段階に入るのを誰が決めるか（`enter`）と、終わりの関所を誰が決めるか（`decide`）に分けて書ける。同梱の段階の値 1 つの書き方は `decide` の省略形として残す。`enter` を持つのは assign・inspect・audit・release・retro と独自の段階。`enter` は誰が通してよいかだけを決め、`dg flow next` は `anyone` の段階でも、中身の手より先に入る関所を返す（下の関所の節）
- `dg init` と `dg workflow show` の definition は、既定と違う `enter` だけを書く。細部は `core/workflow/resolve.ts` の `writtenForm` が正本
- assign が判定するのは、すでにあるチケットの出し入れだけ。起票のときの指定と `claim` が自分で入れる Iteration は、ほかの値に従うので assign の外に置く（同じ操作を 2 つの値で判定しない）
- 動かすのは引き続きエージェントで、dg はエージェントを起動も監視もしない（[ADR-028](ADR-028-agents-and-state.md)・EX-1）

### `--auto` は ask_unless_auto の場面を聞かずに進める意味だけを持ち、各コマンドが受ける

- `--auto` の意味は 1 つ：権限の値が `ask_unless_auto` の場面を、人に聞かずに進める。どの判断を聞かずに進めてよいかは Workflow の値だけが決め、config に `--auto` の範囲を書く項目（前の `auto.merge`・`auto.decisions`）は持たない
- 権限を判定するコマンドは `--auto` を受け、値が `ask_unless_auto` の場面でだけ聞かずに通して、承認者に進めたエージェントを記録する。ほかの場面（Core の固定（[ADR-026](ADR-026-guard-pr-and-data.md)）と `anyone` を含む）の `--auto` は拒否する
- `--auto` はエージェントだけが渡せる。`dg flow next --auto` は、聞かずに進められる場面と `--auto` を付けたコマンドを返す。組み合わせと拒否の細部は `core/commands/permission.ts` と各 `--help` が正本

### 段階を終えたことは、関所の記録を Iteration に根拠付きで足して決める

- 関所（`dg checkpoint <段階>`）は段階の手順が呼ぶ。段階の値（`flow`）で判定し、通ったときだけ Iteration の `checkpoints` に根拠付きの記録を足す。plan は関所を持たず、Plan の承認の記録を使う
- 点検の段階の名前は `inspect`（前は `check`）。前の名前で足した記録は書き換えず、数えるときに `inspect` として読む。`check` は独自の段階の名前に使えない
- 記録は消さずに足し、会話・人・マシンをまたいで有効にする。根拠が今の事実に合わない記録と `iteration reopen` より前の記録は数えない。`dg flow next` は段階を終えたかを記録と根拠で決める
- 入る関所（`dg checkpoint <段階> --enter`）は `enter` の値で判定し、通ったときだけ `<段階>.enter` の名前で根拠のない記録を足す。記録は `iteration reopen` まで数える。人が断れば記録は足されず、流れは段階を飛ばさずに止まり、始め直すと同じ関所から続く
- audit の関所と release の関所は、値の判定に加えて、場面の検証が今の先端で通っていることも見る（決定と理由は [ADR-026](ADR-026-guard-pr-and-data.md)）。`dg flow next` と `dg next` は、その検証を回すコマンドを手の最初に返す
- 止まる判定（同じ段階が事実も変わらずに続いたら止める）は共有せず、このマシンに対象ごとに覚える
- 記録を書く対象は Iteration だけ。Iteration のない流れは最初の割り当てで Iteration を決め、決まらないときの割り当ての記録だけをローカルに書く。Epic への見直しは持たない
- 割り当ての段は、チケットか Plan の流れで、Iteration にない対象のチケットの Iteration を決めるためだけに置く。Iteration の流れは、ほかの todo を割り当ての候補に集めない
- 段階ごとの根拠と止まる判定の細部は `core/commands/flow-records.ts` と `dg flow next --help` が正本

### guide の読み込みは Core に置く

- guide の本文（guide-*.md）と読み込み（細部は `core/guide/guide.ts`）は Core に置く。`dg next`・`dg brief`・`dg flow next` は、指す節の本文を Core の中で読んで返す
- `dg guide` と `dg skill install` は CLI だけの操作のまま（AG-4）で、Core の読み込みを写す
- Core が読むのは同梱の静的な文書だけで、VS Code API・HTTP・React には依存しない（ADR-033 の依存の向きは変えない）

### カスタマイズは Workflow の値と config の項目と guide.notes の枠で行う

- 利用者が既定の手続きを変える入口は、`workflow.yaml` の値（[ADR-003](ADR-003-status-and-workflow.md)。流れから外す段階 `flow` の `skip` を含む）と、`config.yaml` の項目と、guide の決まった位置に文を差し込む `guide.notes.<topic>` と、下の独自の段階だけにする。値と項目はコードが読んで判定に効かせ、同梱の手順に文を足せるのは `guide.notes` だけ。`work.parallel` と修正ループの回数は [ADR-011](ADR-011-procedure-in-code.md)
- 同梱の段階にない段階は、`workflow.yaml` の `flow` に独自の段階（`decide`・`after`・`guide`。`enter` も書ける）として足す。独自の段階はいつも関所で、`dg flow next` は同梱の段階と同じ形で返す
- `after` に書けるのは同梱の段階だけ。順と手順の文書が読めないときの扱いは `core/commands/flow.ts` と `dg workflow show --help`・`dg flow next --help` が正本
- SKILL.md と guide の書き換えはカスタマイズの前提にしない。Skill は `dg skill install` で最新に保てる形のままにする

### Skill の印は書いた dg の版を持ち、自動の更新と警告は版で新旧を比べる

- SKILL.md の印は、書いた dg の版と中身のハッシュを 1 行に持つ。ハッシュで手を加えたかを、版で新旧を見分ける
- 自動の更新と警告は版で新旧を比べ、新しい dg が書いた Skill を古いものに戻さない。印の形と出し分けの細部は `packages/core/src/commands/skill-files.ts` とそのテストが正本

## 理由

- 段階の判定と承認の要否をコードに置けば、1 枚のチケットで得た「毎回同じに守れる」を流れ全体に広げられる
- 承認の要否を Workflow の値から決めるのは、人とエージェントの分担を書く場所を 1 つにするため。config の `auto.merge`・`auto.decisions` と Workflow の値の両方が「聞くか」を決めると、どちらが効くのかが読めず、片方を緩めてももう片方で止まる
- `--auto` を各コマンドが受けるのは、dg は流れが `--auto` で始まったかを知らず、渡されなければ `ask_unless_auto` を `always_ask` か `anyone` と同じに扱うしかないため。受ければ、`always_ask`・`human_only`・Core の固定を `--auto` で越える呼び出しを拒否でき、聞かずに進めた跡も人の承認と区別して残る
- 聞かない場面の `--auto` も拒否するのは、付けたままのコマンドが、値を厳しくした後もそのまま通るように見えるのを防ぎ、`--auto` が効いた操作だけに跡を残すため
- 関所を通ったときにだけ記録を足せば、途中で止まった段階を飛ばさない。記録が Iteration にあるので、新しい会話や別の人が続けても割り当てと点検をやり直さない。根拠を添えるのは数日前の点検で飛ばさないため、消さないのは誰がいつ何を見て通したかを残すため
- 点検を `inspect` と呼ぶのは、コードの検証（`verify`・`dg gate`）と名前で区別するため。前の名前の記録を読むのは、読まないと通した点検がやり直しになるため
- 入るのを `decide` と別の値で判定するのは、`decide` だけでは、作業を終えた流れが人に聞かずに次の段階の手順を始めるため
- `anyone` でも入る関所を通すのは、終わりの関所と同じくいつ誰が入ったかを残し、入る前に確かめる場所をボードの値によってなくさないため
- 既定と違う `enter` だけを書くのは、`enter` を知らない版の dg でも、変えていないボードを読めるようにするため
- コマンドで止められない判断も関所で判定すれば、段階の値がどれも dg の判定になり、手順で頼むだけの値がなくなる
- 止まる判定は、このマシンのエージェントが同じことを回していないかを見るもので、共有する判断ではない
- 読み込みを Core に置くのは、`dg next`・`dg brief` を CLI・HTTP・MCP が同じに写す（CL-6）ため。CLI に残すと節を足す処理が入口に入り、入口ごとに結果がずれる。guide は dg の版と一緒に変わる同梱の文書で、Core が読んでも外の仕組みに依存しない
- 判定に効かせる Workflow の値と config の項目はコードが読むので、効くかが LLM 次第にならない。文を足す口を、dg が形を知る `guide.notes` の 1 つに限れば、SKILL.md と guide を書き換える理由がなくなり、更新を受け取り続けられる
- 独自の段階を同梱の段階と同じ形で返すのは、流れを回す Skill（dgall）を作り直さず、段階・位置・誰が決めるかを dg が判定するため
- 印に版を持たせるのは、中身の違いだけでは新旧が分からず、PATH の dg が拡張より新しいときに、拡張が Skill を古いものに戻し、dg がそれを古いと警告して書き換え合うため

## 採らなかった案

- **フックで手続きを強制する（Stop・PreToolUse）**：止まらないループや誤った拒否のおそれがあり、Claude Code でしか効かない（フックの線は [ADR-026](ADR-026-guard-pr-and-data.md)）
- **dg がエージェントを起動して流れを進める**：先行プロジェクトで起動と監視が壊れて削除した。製品に依存し、ADR-028 と EX-1 を覆す
- **流れの事実を Run に印として残す**：Run を実績の記録（[ADR-029](ADR-029-work-metrics.md)）の外の用途に使う
- **流れの事実をセッションごとに deguboard-local に残す**：フックのない製品ではセッションを見分けられず効かない
- **終えたことを不透明な値 `resume` で次の呼び出しに写して渡す**：返しただけで終えたとみなすので途中で止まった段階を飛ばし、会話をまたげず、写し忘れると最初からやり直す
- **前の名前 `check` の記録を `inspect` に書き換える**：記録は消さずに足すだけのもので、書き換えると `dg history`（足された行から関所を拾う）に通っていない関所が出る
- **止まる判定をやめる**：承認待ちやマージ待ちで同じ段階を回し続ける
- **Iteration のない流れの点検・見直しの記録をローカルに置く**：同じ段階の記録が、流れによって共有されたりされなかったりする。ローカルに書くのは、書く先の Iteration が決まらないときの割り当ての記録だけにする
- **Iteration の流れで、どの Iteration にもない todo を割り当ての候補に集める**：Iteration の中のチケットを進める流れが、頼まれていないチケットの出し入れを流れのたびに聞き、割り当ての手順と役目が重なる
- **`--auto` の範囲を config の項目（`auto.merge`・`auto.decisions`）で決める**：「聞くか」を決める場所が Workflow と 2 つになり、dg はどのコマンドも止められず、守るかが LLM 次第に残る
- **`--auto` を `dg flow next` だけが受け、各コマンドは受けない**：上の理由のとおり、値を分けた意味がなくなる
- **ask の値（`always_ask`・`ask_unless_auto`）に「入るか」の意味を足す**：境目・governance と値の意味がずれ、`enter` と `decide` の組み合わせの半分（入るのは聞かず終わりは聞く、など）が書けない
- **`enter` が `anyone` の段階では入る関所を返さない**：段階ごとにコマンドとデータの push が 1 回ずつ減るが、上の理由の記録と場所がなくなる
- **人が決める穴（リリース・閉じる・やめる）を Core に固定する**：分担を書く場所が分かれる。緩めると守りが崩れる操作だけを固定し（ADR-026）、ほかは既定の値で同じ扱いにする
- **guide の読み込みを CLI に残し、CLI が next・brief の結果に節を足す**：入口にロジックが入り、HTTP・MCP の結果が CLI とずれる（ADR-033）
- **入口が guide の読み手を Core に注入する**：すべての入口が同じ読み手を渡す必要があり、渡し忘れた入口だけ結果が欠ける。版と一緒に変わる静的な文書に注入の口は要らない
- **SKILL.md・guide・CLAUDE.md の書き換えでカスタマイズする**：Skill と guide は更新を受け取れなくなり、CLAUDE.md は dg が形を読めない
- **独自の段階の手順を `guide.notes` に書く**：`guide.notes` は同梱のトピックの決まった位置に差し込む枠で、同梱にない段階には差し込む先がない。段階の定義（`decide`・`after`）と手順の場所が 2 つのファイルに分かれる
- **Skill を追跡して共有する**：人によって版が違うと書き戻し合う。共有する文は `guide.notes` に置く
