---
name: cross-model-review
description: >-
  Conduct an independent cross-model code, diff, security, or architecture
  review by delegating read-only analysis to OpenAI Codex (GPT-6.2 Astra or
  Sol) and synthesizing findings with Antigravity's own inspection. Use when
  the user requests a second opinion, critical review, pre-merge audit, or
  independent bug hunt.
---

# Cross-Model Review (Antigravity + Codex)

Pair Antigravity's primary model with an independent OpenAI Codex reviewer running in a strict `read-only` sandbox to catch blind spots, subtle concurrency or security flaws, and architectural trade-offs.

## 1. Choose the Reviewer Tier

- **Critical architecture, security, subtle concurrency, or high-stakes PRs**: `alias: "astra-xhigh"` (or `astra-high` for faster turnaround).
- **Routine diff review, test coverage gaps, or implementation sanity checks**: `alias: "sol-high"` (or `sol-medium` for small changes).
- Always respect explicit user model, effort, and Fast mode (`fast` / `service_tier`) overrides.

## 2. Dispatch an Unbiased Read-Only Review

Call `codex_spawn` with:

- `sandbox: "read-only"` (strictly read-only — never `workspace-write` for a review).
- `cwd`: Absolute repository root.
- `task`: Ask for an independent, evidence-backed review (not leading the reviewer toward a preconceived answer). Specify the exact scope (files, diff range, or subsystem).
- `deliverables`: Request prioritized findings (`P0` Critical / `P1` High / `P2` Medium / `P3` Low) with exact file paths, line references, reproduction/failure mechanics, and concrete remediation steps.

## 3. Perform Parallel Local Verification

While Codex runs asynchronously:

1. Inspect the same target files or `git diff` locally in Antigravity to form an independent view.
2. Call `codex_wait` and `codex_result` once ready.

## 4. Synthesize and Verify Every Claim

Never forward Codex's review findings blindly:

- Verify every file path, line number, and claimed bug directly against the actual code.
- Separate **Confirmed Findings** (verified in code/tests), **Disputed / False Positives** (with evidence), and **Design Trade-offs**.
- Use `codex_resume` if you want the reviewer to challenge a proposed fix or verify edge cases in the same session.
- Present a concise, unified review report in the user's language, crediting verified cross-model insights clearly.
