# ADR-0068: Observe post-merge review candidates

- **Date:** 2026-12-04
- **Status:** Accepted

## Context

ADL records decisions it makes before merge. It cannot infer from those records whether an approved change was reverted or fixed later. Branch names do not establish that ADL reviewed a commit, and historical summary verdicts do not identify the approved head.

## Decision

Join the latest pre-merge review verdict to the exact merged PR head, irrespective of branch name. Observe a rolling cohort of merges from three window lengths ago to now. Count only merges whose observation window is complete and whose available evidence can be classified. Use a 14-day default window and a ten-merge per-bucket display floor. Exact revert, overlapping linked follow-up and linked bug signals are candidate observations only. Use the redacted review journal and publish only typed observations, counts, and PR links. Both dashboard build paths use bounded read-only GitHub queries. Failed or truncated source listings are unavailable, not zero candidates.

## Alternatives considered

- Filter by generated branch prefix: this measures branch naming rather than approval coverage and excludes known review incidents.
- Infer a true false-approval rate: the same signals can represent legitimate follow-up work, and undocumented fixes are invisible.
- Feed observations into a gate or lesson: precision has not been established and no authority change is needed.

## Consequences

Maintainers get inspectable candidates without changing pipeline outcomes. Missing pre-merge verdict evidence, immature windows, and missing changed-path evidence are reported outside the denominator. The dashboard is best-effort; API limits or incomplete history suppress the metric rather than inventing coverage.
