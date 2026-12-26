import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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

// Each operation constructs a fresh SDK client against the same empty service.
vi.mock("@nangohq/node", () => {
  const integrations = new Map<string, string>();
  const tokens = new Map<string, string>();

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
      return { configs: Array.from(integrations.keys(), (unique_key) => ({ unique_key })) };
    }

    async createIntegration({ provider, unique_key }: { provider: string; unique_key: string }) {
      if (!nangoServer.providers.includes(provider)) throw new Error("Unknown provider");
      integrations.set(unique_key, provider);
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

it("saves the first A2A server and authenticates a message with the retrieved token", async () => {
  const rows = new Map<string, unknown>();
  setNangoConfigStore({
    resolveEnvOverrides: () => ({ secretKey: "test-secret" }),
    read<T>(id: string, fallback: T) {
      return rows.has(id) ? rows.get(id) as T : structuredClone(fallback);
    },
    write: (id, value) => rows.set(id, value),
    delete: (id) => rows.delete(id),
  });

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
