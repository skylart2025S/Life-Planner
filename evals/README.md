# Intent evaluation scaffold

`intent_cases.jsonl` is a synthetic development corpus for the current narrow calendar-move intent contract. It covers explicit moves, ambiguity, missing details, daylight-saving gaps/folds, immutable constraints, unsupported wardrobe/meal requests, and adversarial event text. It contains no user data and calls no model. A move rejected by deterministic validation is represented by the interpreter's typed `failure` outcome and its `invalid_move` code.

To score outputs captured separately from a review-authorized model run:

```sh
python evals/score_intent.py --predictions /path/to/recorded-predictions.jsonl
```

Each prediction line must contain exactly `{"id":"case_id","outcome":{...}}`. The scorer requires one result per case, rejects duplicate or unknown case IDs, reports case-level match rate and per-expected-type counts, and fails on any critical case mismatch. Moves must match exact item IDs and timestamps; other categories are scored by type/code because evaluating their prose needs human review. The scorer does not run the provider, load credentials, send network requests, or validate the natural-language usefulness of a clarification. Clarification text is checked for shape only; human review must judge whether its question resolves the missing information.

This corpus and scorer are a reproducible offline evaluation scaffold, **not** held-out model evidence, a model-quality claim, or proof of prompt-injection resistance. Before activation, product/security reviewers must expand and review a genuinely held-out set, independently inspect critical outputs, evaluate prompt and model versions, and measure live quality, latency, and cost under an approved budget. A model must never receive mutation authority; all outputs still pass the production parser and deterministic planner constraints.
