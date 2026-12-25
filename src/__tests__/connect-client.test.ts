// Which OAuth client Connect gives to an integration, driven through
// `ensureNangoConnectorIntegration` with the service at the edge of the SDK.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const service = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  listIntegrations: vi.fn(),
  updateIntegration: vi.fn(),
  createIntegration: vi.fn(),
}));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {} as Record<string, unknown> };
    getIntegration = service.getIntegration;
    listIntegrations = service.listIntegrations;
    updateIntegration = service.updateIntegration;
    createIntegration = service.createIntegration;
  },
}));

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { getNangoOAuth2IntegrationCredentials } from "../nango";
import { ensureNangoConnectorIntegration } from "../nango-connect-ui";

const rows = new Map<string, unknown>();
const STORED = { clientId: "id-stored", clientSecret: "secret-stored" };
const HELD = { type: "OAUTH2", client_id: "id-held", client_secret: "secret-held" };
const DOWN = { response: { status: 503, data: { error: { message: "echo secret-held" } } } };
const UNREADABLE = "The connection service (Nango) could not be read.";
const GOOGLE = ["googleOAuth", "gmail", "googleCalendar", "youtube"] as const;

/** The client that was given to the service, or undefined when nothing was written. */
function written() {
  const body = service.createIntegration.mock.calls[0]?.[0] as { credentials?: Record<string, string> } | undefined;
  expect(service.updateIntegration).not.toHaveBeenCalled();
  return body && { id: body.credentials?.client_id, secret: body.credentials?.client_secret };
}

beforeEach(() => {
  vi.resetAllMocks();
  rows.clear();
  service.listIntegrations.mockResolvedValue({ configs: [] });
  service.getIntegration.mockResolvedValue({ data: { credentials: HELD } });
  setNangoConfigStore({
    read: (id, fallback) => (rows.has(id) ? rows.get(id) : fallback) as never,
    write: () => undefined,
    delete: () => undefined,
    resolveEnvOverrides: () => ({ secretKey: "test-secret" }),
  });
});
afterEach(() => _resetNangoConfigStoreForTests());

describe("the Google client of Connect", () => {
  // Breaks when an older copy of the service comes back on Connect.
  it.each(GOOGLE)("%s gets the stored client, whatever the service holds", async (connector) => {
    rows.set("google_oauth", STORED);
    await ensureNangoConnectorIntegration(connector);
    expect(written()).toEqual({ id: "id-stored", secret: "secret-stored" });
  });

  // Breaks when an id goes out with the secret of another client.
  it.each([
    ["nothing", {}],
    ["an id without a secret", { clientId: "id-stored" }],
    ["a secret without an id", { clientSecret: "secret-stored" }],
    ["a blank id", { clientId: " ", clientSecret: "secret-stored" }],
  ])("is the one of the service while the store holds %s", async (_name, row) => {
    rows.set("google_oauth", row);
    await ensureNangoConnectorIntegration("gmail");
    expect(written()).toEqual({ id: "id-held", secret: "secret-held" });
  });
});

describe("a service without the integration", () => {
  it.each([
    ["googleOAuth", "Save the Google OAuth client ID and client secret first."],
    ["github", "Save the GitHub client ID and client secret first."],
    ["linkedin", "Save the LinkedIn client ID and client secret first."],
  ] as const)("%s asks for the client", async (connector, message) => {
    service.getIntegration.mockRejectedValue({ response: { status: 404 } });
    await expect(ensureNangoConnectorIntegration(connector)).rejects.toThrow(message);
    expect(written()).toBeUndefined();
  });

  it("LinkedIn takes the stored client", async () => {
    service.getIntegration.mockRejectedValue({ response: { status: 404 } });
    rows.set("linkedin", STORED);
    await ensureNangoConnectorIntegration("linkedin");
    expect(written()).toEqual({ id: "id-stored", secret: "secret-stored" });
  });
});

describe("a service that cannot be read", () => {
  // Breaks when the person is told to save a client that is saved, when an older
  // row replaces the client of the service, or when its text reaches the person.
  it.each([
    ["googleOAuth", {}],
    ["github", {}],
    ["linkedin", STORED],
  ] as const)("%s says so and writes nothing", async (connector, row) => {
    service.getIntegration.mockRejectedValue(DOWN);
    rows.set(connector, row);
    const refusal = await ensureNangoConnectorIntegration(connector).catch((error: unknown) => error);
    expect(String(refusal)).toContain(UNREADABLE);
    expect(JSON.stringify(refusal, Object.getOwnPropertyNames(refusal))).not.toContain("secret-held");
    expect(written()).toBeUndefined();
  });

  // Breaks when the settings page of another connector fails while the service is down.
  it("stays a missing client for the other connectors that ask", async () => {
    service.getIntegration.mockRejectedValue(DOWN);
    expect(await getNangoOAuth2IntegrationCredentials("cinatra-github")).toBeNull();
  });
});
