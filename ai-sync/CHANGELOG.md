# Changelog

All notable changes to the `ai-sync` plugin.

## [1.2.0] - 2026-12-08

### Changed

- `sync-ai-prefs` reads the source from an argument, else the `Source:` line in the instructions in context, else asks once, instead of a hardcoded gist.
- `sync-ai-prefs` fetches private GitHub sources with `gh api`, a GitHub connector, or a signed-in browser.
