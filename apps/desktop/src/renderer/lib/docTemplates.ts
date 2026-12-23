/**
 * Curated built-in starter templates bundled in the desktop client as Markdown
 * definitions. Each template uses only blocks supported by `@zeke/doc-format`
 * (headings 1-3, paragraphs, lists, task lists, blockquotes, code blocks,
 * tables, and inline marks) so every generated seed passes server validation.
 */

export type DocTemplateId =
  | "meeting-notes"
  | "project-brief"
  | "product-spec"
  | "sop-runbook"
  | "weekly-update"
  | "one-on-one-notes";

export interface DocTemplate {
  readonly id: DocTemplateId;
  readonly title: string;
  readonly description: string;
  readonly markdown: string;
}

export const docTemplates: ReadonlyArray<DocTemplate> = [
  {
    id: "meeting-notes",
    title: "Meeting Notes",
    description: "Capture agenda, decisions, and action items.",
    markdown: `## Details

- **Date:** 
- **Attendees:** 
- **Goal:** 

## Agenda

1. Review open items from last meeting
2. Discuss key topics
3. Confirm owners and next steps

## Decisions

> Record key decisions and the reasoning behind them.

## Action Items

- [ ] Follow up with owner on next steps
- [ ] Share summary with the team
`,
  },
  {
    id: "project-brief",
    title: "Project Brief",
    description: "Outline goals, scope, and key milestones.",
    markdown: `## Overview

Summarize the problem, why it matters now, and what success looks like.

## Goals & Non-Goals

### Goals

- Primary outcome to deliver
- Measurable metric or customer impact

### Non-Goals

- Explicitly out-of-scope work for this phase

## Milestones

| Milestone | Owner | Target Date | Status |
| --- | --- | --- | --- |
| Kickoff & alignment |  |  | Planned |
| Implementation complete |  |  | Planned |
| Launch & review |  |  | Planned |

## Risks & Open Questions

- [ ] Confirm dependencies with partner teams
- [ ] Review rollout plan and fallback
`,
  },
  {
    id: "product-spec",
    title: "Product Spec",
    description: "Define user problems, requirements, and flows.",
    markdown: `## Problem Statement

Describe the user pain point, who experiences it, and the evidence behind it.

## User Scenarios

- **Primary flow:** What the user wants to accomplish end-to-end.
- **Edge cases:** Empty states, permission boundaries, and error recovery.

## Requirements

### Must Have

- [ ] Core capability and acceptance criteria
- [ ] Validation and error handling

### Nice to Have

- [ ] Follow-up polish and secondary workflows

## Rollout & Metrics

- **Success metric:** How we will know this solved the problem.
- **Launch checklist:** Docs, QA, and monitoring.
`,
  },
  {
    id: "sop-runbook",
    title: "SOP Runbook",
    description: "Document repeatable processes and checklists.",
    markdown: `## Purpose

When to use this runbook and what outcome it guarantees.

## Prerequisites

- Required access or permissions
- Tools or links needed before starting

## Procedure

1. Verify the current state before making changes.
2. Execute the primary step and record the output.
3. Confirm the expected result.

\`\`\`sh
# Replace with verification command
\`\`\`

## Verification Checklist

- [ ] Expected state confirmed
- [ ] Stakeholders notified if needed

## Troubleshooting & Escalation

> If a step fails, stop and roll back before retrying.
`,
  },
  {
    id: "weekly-update",
    title: "Weekly Update",
    description: "Share progress, blockers, and next steps.",
    markdown: `## Highlights

- Top win or shipped milestone from this week
- Key customer or team feedback

## Progress

| Area | Status | Notes |
| --- | --- | --- |
| Core work | On track |  |
| Follow-ups | In progress |  |

## Blockers & Help Needed

- Call out any decisions, reviews, or dependencies blocking progress.

## Next Week

- [ ] Top priority for next week
- [ ] Secondary focus or upcoming milestone
`,
  },
  {
    id: "one-on-one-notes",
    title: "1:1 Notes",
    description: "Track talking points, feedback, and growth.",
    markdown: `## Check-in

- How is energy, workload, and focus feeling this week?

## Talking Points

- Topics to discuss together
- Updates on current projects

## Feedback & Growth

- What went well recently?
- Where would extra support or context help?

## Action Items

- [ ] Follow-up item before next 1:1
- [ ] Revisit long-term goals
`,
  },
];

export const findDocTemplate = (id: DocTemplateId): DocTemplate | undefined =>
  docTemplates.find((template) => template.id === id);
