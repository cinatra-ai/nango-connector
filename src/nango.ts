import { createHmac, timingSafeEqual } from "node:crypto";
import { Nango, type ApiKeyCredentials, type BasicApiCredentials, type OAuth2Credentials } from "@nangohq/node";
import { getNangoConfigStore } from "./config-store";
import { GOOGLE_USERINFO_BASE_URL, GOOGLE_USERINFO_ENDPOINT } from "./google-account-identity";

export type NangoSettings = {
  secretKey?: string;
  serverUrl?: string;
};

export type NangoFrontendConfig = {
  apiURL?: string;
  baseURL?: string;
};

export type NangoConnectorKey =
  | "a2aServer"
  | "apify"
  | "apollo"
  | "claude"
  | "drupal"
  | "github"
  | "gmail"
  | "gemini"
  | "googleCalendar"
  | "googleOAuth"
  | "linkedin"
  | "openai"
  | "tailscale"
  | "tailscaleOauth"
  | "wordpress"
  | "youtube";

export type SavedNangoConnection = {
  connectorKey: NangoConnectorKey;
  connectionId: string;
  providerConfigKey: string;
  connectedAt: string;
  scope?: "app" | "user";
  userId?: string;
  displayName?: string;
  email?: string;
  authMode?: string;
  metadata?: Record<string, unknown>;
};

type NangoConnectionStore = {
  connections: Record<NangoConnectorKey, SavedNangoConnection[]>;
};

export const CINATRA_NANGO_PROVIDER_CONFIG_KEYS = {
  a2aServer: "cinatra-a2a-server",
  apify: "cinatra-apify",
  apollo: "cinatra-apollo",
  claude: "cinatra-anthropic",
  drupal: "cinatra-drupal",
  gemini: "cinatra-google-gemini",
  github: "cinatra-github",
  gmail: "cinatra-gmail",
  googleCalendar: "cinatra-google-calendar",
  googleOAuth: "cinatra-google-oauth",
  linkedin: "cinatra-linkedin",
  openai: "cinatra-openai",
  // Tailscale OAuth client (client_id + client_secret) is stored at the
  // INTEGRATION level via `ensureNangoIntegration({credentials})`.
  // Per-clone auth-keys are minted at clone-start time directly via the
  // Tailscale API (not stored in Nango). Single app-level credential.
  tailscale: "cinatra-tailscale",
  // Tailscale OAuth-client mode (cinatra-ai/tailscale-connector#23, Design C):
  // a distinct `tailscale` (auth_mode TWO_STEP) integration whose OAuth client
  // is connected via the Nango Connect UI (the secret is entered in Nango's
  // hosted UI — it never transits the Cinatra app). Kept separate from the
  // legacy `cinatra-tailscale` API-key integration so both modes coexist.
  tailscaleOauth: "cinatra-tailscale-oauth",
  wordpress: "cinatra-wordpress",
  youtube: "cinatra-youtube",
} as const;

export const CINATRA_NANGO_CONNECTION_IDS = {
  apify: "cinatra-apify",
  apollo: "cinatra-apollo",
  claude: "cinatra-anthropic-connection",
  gemini: "cinatra-google-gemini",
  github: "cinatra-github",
  gmail: "cinatra-gmail",
  googleCalendar: "cinatra-google-calendar",
  googleOAuth: "cinatra-google-oauth",
  openai: "cinatra-openai",
  // Connection record exists only to track configured/cleared status via the
  // existing `saveNangoConnectionRecord` store. The real
  // credentials live at the INTEGRATION level (see provider config key).
  tailscale: "cinatra-tailscale",
  wordpress: "cinatra-wordpress",
  youtube: "cinatra-youtube",
} as const;

// Connector keys whose ONE connection serves the whole installation although the
// Connect button stores it under the person who made it: GitHub is connected by
// an administrator, and every GitHub reader names no person (status, access
// token, repository list). For these keys a save replaces the stored connection,
// and a read without a person returns it. The definitions state it to the host
// (`oneForInstallation`).
export const SINGLE_CONNECTION_CONNECTOR_KEYS: ReadonlySet<NangoConnectorKey> = new Set(["github"]);

const NANGO_CONNECTOR_ID = "nango";
const NANGO_CONNECTIONS_CONNECTOR_ID = "nango_connections";

const EMPTY_NANGO_CONNECTION_STORE: NangoConnectionStore = {
  connections: {
    a2aServer: [],
    apify: [],
    apollo: [],
    claude: [],
    drupal: [],
    gemini: [],
    github: [],
    gmail: [],
    googleCalendar: [],
    googleOAuth: [],
    linkedin: [],
    openai: [],
    tailscale: [],
    tailscaleOauth: [],
    wordpress: [],
    youtube: [],
  },
};

// One-shot legacy-key SANITIZATION. Earlier, the central hub's
// `saveNangoConnectionAction` wrote credentials to the dead `nango_connection`
// connector-config key, which NO reader ever consumed (every reader uses the
// `nango` key via `getNangoSettings`). That writer was UNGATED, so the key's
// stored values are UNTRUSTED — any member could have seeded it. We therefore
// NEVER promote it into the live `nango` config: promoting a poisoned `serverUrl`
// would redirect the live bearer secret to an attacker host (exfiltration), and
// promoting a poisoned `secretKey` would route the workspace's OAuth through an
// attacker's Nango account (MITM). The only safe migration is to PHYSICALLY
// DELETE the dead key. Fully guarded so it NEVER throws into the cold-boot read
// path; the `legacyNangoKeyPurged` latch is set only on SUCCESS, so a
// failed/timed-out attempt retries on a later read (per security review).
const LEGACY_NANGO_CONNECTION_KEY = "nango_connection";
let legacyNangoKeyPurged = false;

function purgeLegacyNangoConnectionConfig(): void {
  try {
    const legacy = getNangoConfigStore().read<NangoSettings | null>(LEGACY_NANGO_CONNECTION_KEY, null);
    if (legacy !== null && legacy !== undefined) {
      // Physically remove the dead, untrusted key (any present row, incl. blank).
      // Its values are NEVER read back into live config.
      getNangoConfigStore().delete(LEGACY_NANGO_CONNECTION_KEY);
    }
    legacyNangoKeyPurged = true;
  } catch {
    // Degrade silently (e.g. cold-boot Postgres timeout); retry on a later read.
  }
}

function readStoredNangoSettings(): NangoSettings | "unread" {
  // Fix: cold-boot Postgres timeout resilience.
  //
  // During cold boot, Turbopack compiles many routes in parallel worker_threads.
  // Each worker independently evaluates auth.ts (which has a top-level
  // `await getGoogleOAuthSettings()`), triggering this DB call before the
  // schema-init sentinel is in place. If the 30-second Atomics.wait timeout
  // fires (due to concurrent DDL contention — see database.ts:ensurePostgresSchema),
  // propagating the error crashes all 55 routes that transitively import auth-session.ts.
  //
  // Graceful handling: on Postgres timeout, answer "unread": getNangoSettings()
  // then has only the values of the environment. Without a key there,
  // isNangoConfigured() → false.
  // auth.ts then initializes betterAuth without Google OAuth social provider,
  // which is acceptable (Google OAuth is optional; email/password auth still works).
  // The next warm request will succeed once schema init completes.
  try {
    const stored = getNangoConfigStore().read<NangoSettings>(NANGO_CONNECTOR_ID, {});
    if (!legacyNangoKeyPurged) {
      // Sanitize the dead, untrusted `nango_connection` key once. NEVER alters
      // the live `nango` value returned here.
      purgeLegacyNangoConnectionConfig();
    }
    return stored;
  } catch (err) {
    if (err instanceof Error && err.message.includes("Timed out while executing Postgres query")) {
      return "unread";
    }
    throw err;
  }
}

function readStoredNangoConnections() {
  return getNangoConfigStore().read<NangoConnectionStore>(NANGO_CONNECTIONS_CONNECTOR_ID, EMPTY_NANGO_CONNECTION_STORE);
}

function writeStoredNangoConnections(value: NangoConnectionStore) {
  getNangoConfigStore().write(NANGO_CONNECTIONS_CONNECTOR_ID, value);
}

export function buildNangoUserEndUserId(userId: string) {
  return `cinatra-user:${userId}`;
}

/**
 * The key and the address in use. `unread` says that the saved ones could not be read and the environment
 * does not set both: no address then does not mean the hosted service, and the key is sent nowhere.
 */
export function getNangoSettings(): NangoSettings & { unread?: true } {
  const read = readStoredNangoSettings();
  const stored = read === "unread" ? {} : read;

  // Env-override precedence is applied HOST-SIDE (cinatra-ai/cinatra#982,
  // Option A). The host reads the operator env vars declared in THIS package's
  // manifest `cinatra.envOverrides` and returns their CURRENT, trimmed values
  // keyed by settings/secrets KEY (`secretKey` / `serverUrl`). A blank
  // `NANGO_SECRET_KEY=` env line is treated as unset host-side and is absent
  // from the map, so it falls back to the DB-stored value — the exact
  // `?.trim() ||` precedence the evicted `process.env` reads carried (with
  // `??`, an empty string would "set" and shadow `stored.*`).
  //
  // This is an ACTOR-FREE read: the host resolves from `process.env` + the
  // static manifest, with no org/actor and no org-scoped settings/secrets port,
  // so the inbound-webhook signature-verify path (no actor in context) keeps
  // resolving the secret with env-first precedence.
  const env = getNangoConfigStore().resolveEnvOverrides?.() ?? {};
  return {
    secretKey: env.secretKey || stored.secretKey,
    serverUrl: env.serverUrl || stored.serverUrl,
    ...(read === "unread" && !(env.secretKey && env.serverUrl) && { unread: true }),
  };
}

/**
 * Which nango settings/secrets keys are currently supplied by an operator env
 * override (host-resolved from this package's manifest `cinatra.envOverrides`,
 * cinatra-ai/cinatra#982). The settings page uses this — never `process.env` —
 * to blank the write-only field and skip `required` when the value is
 * env-managed (the operator cannot override an env-provided value from the UI).
 */
export function getNangoSettingsEnvManaged(): { secretKey: boolean; serverUrl: boolean } {
  const env = getNangoConfigStore().resolveEnvOverrides?.() ?? {};
  return {
    secretKey: typeof env.secretKey === "string" && env.secretKey.length > 0,
    serverUrl: typeof env.serverUrl === "string" && env.serverUrl.length > 0,
  };
}

/**
 * Verify an incoming Nango webhook request.
 *
 * Self-hosted nango-server (0.70.x line) signs the RAW request body with
 * HMAC-SHA256 (hex digest) keyed by the environment's API secret key — the
 * SAME `secretKey` we use for API calls — and sends it in the
 * `X-Nango-Hmac-Sha256` header. Verified against upstream source:
 * server `getHmacSignatureHeader(secret, body)` is called with the env API
 * secret (`DBAPISecret['secret']`), and the SDK's `verifyIncomingWebhookRequest`
 * HMACs the raw body with `this.secretKey`. Self-hosted Nango has NO separate
 * webhook signing secret, so we verify with `secretKey` (no NANGO_WEBHOOK_SECRET).
 *
 * Fail-closed: returns false when the secret is unconfigured, the header is
 * missing, the signature is not a 64-char hex digest, or the constant-time
 * compare fails. Never throws; never short-circuits on length to avoid leaking timing.
 */
export function verifyNangoWebhookSignature(
  rawBody: string,
  headers: Record<string, unknown>,
): boolean {
  const secret = getNangoSettings().secretKey?.trim();
  if (!secret) {
    // No API secret key configured → cannot verify → reject every webhook
    // (intended secure default; the connect/save event flow remains primary).
    return false;
  }

  const headerKey = Object.keys(headers).find(
    (key) => key.toLowerCase() === "x-nango-hmac-sha256",
  );
  const provided = headerKey ? headers[headerKey] : undefined;
  if (typeof provided !== "string") {
    return false;
  }

  // Canonicalization guard: a SHA-256 HMAC hex digest is EXACTLY 64 lowercase
  // hex chars. Reject anything else BEFORE decoding. `Buffer.from(x, "hex")`
  // silently truncates at the first non-hex char, so without this an attacker
  // could append junk (e.g. a valid digest + "zz") and still decode to a
  // matching buffer (length-confusion bypass). Compare hex case-insensitively.
  if (!/^[0-9a-fA-F]{64}$/.test(provided)) {
    return false;
  }

  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  const providedBuf = Buffer.from(provided, "hex");
  // Both buffers are now guaranteed 32 bytes; timingSafeEqual is constant-time.
  try {
    return timingSafeEqual(expectedBuf, providedBuf);
  } catch {
    return false;
  }
}

/**
 * Save the key and the address, once the service accepted the two that apply after the save. A blank value
 * keeps what is there. A value that the environment fixes takes no other one. When the service refuses them or
 * cannot be asked, or the saved settings changed meanwhile, nothing is stored, and the error says why in
 * its `code`. Without a new value nothing is asked, stored or sent.
 */
export async function saveNangoSettings(input: NangoSettings) {
  // Not `readStoredNangoSettings`: it goes on without the saved settings when the database does not answer.
  const readStored = () => getNangoConfigStore().read<NangoSettings>(NANGO_CONNECTOR_ID, {});
  const stored = readStored();
  const fixed = getNangoConfigStore().resolveEnvOverrides?.() ?? {};
  const inUse = { secretKey: (fixed.secretKey || stored.secretKey)?.trim(), serverUrl: (fixed.serverUrl || stored.serverUrl)?.trim() };
  const next = {
    secretKey: (!fixed.secretKey && input.secretKey?.trim()) || inUse.secretKey,
    serverUrl: (!fixed.serverUrl && input.serverUrl?.trim()) || inUse.serverUrl,
  };
  // An entered value that would not be used: its other half must not go to a service it was not meant for.
  if ((["secretKey", "serverUrl"] as const).some((name) => fixed[name] && input[name]?.trim() && input[name].trim() !== inUse[name])) {
    throw saveRefusal("set-by-environment");
  }
  const isNewAddress = next.serverUrl !== inUse.serverUrl;
  if (!isNewAddress && next.secretKey === inUse.secretKey) return;
  // A key goes to a new address only when it was entered together with it.
  if (!next.secretKey || (isNewAddress && input.secretKey?.trim() !== next.secretKey)) throw saveRefusal("secret-key-required");
  if (!isSendableKey(next.secretKey)) throw saveRefusal("secret-key-rejected");
  await checkNangoSettings(next);

  // The host's write that depends on what is stored refuses settings with a secret, so they are read once more.
  const now = readStored();
  if (now.secretKey !== stored.secretKey || now.serverUrl !== stored.serverUrl) throw saveRefusal("changed-meanwhile");
  // The two that were checked, in one write, also where the environment sets one of them now. The key was entered:
  // without one, nothing comes this far.
  getNangoConfigStore().write(NANGO_CONNECTOR_ID, { ...now, ...next } satisfies NangoSettings);

  // Best-effort: disable the watermark of the connect window. The plan can refuse it.
  applyNangoConnectUINoWatermark(boundedNangoClientFor(next)).catch(() => null);
}

/**
 * Whether the key can be sent to this address. A user name or a password in it would be sent in place of the key, and
 * every call adds its own path at the end, which a query or a fragment would swallow.
 */
function isUsableServerUrl(address: string): boolean {
  if (/[?#]/.test(address) || !URL.canParse(address)) return false;
  const { protocol, username, password } = new URL(address);
  return /^https?:$/.test(protocol) && !username && !password;
}

/** The HTTP client leaves other characters out of the key it sends, so another key than this one would be checked. */
const isSendableKey = (key: string) => /^[\x21-\x7e]+$/.test(key);

/** Why the entered values were not saved. The host shows a sentence of its own for each code. */
const SAVE_REFUSALS = {
  "changed-meanwhile": "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.",
  "set-by-environment":
    "The environment of this instance sets the secret key or the server URL. Nothing was changed. Leave that field blank, or change the value in the environment.",
  "secret-key-required":
    "A new server URL needs the secret key of that service with it. Nothing was changed. Enter both, then try again.",
  "secret-key-rejected":
    "The connection service (Nango) did not accept this secret key. Nothing was changed. Copy the secret key of your Nango environment, then try again.",
  unreachable:
    "The connection service (Nango) could not be reached. Nothing was changed. Check that it is running and that the server URL is right, then try again.",
  "service-unavailable":
    "The connection service (Nango) answered with an error. Nothing was changed. Check the server URL and the Nango server logs, then try again.",
} as const;

const saveRefusal = (code: keyof typeof SAVE_REFUSALS) => Object.assign(new Error(SAVE_REFUSALS[code]), { code });

/** More than any real list of integrations: an answer is read up to here, counted as it is once unpacked. */
const LARGEST_ANSWER_BYTES = 5_000_000;

function boundedNangoClientFor(settings: NangoSettings) {
  const nango = nangoClientFor(settings);
  nango.http.defaults.maxContentLength = LARGEST_ANSWER_BYTES;
  return nango;
}

/**
 * Ask the service at this address for its integrations with this key, for the save and for the settings page. The answer
 * is "accepted", the HTTP status of a refusal, "another answer" where a server gives no list of integrations or a too
 * large one, or "unreachable", also for an address or a key that is not sent. An error of the client can repeat the
 * key, so it does not go on.
 */
export async function askNangoForIntegrations(
  settings: NangoSettings,
  milliseconds: number,
): Promise<"accepted" | "another answer" | "unreachable" | number> {
  const secretKey = settings.secretKey?.trim() ?? "";
  const serverUrl = settings.serverUrl?.trim();
  if (!isSendableKey(secretKey) || (serverUrl && !isUsableServerUrl(serverUrl))) return "unreachable";
  try {
    const nango = boundedNangoClientFor({ secretKey, serverUrl });
    // For the whole answer: a server that sends a little at a time does not keep the caller waiting.
    nango.http.defaults.signal = AbortSignal.timeout(milliseconds);
    const answer: { configs?: unknown } | null = await nango.listIntegrations();
    const list = answer?.configs;
    // Another server can answer this address with a page.
    const isList = Array.isArray(list) && list.every((entry) => typeof entry?.unique_key === "string" && entry.unique_key.trim());
    return isList ? "accepted" : "another answer";
  } catch (error) {
    // The client gives this code, without a status, to an answer that is too large.
    return readErrorStatus(error) ?? ((error as { code?: unknown } | null)?.code === "ERR_BAD_RESPONSE" ? "another answer" : "unreachable");
  }
}

/** Throws the refusal of a save, unless the service accepts the two. */
async function checkNangoSettings(settings: NangoSettings): Promise<void> {
  const answer = await askNangoForIntegrations(settings, 10_000);
  if (answer === "accepted") return;
  throw saveRefusal(answer === "unreachable" ? answer : answer === 401 || answer === 403 ? "secret-key-rejected" : "service-unavailable");
}

type ConnectUISettingsPayload = {
  showWatermark: boolean;
  defaultTheme: string;
  theme: { light: { primary: string }; dark: { primary: string } };
};

async function applyNangoConnectUINoWatermark(nango: InstanceType<typeof Nango>): Promise<void> {
  const baseUrl = (nango.serverUrl as string).replace(/\/$/, "");
  const headers = { Authorization: `Bearer ${nango.secretKey as string}` };

  // GET current administration to preserve existing theme values
  let current: ConnectUISettingsPayload | null = null;
  try {
    const res = await nango.http.get(`${baseUrl}/api/v1/connect-ui-administration?env=prod`, { headers });
    current = (res.data as { data: ConnectUISettingsPayload })?.data ?? null;
  } catch {
    // ignore — we'll use fallback defaults
  }

  await nango.http.put(
    `${baseUrl}/api/v1/connect-ui-administration?env=prod`,
    {
      showWatermark: false,
      defaultTheme: current?.defaultTheme ?? "system",
      theme: current?.theme ?? { light: { primary: "#000000" }, dark: { primary: "#ffffff" } },
    } satisfies ConnectUISettingsPayload,
    { headers },
  );
}

/** Whether requests can be sent now: as `getNangoClient` decides it. */
export function isNangoConfigured() {
  const settings = getNangoSettings();
  return !settings.unread && Boolean(settings.secretKey?.trim());
}

export function getNangoStatus() {
  return nangoStatusOf(getNangoSettings());
}

/** The status with settings that were read already. */
export function nangoStatusOf(settings: ReturnType<typeof getNangoSettings>) {
  if (settings.unread) {
    return {
      status: "not_connected" as const,
      detail: "The saved settings of the connection service could not be read.",
    };
  }

  if (settings.secretKey?.trim()) {
    return {
      status: "connected" as const,
      detail: settings.serverUrl?.trim() ? `Using the configured connection service at ${settings.serverUrl.trim()}` : "Using the default hosted connection service.",
    };
  }

  return {
    status: "not_connected" as const,
    detail: "Add a secret key to enable API and OAuth connections.",
  };
}

export function getNangoFrontendConfig(): NangoFrontendConfig {
  const settings = getNangoSettings();
  const serverUrl = settings.serverUrl?.trim();
  // `NANGO_PUBLIC_CONNECT_URL` is declared in this package's manifest
  // `cinatra.envOverrides` (`settings:connectUrl`) and resolved HOST-SIDE. It
  // has no DB backing (nothing ever writes a `connectUrl` config row), so this
  // is env-only — byte-equivalent to the evicted
  // `process.env.NANGO_PUBLIC_CONNECT_URL?.trim()` read (the host returns the
  // trimmed value, or nothing when the env var is unset/blank).
  const connectUrl = getNangoConfigStore().resolveEnvOverrides?.().connectUrl;

  if (!serverUrl && !connectUrl) {
    return {};
  }

  let derivedConnectUrl = connectUrl;
  if (!derivedConnectUrl && serverUrl) {
    try {
      const url = new URL(serverUrl);
      if (url.port === "3003") {
        url.port = "3009";
      }
      derivedConnectUrl = url.toString().replace(/\/$/, "");
    } catch {
      derivedConnectUrl = undefined;
    }
  }

  return {
    apiURL: serverUrl || undefined,
    baseURL: derivedConnectUrl || undefined,
  };
}

export function getNangoOAuthCallbackUrl() {
  const settings = getNangoSettings();
  const baseUrl = settings.serverUrl?.trim() || "https://api.nango.dev";

  try {
    // Nango builds the redirect it hands the provider by CONCATENATION
    // (`serverUrl + "/oauth/callback"`), so a server published under a path
    // prefix receives `https://example.test/nango/oauth/callback`. Resolving an
    // ABSOLUTE path (`new URL("/oauth/callback", baseUrl)`) against the base URL
    // discards that prefix and shows an origin-only address the provider never
    // receives. Keep the base path and append; a base URL that does not parse
    // still falls back to the hosted callback.
    const parsedBaseUrl = new URL(baseUrl);
    if (parsedBaseUrl.protocol !== "https:" && parsedBaseUrl.protocol !== "http:") {
      throw new Error("The Nango server URL must be an http(s) address.");
    }
    const base = `${parsedBaseUrl.origin}${parsedBaseUrl.pathname}`.replace(/\/+$/, "");
    return `${base}/oauth/callback`;
  } catch {
    return "https://api.nango.dev/oauth/callback";
  }
}

export function listSavedNangoConnections(
  connectorKey: NangoConnectorKey,
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
) {
  const store = readStoredNangoConnections();
  const allConnections = [...(store.connections[connectorKey] ?? [])];

  return filterConnectionsByOwner(allConnections, options);
}

type ConnectionOwner = Pick<SavedNangoConnection, "scope" | "userId">;

function filterConnectionsByOwner(allConnections: SavedNangoConnection[], options?: ConnectionOwner) {
  if (!options?.scope) {
    return allConnections;
  }

  return allConnections.filter((entry) => {
    const entryScope = entry.scope ?? "app";
    if (entryScope !== options.scope) {
      return false;
    }

    if (options.scope === "user") {
      return entry.userId === options.userId;
    }

    return true;
  });
}

// Cinatra's saved connections determine who owns an id.
export function requireNangoConnectionOwner(
  entries: SavedNangoConnection[],
  connectionId: string,
  owner: ConnectionOwner,
  action: "reconnect" | "save",
) {
  const saved = entries.filter((entry) => entry.connectionId === connectionId);
  if (action === "save" && saved.length === 0) return;

  const scope = owner.scope ?? "app";
  if (scope === "user" && !owner.userId) {
    throw new Error("Sign in again before reconnecting a user connection.");
  }
  if (!filterConnectionsByOwner(saved, { scope, userId: owner.userId }).length) {
    throw new Error(scope === "user"
      ? "You can only reconnect your own connection."
      : "This connection cannot be reconnected.");
  }
}

// The ONE connection a read gets. A read that names a person gets that person's
// own. A read that names no person gets the installation-wide one and never a
// person's own, except for SINGLE_CONNECTION_CONNECTOR_KEYS.
function pickPrimaryConnection(
  connectorKey: NangoConnectorKey,
  entries: SavedNangoConnection[],
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
): SavedNangoConnection | null {
  const scope = options?.scope ?? "app";
  const match = entries.find((entry) => {
    if ((entry.scope ?? "app") !== scope) {
      return false;
    }

    return scope === "user" ? entry.userId === options?.userId : true;
  });
  if (match) {
    return match;
  }

  if (!options?.scope && SINGLE_CONNECTION_CONNECTOR_KEYS.has(connectorKey)) {
    return entries[0] ?? null;
  }

  return null;
}

export function getPrimarySavedNangoConnection(
  connectorKey: NangoConnectorKey,
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
) {
  return pickPrimaryConnection(connectorKey, listSavedNangoConnections(connectorKey), options);
}

export function getPrimarySavedNangoConnections(
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
) {
  const store = readStoredNangoConnections();
  const result = {} as Partial<Record<NangoConnectorKey, SavedNangoConnection | null>>;

  for (const connectorKey of Object.keys(store.connections) as NangoConnectorKey[]) {
    result[connectorKey] = pickPrimaryConnection(connectorKey, store.connections[connectorKey] ?? [], options);
  }

  return result as Record<NangoConnectorKey, SavedNangoConnection | null>;
}

export function replacesNangoConnection(
  connectorKey: NangoConnectorKey,
  entry: SavedNangoConnection,
  next: Pick<SavedNangoConnection, "connectionId" | "scope" | "userId">,
  multiple = false,
) {
  if (SINGLE_CONNECTION_CONNECTOR_KEYS.has(connectorKey) || entry.connectionId === next.connectionId) {
    return true;
  }
  const scope = next.scope ?? "app";
  if ((entry.scope ?? "app") !== scope) return false;
  return scope === "user" ? entry.userId === next.userId : !multiple;
}

export async function saveNangoConnectionRecord(
  connectorKey: NangoConnectorKey,
  record: Omit<SavedNangoConnection, "connectorKey" | "connectedAt"> & { connectedAt?: string },
  options?: {
    multiple?: boolean;
    scope?: "app" | "user";
    userId?: string;
  },
) {
  const store = readStoredNangoConnections();
  const existing = store.connections[connectorKey] ?? [];
  const normalized: SavedNangoConnection = {
    connectedAt: record.connectedAt ?? new Date().toISOString(),
    scope: options?.scope ?? record.scope ?? "app",
    userId: options?.scope === "user" ? options.userId ?? record.userId : undefined,
    ...record,
    connectorKey,
  };

  const kept = existing.filter(
    (entry) => !replacesNangoConnection(connectorKey, entry, normalized, options?.multiple),
  );
  store.connections[connectorKey] = [...kept, normalized];
  writeStoredNangoConnections(store);
}

export async function removeNangoConnectionRecord(
  connectorKey: NangoConnectorKey,
  connectionId: string,
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
) {
  const store = readStoredNangoConnections();
  store.connections[connectorKey] = (store.connections[connectorKey] ?? []).filter((entry) => {
    if (entry.connectionId !== connectionId) {
      return true;
    }

    if (!options?.scope) {
      return false;
    }

    const entryScope = entry.scope ?? "app";
    if (entryScope !== options.scope) {
      return true;
    }

    if (options.scope === "user") {
      return entry.userId !== options.userId;
    }

    return false;
  });
  writeStoredNangoConnections(store);
}

export async function clearNangoConnectionRecords(
  connectorKey: NangoConnectorKey,
  options?: {
    scope?: "app" | "user";
    userId?: string;
  },
) {
  const store = readStoredNangoConnections();
  if (!options?.scope) {
    store.connections[connectorKey] = [];
  } else {
    store.connections[connectorKey] = (store.connections[connectorKey] ?? []).filter((entry) => {
      const entryScope = entry.scope ?? "app";
      if (entryScope !== options.scope) {
        return true;
      }

      if (options.scope === "user") {
        return entry.userId !== options.userId;
      }

      return false;
    });
  }
  writeStoredNangoConnections(store);
}

export function getNangoClient() {
  const settings = getNangoSettings();
  if (settings.unread) {
    throw new Error("The settings of the connection service could not be read. Try again.");
  }
  if (!settings.secretKey?.trim()) {
    throw new Error("The connection service is not configured. Set NANGO_SECRET_KEY or save a secret key in Cinatra.");
  }

  return nangoClientFor(settings);
}

function nangoClientFor(settings: NangoSettings) {
  const nango = new Nango({
    secretKey: settings.secretKey ?? "",
    ...(settings.serverUrl?.trim() ? { host: settings.serverUrl.trim() } : {}),
  });

  // The Nango SDK uses Axios internally. Disabling proxy auto-detection avoids
  // Node's legacy `url.parse()` path from surfacing as a dev-time deprecation warning.
  nango.http.defaults.proxy = false;

  // Requests go only to the configured service address: a redirect answer
  // fails the call instead of being followed.
  nango.http.defaults.maxRedirects = 0;

  return nango;
}

type IntegrationCredentials =
  | {
      type: "OAUTH2";
      client_id: string;
      client_secret: string;
      scopes?: string;
    }
  | undefined;

type NangoOAuth2IntegrationCredentials = {
  clientId?: string;
  clientSecret?: string;
  scopes?: string;
};

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { response?: { status?: number }; status?: number };
  return candidate.response?.status ?? candidate.status;
}

const CONNECTION_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE",
  "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);

/** Nango errors can echo credentials. Keep only the fields callers classify. */
export function throwNangoConnectError(
  operation: "getIntegration" | "listIntegrations" | "updateIntegration"
    | "createIntegration" | "createReconnectSession" | "createConnectSession"
    | "importConnection" | "fetchGoogleUserinfoProfile" | "deleteConnection",
  error: unknown,
): never {
  const rawStatus = readErrorStatus(error);
  const status = rawStatus !== undefined && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus : undefined;
  const source = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = [source?.code, source?.cause?.code].find(
    (value): value is string => typeof value === "string" && CONNECTION_CODES.has(value),
  );
  console.error("[nango-connector] connection service failure:", JSON.stringify({ operation, status: status ?? null, code: code ?? null }));
  const failure = new Error(
    "The connection service (Nango) could not be reached or did not accept the request. Check that it is running and that this instance uses its secret key, then try again.",
  );
  if (status !== undefined) Object.assign(failure, { status });
  if (code !== undefined) Object.assign(failure, { code });
  throw failure;
}

/** Null only when the service has no such integration. A failed read throws; its
 * text names no cause, because an error of the service can echo what was sent. */
async function readNangoIntegration(providerConfigKey: string) {
  if (!isNangoConfigured()) {
    return null;
  }

  try {
    const integration = await getNangoClient().getIntegration(
      { uniqueKey: providerConfigKey },
      { include: ["credentials"] },
    );

    return integration.data ?? null;
  } catch (error) {
    if (readErrorStatus(error) === 404) return null;
    throwNangoConnectError("getIntegration", error);
  }
}

export async function getNangoIntegration(providerConfigKey: string) {
  return readNangoIntegration(providerConfigKey).catch(() => null);
}

/**
 * The client of an integration, or null when there is none and also when the
 * service cannot be read. The settings of other connectors call this and show
 * their stored values while the service is down, so it does not throw. Use
 * `readNangoOAuth2IntegrationCredentials` where a missing client is a decision.
 */
export async function getNangoOAuth2IntegrationCredentials(
  providerConfigKey: string,
): Promise<NangoOAuth2IntegrationCredentials | null> {
  return readNangoOAuth2IntegrationCredentials(providerConfigKey).catch(() => null);
}

/** The same, but a service that cannot be read is an error, not a missing client. */
export async function readNangoOAuth2IntegrationCredentials(
  providerConfigKey: string,
): Promise<NangoOAuth2IntegrationCredentials | null> {
  const integration = await readNangoIntegration(providerConfigKey);
  const credentials = integration?.credentials;

  if (!credentials || credentials.type !== "OAUTH2") {
    return null;
  }

  return {
    clientId: typeof credentials.client_id === "string" && credentials.client_id.trim() ? credentials.client_id.trim() : undefined,
    clientSecret:
      typeof credentials.client_secret === "string" && credentials.client_secret.trim() ? credentials.client_secret.trim() : undefined,
    scopes: typeof credentials.scopes === "string" && credentials.scopes.trim() ? credentials.scopes.trim() : undefined,
  };
}

const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * The Google client that Connect gives to an integration. The stored client (the
 * `"google_oauth"` connector-config row) counts when it is complete. The service
 * holds a copy of it, and an older copy must not come back on Connect. The copy
 * is asked only while no complete client is stored. The two are never mixed: an
 * id with the secret of another client is no client.
 */
export async function getNangoGoogleOAuthClientCredentials(): Promise<{
  clientId?: string;
  clientSecret?: string;
}> {
  const stored = getNangoConfigStore().read<{ clientId?: unknown; clientSecret?: unknown }>(
    "google_oauth",
    {},
  );
  if (isFilled(stored.clientId) && isFilled(stored.clientSecret)) {
    return { clientId: stored.clientId, clientSecret: stored.clientSecret };
  }
  const held = await readNangoOAuth2IntegrationCredentials(CINATRA_NANGO_PROVIDER_CONFIG_KEYS.googleOAuth);
  return { clientId: held?.clientId, clientSecret: held?.clientSecret };
}

function isTakenIntegrationKey(error: unknown): boolean {
  const response = (error as { response?: {
    status?: unknown;
    data?: { error?: { code?: unknown; errors?: unknown } };
  } } | null)?.response;
  const detail = response?.data?.error;
  if (response?.status !== 400 || detail?.code !== "invalid_body" || !Array.isArray(detail.errors)) {
    return false;
  }
  // Nango reports a collision on uniqueKey, but validates the body field as unique_key.
  return detail.errors.some((entry) => {
    const path = entry?.path;
    return Array.isArray(path) && path.length === 1 && path[0] === "uniqueKey";
  });
}

export async function ensureNangoIntegration(input: {
  provider: string;
  providerConfigKey: string;
  displayName: string;
  credentials?: IntegrationCredentials;
}) {
  if (!isNangoConfigured()) {
    return null;
  }

  const nango = getNangoClient();
  let existing: boolean;
  try {
    const integrations = await nango.listIntegrations();
    existing = integrations.configs.some((integration) => integration.unique_key === input.providerConfigKey);
  } catch (error) {
    throwNangoConnectError("listIntegrations", error);
  }

  const body = {
    display_name: input.displayName,
    ...(input.credentials ? { credentials: input.credentials } : {}),
  };

  if (existing) {
    try {
      await nango.updateIntegration({ uniqueKey: input.providerConfigKey }, body);
    } catch (error) {
      throwNangoConnectError("updateIntegration", error);
    }
  } else {
    try {
      await nango.createIntegration({
        provider: input.provider,
        unique_key: input.providerConfigKey,
        ...body,
      });
    } catch (error) {
      if (input.credentials || !isTakenIntegrationKey(error)) {
        throwNangoConnectError("createIntegration", error);
      }
    }
  }
  return input.providerConfigKey;
}

// A2A credentials can exist in Nango before the local index has any pointers.
export async function createNangoIntegrationIfMissing(input: {
  provider: string;
  providerConfigKey: string;
  displayName: string;
}) {
  if (!isNangoConfigured()) return null;

  const nango = getNangoClient();
  try {
    const { configs } = await nango.listIntegrations();
    if (configs.some((integration) => integration.unique_key === input.providerConfigKey)) {
      return input.providerConfigKey;
    }
  } catch (error) {
    throwNangoConnectError("listIntegrations", error);
  }

  try {
    await nango.createIntegration({
      provider: input.provider,
      unique_key: input.providerConfigKey,
      display_name: input.displayName,
    });
  } catch (error) {
    // Another importer may have created the integration since we listed it.
    if (!isTakenIntegrationKey(error)) {
      throwNangoConnectError("createIntegration", error);
    }
  }
  return input.providerConfigKey;
}

export async function importNangoConnection(input: {
  connectorKey?: NangoConnectorKey;
  providerConfigKey: string;
  connectionId: string;
  credentials: Omit<ApiKeyCredentials, "raw"> | Omit<BasicApiCredentials, "raw"> | Omit<OAuth2Credentials, "raw">;
  metadata?: Record<string, unknown>;
  connectionConfig?: Record<string, unknown>;
  endUser?: {
    id: string;
    email?: string;
    display_name?: string;
  };
  tags?: Record<string, string>;
}) {
  if (!isNangoConfigured()) {
    return null;
  }

  if (input.connectorKey === "a2aServer") {
    // A2A imports directly. Load the integration helper lazily because it imports this module.
    const { ensureNangoConnectorIntegration } = await import("./nango-connect-ui");
    await ensureNangoConnectorIntegration(input.connectorKey);
  }

  const nango = getNangoClient();
  let response;
  try {
    response = await nango.http.post(`${nango.serverUrl}/connections`, {
      provider_config_key: input.providerConfigKey,
      connection_id: input.connectionId,
      credentials: input.credentials,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.connectionConfig ? { connection_config: input.connectionConfig } : {}),
      ...(input.endUser ? { end_user: input.endUser } : {}),
      ...(input.tags ? { tags: input.tags } : {}),
    }, { headers: { Authorization: `Bearer ${nango.secretKey}` } });
  } catch (error) {
    throwNangoConnectError("importConnection", error);
  }

  if (input.connectorKey) {
    // Schema-driven `multiple` lookup avoids silently overwriting
    // per-instance entries for multi-tenant connectors.
    // Dynamic import avoids the nango.ts ↔ nango-connectors.ts circular dep
    // that an eager top-level import would create.
    const { NANGO_CONNECTOR_DEFINITIONS } = await import("./nango-connectors");
    const multiple =
      NANGO_CONNECTOR_DEFINITIONS[input.connectorKey]?.multiple ?? false;
    // The end_user identity is the CORRECT label here (contrast the OAuth
    // Connect-UI path, cinatra-ai/cinatra#2766): `importNangoConnection` serves
    // the server-side API-key / bearer-token connectors (Gemini, Apify, Drupal,
    // A2A servers, registry credentials). Those credentials are app-level — no
    // separate authorized third-party ACCOUNT exists to name — so there is no
    // Google-style divergence between the app login and the connected account.
    // No Google connector reaches this path; they all go through
    // `saveNangoConnectorConnection`, which resolves the Google userinfo
    // identity instead.
    await saveNangoConnectionRecord(
      input.connectorKey,
      {
        connectionId: input.connectionId,
        providerConfigKey: input.providerConfigKey,
        displayName: input.endUser?.display_name,
        email: input.endUser?.email,
        metadata: input.metadata,
      },
      { multiple },
    );
  }

  return response.data as unknown;
}

export async function getNangoConnection(
  providerConfigKey: string,
  connectionId: string,
  options?: {
    forceRefresh?: boolean;
    refreshToken?: boolean;
  },
) {
  if (!isNangoConfigured()) {
    return null;
  }

  const nango = getNangoClient();

  try {
    return await nango.getConnection(
      providerConfigKey,
      connectionId,
      options?.forceRefresh ?? false,
      options?.refreshToken ?? true,
    );
  } catch {
    return null;
  }
}

export async function getNangoCredentials(
  providerConfigKey: string,
  connectionId: string,
  options?: {
    forceRefresh?: boolean;
  },
) {
  if (!isNangoConfigured()) {
    return null;
  }

  const nango = getNangoClient();

  try {
    return await nango.getToken(providerConfigKey, connectionId, options?.forceRefresh ?? false);
  } catch {
    return null;
  }
}

/**
 * Read the Google `userinfo` profile for a connection THROUGH THE NANGO PROXY
 * (cinatra-ai/cinatra#2766).
 *
 * The proxy attaches the connection's access token server-side inside Nango, so
 * the token never transits Cinatra — this call carries only the connection
 * pointer. `baseUrlOverride` targets googleapis.com because the Google provider
 * templates proxy to their own API hosts (gmail / calendar / youtube), not to
 * the shared userinfo endpoint.
 *
 * THROWS on failure (not-configured, proxy error, Google 403). The caller
 * (`resolveGoogleAccountIdentity`) turns a throw into "no email" — deliberately
 * never into the app-login email.
 */
export async function fetchGoogleUserinfoProfile(
  providerConfigKey: string,
  connectionId: string,
): Promise<unknown> {
  if (!isNangoConfigured()) {
    throw new Error("The connection service (Nango) is not configured.");
  }

  const nango = getNangoClient();
  let response;
  try {
    response = await nango.get({
      baseUrlOverride: GOOGLE_USERINFO_BASE_URL,
      endpoint: GOOGLE_USERINFO_ENDPOINT,
      providerConfigKey,
      connectionId,
      retries: 1,
    });
  } catch (error) {
    throwNangoConnectError("fetchGoogleUserinfoProfile", error);
  }

  return response.data;
}

/**
 * Delete a Nango integration entirely (provider config + the integration-level
 * credentials it stores). Idempotent; never throws past this boundary.
 *
 * Used by `clearTailscaleConnection` to scrub the OAuth client_secret from
 * Nango on Disconnect — without this, the integration credentials persist
 * after the operator clicks Disconnect, and the CLI can still read them
 * on the next `cinatra clone start`.
 */
export async function deleteNangoIntegration(providerConfigKey: string) {
  if (!isNangoConfigured()) {
    return;
  }
  const nango = getNangoClient();
  try {
    await nango.deleteIntegration(providerConfigKey);
  } catch {
    // Best-effort cleanup — the integration may already be gone, or the
    // operator may have removed it in the Nango admin console.
  }
}

export async function deleteNangoConnection(providerConfigKey: string, connectionId: string) {
  if (!isNangoConfigured()) {
    return;
  }

  const nango = getNangoClient();

  try {
    await nango.deleteConnection(providerConfigKey, connectionId);
  } catch {
    // Ignore missing connections so local clears still work.
  }
}

/**
 * AUTHORITATIVE connection delete (cinatra-ai/tailscale-connector#23, Design C).
 *
 * Unlike `deleteNangoConnection` (best-effort — swallows ALL errors so local
 * "clear" still works), this PROPAGATES a real failure. A `404` / already-gone
 * connection is the desired end state and resolves successfully (idempotent);
 * any other failure (5xx, network, 401/403) throws a SANITISED error so the
 * caller can retain its local pointer and report a failed disconnect rather than
 * falsely claim the stored credential was scrubbed while it lingers in Nango.
 *
 * Used by the Tailscale OAuth (TWO_STEP) disconnect, where the connection holds
 * the OAuth client secret. The error message never includes a secret or the raw
 * response body.
 */
export async function deleteNangoConnectionStrict(
  providerConfigKey: string,
  connectionId: string,
): Promise<void> {
  if (!isNangoConfigured()) {
    // Authoritative semantics: we CANNOT confirm the remote credential was
    // scrubbed when Nango is unreachable, so we must NOT report success (which
    // would let the caller falsely clear its pointer). Fail closed. (Contrast
    // the best-effort `deleteNangoConnection`, which returns here so local
    // clears still work.)
    throw new Error("The connection service (Nango) is not configured; cannot confirm the connection was deleted.");
  }

  const nango = getNangoClient();

  try {
    await nango.deleteConnection(providerConfigKey, connectionId);
  } catch (error) {
    // 404 / already-gone is success (idempotent).
    if (readErrorStatus(error) === 404) {
      return;
    }
    throwNangoConnectError("deleteConnection", error);
  }
}
