---
name: write-a-spec
description: Turn a vague request into a short written spec before any code is written. Use when asked to build or add a feature and the goal, inputs, outputs or limits are not yet stated.
---

# Write a spec first

Do this before writing code for anything larger than a one-line change.

1. Restate the request in one sentence. If you cannot, ask one question and stop.
2. Write a spec of at most one page in `SPEC.md` (or show it in chat if the user prefers):
   - **Goal**: what the user will be able to do afterwards.
   - **Not included**: what this change deliberately leaves out.
   - **Inputs and outputs**: files, screens, commands, data shapes.
   - **Rules**: limits, validation, error messages, security or privacy points.
   - **Done when**: 3 to 6 checks that can each be run or seen.
3. List what you had to assume. Mark each assumption so the user can correct it.
4. Wait for the user to confirm the spec. Do not start coding on an unconfirmed spec.

Keep it plain. A spec nobody reads is worse than none.
