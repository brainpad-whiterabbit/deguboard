Measure the drop condition at the end of each rule's Basis line in docs/guide-notes/*.md with the metrics and sources of `<S>` and the Iterations before it, and for each rule whose condition is met, give a Try row "File an improvement to the rules or guide" that deletes the rule and its Basis line. Do not change rules in the retrospective itself, and give a condition that cannot be measured as unmeasured with the reason, not as met.
Basis: in s39 rules were added at each retrospective but never removed (t1036). Drop this rule when docs/guide-notes holds no other rule.

A Try that adds a rule to docs/guide-notes writes it as the rule (1 or 2 sentences) and one Basis line (the Iteration, the value of the metric, and at most one representative ticket ID) that ends with its drop condition in one sentence.
Basis: in s39 most of plan.md and import.md were paragraphs of basis (t1036). Drop this rule when docs/guide-notes holds no other rule.

For the defined metrics, first use the output of `mise run retro:metrics -- <S>`, and compute from the definition only the metrics it gives as out of scope ("スクリプト対象外").
Basis: in s47 the retrospective rebuilt the calculation of each metric every time (t1275). Drop this rule when the retro:metrics script in scripts is gone.
