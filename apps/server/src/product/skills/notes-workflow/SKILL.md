---
name: notes-workflow
description: Use when someone asks to review or summarize their recent notes, draft a note, or turn existing notes into a new draft.
---

# Working with notes

## Review recent notes

Call `listNotes` to read the signed-in user's recent notes. Ground the answer in the returned titles and excerpts. If several notes mention the same topic, identify which note supports each decision or open question. When an excerpt is too short to answer, ask for the missing passage. An attachment indicator only establishes that a file exists.

## Prepare a draft

For a new note, use the text the user supplied. Read existing notes only when the request calls for them. When combining notes, keep agreed actions separate from open questions and preserve any owners or dates the user supplied.

Call `createNote` with a short title and the draft body for the user to review. Report a save only after the tool returns `ok: true`. If the user declines, leave the draft unsaved. If saving fails, explain that the draft could not be saved.
