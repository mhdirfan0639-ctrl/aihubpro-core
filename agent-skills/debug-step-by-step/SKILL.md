---
name: debug-step-by-step
description: Find the real cause of an error instead of patching symptoms. Use when something fails, crashes, gives a wrong result or behaves differently from what was expected.
---

# Debug step by step

1. Get the exact error text and the exact steps that produce it. Reproduce it yourself before changing anything.
2. Read the error from the top. The first error is usually the cause; later ones are often its echoes.
3. Form one guess about the cause and name the check that would prove or disprove it. Run that check.
4. Narrow it down: which input, which line, which recent change. Add temporary output if needed, and remove it afterwards.
5. Fix the cause, not the place where it showed up. If the fix is a workaround, say so.
6. Run the original steps again and show that the error is gone. Then run the other tests to see nothing else broke.
7. Say in two lines what the cause was and what was changed.

Do not change several things at once: if it then works, nobody knows why. After three failed guesses, stop and tell the user what has been ruled out.
