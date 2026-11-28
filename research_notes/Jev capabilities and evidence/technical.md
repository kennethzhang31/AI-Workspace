# Jev capabilities and evidence

## Scope and research constraints

Research reflects official TypeSafe material reachable on October 27, 2026. I used URL-based `webfetch` only; no web-search tool was available. The supplied launch article, documentation index and selected pages, public TypeSafe GitHub organization, and official Python/JavaScript SDK repository pages were reachable. SDK source pages do not expose complete repository contents through this fetching interface, so implementation-level claims rely on public READMEs and docs. Sources are vendor-authored, not independent validation; the launch article is promotional and explicitly qualifies some claims.

## What Jev is and how it is exposed to developers

### Takeaway

TypeSafe presents Jev as its flagship “System One” model: an API for evaluating typed, narrowly scoped questions against one shared state and returning typed decisions, rather than generating free-form text. Developers use the HTTP endpoint or official Python and JavaScript/TypeScript SDKs; inputs are a string or JSON-shaped state plus a map of questions, with multiple question types evaluated in parallel.

### Cited Findings

- The launch post describes System One as built for fast, structured decisions and Jev as an “intelligence function call”: unstructured state in, typed probabilistic decisions out. It says Jev gives up string generation. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- Official docs define state as a string, JSON object, or array; all questions in one request see the same state and are evaluated independently. [State documentation](https://docs.typesafe.ai/concepts/state)
- Officially documented primitives are Choice (select from named options), Score (position on ordered descriptive levels), and Noul (yes/no probability). One request may mix them. [Introduction](https://docs.typesafe.ai/introduction); [Primitives index](https://docs.typesafe.ai/primitives)
- The API route is `POST https://api.typesafe.ai/v1/systemone`. The quick start shows Python `TypeSafeClient(...).system_one(...)`, JavaScript/TypeScript `TypeSafeClient.systemOne(...)`, and direct HTTP JSON. [Quick start](https://docs.typesafe.ai/introduction/quickstart)
- The Python example imports `Choice`, `Noul`, `Score`, and `TypeSafeClient` from `typesafe_sdk`; JS imports `choice`, `noul`, `score`, and `TypeSafeClient` from `@typesafe-ai/sdk`. Example questions cover support-team, frustration, and urgency in one request. [Quick start](https://docs.typesafe.ai/introduction/quickstart)
- The public GitHub organization lists official Python and TypeScript/JavaScript SDK repositories. [Organization](https://github.com/typesafe-ai); [Python SDK](https://github.com/typesafe-ai/typesafe-sdk-python); [JS SDK](https://github.com/typesafe-ai/typesafe-sdk-js)
- The Python README documents `uv add typesafe-sdk`, `TYPESAFE_API_KEY`, and a typed Choice request. The JS README documents `npm install @typesafe-ai/sdk`, async `systemOne`, inferred answer types, and ESM/CommonJS/declarations. [Python SDK README](https://github.com/typesafe-ai/typesafe-sdk-python); [JS SDK README](https://github.com/typesafe-ai/typesafe-sdk-js)
- The launch post attributes parallel sampling and an automation-focused architecture to TypeSafe. The introduction says questions are evaluated in parallel and adding questions “barely changes” response time. These are vendor descriptions; internal implementation is not specified in the pages fetched. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev); [Introduction](https://docs.typesafe.ai/introduction)

### Inferences

- The most directly supported integration shape is semantic judgment over bounded answer spaces, followed by deterministic application code. Jev is not a drop-in replacement for a generator that must write prose or arbitrary records.
- SDK static types help express schemas and handle responses, but do not establish that the model’s semantic judgment is factually correct.

### Gaps

- No independently reproduced measurement of architecture, parallel hardware execution, latency, or cost was available.
- Full source-level SDK inspection was unavailable through the fetch interface; SDK findings rely on documentation and repository READMEs.

## Supported inputs and output types

### Takeaway

Official docs describe text-bearing strings, JSON objects, and arrays as state, with typed Choice, Score, and Noul answers. The docs explicitly say Jev 1.13 accepts text only and does not support images, audio, or video. The public JavaScript SDK README, however, describes experimental image support and a preview Box primitive, creating a versioned/documentation inconsistency that could not be resolved from accessible sources.

### Cited Findings

- State may be a plain string, object, or array, with examples for text, named fields, and message/record sequences. [State documentation](https://docs.typesafe.ai/concepts/state)
- The System One page says Jev currently accepts text only and evaluates strings, JSON objects, and arrays of text; images, audio, and video are unsupported. The State page repeats the audio/video limitation. [System One](https://docs.typesafe.ai/concepts/system-one); [State](https://docs.typesafe.ai/concepts/state)
- Choice returns a selected option, full option probability distribution, and confidence; a Choice supports up to 255 options. [Choice](https://docs.typesafe.ai/primitives/choice)
- Score uses 2–10 ordered, descriptive criteria levels and returns probabilities and a probability-weighted score. [Score](https://docs.typesafe.ai/primitives/score)
- Noul returns a scalar from 0 to 1 representing probability that a proposition is true; it has no separate confidence field. [Noul](https://docs.typesafe.ai/primitives/noul)
- The JS SDK README says image support is experimental and opt-in with `TypeSafe-Danger-Zone-Images: true`; it demonstrates PNG/JPEG assets and a `box` question with `jev-preview`. [JS SDK README](https://github.com/typesafe-ai/typesafe-sdk-js)
- The documentation index lists a Box primitive for locating an object in an image, with normalized box coordinates. [Documentation index](https://docs.typesafe.ai/llms.txt)
- The launch post also states Choice cardinality up to 255 and describes a two-stage scoring/choice approach in its Wikiracing demo. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)

### Inferences

- Support should be pinned to model/API version and account availability. The docs’ “text only” statement conflicts with the JS SDK README’s experimental-image material; this may reflect preview availability or stale/inconsistent materials.
- These primitives do not provide arbitrary JSON generation. The output space is defined by the question schema: options, ordered levels, or a binary proposition.

### Gaps

- Exact availability and Jev version for experimental image and Box capabilities could not be verified. The official System One/State pages conflict with JS README and the index’s Box entry.
- No accessible source established audio/video support; the main docs explicitly say those inputs are unsupported.

## Probabilities, confidence, and calibration semantics

### Takeaway

Choice and Score expose distributions over their defined options/levels; `confidence` is a deterministic summary derived from the distribution shape, not an independent probability of correctness. Noul is itself the probability of “yes” and has no separate confidence. TypeSafe says calibration targets groups of predictions and warns that it does not guarantee an individual answer is correct.

### Cited Findings

- System One docs say probabilities are optimized against outcomes and calibration is measured across groups; calibration does not guarantee any individual answer is correct. [System One](https://docs.typesafe.ai/concepts/system-one)
- Choice probabilities sum to 1; `choice` is the top-probability option. Confidence summarizes spread: even distribution gives 0 and a single peak gives 1. [Choice](https://docs.typesafe.ai/primitives/choice); [Confidence](https://docs.typesafe.ai/confidence)
- For Choice with `n` options, confidence is `(p_max - 1/n) / (1 - 1/n)`. It depends only on the maximum probability, so different distributions with the same maximum can share confidence. [Confidence](https://docs.typesafe.ai/confidence)
- Score is the probability-weighted mean of level indices. Its confidence uses probability-weighted distance from the most likely level, normalized against an even spread. [Score](https://docs.typesafe.ai/primitives/score); [Confidence](https://docs.typesafe.ai/confidence)
- Noul is probability of “yes”; around 0.5 indicates uncertainty. It has no `confidence` property. [Noul](https://docs.typesafe.ai/primitives/noul); [Confidence](https://docs.typesafe.ai/confidence)
- Docs recommend setting thresholds according to error costs and domain, testing on one’s own data, and routing uncertain cases to review or clarification. [Confidence](https://docs.typesafe.ai/confidence)
- The launch post names “Reinforcement Learning for Calibrated Decisions” (RLCD) as its training method and contrasts the objective with RLHF/RLVR. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)

### Inferences

- Confidence is not an empirical correctness guarantee: it summarizes the returned distribution according to TypeSafe’s chosen formula. Validate thresholds on representative, held-out task data and inspect raw probabilities where appropriate.
- “Calibrated” refers to an aggregate statistical property in the docs, not a per-output guarantee or necessarily a direct confidence-equals-correctness probability.

### Gaps

- The accessible launch post names RLCD but does not disclose its objective, reward construction, training data, calibration procedure, metrics, datasets, or validation protocol. No sufficiently detailed technical disclosure to independently assess the method was established here.
- No third-party calibration study or reproduction was accessed.

## Limitations, extraction, cardinality, and architecture disclosure

### Takeaway

Jev does not generate strings; free-form extraction is not a native output mode. TypeSafe recommends bounded-choice extraction or a generative-model-plus-verifier cascade. The Jev 1.13 limitations page lists literal interpretation, weak counting/math/date comparison, sensitivity to indirection and irrelevant context, adversarial-content susceptibility, option-order effects, and inability to generate. Choice is capped at 255 options; larger taxonomies need staged methods.

### Cited Findings

- The launch post says Jev gives up string generation and emits predefined type-safe structures. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- Jev 1.13 docs say it is not trained to generate text; chaining choices to force generation is slow and performs poorly. For extraction, docs recommend extracting candidates with regex or a generative model and using Choice to select a candidate. [Jev 1.13 jaggedness](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
- The structured-data-extraction cookbook demonstrates a hybrid cascade: a generative model extracts fields; Jev asks per-field Noul checks about unsupported, incomplete, or invalid values; code escalates flagged records to a reasoning model. The cookbook says extraction uses text-mode OpenAI and does not use structured outputs, tool calls, or JSON mode. [SDE cascade cookbook](https://docs.typesafe.ai/cookbooks/sde_cascade)
- The 1.13 page says Jev does not count reliably, should not do math or precise numeric reconstruction, and compares dates poorly; those operations belong in code. [Jev 1.13 jaggedness](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
- It reports reduced performance with indirect/multi-hop instructions and large states with irrelevant detail; recommends explicit instructions and filtering. It warns adversarial or self-arguing content can steer answers because Jev does not treat state as hostile by default. [Jev 1.13 jaggedness](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
- The same page says Choice option order can affect answers and Jev may lean toward the first option; it recommends reordering to test stability. [Jev 1.13 jaggedness](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
- Choice is capped at 255 options; docs discuss “other”/“none of the above,” companion Noul checks, and level-by-level hierarchical classification/beam search. [Choice](https://docs.typesafe.ai/primitives/choice); [Hierarchical classification cookbook](https://docs.typesafe.ai/cookbooks/hierarchical_classification)
- Launch architecture disclosure is high-level: a new model architecture, parallel sampler, and RLCD. The post says outputs are produced in parallel in one query, but the fetched sources do not specify internals. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- The launch post qualifies “no hallucination”/no-type-errors: the zero type-error plot is not empirical, but based on schema matching being guaranteed. This concerns output structure, not truth of semantic judgments. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)

### Inferences

- “Can’t hallucinate” is narrower than ordinary usage suggests: constrained output structure prevents malformed/unlisted type outputs but does not itself prevent incorrect or unsupported semantic choices. The vendor’s extraction cascade addresses this separate semantic-error risk.
- Jev is best understood as a decision primitive inside a software workflow. Parsing, arithmetic, date ordering, business rules, free-text drafting, and risk policy remain application responsibilities or tasks for another model.
- RLCD and parallel sampling are named and described, but not disclosed in sufficient technical detail here to reconstruct or independently assess them.

### Gaps

- No detailed architecture, parameter count, model family, sampler implementation, training-data provenance, or RLCD paper was found in accessible official source material.
- Exact token/context/request limits and live model catalog/pricing were not fully researched; see [Models](https://docs.typesafe.ai/models) and [Request rules and errors](https://docs.typesafe.ai/api/errors).

## Verifiable integration example

### Takeaway

The official quick start supplies a concrete, verifiable Python integration pattern: install `typesafe-sdk`, set `TYPESAFE_API_KEY`, call `system_one` with text state and several typed questions, and read typed answer fields. This verifies the documented interface, not a live API call.

### Cited Findings

- Python example from the quick start (Python 3.10+ per the page):

  ```python
  from typesafe_sdk import Choice, Noul, Score, TypeSafeClient

  with TypeSafeClient(model="jev-latest") as client:
      response = client.system_one(
          state="Our API integration started returning 500 errors on every request.",
          questions={
              "department": Choice(
                  instructions="Which team should handle this",
                  criteria={
                      "billing": "Payment or subscription issues",
                      "technical": "Bugs or integration problems",
                      "sales": "Pricing or account questions",
                  },
              ),
              "frustration": Score(
                  instructions="How frustrated the customer appears",
                  criteria=["Calm", "Frustrated but civil", "Very angry"],
              ),
              "is_urgent": Noul(
                  instructions="The message conveys urgency or time-sensitivity",
              ),
          },
      )

  print(response.choices["department"].choice)
  print(response.scores["frustration"].score)
  print(response.nouls["is_urgent"].noul)
  ```

  [Quick start](https://docs.typesafe.ai/introduction/quickstart)
- HTTP API uses a bearer API key and JSON payload at `/v1/systemone`; documented response includes model ID, typed answers, probabilities/confidence where applicable, and usage. [Quick start](https://docs.typesafe.ai/introduction/quickstart)
- Public repository pages identify the official SDKs and show their basic use. [Python SDK](https://github.com/typesafe-ai/typesafe-sdk-python); [JS SDK](https://github.com/typesafe-ai/typesafe-sdk-js)

### Inferences

- For an initial integration, use structured state, one-dimensional questions, and treat outputs as decision signals. Keep exact policy and irreversible action logic in code; evaluate thresholds on task-specific data before automating consequential routing.

### Gaps

- This example was checked against official docs and repository READMEs, not run against the live service; no API key was available.
