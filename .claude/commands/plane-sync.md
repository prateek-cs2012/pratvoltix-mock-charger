---
description: Read Plane PRAT/MOCK cards relevant to open PRs (read-only)
---
GET the PRAT and MOCK issues from https://plane.pratnology.com/api/v1/workspaces/pratnology/ using the X-API-Key header from $CLAUDE_PLANE_TOKEN, read with curl -K - from stdin. Match the issues to open PRs by their PRAT-n ids. Report any state mismatches. Do not update Plane unless Prateek says so in his own words.
