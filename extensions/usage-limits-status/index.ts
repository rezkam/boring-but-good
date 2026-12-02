import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type CodexAuth = {
	access?: string;
	accountId?: string;
};

type CodexWindow = {
	used_percent?: number;
	limit_window_seconds?: number;
	reset_at?: number;
};

type CodexUsagePayload = {
	rate_limit?: {
		primary_window?: CodexWindow | null;
		secondary_window?: CodexWindow | null;
	};
};

type CodexLimits = {
	primary?: CodexWindow;
	secondary?: CodexWindow;
};

const STATUS_KEY = "usage-limits";
const REFRESH_INTERVAL_MS = 60_000;
const AUTH_FILE = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");

export default function (pi: ExtensionAPI) {
	// Limits belong to one login, so they are kept per provider and never shown for another.
	const cache = new Map<string, { accountId?: string; limits?: CodexLimits; refreshedAt: number }>();
	let refreshGeneration = 0;
	let countdownTimer: ReturnType<typeof setInterval> | undefined;

	function startCountdown(ctx: ExtensionContext) {
		if (countdownTimer) clearInterval(countdownTimer);
		countdownTimer = setInterval(() => renderLimits(ctx), REFRESH_INTERVAL_MS);
		countdownTimer.unref?.();
	}

	function codexProvider(model: unknown): string | undefined {
		const provider = (model as { provider?: unknown } | undefined)?.provider;
		return typeof provider === "string" && provider.startsWith("openai-codex") ? provider : undefined;
	}

	function readCodexAuth(provider: string): CodexAuth | undefined {
		try {
			if (!existsSync(AUTH_FILE)) return undefined;
			const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8")) as Record<string, CodexAuth>;
			return Object.hasOwn(auth, provider) ? auth[provider] : undefined;
		} catch {
			return undefined;
		}
	}

	// Pi stores no profile for a login, so the address is read from the access token's own claims.
	function accountEmail(auth: CodexAuth | undefined): string | undefined {
		try {
			const payload = JSON.parse(Buffer.from(auth!.access!.split(".")[1], "base64url").toString("utf8"));
			const email = payload?.["https://api.openai.com/profile"]?.email;
			// It is drawn on the terminal as is, so an address carrying control characters is not shown.
			return typeof email === "string" && /^[^\s\p{Cc}]+@[^\s\p{Cc}]+$/u.test(email) ? email : undefined;
		} catch {
			return undefined;
		}
	}

	function usedPercent(window: CodexWindow | undefined): number | undefined {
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
		const provider = codexProvider(ctx.model);
		if (!provider) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		const limits = cache.get(provider)?.limits;
		const theme = ctx.ui.theme;
		const separator = ` ${theme.fg("dim", "·")} `;
		const email = accountEmail(readCodexAuth(provider));
		const account = email ? `${theme.fg("dim", email)}${separator}` : "";
		if (!limits) {
			ctx.ui.setStatus(STATUS_KEY, `${account}${theme.fg("dim", "Codex limits …")}`);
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
			account + (windows.length > 0
				? `${theme.fg("dim", "Codex used")} ${windows.join(separator)}`
				: theme.fg("dim", "Codex limits …")),
		);
	}

	async function refreshLimits(ctx: ExtensionContext, force = false) {
		const generation = ++refreshGeneration;
		const provider = codexProvider(ctx.model);
		if (!provider) {
			renderLimits(ctx);
			return;
		}

		// A provider that was signed in to another account since the last read starts over.
		const auth = readCodexAuth(provider);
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
		const provider = codexProvider(ctx.model);
		if (!provider) return;
		const cached = cache.get(provider);
		const header = (name: string): string | undefined => {
			const value = headers[name] ?? headers[name.toLowerCase()];
			return Array.isArray(value) ? value[0] : value;
		};
		const numericHeader = (name: string): number => {
			const value = header(name);
			return value?.trim() ? Number(value) : NaN;
		};
		const primaryUsed = numericHeader("x-codex-primary-used-percent");
		const secondaryUsed = numericHeader("x-codex-secondary-used-percent");
		if (!Number.isFinite(primaryUsed) && !Number.isFinite(secondaryUsed)) return;

		const updateWindow = (slot: "primary" | "secondary", used: number): CodexWindow | undefined => {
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
			accountId: readCodexAuth(provider)?.accountId,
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
		await refreshLimits(ctx, true);
	});

	pi.on("model_select", async (_event, ctx) => {
		startCountdown(ctx);
		await refreshLimits(ctx, true);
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
