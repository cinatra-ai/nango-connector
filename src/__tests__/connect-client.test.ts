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

/** The service has the asked integration, with this client. */
const holds = (credentials: object) =>
  service.getIntegration.mockImplementation(async ({ uniqueKey }: { uniqueKey: string }) => ({ data: { unique_key: uniqueKey, credentials } }));

beforeEach(() => {
  vi.resetAllMocks();
  rows.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  service.listIntegrations.mockResolvedValue({ configs: [] });
  holds(HELD);
  setNangoConfigStore({
    read: (id, fallback) => (rows.has(id) ? rows.get(id) : fallback) as never,
    write: () => undefined,
    delete: () => undefined,
    resolveEnvOverrides: () => ({ secretKey: "test-secret" }),
  });
});
afterEach(() => {
  expect.soft(service.patch).not.toHaveBeenCalled();
  expect.soft(service.deleteIntegration).not.toHaveBeenCalled();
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
    holds({ type: "OAUTH2", client_id: HELD.client_id });
    rows.set("linkedin", STORED);
    await ensureNangoConnectorIntegration("linkedin");
    expect(written()).toEqual({ id: STORED.clientId, secret: STORED.clientSecret });
  });

  it("asks for the client when the id and secret come from different sources", async () => {
    holds({ type: "OAUTH2", client_id: HELD.client_id });
    rows.set("linkedin", { clientSecret: STORED.clientSecret });
    await expect(ensureNangoConnectorIntegration("linkedin")).rejects.toThrow(
      "Save the LinkedIn client ID and client secret first.",
    );
    expect(written()).toBeUndefined();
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
    expect(service.createIntegration).not.toHaveBeenCalled();
    expect(service.updateIntegration).not.toHaveBeenCalled();
  });

  // Breaks when the settings page of another connector fails while the service is down.
  it("stays a missing client for the other connectors that ask", async () => {
    service.getIntegration.mockRejectedValue(DOWN);
    expect(await getNangoOAuth2IntegrationCredentials("cinatra-github")).toBeNull();
  });
});

describe("Connect with a stored Google client", () => {
  beforeEach(() => {
    rows.set("google_oauth", STORED);
  });

  it.each([
    "listIntegrations", "createConnectSession", "createReconnectSession",
  ] as const)("hides the 503 from %s", async (operation) => {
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
    if (operation === "listIntegrations") expect(written()).toBeUndefined();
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
});

const duplicate = { code: "invalid_string", message: "Unique key already exists", path: ["uniqueKey"] };
const taken = { code: "invalid_body", errors: [duplicate] };

describe.each([
  ["gmail", "cinatra-gmail", "Gmail"],
  ["openai", "cinatra-openai", "OpenAI API"],
] as const)("%s integration writes", (connector, key, displayName) => {
  beforeEach(() => {
    rows.set("google_oauth", STORED);
    rows.set("nango_connections", { connections: { [connector]: [{ connectionId: "saved" }] } });
  });

  it("updates the display name and any credentials together", async () => {
    service.listIntegrations.mockResolvedValue({ configs: [{ unique_key: key }] });
    await expect(ensureNangoConnectorIntegration(connector)).resolves.toBe(key);
    const credentials = expect.objectContaining({ client_id: STORED.clientId, client_secret: STORED.clientSecret });
    expect(service.updateIntegration.mock.calls).toStrictEqual([
      [{ uniqueKey: key }, { display_name: displayName, ...(connector === "gmail" ? { credentials } : {}) }],
    ]);
    expect(service.createIntegration).not.toHaveBeenCalled();
    expect(service.getIntegration).not.toHaveBeenCalled();
  });

  describe.each(["updateIntegration", "createIntegration"] as const)("%s", (operation) => {
    const update = operation === "updateIntegration";

    it.each([
      ["field error", 400, { message: "Invalid input", errors: [{ message: "bad secret-held" }] }],
      ["unavailable", 503, { message: "invalid input secret-held" }],
      ["message alone", 400, { message: "Invalid input" }],
      ["server error", 500, { message: "secret-held" }],
      ["no response", null, null],
      ["taken key", 400, taken],
      ["duplicate words alone", 400, { message: duplicate.message }],
      ["duplicate words during outage", 503, { message: duplicate.message }],
      ["wrong status", 503, taken],
      ["wrong code", 400, { ...taken, code: "other" }],
      ["body field", 400, { ...taken, errors: [{ ...duplicate, path: ["unique_key"] }] }],
      ["longer path", 400, { ...taken, errors: [{ path: ["uniqueKey", "extra"] }] }],
      ["missing errors", 400, { code: "invalid_body" }],
      ["null errors", 400, { ...taken, errors: null }],
      ["non-array errors", 400, { ...taken, errors: duplicate }],
      ["missing path", 400, { ...taken, errors: [null, { message: duplicate.message }] }],
    ] as const)("%s", async (_label, status, detail) => {
      if (update) service.listIntegrations.mockResolvedValue({ configs: [{ unique_key: key }] });
      service[operation].mockRejectedValue({
        ...DOWN,
        message: "invalid input secret-held",
        response: status === null ? undefined : { status, data: { error: detail } },
      });

      const result = ensureNangoConnectorIntegration(connector);
      if (!update && connector === "openai" && status === 400 && detail === taken) {
        await expect(result).resolves.toBe(key);
        expect(console.error).not.toHaveBeenCalled();
      } else {
        const error = await result.catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ name: "Error", message: FAILURE });
        expect(Object.getOwnPropertyNames(error).sort()).toEqual(
          status === null ? ["message", "stack"] : ["message", "stack", "status"],
        );
        if (status !== null) expect(error).toHaveProperty("status", status);
        expect((error as Error).stack).not.toMatch(/secret-held|invalid input|unique key already exists/i);
        expectLog(operation, status);
      }
      expect(service[operation]).toHaveBeenCalledOnce();
      expect(service[update ? "createIntegration" : "updateIntegration"]).not.toHaveBeenCalled();
    });
  });
});

it("recognizes a taken key by its path even without a message", async () => {
  const error = { code: "invalid_body", errors: [null, { path: ["uniqueKey"] }] };
  service.createIntegration.mockRejectedValue({ response: { status: 400, data: { error } } });
  await expect(ensureNangoConnectorIntegration("openai")).resolves.toBe("cinatra-openai");
  expect(service.createIntegration).toHaveBeenCalledOnce();
  expect(service.updateIntegration).not.toHaveBeenCalled();
});
