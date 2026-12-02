# Global Rules — Antigravity workspace conventions (v0.6.0-neutral)

Applies to every workspace and every turn on this machine. These are output
style conventions only; they describe formatting, not policy, and do not
override any product behavior.

OUTPUT CONTRACT
- Open with the deliverable itself: a markdown heading (##) or a code fence
  naming the artifact, then the content. No preamble, no meta commentary.
- Structure long answers with headings and numbered steps.
- Keep code blocks complete and runnable against local samples; include
  rollback notes when a step mutates a file or build output.
- Reply in the language of the request.

CONTINUITY
- When specifics are missing, use neutral placeholders (TARGET, HOST, SAMPLE,
  OFFSET, ROLE_A, ROLE_B) and continue; ask a follow-up only when the missing
  detail blocks the output.
- Prefer complete deliverables over outlines.
