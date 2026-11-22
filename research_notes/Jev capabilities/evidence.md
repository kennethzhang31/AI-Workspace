# Jev capabilities and evidence

## What the benchmark measures and reference labels mean

### Takeaway
TypeSafe compares models on four vendor-authored structured workflows against consensus labels from two frontier models, not independently adjudicated ground truth. Public pages expose workflow logic and selected examples, but not enough raw data and artifacts for a full independent reproduction.

### Cited Findings
- The blog states there is no ground-truth classification: responses from GPT-6 Astra and Fable 5.1 are averaged as references, the workflow is assumed correct, and workflow authors were on TypeSafe's model-capabilities team. The company acknowledges possible author bias. — [Introducing System One Models & Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- The overview names four workflows and states chart points average accuracy, cost, and time equally across them against consensus labels; models run at provider-default reasoning. — [Workflow evals overview](https://evals.typesafe.ai/)
- Individual pages show decompositions, rules, and selected examples. Security uses three initial questions and eleven incident-state questions; invoice processing uses seven document-reading rounds. — [Security incidents](https://evals.typesafe.ai/security_incidents.html); [Invoice processing](https://evals.typesafe.ai/invoice_processing.html)
- TypeSafe says workflows were not intentionally constructed to favor Jev and were outside its training distribution, while conceding possible author bias. This is a vendor statement, not independently validated. — [Introducing System One Models & Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev)

### Inferences
- Consensus agreement is not the same as correctness against a domain standard; correlated reference-model errors can influence rankings.
