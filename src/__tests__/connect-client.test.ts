// Which OAuth client Connect gives to an integration, driven through
// `ensureNangoConnectorIntegration` with the service at the edge of the SDK.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const service = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  listIntegrations: vi.fn(),
  updateIntegration: vi.fn(),
  createIntegration: vi.fn(),
  deleteIntegration: vi.fn(),
  patch: vi.fn(),
  createConnectSession: vi.fn(),
  createReconnectSession: vi.fn(),
}));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { patch: service.patch, defaults: {} as Record<string, unknown> };
    getIntegration = service.getIntegration;
    listIntegrations = service.listIntegrations;
    updateIntegration = service.updateIntegration;
    createIntegration = service.createIntegration;
    deleteIntegration = service.deleteIntegration;
    createConnectSession = service.createConnectSession;
    createReconnectSession = service.createReconnectSession;
  },
}));

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { getNangoOAuth2IntegrationCredentials } from "../nango";
import { createNangoConnectSession, ensureNangoConnectorIntegration } from "../nango-connect-ui";

const rows = new Map<string, unknown>();
const STORED = { clientId: "id-stored", clientSecret: "secret-stored" };
const HELD = { type: "OAUTH2", client_id: "id-held", client_secret: "secret-held" };
const DOWN = {
  name: "secret-held",
  message: "echo secret-held",
  stack: "secret-held",
  cause: { code: "secret-held" },
  response: { status: 503, data: { error: { message: "echo secret-held" } } },
};
const FAILURE =
  "The connection service (Nango) could not be reached or did not accept the request. Check that it is running and that this instance uses its secret key, then try again.";
const GOOGLE = ["googleOAuth", "gmail", "googleCalendar", "youtube"] as const;

function expectLog(operation: string, status: number | null, code: string | null = null) {
  expect(vi.mocked(console.error).mock.calls).toEqual([
    ["[nango-connector] connection service failure:", JSON.stringify({ operation, status, code })],
  ]);
}

/** The client that was given to the service, or undefined when nothing was written. */
function written() {
  const body = service.createIntegration.mock.calls[0]?.[0] as { credentials?: Record<string, string> } | undefined;
  expect(service.updateIntegration).not.toHaveBeenCalled();
  return body && { id: body.credentials?.client_id, secret: body.credentials?.client_secret };
}

beforeEach(() => {
  vi.resetAllMocks();
  rows.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  service.listIntegrations.mockResolvedValue({ configs: [] });
  service.getIntegration.mockResolvedValue({ data: { credentials: HELD } });
  setNangoConfigStore({
    read: (id, fallback) => (rows.has(id) ? rows.get(id) : fallback) as never,
    write: () => undefined,
    delete: () => undefined,
    resolveEnvOverrides: () => ({ secretKey: "test-secret" }),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  _resetNangoConfigStoreForTests();
});

describe("the Google client of Connect", () => {
  // Breaks when an older copy of the service comes back on Connect.
  it.each(GOOGLE)("%s gets the stored client, whatever the service holds", async (connector) => {
    rows.set("google_oauth", STORED);
    await ensureNangoConnectorIntegration(connector);
    expect(service.getIntegration).not.toHaveBeenCalled();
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
    expect(refusal).toMatchObject({ message: FAILURE, status: 503 });
    expectLog("getIntegration", 503);
    expect(JSON.stringify(refusal, Object.getOwnPropertyNames(refusal))).not.toContain("secret-held");
    expect(written()).toBeUndefined();
  });

  // Breaks when the settings page of another connector fails while the service is down.
  it("stays a missing client for the other connectors that ask", async () => {
    service.getIntegration.mockRejectedValue(DOWN);
    expect(await getNangoOAuth2IntegrationCredentials("cinatra-github")).toBeNull();
  });
});

describe("Connect with a stored Google client", () => {
  const existing = { configs: [{ unique_key: "cinatra-gmail", credentials: HELD }] };

  beforeEach(() => {
    rows.set("google_oauth", STORED);
  });

  it("updates an existing integration with the stored client", async () => {
    service.listIntegrations.mockResolvedValue(existing);
    await ensureNangoConnectorIntegration("gmail");
    expect(service.updateIntegration).toHaveBeenCalledWith(
      { uniqueKey: "cinatra-gmail" },
      expect.objectContaining({
        credentials: expect.objectContaining({ client_id: STORED.clientId, client_secret: STORED.clientSecret }),
      }),
    );
    expect(service.createIntegration).not.toHaveBeenCalled();
    expect(service.getIntegration).not.toHaveBeenCalled();
  });

  it.each([
    "listIntegrations", "updateIntegration", "createIntegration", "createConnectSession", "createReconnectSession",
  ] as const)("hides the 503 from %s", async (operation) => {
    if (operation === "updateIntegration") service.listIntegrations.mockResolvedValue(existing);
    const reconnectConnectionId = operation === "createReconnectSession" ? "saved" : undefined;
    if (reconnectConnectionId) {
      rows.set("nango_connections", { connections: { gmail: [{ connectionId: reconnectConnectionId, scope: "app" }] } });
    }
    service[operation].mockRejectedValue(DOWN);
    const error = await createNangoConnectSession({ connectorKey: "gmail", reconnectConnectionId })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "Error", message: FAILURE, status: 503 });
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack", "status"]);
    expect(String((error as Error).stack)).not.toContain("secret-held");
    expectLog(operation, 503);
    expect(service.getIntegration).not.toHaveBeenCalled();
    if (operation === "listIntegrations") {
      expect(written()).toBeUndefined();
      expect(service.deleteIntegration).not.toHaveBeenCalled();
      expect(service.patch).not.toHaveBeenCalled();
    }
  });

  it.each([
    [{ code: "ECONNREFUSED" }, "ECONNREFUSED"],
    [{ code: "secret-held", cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }, "UND_ERR_CONNECT_TIMEOUT"],
    [{ code: "secret-held", status: "secret-held" }, undefined],
  ] as const)("filters socket metadata from %j", async (failure, code) => {
    service.listIntegrations.mockRejectedValue(failure);
    const error = await ensureNangoConnectorIntegration("gmail").catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: FAILURE });
    expect(error).not.toHaveProperty("status");
    expect(error).not.toHaveProperty("cause");
    if (code) expect(error).toHaveProperty("code", code);
    else expect(error).not.toHaveProperty("code");
    expectLog("listIntegrations", null, code);
  });

  it.each(["invalid input", "unique key already exists"])("accepts %s on create", async (message) => {
    service.createIntegration.mockRejectedValue({ response: { data: { error: { message } } } });
    await expect(ensureNangoConnectorIntegration("gmail")).resolves.toBe("cinatra-gmail");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("retries invalid input with credentials alone", async () => {
    service.listIntegrations.mockResolvedValue(existing);
    service.updateIntegration.mockRejectedValue(new Error("invalid input"));
    await expect(ensureNangoConnectorIntegration("gmail")).resolves.toBe("cinatra-gmail");
    expect(service.patch).toHaveBeenCalledOnce();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it.each(["deleteIntegration", "createIntegration"] as const)("hides a failed %s during replacement", async (operation) => {
    service.listIntegrations.mockResolvedValue(existing);
    service.updateIntegration.mockRejectedValue(new Error("invalid input"));
    service.patch.mockRejectedValue(DOWN);
    service[operation].mockRejectedValue(DOWN);
    await expect(ensureNangoConnectorIntegration("gmail")).rejects.toMatchObject({ message: FAILURE, status: 503 });
    expectLog(operation, 503);
    if (operation === "deleteIntegration") expect(service.createIntegration).not.toHaveBeenCalled();
  });

  it("creates the integration again when the old one is already gone", async () => {
    service.listIntegrations.mockResolvedValue(existing);
    service.updateIntegration.mockRejectedValue(new Error("invalid input"));
    service.patch.mockRejectedValue(DOWN);
    service.deleteIntegration.mockRejectedValue({ response: { status: 404 } });
    await expect(ensureNangoConnectorIntegration("gmail")).resolves.toBe("cinatra-gmail");
    expect(service.createIntegration).toHaveBeenCalledOnce();
  });
});
