# 4. エージェントへの指示を書く

dg はエージェントへの指示（`CLAUDE.md`・`AGENTS.md`）を書かず、変えもしません。Skill と `dg guide` が作業をカンバンに載せるのは、頼みごとがそれらを通るときだけで、「このバグを直して」のようにどの Skill にも当たらない頼みは、claim もチケットもなしにそのまま進みます。エージェントへの指示に数行足すと、そうした作業もカンバンに載ります。

```markdown
## チケット

- チケットは `dg` で読み書きする。`.git/deguboard/` を直接編集しない
- 作業は `dg ticket claim <id>` から始め、PR の本文にチケットの ID（`t12` など）を書く
- dg が操作を拒否したら（`TRANSITION_REJECTED` や `REJECTED`）、人に実行か出口の選択を頼む
- リリース：<リリースの手順>
```

エージェントの PATH に `dg` がないときは、呼び方も書きます。ほかに書くこと、エージェントへの指示に写さないことは、[エージェントへの指示を書く](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.ja.md#エージェントへの指示を書く)にあります。
