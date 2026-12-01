# ADR: Selectable context compaction

- Status: Accepted; implemented and candidate-validated on 2026-12-01
- Date: 2026-12-01
- Amends: [ADR 0064](0064-codex-parity-context-compaction.md),
  [ADR 0136](0136-active-task-boundary-across-compaction.md),
  [ADR 0282](0282-compaction-summary-retry-and-sizing.md),
  [ADR 0302](0302-compaction-fallback-recent-window-and-chunked-summary.md)
- Contract: [Agent runtime §5.1](../spec/03-runtime/02-agent-runtime.md#51-context-checkpoint-protection-d158d203-adr-0030004900610064)

## Context

The existing algorithm protects task boundaries and can recover from summary
failure with recent context. Users also want Codex's local handoff approach,
which preserves message roles during summarization and keeps more recent user
text. These choices differ in what the next model request can know; replacing
the existing default would silently change established sessions.

## Decision

Offer **Default (existing)** and **Codex** in Settings → Behavior → Execution.
Default preserves the existing algorithm. Codex references only the local
summary flow in `openai/codex` commit
`51957a2da59d330260046b92d5bed01b5a42d7b1`: the current model receives ordered
history and a handoff request, with no tool execution or server continuation.
Remote v2 compaction, background preparation and unsummarized token-budget
resets are outside this choice. The internal `summary` / `fresh_window`
override remains separate.

Codex may trim oldest complete exchanges to fit its summary request, and keeps
recent user text before the handoff summary within PI-Desktop's retention
budget. The handoff describes completed work and current state; the newest
user prompt governs what to do next. A failed Codex summary stops the run that
requires it without installing a fresh retained-tail recovery checkpoint.
Default keeps its existing recovery and task-boundary rules.

Both modes use PI-Desktop's calibrated budgets, hard guard, request identity,
reasoning replay rules, cancellation, usage and checkpoint lifecycle. The owning
Host snapshots the choice for the next run and its children; native Pi sessions
keep upstream behavior. Optional settings KV and checkpoint `details` fields
record the choice without a database column or protocol-version change.
Checkpoint restoration follows its stored mode, even after the global choice
changes; old settings and checkpoints retain Default semantics.

## Consequences

Codex is an explicit opt-in tradeoff. Trimming can lose older details before
summarization, and replaying several historical user prompts without their
completion replies can blur task boundaries. The authoritative handoff and
newest prompt reduce that ambiguity but cannot guarantee identical model
behavior. Settings copy must explain the tradeoff and failure behavior.

The full transcript remains intact. A failed attempt leaves the original
checkpoint and history available for retry or a later run using Default.
Two algorithms require separate regression coverage, while sharing the budget,
provider-validity and persistence boundaries.

## Alternatives

- Replace Default: rejected because retention and failure behavior would change
  without consent.
- Adopt remote compaction: deferred because it adds provider-specific state and
  does not provide the requested local flow across existing model bindings.
- Expose budget tuning or `fresh_window`: excluded; choosing a summary algorithm
  does not require relaxing protection or exposing unsummarized resets.
