# Repo Orchestrator handoff

Run locally from ADL with Node 24, authenticated gh, and repo-orchestrator on PATH
from a trusted checkout containing declarations/current (repo-orchestrator#27).
Set GITHUB_TOKEN for read access by the scanner. Use a credential with only the required
target repository permissions for gh. Never use an untrusted checkout.

    node scripts/coherence.mjs ../repo-orchestrator e20e9eee6ded8aaf
    node scripts/coherence.mjs ../repo-orchestrator 28c4d58c699b81ac

The last argument is the dashboard fingerprint. Preview runs a fresh scan and prints
the proposed row or issue text. A resolved finding stops the command. No schedule is installed.

* Append --draft to propose a single ADL ADR count change in koydas/koydas (README and site highlights together) or a skill list
  change in ai-dev-tools. Requires contents and PR write access. A separate branch is created,
  then scanned against the original pins. Only a consistent subject with no new findings and
  unchanged default branches can advance to a draft. Review the diff and merge manually.
* Append --ticket for other confirmed findings only. This opens an ADL triage issue.
  Normal issue validation may trigger generation. Never grant cross-repository rights to that
  pipeline. Do not run concurrent ticket submissions: the open-item check is not a lock.

An open item containing the fingerprint or a matching branch blocks duplicate proposals.
If verification fails after ref creation, inspect repo-orchestrator/FINGERPRINT in the
target. No ref is overwritten or deleted. Archive an obsolete branch manually after review.
Preview and draft do not calculate test totals, release versions or consumers from guesses.
The next live scan confirms resolution after merge. Draft creation does not imply resolution.
