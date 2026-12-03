# 4. エージェントへの指示を書く

エージェントへの指示（`CLAUDE.md`・`AGENTS.md`）に次のような行を足すと、どの Skill にも当たらない頼みもカンバンに載ります。

```markdown
## チケット

- チケットは `dg` で読み書きする。`.git/deguboard/` を直接編集しない
- 作業は `dg ticket claim <id>` から始め、PR の本文にチケットの ID（`t12` など）を書く
- dg が操作を拒否したら（`TRANSITION_REJECTED` や `REJECTED`）、人に実行か出口の選択を頼む
- リリース：<リリースの手順>
```

理由と、ほかに書くこと、写さないことは、[エージェントへの指示を書く](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.ja.md#エージェントへの指示を書く)にあります。
