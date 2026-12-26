import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import {
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS,
  getNangoConnection,
  importNangoConnection,
  listSavedNangoConnections,
} from "../nango";
import { nangoServer } from "./fixtures/nango-server";

type ConnectionBody = {
  provider_config_key: string;
  connection_id: string;
  credentials: { type: string; apiKey: string };
};

// Each operation constructs a fresh SDK client against the same service.
const { integrations, tokens, mutations, beforeList, beforeCreate } = vi.hoisted(() => ({
  beforeList: vi.fn<() => void>(),
  beforeCreate: vi.fn<(key: string, provider: string) => void>(),
  integrations: new Map<string, string>(),
  tokens: new Map<string, string>(),
  mutations: [] as string[],
}));

vi.mock("@nangohq/node", () => {
  class Nango {
    serverUrl = "https://nango.invalid";
    secretKey = "test-secret";
    http = {
      defaults: {},
      post: async (url: string, body: ConnectionBody) => {
        if (url !== this.serverUrl + "/connections") throw new Error("Unexpected route");
        const { provider_config_key, connection_id, credentials } = body;
        const provider = integrations.get(provider_config_key);
        if (!provider) throw new Error("Missing integration");
        if (provider !== "private-api-bearer" || credentials.type !== "API_KEY" || !credentials.apiKey) {
          throw new Error("Expected an API key for the bearer integration");
        }
        tokens.set(`${provider_config_key}/${connection_id}`, credentials.apiKey);
        return { data: { connection_id } };
      },
    };

    async listIntegrations() {
      beforeList();
      return { configs: Array.from(integrations.keys(), (unique_key) => ({ unique_key })) };
    }

    async createIntegration({ provider, unique_key }: { provider: string; unique_key: string }) {
      mutations.push("create");
      beforeCreate(unique_key, provider);
      if (!nangoServer.providers.includes(provider)) throw new Error("Unknown provider");
      integrations.set(unique_key, provider);
    }

    async updateIntegration() {
      mutations.push("update");
      throw new Error("invalid input");
    }

    async deleteIntegration(key: string) {
      mutations.push("delete");
      integrations.delete(key);
      for (const id of tokens.keys()) {
        if (id.startsWith(`${key}/`)) tokens.delete(id);
      }
    }

    async getConnection(key: string, id: string) {
      const apiKey = tokens.get(`${key}/${id}`);
      if (!apiKey) throw new Error("Missing connection");
      return { credentials: { type: "API_KEY", apiKey } };
    }
  }
  return { Nango };
});

afterEach(_resetNangoConfigStoreForTests);

beforeEach(() => {
  beforeList.mockReset();
  beforeCreate.mockReset();
  integrations.clear();
  tokens.clear();
  mutations.length = 0;
  const rows = new Map<string, unknown>();
  setNangoConfigStore({
    resolveEnvOverrides: () => ({ secretKey: "test-secret" }),
    read<T>(id: string, fallback: T) {
      return rows.has(id) ? rows.get(id) as T : structuredClone(fallback);
    },
    write: (id, value) => rows.set(id, value),
    delete: (id) => rows.delete(id),
  });
});

it("preserves the existing A2A integration and its credentials when the local index is empty", async () => {
  const providerConfigKey = CINATRA_NANGO_PROVIDER_CONFIG_KEYS.a2aServer;
  integrations.set(providerConfigKey, "private-api-bearer");
  tokens.set(`${providerConfigKey}/existing`, "existing-token");
  expect(listSavedNangoConnections("a2aServer")).toEqual([]);

  await importNangoConnection({
    connectorKey: "a2aServer",
    providerConfigKey,
    connectionId: "new",
    credentials: { type: "API_KEY", apiKey: "new-token" },
  });

  expect(listSavedNangoConnections("a2aServer")).toMatchObject([{ connectionId: "new", providerConfigKey }]);
  expect(tokens.get(`${providerConfigKey}/new`)).toBe("new-token");
  expect(mutations).toEqual([]);
  expect(tokens.get(`${providerConfigKey}/existing`)).toBe("existing-token");
});

it("saves the first A2A server and authenticates a message with the retrieved token", async () => {
  const baseUrl = "https://agent.invalid";
  const token = "test-agent-token";
  const connectionId = "agent-1";
  await expect(importNangoConnection({
    connectorKey: "a2aServer",
    providerConfigKey: CINATRA_NANGO_PROVIDER_CONFIG_KEYS.a2aServer,
    connectionId,
    credentials: { type: "API_KEY", apiKey: token },
    metadata: { baseUrl },
  })).resolves.toEqual({ connection_id: connectionId });

  const saved = listSavedNangoConnections("a2aServer").find((row) => row.metadata?.baseUrl === baseUrl);
  expect(saved).toBeDefined();
  const connection = await getNangoConnection(saved!.providerConfigKey, saved!.connectionId);
  const raw = connection?.credentials as { apiKey?: unknown } | undefined;
  const credentials = typeof raw?.apiKey === "string" && raw.apiKey.length > 0
    ? { token: raw.apiKey }
    : undefined;

  let messageAuthorization: string | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const authorization = request.headers.get("authorization");
    if (authorization !== `Bearer ${token}`) return new Response(null, { status: 401 });
    if (request.method === "GET" && request.url === baseUrl + "/.well-known/agent-card.json") {
      return Response.json({
        name: "Test agent", description: "Test peer", url: baseUrl, version: "1.0.0",
        protocolVersion: "0.3.0", preferredTransport: "JSONRPC", capabilities: {},
        defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: [],
      });
    }
    expect(request.method).toBe("POST");
    expect(request.url).toBe(baseUrl + "/");
    const rpc = await request.json();
    expect(rpc.method).toBe("message/send");
    messageAuthorization = authorization;
    return Response.json({
      jsonrpc: "2.0",
      id: rpc.id,
      result: { kind: "task", id: "task-1", contextId: "ctx-1", status: { state: "completed" } },
    });
  };

  const { createExternalA2AClient } = await import(
    path.join(__dirname, "../../../../../packages/a2a/src/external-client.ts")
  );
  const client = await createExternalA2AClient({ agentUrl: baseUrl, credentials, fetchImpl });
  await expect(client.sendTask("Hello")).resolves.toMatchObject({ id: "task-1" });
  expect(messageAuthorization).toBe(`Bearer ${token}`);
});

function createError(field: string, message: string) {
  const errors = [{ code: "invalid_string", message, path: [field] }];
  return Object.assign(new Error("Request failed with status code 400"), {
    response: { status: 400, data: { error: { code: "invalid_body", errors } } },
  });
}

const a2aImport = {
  connectorKey: "a2aServer",
  providerConfigKey: CINATRA_NANGO_PROVIDER_CONFIG_KEYS.a2aServer,
  connectionId: "new",
  credentials: { type: "API_KEY", apiKey: "new-token" },
} as const;

it("saves the connection when another importer creates the A2A integration first", async () => {
  beforeCreate.mockImplementationOnce((key, provider) => {
    integrations.set(key, provider);
    throw createError("uniqueKey", "Unique key already exists");
  });

  await importNangoConnection(a2aImport);

  expect(mutations).toEqual(["create"]);
  expect(tokens.get(`${a2aImport.providerConfigKey}/new`)).toBe("new-token");
  expect(listSavedNangoConnections("a2aServer")).toMatchObject([{ connectionId: "new" }]);
});

async function expectRefusal(status: number, serviceText: string) {
  const error = await importNangoConnection(a2aImport).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    name: "Error",
    message: "The connection service (Nango) could not be reached or did not accept the request. Check that it is running and that this instance uses its secret key, then try again.",
    status,
  });
  expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack", "status"]);
  expect(String((error as Error).stack)).not.toContain(serviceText);
  expect(tokens.size).toBe(0);
  expect(listSavedNangoConnections("a2aServer")).toEqual([]);
}

it("sanitizes a failed listing without saving the A2A connection", async () => {
  beforeList.mockImplementationOnce(() => {
    throw Object.assign(new Error("echo secret-held"), { response: { status: 503 } });
  });
  await expectRefusal(503, "secret-held");
  expect(mutations).toEqual([]);
});

it("sanitizes an invalid provider error without saving the A2A connection", async () => {
  beforeCreate.mockImplementationOnce(() => { throw createError("provider", "Invalid provider"); });
  await expectRefusal(400, "Invalid provider");
});

it.each([503, 400])("refuses a %i that only mentions a taken key", async (status) => {
  const message = "unique key already exists";
  beforeCreate.mockImplementationOnce((key, provider) => {
    // If the error is swallowed, the import can proceed all the way to saving.
    integrations.set(key, provider);
    if (status === 503) throw Object.assign(new Error(message), { response: { status } });
    throw createError("provider", message);
  });
  await expectRefusal(status, message);
});
