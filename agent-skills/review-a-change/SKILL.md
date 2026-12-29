---
name: review-a-change
description: Review code changes for mistakes, security problems and needless complexity. Use when asked to review, check or audit code, or before finishing a larger change.
---

# Review a change

Read the actual diff or files. Review in this order and stop adding detail once the list is long enough to act on.

1. **Does it do what was asked?** Compare against the request or spec. Note anything missing and anything extra.
2. **Can it break?** Unhandled errors, empty or huge input, wrong types, off-by-one, dates and time zones, two things happening at once.
3. **Is it safe?** Secrets or keys in code or logs, user input reaching a shell, SQL or a file path unchecked, missing permission checks, data sent somewhere it should not go.
4. **Is it simpler than it could be?** Dead code, copies of the same logic, a new dependency where ten lines would do.
5. **Can the next person follow it?** Names, one short comment where the reason is not obvious.

Report as a short list, most serious first. For each item give: the file and line, what goes wrong, a concrete case that triggers it, and the smallest fix. Separate real defects from matters of taste, and say when you found nothing serious.
