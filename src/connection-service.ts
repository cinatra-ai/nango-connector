import { Nango } from "@nangohq/node";
import type { NangoSettings } from "./nango";

// How this package reaches the connection service with given settings. Not exported from the package: a caller outside
// asks `getNangoClient`, which reads the settings itself.

type SettingsInUse = NangoSettings & { unread?: true };

/** The status with settings that were read already. */
export function nangoStatusOf(settings: SettingsInUse) {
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

export function nangoClientFor(settings: NangoSettings) {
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
export const isSendableKey = (key: string) => /^[\x21-\x7e]+$/.test(key);

/** More than any real list of integrations: an answer is read up to here, counted as it is once unpacked. */
const LARGEST_ANSWER_BYTES = 5_000_000;

export function boundedNangoClientFor(settings: NangoSettings) {
  const nango = nangoClientFor(settings);
  nango.http.defaults.maxContentLength = LARGEST_ANSWER_BYTES;
  return nango;
}

/**
 * Ask the service at this address for its integrations with this key, for the save and for the settings page. The answer
 * is "accepted", the HTTP status of a refusal, "another answer" where a server gives no list of integrations, a too
 * large one or one that breaks off, or "unreachable". Nothing is sent, and the answer is "unreachable", for settings that could not be read, and
 * for an address or a key that cannot be used. An error of the client can repeat the key, so it does not go on.
 */
export async function askNangoForIntegrations(
  settings: SettingsInUse,
  milliseconds: number,
): Promise<"accepted" | "another answer" | "unreachable" | number> {
  if (settings.unread) return "unreachable";
  const secretKey = settings.secretKey?.trim() ?? "";
  const serverUrl = settings.serverUrl?.trim();
  if (!isSendableKey(secretKey) || (serverUrl && !isUsableServerUrl(serverUrl))) return "unreachable";
  try {
    const nango = boundedNangoClientFor({ secretKey, serverUrl });
    // For the whole answer: a server that sends a little at a time does not keep the caller waiting.
    nango.http.defaults.signal = AbortSignal.timeout(milliseconds);
    const { configs: list }: { configs?: unknown } = await nango.listIntegrations();
    // Another server can answer this address with a page.
    const isList = Array.isArray(list) && list.every((entry) => typeof entry?.unique_key === "string" && entry.unique_key.trim());
    return isList ? "accepted" : "another answer";
  } catch (error) {
    const status = readErrorStatus(error);
    if (status !== undefined && status >= 300) return status;
    // A good status stands on the error of an answer that breaks off. One that is too large has this code and no status.
    const isAnswer = status !== undefined || (error as { code?: unknown } | null)?.code === "ERR_BAD_RESPONSE";
    return isAnswer ? "another answer" : "unreachable";
  }
}

export function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { response?: { status?: number }; status?: number };
  return candidate.response?.status ?? candidate.status;
}
