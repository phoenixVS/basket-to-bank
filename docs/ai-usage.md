# AI-assisted development

I used **Claude Code** as a pair engineer. It analysed the brief, researched, planned, wrote most of the code and ran the tools. I made the decisions, reviewed the output and asked for corrections.

## How it was used


| Phase        | AI                                               | Me                          |
| ------------ | ------------------------------------------------ | --------------------------- |
| Requirements | Listed the gaps the brief leaves open on purpose | Chose the assumptions       |
| Research     | Checked current docs, versions, VAT rates        | Picked the stack            |
| Planning     | Wrote the plan and the trade-offs                | Approved it before any code |
| Build        | Wrote the code and tests, ran it in the browser  | Reviewed each module        |

## Guardrails

- **Plan before code.** Decisions are mine and recorded in `docs/decisions.md`.
- **Docs over memory.** Library APIs were checked against current documentation. Uncertain claims were flagged and verified before use.
- **Proof, not trust.** Correctness is backed by tests against real PostgreSQL. I broke the stock guard on purpose to confirm a test catches it.
- **Run for real.** Curl smoke tests, emails checked in Mailpit, and the UI exercised on desktop and mobile.
- **Security first.** No secrets in prompts. I kept the supply-chain policy when it blocked a fresh package instead of bypassing it. AI code passes the same lint, audit and secret-scan gates.