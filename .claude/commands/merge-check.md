---
description: Check whether a PR meets the PratVoltix merge bar (no merge performed)
argument-hint: <pr-number>
---
For PR #$ARGUMENTS, check each of these and report a ✅ or ❌ table:
- out of Draft
- 0 behind origin/main
- no merge commits
- a green pipeline on the exact head SHA
- CTO and reviewer approvals on Bitbucket
- Flyway is the lowest free version
- no open blockers in reviews/

Do not merge. Tell me what Prateek needs to approve.
