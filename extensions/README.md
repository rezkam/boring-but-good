# Pi extensions

Pi extensions live here as harness resources, separately from workflow skills under `skills/`.

## Install with Pi

From this repository checkout, with Pi 1.7.0 or later:

```bash
pi install "git:$(git remote get-url origin)"
```

This Git package loads the four extensions below, not the repository's skills.
Move any manual copies or symlinks for these extensions out of Pi's extension
paths so each extension loads only once. Run `/reload` in an open Pi session.

The unpinned package tracks the repository's default branch. On an online
interactive launch, Pi announces available updates. Run `pi update --extensions`
to apply them. Make edits in a separate checkout, not Pi's managed copy.

## Extensions

- [OpenAI Codex 2](openai-codex-2/README.md) for additional Codex logins.
- [Codex fast mode](codex-fast-mode/README.md)
- [Goal](goal/README.md)
- [Usage Limits Status](usage-limits-status/README.md): the account, percentage used, and a compact reset countdown for Codex and Claude logins.

## Development

```bash
npm --prefix extensions install
npm --prefix extensions run validate
```
