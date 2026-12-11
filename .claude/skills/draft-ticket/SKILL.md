---
name: draft-ticket
description: "Turn a rough request or incomplete issue into a testable ticket through a short interview. Use for drafting and refining tickets before submission, not for independent validation, publication or implementation."
---

# Draft a ticket

Keep the draft in the conversation. Do not open or edit an issue, apply labels, start work or declare the ticket independently validated. In ADL, submitting an issue can trigger generation.

## Interview the requester

- Read the request, any supplied ticket and the relevant repository template. Check existing behavior in available docs or code before asking the requester for facts. Preserve confirmed requirements and flag conflicting evidence.
- Identify the user, the current problem and the smallest useful outcome. Ask the highest-impact unanswered question first, in the requester's language. Prefer a concrete scenario over a questionnaire. Offer choices when useful and explain what changes with each answer.
- For example, “Import prices while registers stay open” leaves a decision. Ask “If a sale starts at $5 and the price changes to $6 before the item is scanned, which price should the customer pay?” Wait for the answer before writing that expectation.
- Incorporate answers into the same draft. Ask again only if the answer changes scope, observable behavior, constraints or acceptance. Skip the interview when the request is sufficient. Leave implementation choices to the builder unless explicitly constrained.
- If asked to draft immediately, return the best available draft and list unresolved decisions separately. Never invent thresholds, approvals, dependencies or business rules.

## Return a copyable draft

Use the target repository's issue format when available. For ADL features, read `.github/ISSUE_TEMPLATE/feature.md` from the repository root. Omit form metadata. Otherwise use this template, replacing prompts with actual content.

```markdown
# <Short title describing the outcome>

## Goal
<Who needs what and why?>

## Context
<Current behavior, affected area and relevant evidence>

## Description
<Expected behavior and the decisions behind it>

## Scope
- In: <smallest useful change>
- Out: <agreed exclusions>

## Acceptance criteria
- [ ] Given <starting state>, when <action>, then <observable result>. Verify with <evidence>.

## Constraints
<Confirmed limits or compatibility requirements>
```

Write one checkbox per independent outcome. Include relevant failure cases and state what must remain unchanged. For a bug, include reproduction steps, actual behavior and expected behavior. For documentation, describe a task a reader can complete. Avoid generic checks such as “works correctly.”

Only append `## Blocked by` with one bullet per genuine unmet external prerequisite. Omit the entire section otherwise. Keep interview questions outside the ticket.

Before returning, check that each criterion follows from an agreed requirement and has a feasible way to verify it. Remove unused prompts. Return the title and body, followed by any open decisions or a short note that the draft can go to independent review. Stop there.
