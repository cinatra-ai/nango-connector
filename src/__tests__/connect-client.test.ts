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

describe("the LinkedIn client of Connect", () => {
  it("uses the stored pair when Nango holds only an id", async () => {
    service.getIntegration.mockResolvedValue({ data: { credentials: { type: "OAUTH2", client_id: HELD.client_id } } });
    rows.set("linkedin", STORED);
    await ensureNangoConnectorIntegration("linkedin");
    expect(written()).toEqual({ id: STORED.clientId, secret: STORED.clientSecret });
  });

  it("asks for the client when the id and secret come from different sources", async () => {
    service.getIntegration.mockResolvedValue({ data: { credentials: { type: "OAUTH2", client_id: HELD.client_id } } });
    rows.set("linkedin", { clientSecret: STORED.clientSecret });
    await expect(ensureNangoConnectorIntegration("linkedin")).rejects.toThrow(
      "Save the LinkedIn client ID and client secret first.",
    );
    expect(written()).toBeUndefined();
    expect(service.patch).not.toHaveBeenCalled();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it("prefers a complete pair from Nango", async () => {
    rows.set("linkedin", STORED);
    await ensureNangoConnectorIntegration("linkedin");
    expect(written()).toEqual({ id: HELD.client_id, secret: HELD.client_secret });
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

describe("Connect without integration credentials", () => {
  const existing = { configs: [{ unique_key: "cinatra-openai" }] };

  it.each(["updateIntegration", "createIntegration"] as const)("accepts a duplicate key on %s", async (operation) => {
    if (operation === "updateIntegration") service.listIntegrations.mockResolvedValue(existing);
    service[operation].mockRejectedValue(new Error("unique key already exists"));
    await expect(ensureNangoConnectorIntegration("openai")).resolves.toBe("cinatra-openai");
    expect(service[operation]).toHaveBeenCalledOnce();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it("rejects invalid input on create even without credentials", async () => {
    service.createIntegration.mockRejectedValue(new Error("invalid input"));
    await expect(ensureNangoConnectorIntegration("openai")).rejects.toThrow(FAILURE);
    expectLog("createIntegration", null);
  });

  it("keeps a saved connection when only the display name was refused", async () => {
    rows.set("nango_connections", { connections: { openai: [{ connectionId: "saved" }] } });
    service.listIntegrations.mockResolvedValue(existing);
    service.updateIntegration.mockRejectedValue(new Error("invalid input"));
    await expect(ensureNangoConnectorIntegration("openai")).resolves.toBe("cinatra-openai");
    expect(service.patch).not.toHaveBeenCalled();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
    expect(service.createIntegration).not.toHaveBeenCalled();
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

  it.each(["updateIntegration", "createIntegration"] as const)("rejects a duplicate key on %s", async (operation) => {
    if (operation === "updateIntegration") service.listIntegrations.mockResolvedValue(existing);
    service[operation].mockRejectedValue({
      response: { status: 409, data: { error: { message: "unique key already exists" } } },
    });
    await expect(ensureNangoConnectorIntegration("gmail")).rejects.toMatchObject({ message: FAILURE, status: 409 });
    expectLog(operation, 409);
    expect(service.patch).not.toHaveBeenCalled();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  const invalid = { response: { status: 400, data: { error: { message: "invalid input" } } } };

  function refuseUpdate() {
    service.listIntegrations.mockResolvedValue(existing);
    service.updateIntegration.mockRejectedValue(new Error("invalid input"));
  }

  it("retries invalid input with credentials alone", async () => {
    refuseUpdate();
    await expect(ensureNangoConnectorIntegration("gmail")).resolves.toBe("cinatra-gmail");
    expect(service.patch).toHaveBeenCalledOnce();
    expect(service.patch.mock.calls[0]?.[1]).toStrictEqual({
      credentials: service.updateIntegration.mock.calls[0]?.[1].credentials,
    });
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it.each([
    [503, false, DOWN],
    [503, true, DOWN],
    [400, true, invalid],
  ] as const)("stops on patch status %i (saved connection: %s)", async (status, saved, failure) => {
    refuseUpdate();
    if (saved) rows.set("nango_connections", { connections: { gmail: [{ connectionId: "saved" }] } });
    service.patch.mockRejectedValue(failure);
    await expect(ensureNangoConnectorIntegration("gmail")).rejects.toMatchObject({ message: FAILURE, status });
    expectLog("patchIntegration", status);
    expect(service.deleteIntegration).not.toHaveBeenCalled();
    expect(service.createIntegration).not.toHaveBeenCalled();
  });

  it.each([false, true])("rejects invalid input on create (replacement: %s)", async (replacement) => {
    if (replacement) {
      refuseUpdate();
      service.patch.mockRejectedValue(invalid);
    }
    service.createIntegration.mockRejectedValue(invalid);
    await expect(ensureNangoConnectorIntegration("gmail")).rejects.toMatchObject({ message: FAILURE, status: 400 });
    expectLog("createIntegration", 400);
    expect(service.deleteIntegration).toHaveBeenCalledTimes(replacement ? 1 : 0);
  });

  it.each(["deleteIntegration", "createIntegration"] as const)("hides a failed %s during replacement", async (operation) => {
    refuseUpdate();
    service.patch.mockRejectedValue(invalid);
    service[operation].mockRejectedValue(DOWN);
    await expect(ensureNangoConnectorIntegration("gmail")).rejects.toMatchObject({ message: FAILURE, status: 503 });
    expectLog(operation, 503);
    if (operation === "deleteIntegration") expect(service.createIntegration).not.toHaveBeenCalled();
  });

  it.each([false, true])("replaces a refused client without saved connections (already gone: %s)", async (gone) => {
    refuseUpdate();
    service.patch.mockRejectedValue(invalid);
    if (gone) service.deleteIntegration.mockRejectedValue({ response: { status: 404 } });
    await expect(ensureNangoConnectorIntegration("gmail")).resolves.toBe("cinatra-gmail");
    expect(service.deleteIntegration).toHaveBeenCalledWith("cinatra-gmail");
    expect(service.createIntegration).toHaveBeenCalledOnce();
    expect(service.createIntegration.mock.calls[0]?.[0].credentials).toStrictEqual(
      service.updateIntegration.mock.calls[0]?.[1].credentials,
    );
  });
});
