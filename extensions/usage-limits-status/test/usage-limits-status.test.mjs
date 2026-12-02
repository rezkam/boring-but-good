import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const authDir = mkdtempSync(join(tmpdir(), "codex-status-test-"));
const tokenFor = (email) =>
	`fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/profile": { email } })).toString("base64url")}.fixture`;
writeFileSync(join(authDir, "auth.json"), JSON.stringify({
	"openai-codex": { access: "test-token", accountId: "test-account" },
	"openai-codex-2": { access: "second-token", accountId: "second-account" },
	"openai-codex-3": { access: tokenFor("third@example.invalid"), accountId: "third-account" },
	"openai-codex-unsafe": { access: tokenFor("unsafe@example.invalid\u001b[2J"), accountId: "unsafe-account" },
	"anthropic": { type: "oauth", access: "anthropic-token", refresh: "fixture-refresh", expires: 4102444800000 },
}));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = authDir;
const { default: extension, readClaudeCodeToken } = await import("../index.ts");
if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
const originalFetch = globalThis.fetch;
const shutdowns = [];
afterEach(async () => {
	for (const shutdown of shutdowns.splice(0)) await shutdown();
	globalThis.fetch = originalFetch;
});
after(() => { rmSync(authDir, { recursive: true, force: true }); });

// Tests never read Claude Code's real login: the reader is always replaced.
function harness(payload = {}, claudeCodeToken = undefined) {
	const handlers = new Map();
	let status;
	const colors = [];
	const ctx = {
		model: { provider: "openai-codex" },
		ui: {
			setStatus(key, value) {
				assert.equal(key, "usage-limits");
				status = value;
			},
			theme: { fg(color, text) { colors.push([color, text]); return text; } },
		},
	};
	globalThis.fetch = async () => ({ ok: true, json: async () => payload });
	extension({ on(name, handler) { handlers.set(name, handler); } }, async () => claudeCodeToken);
	shutdowns.push(() => handlers.get("session_shutdown")?.({}, ctx));
	return {
		ctx, colors,
		get status() { return status; },
		async emit(name, event = {}, context = ctx) { await handlers.get(name)(event, context); },
	};
}

test("shows a single limit with a compact reset countdown", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: {
			used_percent: 69, limit_window_seconds: 604800,
			reset_at: Date.now() / 1000 + 2 * 86400 + 3 * 3600 + 10 * 60,
		},
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 69% (resets in 2d3h10m)");
});

test("preserves the reset time on usage-only headers and accepts reset-after headers", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 69, reset_at: Date.now() / 1000 + 3600 },
	} });
	await app.emit("session_start");
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "70" } });
	assert.equal(app.status, "Codex used 70% (resets in 1h0m)");
	await app.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": "71",
		"x-codex-primary-reset-after-seconds": "600",
	} });
	assert.equal(app.status, "Codex used 71% (resets in 10m)");
});

test("ticks the countdown while idle and stops on session shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 69, reset_at: Date.now() / 1000 + 600 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 69% (resets in 10m)");
	t.mock.timers.tick(60000);
	assert.equal(app.status, "Codex used 69% (resets in 9m)");
	await app.emit("session_shutdown");
	t.mock.timers.tick(60000);
	assert.equal(app.status, "Codex used 69% (resets in 9m)");
});

test("shows percent used and warns at high usage", async () => {
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 20, limit_window_seconds: 18000 },
		secondary_window: { used_percent: 92, limit_window_seconds: 604800 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 5h 20% · 7d 92%");
	assert.ok(app.colors.some(([color, text]) => color === "success" && text === "20%"));
	assert.ok(app.colors.some(([color, text]) => color === "error" && text === "92%"));
});

test("shows only the weekly limit whether it is primary or secondary", async () => {
	for (const slot of ["primary_window", "secondary_window"]) {
		const app = harness({ rate_limit: {
			[slot]: { used_percent: 36, limit_window_seconds: 604800 },
		} });
		await app.emit("session_start");
		assert.equal(app.status, "Codex used 36%", slot);
	}
});

test("uses header window durations for weekly-only usage and preserves them on partial updates", async () => {
	const app = harness();
	await app.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": ["81"],
		"x-codex-primary-window-minutes": "10080",
	} });
	assert.equal(app.status, "Codex used 81%");
	assert.ok(app.colors.some(([color, text]) => color === "warning" && text === "81%"));
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "82" } });
	assert.equal(app.status, "Codex used 82%");
	await app.emit("after_provider_response", { headers: {} });
	assert.equal(app.status, "Codex used 82%");
	await app.emit("after_provider_response", { headers: { "x-codex-secondary-used-percent": "10" } });
	assert.equal(app.status, "Codex used 7d 82% · 7d 10%");
});

test("omits inactive zero-usage windows from payloads and headers", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 34, limit_window_seconds: 604800, reset_at: Date.now() / 1000 + 86400 },
		secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: Date.now() / 1000 - 60 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 34% (resets in 1d0h0m)");
	await app.emit("after_provider_response", { headers: {
		"x-codex-secondary-used-percent": "0",
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-after-seconds": "0",
	} });
	assert.equal(app.status, "Codex used 34% (resets in 1d0h0m)");
	await app.emit("after_provider_response", { headers: {
		"x-codex-secondary-used-percent": "0",
		"x-codex-secondary-reset-after-seconds": "600",
	} });
	assert.equal(app.status, "Codex used 7d 34% (resets in 1d0h0m) · 7d 0% (resets in 10m)");
});

test("blank headers neither invent windows nor replace known values", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 34, limit_window_seconds: 604800, reset_at: Date.now() / 1000 + 86400 },
	} });
	await app.emit("session_start");
	await app.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": " ",
		"x-codex-secondary-used-percent": "",
	} });
	assert.equal(app.status, "Codex used 34% (resets in 1d0h0m)");
	await app.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": "35",
		"x-codex-primary-reset-after-seconds": " ",
	} });
	assert.equal(app.status, "Codex used 35% (resets in 1d0h0m)");
});

test("clamps usage, keeps zero usage visible, and falls back to legacy window labels", async () => {
	const app = harness({ rate_limit: {
		primary_window: { used_percent: -3 },
		secondary_window: { used_percent: 120 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 5h 0% · 7d 100%");
});

test("ignores null and invalid windows instead of showing placeholders", async () => {
	const app = harness({ rate_limit: {
		primary_window: null,
		secondary_window: { used_percent: 0, limit_window_seconds: 604800 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 0%");
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "invalid" } });
	assert.equal(app.status, "Codex used 0%");
});

test("keeps a cached weekly label when headers do not report a duration", async () => {
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 36, limit_window_seconds: 604800 },
	} });
	await app.emit("session_start");
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "39" } });
	assert.equal(app.status, "Codex used 39%");
	await app.emit("after_provider_response", { headers: { "x-codex-secondary-used-percent": "10" } });
	assert.equal(app.status, "Codex used 7d 39% · 7d 10%");
});

test("formats short countdowns, rounds up partial minutes, and never shows negative time", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	for (const [seconds, suffix] of [[86400, "1d0h0m"], [3660, "1h1m"], [1, "1m"], [-60, "0m"]]) {
		const app = harness({ rate_limit: {
			primary_window: { used_percent: 69, reset_at: Date.now() / 1000 + seconds },
		} });
		await app.emit("session_start");
		assert.equal(app.status, `Codex used 69% (resets in ${suffix})`);
	}
});

test("keeps dual window labels with their own reset countdowns", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const app = harness({ rate_limit: {
		primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: Date.now() / 1000 + 600 },
		secondary_window: { used_percent: 69, limit_window_seconds: 604800, reset_at: Date.now() / 1000 + 86400 },
	} });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 5h 20% (resets in 10m) · 7d 69% (resets in 1d0h0m)");
});

test("each Codex provider shows the limits of its own stored login", async () => {
	const app = harness();
	const requests = [];
	const used = { "test-account": 69, "second-account": 12 };
	globalThis.fetch = async (_url, { headers }) => {
		requests.push([headers.Authorization, headers["ChatGPT-Account-Id"]]);
		return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: used[headers["ChatGPT-Account-Id"]] } } }) };
	};
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 69%");
	app.ctx.model = { provider: "openai-codex-2" };
	await app.emit("model_select");
	assert.equal(app.status, "Codex used 12%");
	assert.deepEqual(requests, [["Bearer test-token", "test-account"], ["Bearer second-token", "second-account"]]);
});

test("limits of one Codex login are never shown for another", async () => {
	const app = harness({ rate_limit: { primary_window: { used_percent: 69 } } });
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 69%");
	globalThis.fetch = async () => { throw new Error("offline"); };
	app.ctx.model = { provider: "openai-codex-2" };
	await app.emit("model_select");
	assert.equal(app.status, "Codex limits …");
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "12" } });
	assert.equal(app.status, "Codex used 12%");
	app.ctx.model = { provider: "openai-codex" };
	await app.emit("model_select");
	assert.equal(app.status, "Codex used 69%");
});

test("names the account of the Codex login in use before its limits", async () => {
	const app = harness({ rate_limit: { primary_window: { used_percent: 69 } } });
	app.ctx.model = { provider: "openai-codex-3" };
	const succeed = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("offline"); };
	await app.emit("session_start");
	assert.equal(app.status, "third@example.invalid · Codex limits …");
	globalThis.fetch = succeed;
	await app.emit("model_select");
	assert.equal(app.status, "third@example.invalid · Codex used 69%");
	assert.ok(app.colors.some(([color, text]) => color === "dim" && text === "third@example.invalid"));
	// A login whose token names no address shows limits alone.
	app.ctx.model = { provider: "openai-codex" };
	await app.emit("model_select");
	assert.equal(app.status, "Codex used 69%");
});

test("an address carrying terminal control characters is not shown", async () => {
	const app = harness({ rate_limit: { primary_window: { used_percent: 69 } } });
	app.ctx.model = { provider: "openai-codex-unsafe" };
	await app.emit("session_start");
	assert.equal(app.status, "Codex used 69%");
});

test("limits learned from response headers survive a failed usage request", async () => {
	const app = harness();
	globalThis.fetch = async () => { throw new Error("offline"); };
	await app.emit("session_start");
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "12" } });
	await app.emit("agent_end");
	assert.equal(app.status, "Codex used 12%");
});

test("a Codex provider without a stored login makes no request and reads response headers", async () => {
	for (const provider of ["openai-codex-team", "openai-codex/custom"]) {
		const app = harness();
		let requests = 0;
		globalThis.fetch = async () => { requests += 1; return { ok: false }; };
		app.ctx.model = { provider, id: "custom-model", api: "openai-responses" };
		await app.emit("model_select");
		assert.equal(app.status, "Codex limits …", provider);
		assert.equal(requests, 0, provider);
		await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "69" } });
		assert.equal(app.status, "Codex used 69%", provider);
	}
});

test("does not fetch or show usage for other providers even with Codex model IDs or APIs", async () => {
	for (const model of [
		{ provider: "deepseek" },
		{ provider: "openai", id: "gpt-codex", api: "openai-codex-responses" },
		{ provider: "custom-codex", id: "codex" },
		{ provider: "proxy-openai-codex", api: "openai-codex-responses" },
		{ id: "codex", api: "openai-codex-responses" },
		undefined,
	]) {
		const app = harness();
		app.ctx.model = model;
		let requests = 0;
		globalThis.fetch = async () => { requests += 1; return { ok: false }; };
		await app.emit("model_select");
		assert.equal(app.status, undefined, JSON.stringify(model));
		await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "69" } });
		assert.equal(app.status, undefined, JSON.stringify(model));
		assert.equal(requests, 0, JSON.stringify(model));
	}
});

test("shows Claude usage from response headers for the built-in provider and the bridge", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	for (const provider of ["anthropic", "claude-bridge"]) {
		const app = harness();
		let requests = 0;
		globalThis.fetch = async () => { requests += 1; return { ok: false }; };
		app.ctx.model = { provider };
		await app.emit("session_start");
		assert.equal(app.status, undefined, provider);
		await app.emit("after_provider_response", { headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.2",
			"anthropic-ratelimit-unified-5h-reset": String(Date.now() / 1000 + 3600),
			"anthropic-ratelimit-unified-7d-utilization": "0.69",
			"anthropic-ratelimit-unified-7d-reset": new Date(Date.now() + 86400000).toISOString(),
		} });
		assert.equal(app.status, "Claude used 5h 20% (resets in 1h0m) · 7d 69% (resets in 1d0h0m)", provider);
		await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.93" } });
		assert.equal(app.status, "Claude used 5h 93% (resets in 1h0m) · 7d 69% (resets in 1d0h0m)", provider);
		assert.ok(app.colors.some(([color, text]) => color === "error" && text === "93%"), provider);
		await app.emit("agent_end");
		await app.emit("model_select");
		assert.equal(app.status, "Claude used 5h 93% (resets in 1h0m) · 7d 69% (resets in 1d0h0m)", provider);
		// The stored login allows the one request at selection. The bridge has no login in this fixture.
		assert.equal(requests, provider === "anthropic" ? 1 : 0, provider);
	}
});

test("asks for Claude usage once, when a Claude model is first selected", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
	const usage = {
		five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600000).toISOString() },
		seven_day: { utilization: "69.4", resets_at: new Date(Date.now() + 86400000).toISOString() },
	};
	for (const [provider, token] of [["claude-bridge", "claude-code-token"], ["anthropic", "anthropic-token"]]) {
		const app = harness({}, "claude-code-token");
		const requests = [];
		globalThis.fetch = async (url, { headers }) => {
			requests.push([url, headers.Authorization]);
			return { ok: true, json: async () => usage };
		};
		app.ctx.model = { provider };
		await app.emit("session_start");
		assert.equal(app.status, "Claude used 5h 20% (resets in 1h0m) · 7d 69% (resets in 1d0h0m)", provider);
		await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" } });
		assert.equal(app.status, "Claude used 5h 25% (resets in 1h0m) · 7d 69% (resets in 1d0h0m)", provider);
		await app.emit("agent_end");
		await app.emit("model_select");
		await app.emit("session_start");
		assert.deepEqual(requests, [["https://api.anthropic.com/api/oauth/usage", `Bearer ${token}`]], provider);
	}
});

test("makes no Claude usage request without a login or once a response has reported usage", async () => {
	const signedOut = harness();
	let requests = 0;
	globalThis.fetch = async () => { requests += 1; return { ok: false }; };
	signedOut.ctx.model = { provider: "claude-bridge" };
	await signedOut.emit("session_start");
	assert.equal(signedOut.status, undefined);

	const app = harness({}, "claude-code-token");
	globalThis.fetch = async () => { requests += 1; return { ok: false }; };
	await app.emit("session_start");
	app.ctx.model = { provider: "claude-bridge" };
	await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.4" } });
	await app.emit("model_select");
	assert.equal(app.status, "Claude used 40%");
	assert.equal(requests, 1, "only the Codex request of the first session start");
});

test("does not repeat a Claude usage request that failed", async () => {
	for (const answer of [async () => ({ ok: false }), async () => { throw new Error("offline"); }]) {
		const app = harness({}, "claude-code-token");
		let requests = 0;
		globalThis.fetch = async () => { requests += 1; return answer(); };
		app.ctx.model = { provider: "claude-bridge" };
		await app.emit("session_start");
		await app.emit("model_select");
		await app.emit("agent_end");
		await app.emit("model_select");
		assert.equal(app.status, undefined);
		assert.equal(requests, 1);
	}
});

test("a late Claude usage response cannot restore the status after switching providers", async () => {
	const app = harness({}, "claude-code-token");
	let resolveFetch;
	globalThis.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
	app.ctx.model = { provider: "claude-bridge" };
	const pendingStart = app.emit("session_start");
	await new Promise(resolve => setImmediate(resolve));
	const otherContext = { ...app.ctx, model: { provider: "deepseek" } };
	await app.emit("model_select", {}, otherContext);
	assert.equal(app.status, undefined);
	resolveFetch({ ok: true, json: async () => ({ seven_day: { utilization: 40 } }) });
	await pendingStart;
	assert.equal(app.status, undefined);
	// The answer still belongs to that provider and shows when it is selected again.
	await app.emit("model_select");
	assert.equal(app.status, "Claude used 40%");
});

test("Claude and Codex limits stay with their own provider", async () => {
	const app = harness({ rate_limit: { primary_window: { used_percent: 69 } } });
	await app.emit("session_start");
	app.ctx.model = { provider: "claude-bridge" };
	await app.emit("model_select");
	assert.equal(app.status, undefined);
	await app.emit("after_provider_response", { headers: { "x-codex-primary-used-percent": "50" } });
	assert.equal(app.status, undefined);
	await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.4" } });
	assert.equal(app.status, "Claude used 40%");
	app.ctx.model = { provider: "openai-codex" };
	await app.emit("model_select");
	await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.9" } });
	assert.equal(app.status, "Codex used 69%");
	app.ctx.model = { provider: "claude-bridge" };
	await app.emit("model_select");
	assert.equal(app.status, "Claude used 40%");
	app.ctx.model = { provider: "custom-anthropic", api: "anthropic-messages" };
	await app.emit("model_select");
	await app.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.9" } });
	assert.equal(app.status, undefined);
});

test("a late Codex usage response cannot restore the status after switching providers", async () => {
	const app = harness();
	let resolveFetch;
	globalThis.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
	const pendingStart = app.emit("session_start");
	const otherContext = { ...app.ctx, model: { provider: "deepseek" } };
	await app.emit("model_select", {}, otherContext);
	assert.equal(app.status, undefined);
	resolveFetch({ ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 69 } } }) });
	await pendingStart;
	assert.equal(app.status, undefined);
});

test("keeps the loading status on a transient network failure", async () => {
	const app = harness();
	globalThis.fetch = async () => { throw new Error("offline"); };
	await app.emit("session_start");
	assert.equal(app.status, "Codex limits …");
});

// The reader itself, pointed at a temporary directory. On macOS a custom config directory has its own
// keychain item, which does not exist for these, so the real login is never read.
async function withEnv(changes, run) {
	const saved = Object.fromEntries(Object.keys(changes).map(name => [name, process.env[name]]));
	const apply = (values) => {
		for (const [name, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
	apply(changes);
	try { await run(); } finally { apply(saved); }
}

test("reads Claude Code's login from the credentials file of its config directory", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "claude-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = (content) => writeFileSync(join(dir, ".credentials.json"), content);
	const login = (claudeAiOauth) => JSON.stringify({ claudeAiOauth });
	await withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
		assert.equal(await readClaudeCodeToken(), undefined, "no file");
		store(login({ accessToken: "fixture-claude-token", refreshToken: "fixture-refresh", expiresAt: Date.now() + 60000 }));
		assert.equal(await readClaudeCodeToken(), "fixture-claude-token");
		store(login({ accessToken: "fixture-claude-token", expiresAt: Date.now() - 1 }));
		assert.equal(await readClaudeCodeToken(), undefined, "expired");
		store(login({ accessToken: "", expiresAt: Date.now() + 60000 }));
		assert.equal(await readClaudeCodeToken(), undefined, "empty token");
		store("{ not json");
		assert.equal(await readClaudeCodeToken(), undefined, "unreadable file");
		store(JSON.stringify({ mcpOAuth: {} }));
		assert.equal(await readClaudeCodeToken(), undefined, "no Claude login in the file");
	});
});

// Without a custom config directory macOS would read the real keychain login, so this runs elsewhere.
test("reads Claude Code's login from ~/.claude when no config directory is set", { skip: process.platform === "darwin" }, async (t) => {
	const home = mkdtempSync(join(tmpdir(), "claude-home-test-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".claude"));
	writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({
		claudeAiOauth: { accessToken: "fixture-home-token", expiresAt: Date.now() + 60000 },
	}));
	await withEnv({ CLAUDE_CONFIG_DIR: undefined, HOME: home }, async () => {
		assert.equal(await readClaudeCodeToken(), "fixture-home-token");
	});
});

// The macOS path with the keychain command replaced, so it runs on every platform and reads no keychain.
test("on macOS reads the keychain, naming the login keychain when the default search misses it", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "claude-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stored = (accessToken) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: Date.now() + 60000 } });
	const inLoginKeychain = (args) => args.at(-1).endsWith("login.keychain-db");
	let calls = [];
	const reader = (answer) => readClaudeCodeToken({ platform: "darwin", security: async (args) => { calls.push(args); return answer(args); } });

	await withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
		// A session without a desktop, such as SSH, can search the system keychain alone.
		assert.equal(await reader((args) => inLoginKeychain(args) ? stored("fixture-keychain-token") : undefined), "fixture-keychain-token");
		assert.equal(calls.length, 2);
		assert.equal(inLoginKeychain(calls[0]), false);
		assert.match(calls[0][calls[0].indexOf("-s") + 1], /^Claude Code-credentials-[0-9a-f]{8}$/);

		calls = [];
		assert.equal(await reader(() => stored("fixture-keychain-token")), "fixture-keychain-token");
		assert.equal(calls.length, 1, "the default search was enough");

		// A locked keychain answers nothing, and Claude Code then keeps the login in the file.
		writeFileSync(join(dir, ".credentials.json"), stored("fixture-file-token"));
		assert.equal(await reader(() => undefined), "fixture-file-token");
	});

	calls = [];
	await withEnv({ CLAUDE_CONFIG_DIR: undefined }, async () => {
		await reader(() => stored("fixture-keychain-token"));
		assert.equal(calls[0][calls[0].indexOf("-s") + 1], "Claude Code-credentials");
	});

	calls = [];
	await withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
		assert.equal(await readClaudeCodeToken({ platform: "linux", security: async (args) => { calls.push(args); return stored("no"); } }), "fixture-file-token");
		assert.equal(calls.length, 0, "no keychain outside macOS");
	});
});
