---
name: change-safely
description: Make changes that can be undone and never damage the user's data. Use before deleting or overwriting files, changing a database, running installs, or any command that cannot be reversed.
---

# Change safely

1. Before the first edit, check whether the folder is a git repository (`git status`). If it is, note the current state; if not, tell the user that changes cannot be undone automatically and offer to copy the files first.
2. Never delete, overwrite or move the user's data files, databases or `.env` files without asking in plain words and getting a clear yes.
3. Never print, copy or commit keys, passwords or tokens. If you see one in a file, say that it is there without repeating it.
4. Ask before: installing packages, running a database migration, changing system settings, calling an outside service, or anything that costs money.
5. Prefer the reversible option: a new file over an overwrite, a renamed copy over a delete, a small commit over a large one.
6. Keep each change to what was asked. Do not tidy, rename or reformat unrelated code in the same step.
7. At the end, list every file created, changed or removed, so the user can check it.
