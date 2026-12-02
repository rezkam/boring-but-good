import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isModelType, type ModelsStoreEntry, type OAuthCredential } from "@earendil-works/pi-ai";
import { builtinProviders, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, readStoredCredential, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const CODEX = "openai-codex";
const SLOTS = [2, 3].map((number) => ({ id: `${CODEX}-${number}`, label: `OpenAI Codex ${number}` }));

const STATUS_KEY = "codex-account";

// Pi stores no profile for a login, so who is signed in is read from the access token's own claims.
function claims(credential: OAuthCredential, group: "auth" | "profile"): Record<string, unknown> {
  try {
    const payload = JSON.parse(Buffer.from(credential.access.split(".")[1], "base64url").toString("utf8"));
    const value = payload?.[`https://api.openai.com/${group}`];
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

// The account ID names a workspace that several people can share. The user ID names the person.
function userId(credential: OAuthCredential) {
  const { chatgpt_user_id, user_id } = claims(credential, "auth");
  const id = chatgpt_user_id ?? user_id;
  return typeof id === "string" && id ? id : undefined;
}

function showAccount(ctx: ExtensionContext) {
  const slot = SLOTS.find(({ id }) => id === ctx.model?.provider);
  const credential = slot && readStoredCredential(slot.id);
  const email = credential?.type === "oauth" ? claims(credential, "profile").email : undefined;
  // The address is drawn on the terminal as is, so one carrying control characters is not shown.
  const safe = typeof email === "string" && /^[^\s\p{Cc}]+@[^\s\p{Cc}]+$/u.test(email) ? email : undefined;
  ctx.ui.setStatus(STATUS_KEY, safe && ctx.ui.theme.fg("dim", safe));
}

export default function (pi: Pick<ExtensionAPI, "registerProvider" | "on">) {
  const codex = builtinProviders().find((provider) => provider.id === CODEX);
  const oauth = codex?.auth.oauth;
  const baseUrl = codex?.baseUrl;
  if (!codex || !oauth || !baseUrl) throw new Error("Pi's built-in Codex provider is unavailable");

  const bundledModels = codex.getModels();
  const bundledAt = getBuiltinModelDataGeneratedAt() ?? 0;
  const cachePath = join(getAgentDir(), "models-store.json");
  let cacheRevision: string | undefined;
  let models = bundledModels;

  // Reuse Pi's catalog cache without making requests or applying another provider's models.json.
  function getModels() {
    try {
      const stat = statSync(cachePath, { bigint: true, throwIfNoEntry: false });
      if (!stat) {
        cacheRevision = undefined;
        models = bundledModels;
        return models;
      }
      const revision = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (revision !== cacheRevision) {
        const cache = JSON.parse(readFileSync(cachePath, "utf8").replace(/^\uFEFF/, "")) as Record<string, ModelsStoreEntry>;
        const entry = cache?.[CODEX];
        const merged = new Map(bundledModels.map((model) => [model.id, model]));
        if (typeof entry?.lastModified === "number" && entry.lastModified > bundledAt && Array.isArray(entry.models)) {
          for (const model of entry.models) {
            if (model && model.provider === CODEX && model.api === "openai-codex-responses" && isModelType(model, "chat")) {
              merged.set(model.id, model);
            }
          }
        }
        models = [...merged.values()];
        cacheRevision = revision;
      }
    } catch {
      // Pi may be rewriting the cache. Keep the last readable catalog and retry next time.
    }
    return models;
  }

  for (const slot of SLOTS) {
    const otherIds = [CODEX, ...SLOTS.map(({ id }) => id)].filter((id) => id !== slot.id);
    function requireDifferentAccount(credential: OAuthCredential) {
      if (typeof credential.accountId !== "string" || !credential.accountId) return;
      const user = userId(credential);
      for (const id of otherIds) {
        const other = readStoredCredential(id);
        if (other?.type !== "oauth" || other.accountId !== credential.accountId) continue;
        const otherUser = userId(other);
        // Without both user IDs there is no proof of two people, so a shared workspace counts as one login.
        if (user && otherUser && user !== otherUser) continue;
        throw new Error(`Use a different ChatGPT account for ${slot.label}.`);
      }
    }

    pi.registerProvider({
      ...codex,
      id: slot.id,
      name: slot.label,
      getModels: () => getModels().map((model) => ({
        ...model,
        provider: slot.id,
        name: `${model.name} (${slot.label})`,
        // Catalog entries supply capabilities, not a destination for this slot's credentials.
        baseUrl,
        headers: undefined,
      })),
      getAllModels: undefined,
      auth: {
        oauth: {
          ...oauth,
          name: slot.label,
          async login(interaction, options) {
            const credential = await oauth.login(interaction, options);
            requireDifferentAccount(credential);
            return credential;
          },
          async toAuth(credential) {
            requireDifferentAccount(credential);
            return oauth.toAuth(credential);
          },
        },
      },
    });
  }

  // A login can change the account without any event, so the status is also read again before each run.
  pi.on("session_start", (_event, ctx) => showAccount(ctx));
  pi.on("model_select", (_event, ctx) => showAccount(ctx));
  pi.on("agent_start", (_event, ctx) => showAccount(ctx));
}
