---
name: sync-ai-prefs
description: Check the AI User Preferences (AGENTS.md) at their Source for a version bump and, if newer, replace the AI client's account-wide instructions (Claude, ChatGPT, or another compatible client) with that content.
---

# Sync AI Prefs

1. Find the source, first match wins:
   - A URL or `owner/repo/path` passed as the argument.
   - The `Source:` line under the title of the instructions already in your context.
   - Otherwise ask the user once for it.
2. Fetch the source. For a GitHub `github.com/{owner}/{repo}/blob/{ref}/{path}` link (or `owner/repo/path`, ref `main`), use `gh api repos/{owner}/{repo}/contents/{path}?ref={ref} -H "Accept: application/vnd.github.raw"`, a GitHub connector, or open it in the browser signed in to GitHub. If it can't be read, stop and say why.
3. Compare the `vX.Y.Z` in its title with the version of the instructions already in your context. If the source is not newer, stop.
4. In the browser, replace the setting for your client with the whole fetched file, Source line included, and save:
   - Claude: textarea called "Instructions for Claude" at claude.ai/new#settings/account
   - ChatGPT: Settings > Personalization > Custom instructions
5. If the setting's name or location differed from step 4, propose an update to this skill
