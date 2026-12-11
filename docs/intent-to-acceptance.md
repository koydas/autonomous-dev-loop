# From intent to acceptance

**Humans decide what is worth doing and whether the result works for them.** Agents help write the ticket, check it, produce the work and review it. The ticket stays with the work through acceptance.

This is a proposed way to run a team. The [current GitHub Actions workflow](code-generation.md) covers issue validation, PR generation, review and bounded fixes. Today, `ready-for-dev` triggers generation automatically and a human merges the PR. The interactive drafting skill runs before submission. A separate start decision and the acceptance summary below are proposed team practices.

## Start with a conversation

Try [draft-ticket](../.agents/skills/draft-ticket/SKILL.md) in Codex or Qwen Code, or use the [Claude Code copy](../.claude/skills/draft-ticket/SKILL.md). Example prompt for Codex:

> $draft-ticket Help me import a new catalog while registers stay open.

The skill keeps the draft in chat. Submit it for independent validation only when generation may start.

A store manager asks, “Can I import a new catalog while the registers are open?”

A ticket-writing skill asks, “If a price changes while a cashier is scanning items, which price should the customer pay?”

That answer changes both the implementation and the test. The manager decides. The skill records the answer and asks what should happen if the import fails. It drafts one ticket the manager can edit.

### Example ticket — Import a catalog during checkout

**Owner** — Store manager. **Goal** — Update prices during business hours without interrupting sales.

| Acceptance criterion | How to verify it |
| --- | --- |
| A checkout can finish while 100,000 rows are being imported. | Hold the import open, complete a sale and compare the receipt timestamp with the import window. |
| A sale keeps the catalog version active when the sale began. | Start a sale at $5, publish a $6 price, then scan the item. The open sale charges $5 and a new sale charges $6. |
| An invalid row rejects the entire import. | Put an invalid row last. Compare the active catalog before and after rejection. |

**Out of scope** — Scheduled imports and editing prices at the register.

The requester owns these decisions. The builder chooses how to implement them and can split the work internally without asking the requester to maintain a second backlog.

## Run the ticket

```mermaid
flowchart TD
    A["Human and skill draft ticket"] --> B{"Spec reviewer"}
    B -->|Ambiguous| A
    B -->|Dependency missing| C["Wait for dependency"]
    C --> B
    B -->|Ready| D{"Start policy"}
    D -->|Automatic| E["Agent produces work"]
    D -->|Manual| F["Wait for human approval"]
    F -->|Approved| E
    E --> G{"Independent review and checks"}
    G -->|Defect within retry budget| E
    G -->|Missing evidence or exhausted budget| H["Escalate with evidence"]
    G -->|Verified| I{"Human accepts outcome?"}
    I -->|Yes| J["Proceed to delivery"]
    I -->|Implementation defect| E
    I -->|Requirement changed| A
```

1. **Validate the ticket.** A separate reviewer checks for conflicting rules, missing dependencies and observable pass conditions. Ask the owner only for decisions the available context cannot resolve. A clear ticket can still be low priority.
2. **Decide when to start.** Pull the highest-priority eligible ticket when capacity opens. A team can preauthorize routine work and require explicit approval for costly or sensitive changes. In the current workflow, keep an unapproved draft outside the automated intake path until it can run.
3. **Produce the work.** The builder plans and creates a reviewable artifact. For software, provide a PR and a way to exercise the change. For a runbook, provide the revised procedure and a record of a trial run.
4. **Review independently.** Give the reviewer the agreed ticket, artifact and executed checks. Have it try to disprove each claim. The builder cannot relax a criterion to make a check pass. Stop when the retry budget runs out and record the unresolved problem.
5. **Ask the owner to accept or return the result.** Keep technical review available for risks the checks cannot cover. The owner should be able to judge the behavior without reading every line of the diff. Record the decision against the reviewed revision. A changed artifact needs fresh evidence.

## What the owner sees

Illustrative acceptance summary for the catalog ticket. These values are examples, not benchmark results.

| Criterion | Evidence presented to the manager | Verdict |
| --- | --- | --- |
| Sales continue | Import ran from 10:00 to 10:04. Receipt issued at 10:02. | Pass |
| Prices remain consistent | Open sale charged $5. Next sale charged $6. | Pass |
| Failed import leaves catalog intact | Row 100,000 rejected. Active catalog digest unchanged. | Pass |

Attach the demo, receipts and check results for the same revision. State what remains unknown. One completed checkout proves that a sale can finish during import. It tells the manager nothing about peak-hour latency.

**Accept** if the outcome meets the need. **Return** with a concrete observation if it falls short. “The open sale charged $6” goes straight to the builder. “We also need a list of rejected rows” is a new requirement the owner can prioritize separately.

Acceptance authorizes the next delivery step. Existing merge and release controls still apply.

## Keep the queue small

Start with two or three active tickets, including work waiting for acceptance. If both slots in a two-ticket system are waiting on people, stop starting work. Make the results easier to inspect or resolve the pending decisions.

Track time waiting for acceptance, hands-on review time and returns caused by unclear requirements versus implementation defects. If acceptance takes longer than execution, adding builders will grow the queue. Leave capacity idle when there is no valuable work ready.
