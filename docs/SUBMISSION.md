# Marketplace submission steps

The catalog listing is one file: `plugin-catalog/context-monitor.yaml` in
`NousResearch/hermes-agent`, added by a PR a maintainer merges. This repo
carries the entry at `catalog/context-monitor.yaml`.

## Before the PR

1. Push this repo to the `repo` URL in the entry. Verify the owner and repo
   name match the entry before anything else.
2. Re-pin the sha. Set `sha:` in `catalog/context-monitor.yaml` to the full
   40-hex commit of the freeze tree, the last commit you want reviewed. The
   pin in the repo file points at an earlier commit on purpose; every commit
   after it moves the pin.
3. Run the CI check against the pinned tree:

   ```bash
   hermes plugins validate /path/to/checkout --install-deps
   ```

   Fix every failure and read every warning. The check covers the manifest,
   `requires_hermes`, the load, the capabilities match, the config schema,
   the security scan, the desktop surface rule, and the no-core-override rule.
4. Capture screenshots for the README gallery: the page with captures, the
   status bar chip, the settings form. Up to six, https URLs on a GitHub host.

## Opening the PR

1. Copy the entry file to `plugin-catalog/context-monitor.yaml` in a clone of
   `NousResearch/hermes-agent`. One file, nothing else.
2. The PR description states what the plugin does, the Hermes surfaces it
   uses, and the rule 13 disclosure: reads and stores conversation content,
   system prompts, tool schemas, model and provider metadata, and session ids
   locally, no external services, no credentials, no shell, no self-updater.
   Add the screenshots.
3. Wait for the catalog CI job. It clones the repo at the pinned commit and
   runs `hermes plugins validate`.
4. A maintainer reviews the pinned tree and merges, asks for changes, or
   declines.

## After listing

- No self-updater ships. Updates reach users only through a SHA-bump PR that
  re-pins the entry and bumps `version` in the same change.
- The marketplace page builds from the entry file and the README at the pin.
- Keep the pinned commit reachable. A force-push that drops it delists the
  entry automatically.

## Capability source

The `capabilities:` block mirrors `plugin.yaml`: exactly seven hooks, an
empty tools list, an empty middleware list, and an empty environment list.
Rule 6 fails the entry when declarations drift from what the plugin
registers, so keep the two files in the same commit when hooks change.