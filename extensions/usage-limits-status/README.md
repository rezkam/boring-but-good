# Usage Limits Status extension for Pi

Displays the subscription usage of the selected model in Pi's status bar, for
Codex and Claude logins:

```text
user@example.com · Codex used 69% (resets in 2d3h10m)
Claude used 5h 20% (resets in 1h0m) · 7d 69% (resets in 2d3h10m)
```

The provider of the selected model decides what is shown:

- **Codex:** any provider whose ID starts with `openai-codex`.
- **Claude:** the built-in `anthropic` provider and the `claude-bridge` provider
  of [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge).

Model IDs and API names do not enable it for other providers.

## Install

Follow the [Pi package installation instructions](../README.md). Load only one
Usage Limits Status extension at a time.

For a one-session test without installing:

```bash
pi -e ./extensions/usage-limits-status/index.ts
```

## Behavior

Codex:

- Reads the access token and account ID stored for the provider of the selected
  model from Pi's `auth.json` under `PI_CODING_AGENT_DIR`, or `~/.pi/agent` by
  default. Each provider shows the limits of its own login, and limits read for
  one provider are never shown for another. A provider without a stored login
  makes no usage request and shows limits from response headers only.
- Shows the email address of the login in use before its limits, for the
  built-in Codex account and for every added one. The address is read from the
  stored access token and is not saved anywhere else. A login whose token names
  no address shows limits alone.
- Makes read-only requests to the Codex usage endpoint on session start,
  model selection, and agent end; also accepts provider response headers.

Claude:

- Reads the plan usage that arrives with each response in the
  `anthropic-ratelimit-unified-*` headers, for the five-hour and seven-day
  windows. This is what keeps the status current.
- Makes one read-only request to the Claude usage endpoint the first time a
  Claude model is selected, so the status does not stay empty until the first
  response. The request is made once per provider and is not repeated, not
  even after a failure. It is skipped when a response has already reported
  usage.
- For that request, the built-in `anthropic` provider uses the subscription
  login in Pi's `auth.json`. `claude-bridge` uses Claude Code's own login, read
  from where Claude Code keeps it:
  - **Linux and Windows:** `.credentials.json` under `CLAUDE_CONFIG_DIR`
    (`~/.claude` by default).
  - **macOS:** the keychain. A session without a desktop, such as SSH, can miss
    the login keychain in its default search, so that keychain is also named.
    When the keychain is locked, Claude Code keeps the login in the same
    `.credentials.json` file, which is read next.
- An expired login is not renewed: the request is skipped and the first
  response fills the status in.
- Nothing is shown for an API key login, which reports no plan usage.

Both:

- Shows **percent used**, not remaining. Usage at 75% is warning-colored;
  usage at 90% is error-colored.
- Supports weekly-only accounts without a missing five-hour placeholder.
  When multiple windows exist, labels distinguish them, for example:
  `Codex used 5h 20% (resets in 1h0m) · 7d 69% (resets in 2d3h10m)`.
  Zero-usage windows whose reset time has passed are omitted. Active zero-usage
  windows remain visible, and blank response headers are ignored.
- Adds a reset countdown only when a reset time is available. It updates every
  minute without making extra network requests, rounds partial minutes up,
  and never becomes negative. After the deadline it shows `0m` until new usage
  data arrives; it does not assume the account has reset.
- Keeps the last successful status on transient network or authentication
  failures. No credentials are logged or written by the extension.

The reset countdown describes the allowance window, not authentication expiry.
At reset, the allowance becomes available again (usage returns to 0%).

## Development

```bash
npm --prefix extensions install
npm --prefix extensions run validate
```

Tests use fixture credentials, mocked usage responses, and a controlled clock;
no live account or network connection is required. The macOS keychain path is
tested with the keychain command replaced, so it runs on Linux too and reads no
real keychain.
