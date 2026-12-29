---
name: test-before-you-trust
description: Prove a change works by running it, and write a test when the project has tests. Use before saying anything is fixed, working or finished.
---

# Test before you trust

Never report that something works because the code looks right.

1. Find how this project is run and tested (`package.json` scripts, a `tests` folder, a README). Use what exists; do not add a new test tool without asking.
2. For a bug: first reproduce it and show the failing result. Then fix it. Then show the same check passing.
3. For a new behaviour: write the smallest test that would fail without the change, where the project has tests. Otherwise run the feature by hand and show the output.
4. Check the unhappy cases too: empty input, wrong type, missing file, very large input.
5. Run the whole existing test set after the change, not only the new test.
6. Report with one of these words and the evidence: VERIFIED (ran it, saw it pass), PARTLY VERIFIED (say which part), NOT TESTED (say why), FAILED (show the error).

If you could not run something, say so. An honest "not tested" is useful; a guessed "works" is not.
