import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

type StoredLogin = {
	type?: string;
	access?: string;
	accountId?: string;
	expires?: number;
};

type UsageWindow = {
	used_percent?: number;
	limit_window_seconds?: number;
	reset_at?: number;
};

type CodexUsagePayload = {
	rate_limit?: {
		primary_window?: UsageWindow | null;
		secondary_window?: UsageWindow | null;
	};
};

type Limits = {
	primary?: UsageWindow;
	secondary?: UsageWindow;
};

type ClaudeUsageWindow = { utilization?: unknown; resets_at?: unknown } | null;

type ClaudeUsagePayload = {
	five_hour?: ClaudeUsageWindow;
	seven_day?: ClaudeUsageWindow;
};

const STATUS_KEY = "usage-limits";
// The bridge reports Claude Code's plan usage under the header names of the built-in provider.
const CLAUDE_PROVIDERS = new Set(["anthropic", "claude-bridge"]);
const REFRESH_INTERVAL_MS = 60_000;
const CLAUDE_USAGE_TIMEOUT_MS = 10_000;
const KEYCHAIN_TIMEOUT_MS = 3_000;
const AUTH_FILE = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");

type ClaudeLoginSource = {
	platform?: NodeJS.Platform;
	// Answers with the keychain command's output, or nothing when it fails.
	security?: (args: string[]) => Promise<string | undefined>;
};

function runSecurity(args: string[]): Promise<string | undefined> {
	return new Promise((done) => {
		execFile("/usr/bin/security", args, { timeout: KEYCHAIN_TIMEOUT_MS }, (error, stdout) => done(error ? undefined : stdout));
	});
}

// The bridge runs on Claude Code's own login, which Pi does not hold. Claude Code keeps it in the
// macOS keychain, or in a file under its config directory. It is read here, never refreshed or written.
export async function readClaudeCodeToken(
	{ platform = process.platform, security = runSecurity }: ClaudeLoginSource = {},
): Promise<string | undefined> {
	const configDir = process.env.CLAUDE_CONFIG_DIR;
	const accessToken = (stored: string | undefined): string | undefined => {
		try {
			const login = JSON.parse(stored ?? "")?.claudeAiOauth;
			// An expired token is left for Claude Code to renew on its next request.
			return typeof login?.accessToken === "string" && login.accessToken && Number(login.expiresAt) > Date.now()
				? login.accessToken : undefined;
		} catch {
			return undefined;
		}
	};
	if (platform === "darwin") {
		// A custom config directory has its own keychain item, named after a hash of its path.
		const suffix = configDir ? `-${createHash("sha256").update(resolve(configDir)).digest("hex").slice(0, 8)}` : "";
		const find = ["find-generic-password", "-w", "-s", `Claude Code-credentials${suffix}`, "-a", userInfo().username];
		// A session without a desktop, such as SSH, can search the system keychain alone, so the
		// login keychain is named when the default search finds nothing.
		for (const keychain of [[], [join(homedir(), "Library", "Keychains", "login.keychain-db")]]) {
			const token = accessToken(await security([...find, ...keychain]));
			if (token) return token;
		}
	}
	// Also where Claude Code keeps the login on macOS when the keychain is locked.
	try {
		return accessToken(readFileSync(join(configDir ?? join(homedir(), ".claude"), ".credentials.json"), "utf8"));
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI, claudeCodeToken: () => Promise<string | undefined> = () => readClaudeCodeToken()) {
	// Limits belong to one login, so they are kept per provider and never shown for another.
	const cache = new Map<string, { accountId?: string; limits?: Limits; refreshedAt: number }>();
	const claudeAsked = new Set<string>();
	let refreshGeneration = 0;
	let countdownTimer: ReturnType<typeof setInterval> | undefined;

	function startCountdown(ctx: ExtensionContext) {
		if (countdownTimer) clearInterval(countdownTimer);
		countdownTimer = setInterval(() => renderLimits(ctx), REFRESH_INTERVAL_MS);
		countdownTimer.unref?.();
	}

	// Only the provider decides. A model ID or API name borrowed by another provider enables nothing.
	function subscription(model: unknown): { provider: string; label: "Codex" | "Claude" } | undefined {
		const provider = (model as { provider?: unknown } | undefined)?.provider;
		if (typeof provider !== "string") return undefined;
		if (provider.startsWith("openai-codex")) return { provider, label: "Codex" };
		return CLAUDE_PROVIDERS.has(provider) ? { provider, label: "Claude" } : undefined;
	}

	function readStoredLogin(provider: string): StoredLogin | undefined {
		try {
			if (!existsSync(AUTH_FILE)) return undefined;
			const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8")) as Record<string, StoredLogin>;
			return Object.hasOwn(auth, provider) ? auth[provider] : undefined;
		} catch {
			return undefined;
		}
	}

	// Pi stores no profile for a login, so the address is read from the access token's own claims.
	function accountEmail(auth: StoredLogin | undefined): string | undefined {
		try {
			const payload = JSON.parse(Buffer.from(auth!.access!.split(".")[1], "base64url").toString("utf8"));
			const email = payload?.["https://api.openai.com/profile"]?.email;
			// It is drawn on the terminal as is, so an address carrying control characters is not shown.
			return typeof email === "string" && /^[^\s\p{Cc}]+@[^\s\p{Cc}]+$/u.test(email) ? email : undefined;
		} catch {
			return undefined;
		}
	}

	function usedPercent(window: UsageWindow | undefined): number | undefined {
		if (typeof window?.used_percent !== "number" || !Number.isFinite(window.used_percent)) return undefined;
		return Math.round(Math.max(0, Math.min(100, window.used_percent)));
	}

	function resetCountdown(resetAt: number | undefined): string {
		if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return "";
		const minutes = Math.max(0, Math.ceil((resetAt * 1000 - Date.now()) / 60000));
		const days = Math.floor(minutes / 1440);
		const hours = Math.floor(minutes % 1440 / 60);
		const duration = `${days > 0 ? `${days}d` : ""}${days > 0 || hours > 0 ? `${hours}h` : ""}${minutes % 60}m`;
		return ` (resets in ${duration})`;
	}

	function renderLimits(ctx: ExtensionContext) {
		const active = subscription(ctx.model);
		if (!active) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		const { provider, label } = active;
		const limits = cache.get(provider)?.limits;
		const theme = ctx.ui.theme;
		const separator = ` ${theme.fg("dim", "·")} `;
		const email = label === "Codex" ? accountEmail(readStoredLogin(provider)) : undefined;
		const account = email ? `${theme.fg("dim", email)}${separator}` : "";
		// Codex limits are requested again and again. Claude limits may never be known, so there is no placeholder.
		const unknown = label === "Codex" ? `${account}${theme.fg("dim", "Codex limits …")}` : undefined;
		if (!limits) {
			ctx.ui.setStatus(STATUS_KEY, unknown);
			return;
		}

		const style = (value: number) => {
			const text = `${value}%`;
			if (value >= 90) return theme.fg("error", text);
			if (value >= 75) return theme.fg("warning", text);
			return theme.fg("success", text);
		};

		const visibleWindows = [limits.primary, limits.secondary]
			.map((window, index) => ({ window, index }))
			.filter(({ window }) => usedPercent(window) !== undefined
				&& !(window?.used_percent === 0 && typeof window.reset_at === "number" && window.reset_at <= Date.now() / 1000));
		const showLabels = visibleWindows.length > 1;
		const windows = visibleWindows.flatMap(({ window, index }) => {
			const used = usedPercent(window);
			if (used === undefined) return [];
			const seconds = window?.limit_window_seconds;
			let label = index === 0 ? "5h" : "7d";
			if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
				label = seconds % 86400 === 0 ? `${seconds / 86400}d`
					: seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)}m`;
			}
			return [`${showLabels ? `${label} ` : ""}${style(used)}${theme.fg("dim", resetCountdown(window?.reset_at))}`];
		});
		ctx.ui.setStatus(
			STATUS_KEY,
			windows.length > 0 ? `${account}${theme.fg("dim", `${label} used`)} ${windows.join(separator)}` : unknown,
		);
	}

	// Claude usage arrives with every response, so it is asked for only once: when a Claude model is
	// first selected and no response has reported it yet.
	async function requestClaudeUsage(ctx: ExtensionContext, provider: string, generation: number) {
		if (claudeAsked.has(provider) || cache.get(provider)?.limits) return;
		claudeAsked.add(provider);
		try {
			const login = provider === "anthropic" ? readStoredLogin(provider) : undefined;
			const token = provider === "anthropic"
				? (login?.type === "oauth" && Number(login.expires) > Date.now() ? login.access : undefined)
				: await claudeCodeToken();
			if (!token) return;

			const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
					"anthropic-beta": "oauth-2025-04-20",
					"User-Agent": "pi-coding-agent",
				},
				// Selecting a model never waits long for this.
				signal: AbortSignal.any([AbortSignal.timeout(CLAUDE_USAGE_TIMEOUT_MS), ...(ctx.signal ? [ctx.signal] : [])]),
			});
			if (!response.ok) return;

			const payload = (await response.json()) as ClaudeUsagePayload;
			// Usage a response reported in the meantime is newer than this answer.
			if (cache.get(provider)?.limits) return;
			const window = (entry: ClaudeUsageWindow | undefined, seconds: number): UsageWindow | undefined => {
				const raw = entry?.utilization;
				// A percentage, sent as a number or as text.
				const used = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
				if (!Number.isFinite(used)) return undefined;
				const reset = typeof entry?.resets_at === "string" ? Date.parse(entry.resets_at) / 1000 : NaN;
				return { used_percent: used, reset_at: Number.isFinite(reset) ? reset : undefined, limit_window_seconds: seconds };
			};
			cache.set(provider, {
				limits: { primary: window(payload.five_hour, 18000), secondary: window(payload.seven_day, 604800) },
				refreshedAt: Date.now(),
			});
			// The answer is kept for its provider even when another model was selected in the meantime.
			if (generation === refreshGeneration) renderLimits(ctx);
		} catch {
			// The first response fills the status in instead.
		}
	}

	async function refreshLimits(ctx: ExtensionContext, force = false, selected = false) {
		const generation = ++refreshGeneration;
		const active = subscription(ctx.model);
		if (active?.label !== "Codex") {
			renderLimits(ctx);
			if (active && selected) await requestClaudeUsage(ctx, active.provider, generation);
			return;
		}
		const { provider } = active;

		// A provider that was signed in to another account since the last read starts over.
		const auth = readStoredLogin(provider);
		if (auth?.accountId && cache.get(provider)?.accountId !== auth.accountId) cache.delete(provider);
		const cached = cache.get(provider);
		if (!force && cached?.limits && Date.now() - cached.refreshedAt < REFRESH_INTERVAL_MS) {
			renderLimits(ctx);
			return;
		}

		renderLimits(ctx);

		try {
			if (!auth?.access || !auth.accountId) return;

			const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
				headers: {
					Authorization: `Bearer ${auth.access}`,
					"ChatGPT-Account-Id": auth.accountId,
					"User-Agent": "pi-coding-agent",
					originator: "pi",
				},
				signal: ctx.signal,
			});
			if (!response.ok) return;

			const payload = (await response.json()) as CodexUsagePayload;
			if (generation !== refreshGeneration) return;

			cache.set(provider, {
				accountId: auth.accountId,
				limits: {
					primary: payload.rate_limit?.primary_window ?? undefined,
					secondary: payload.rate_limit?.secondary_window ?? undefined,
				},
				refreshedAt: Date.now(),
			});
			renderLimits(ctx);
		} catch {
			// Keep the previous status; transient auth/network failures should not be noisy.
		}
	}

	function updateFromHeaders(ctx: ExtensionContext, headers: Record<string, string | string[] | undefined>) {
		const active = subscription(ctx.model);
		if (!active) return;
		const { provider } = active;
		const cached = cache.get(provider);
		const header = (name: string): string | undefined => {
			const value = headers[name] ?? headers[name.toLowerCase()];
			return Array.isArray(value) ? value[0] : value;
		};
		const numericHeader = (name: string): number => {
			const value = header(name);
			return value?.trim() ? Number(value) : NaN;
		};
		if (active.label === "Claude") {
			const prefix = "anthropic-ratelimit-unified";
			const resetAt = (name: string): number => {
				const seconds = numericHeader(name);
				return Number.isFinite(seconds) ? seconds : Date.parse(header(name) ?? "") / 1000;
			};
			const claudeWindow = (slot: "primary" | "secondary", name: string, seconds: number): UsageWindow | undefined => {
				const previous = cached?.limits?.[slot];
				// A fraction from 0 to 1.
				const utilization = numericHeader(`${prefix}-${name}-utilization`);
				if (!Number.isFinite(utilization)) return previous;
				const reset = resetAt(`${prefix}-${name}-reset`);
				return {
					used_percent: utilization * 100,
					reset_at: Number.isFinite(reset) && reset > 0 ? reset : previous?.reset_at,
					limit_window_seconds: seconds,
				};
			};
			const limits = { primary: claudeWindow("primary", "5h", 18000), secondary: claudeWindow("secondary", "7d", 604800) };
			if (limits.primary === cached?.limits?.primary && limits.secondary === cached?.limits?.secondary) return;
			cache.set(provider, { limits, refreshedAt: Date.now() });
			renderLimits(ctx);
			return;
		}

		const primaryUsed = numericHeader("x-codex-primary-used-percent");
		const secondaryUsed = numericHeader("x-codex-secondary-used-percent");
		if (!Number.isFinite(primaryUsed) && !Number.isFinite(secondaryUsed)) return;

		const updateWindow = (slot: "primary" | "secondary", used: number): UsageWindow | undefined => {
			const previous = cached?.limits?.[slot];
			if (!Number.isFinite(used)) return previous;
			const minutes = numericHeader(`x-codex-${slot}-window-minutes`);
			const resetAfter = numericHeader(`x-codex-${slot}-reset-after-seconds`);
			return {
				used_percent: used,
				reset_at: Number.isFinite(resetAfter) && resetAfter >= 0
					? Date.now() / 1000 + resetAfter : previous?.reset_at,
				limit_window_seconds: Number.isFinite(minutes) && minutes > 0
					? minutes * 60 : previous?.limit_window_seconds,
			};
		};
		cache.set(provider, {
			accountId: readStoredLogin(provider)?.accountId,
			limits: {
				primary: updateWindow("primary", primaryUsed),
				secondary: updateWindow("secondary", secondaryUsed),
			},
			refreshedAt: Date.now(),
		});
		renderLimits(ctx);
	}

	pi.on("session_start", async (_event, ctx) => {
		startCountdown(ctx);
		await refreshLimits(ctx, true, true);
	});

	pi.on("model_select", async (_event, ctx) => {
		startCountdown(ctx);
		await refreshLimits(ctx, true, true);
	});

	pi.on("session_shutdown", () => {
		if (countdownTimer) clearInterval(countdownTimer);
		countdownTimer = undefined;
	});

	pi.on("after_provider_response", async (event, ctx) => {
		updateFromHeaders(ctx, event.headers ?? {});
	});

	pi.on("agent_end", async (_event, ctx) => {
		await refreshLimits(ctx, true);
	});
}
