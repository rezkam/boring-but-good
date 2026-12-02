import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { OAuthCredential, Provider } from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

const BUILTIN = "openai-codex";
const SECOND = "openai-codex-2";
const THIRD = "openai-codex-3";

function load(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-codex-accounts-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true });
  });
  const providers: Provider[] = [];
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  extension({
    registerProvider(provider) {
      assert(typeof provider !== "string");
      providers.push(provider);
    },
    on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
      handlers.set(event, handler as (event: unknown, ctx: ExtensionContext) => unknown);
      return () => {};
    },
  });
  return { dir, providers, handlers };
}

const credential = (accountId: string, expires = 4_102_444_800_000): OAuthCredential => ({
  type: "oauth", accountId, access: "fixture-access", refresh: "fixture-refresh", expires,
});

const token = (auth: Record<string, string>, profile: Record<string, string> = {}) => {
  const payload = { "https://api.openai.com/auth": auth, "https://api.openai.com/profile": profile };
  return `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture`;
};

test("registers only additional accounts and leaves built-in auth unchanged", async (t) => {
  const { dir, providers } = load(t);
  assert.deepEqual(providers.map(({ id, name }) => [id, name]), [
    [SECOND, "OpenAI Codex 2"], [THIRD, "OpenAI Codex 3"],
  ]);
  const primary = credential("fixture-primary");
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ [BUILTIN]: primary, [SECOND]: primary }));
  const runtime = await ModelRuntime.create({ modelsPath: null });
  const builtin = runtime.getProvider(BUILTIN);
  for (const provider of providers) runtime.registerNativeProvider(provider);
  assert.equal(runtime.getProvider(BUILTIN), builtin);
  assert.equal((await runtime.getAuth(BUILTIN))?.auth.apiKey, primary.access);
  assert.equal(providers[0].auth.oauth?.isSubscription, true);
  await assert.rejects(() => providers[0].auth.oauth!.toAuth(primary), /^Error: Use a different ChatGPT account for OpenAI Codex 2\.$/);
});

test("two people in one workspace are different accounts, one person is not", async (t) => {
  const { dir, providers } = load(t);
  const member = (user: string) => ({
    ...credential("fixture-workspace"),
    access: token({ chatgpt_account_id: "fixture-workspace", chatgpt_user_id: user }),
  });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ [BUILTIN]: member("fixture-user-a") }));
  const oauth = providers[0].auth.oauth!;
  const colleague = member("fixture-user-b");
  assert.deepEqual(await oauth.toAuth(colleague), { apiKey: colleague.access });
  const sameAccount = /^Error: Use a different ChatGPT account for OpenAI Codex 2\.$/;
  await assert.rejects(() => oauth.toAuth(member("fixture-user-a")), sameAccount);
  // A token that names no user gives no proof of a second person.
  await assert.rejects(() => oauth.toAuth(credential("fixture-workspace")), sameAccount);
});

test("status bar names the account of the active slot only", async (t) => {
  const { dir, handlers } = load(t);
  const signedIn = (account: string, email: string) => ({
    ...credential(account),
    access: token({ chatgpt_account_id: account }, { email }),
  });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    [BUILTIN]: signedIn("fixture-primary", "primary@example.invalid"),
    [SECOND]: signedIn("fixture-secondary", "secondary@example.invalid"),
    [THIRD]: signedIn("fixture-tertiary", "tertiary@example.invalid\u001b[2J"),
  }));
  const shown = async (event: string, provider: string | undefined) => {
    const statuses: [string, string | undefined][] = [];
    const ctx = {
      model: provider && { provider },
      ui: { theme: { fg: (_color: string, text: string) => text }, setStatus: (key: string, text?: string) => statuses.push([key, text]) },
    } as unknown as ExtensionContext;
    await handlers.get(event)!({}, ctx);
    return statuses;
  };
  for (const event of ["session_start", "model_select", "agent_start"]) {
    assert.deepEqual(await shown(event, SECOND), [["codex-account", "secondary@example.invalid"]]);
  }
  assert.deepEqual(await shown("model_select", BUILTIN), [["codex-account", undefined]]);
  assert.deepEqual(await shown("model_select", undefined), [["codex-account", undefined]]);
  // Terminal control characters never reach the status bar.
  assert.deepEqual(await shown("model_select", THIRD), [["codex-account", undefined]]);
});

test("catalog tracks Pi's cache without copying routing overrides", (t) => {
  const { dir, providers } = load(t);
  const bundled = providers[0].getModels()[0];
  const catalogModel = { ...bundled, id: "fixture-added-model", provider: BUILTIN, baseUrl: "https://example.invalid", headers: { probe: "fixture" } };
  const path = join(dir, "models-store.json");
  writeFileSync(path, JSON.stringify({ [BUILTIN]: { models: [catalogModel], lastModified: 1 } }));
  assert(providers.every((provider) => !provider.getModels().some(({ id }) => id === catalogModel.id)));
  writeFileSync(path, JSON.stringify({ [BUILTIN]: { models: [catalogModel], lastModified: 4_102_444_800_000 } }));
  for (const provider of providers) {
    const added = provider.getModels().find(({ id }) => id === catalogModel.id);
    assert(added);
    assert.equal(added.provider, provider.id);
    assert.equal(added.baseUrl, bundled.baseUrl);
    assert.equal(added.headers, undefined);
  }
});

test("OAuth refresh receives Pi's timeout signal and leaves other credentials alone", async (t) => {
  const { dir, providers } = load(t);
  const primary = credential("fixture-primary");
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ [BUILTIN]: primary, [SECOND]: credential("fixture-secondary", 0) }));
  const runtime = await ModelRuntime.create({ modelsPath: null });
  runtime.registerNativeProvider(providers[0]);
  const refreshed = token({ chatgpt_account_id: "fixture-secondary" });
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
    assert(init?.signal instanceof AbortSignal);
    return Response.json({ access_token: refreshed, refresh_token: "fixture-refreshed", expires_in: 3600 });
  });
  assert.equal((await runtime.getAuth(SECOND))?.auth.apiKey, refreshed);
  assert.equal((await runtime.getAuth(BUILTIN))?.auth.apiKey, primary.access);
  assert.equal(fetch.mock.callCount(), 1);
});
