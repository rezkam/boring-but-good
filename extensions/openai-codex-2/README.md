# OpenAI Codex 2

Adds two optional Codex subscription logins to Pi: **OpenAI Codex 2**
(`openai-codex-2`) and **OpenAI Codex 3** (`openai-codex-3`). Requires Pi 1.7.0.
Pi's built-in Codex provider is unchanged.

## Install

Follow the [Pi package installation instructions](../README.md). Load only one
copy of the extension at a time.

## Use

1. Run `/login` and pick **OpenAI Codex 2** or **OpenAI Codex 3**.
2. Use a different ChatGPT account for each login. Choose **Device code login**
   to avoid a local listener. Browser login uses Pi's standard OAuth callback.
3. Run `/model` and select a model under the corresponding account.

The [Usage Limits Status](../usage-limits-status/README.md) extension shows the
email address and usage limits of whichever Codex account is selected.

Pi stores each login under its own provider ID. Each added provider checks its
own login and credential use against the built-in provider and the other slot.
Two logins are the same account when they share a workspace and a user, so two
people in one Team, Business, or Enterprise workspace can each take a slot.
The built-in login does not perform that check.

Both added accounts use Pi's bundled Codex model catalog plus newer entries from
Pi's catalog cache. The extension does not fetch models itself or inherit
endpoint and header overrides from the built-in provider's local configuration.
