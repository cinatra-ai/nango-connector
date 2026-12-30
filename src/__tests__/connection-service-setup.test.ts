// The `connection-service-setup` provider (SDK ABI 2.13.0, cinatra#5329 S2):
// register(ctx) publishes it; `describe` carries the texts of the host's setup
// secrets step and never returns the secret key; `save` runs behind the same
// lazily resolved manage guard as the save action and does not redirect.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {} as Record<string, unknown> };
    serverUrl = "https://nango.test";
    secretKey = "sk-test";
    constructor(_input: unknown) {}
    listIntegrations = async () => ({ configs: [] });
  },
}));
const { redirectCalls } = vi.hoisted(() => ({ redirectCalls: [] as string[] }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    redirectCalls.push(to);
  },
}));

import type { ConnectionServiceSetupProvider, ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { register } from "../register";
import { _resetNangoConfigStoreForTests } from "../config-store";
import { _resetNangoConnectionMaterializerForTests } from "../connection-materializer";

type Provider = { packageName: string; impl: unknown };

function setup(options: { stored?: Record<string, unknown>; env?: Record<string, string> } = {}) {
  const registry = new Map<string, Provider[]>();
  const registered: Array<{ capability: string; provider: Provider }> = [];
  const ctx = {
    capabilities: {
      registerProvider: (capability: string, provider: Provider) => {
        registry.set(capability, [...(registry.get(capability) ?? []), provider]);
        registered.push({ capability, provider });
      },
      resolveProviders: (capability: string) => registry.get(capability) ?? [],
    },
  } as unknown as ExtensionHostContext;
  register(ctx);

  const store = new Map<string, unknown>();
  if (options.stored) store.set("nango", options.stored);
  const writes: unknown[] = [];
  registry.set("@cinatra-ai/host:connector-config", [
    {
      packageName: "@cinatra-ai/host",
      impl: {
        read: (id: string, fallback: unknown) => (store.has(id) ? store.get(id) : fallback),
        write: (id: string, value: unknown) => {
          writes.push(value);
          store.set(id, value);
        },
        delete: (id: string) => {
          store.delete(id);
        },
        resolveEnvOverrides: () => options.env ?? {},
      },
    },
  ]);
  const entry = registered.find((r) => r.capability === "connection-service-setup");
  return {
    registry,
    entry,
    provider: entry?.provider.impl as ConnectionServiceSetupProvider,
    store,
    writes,
  };
}

function allowGuard(registry: Map<string, Provider[]>, guarded: string[]) {
  registry.set("@cinatra-ai/host:extension-action-guard", [
    {
      packageName: "@cinatra-ai/host",
      impl: {
        require: async (packageId: string, mode: string) => {
          guarded.push(`${packageId}:${mode}`);
        },
      },
    },
  ]);
}

beforeEach(() => {
  _resetNangoConfigStoreForTests();
  _resetNangoConnectionMaterializerForTests();
  redirectCalls.length = 0;
});

describe("register(ctx) publishes connection-service-setup", () => {
  it("registers the provider under this package with describe and save", () => {
    const { entry, provider } = setup();
    expect(entry?.provider.packageName).toBe("@cinatra-ai/nango-connector");
    expect(typeof provider.describe).toBe("function");
    expect(typeof provider.save).toBe("function");
  });
});

describe("describe()", () => {
  it("with no key on file: not connected, the key is required, the first-time help", async () => {
    const { provider } = setup();
    const result = await provider.describe();
    expect(result.connected).toBe(false);
    expect(result.description).toBe(
      "Cinatra hands its secrets to Nango, which stores and manages external API credentials " +
        "and OAuth connections. Point this instance at the Nango it should use.",
    );
    const [secretKey, serverUrl] = result.fields;
    expect(secretKey).toMatchObject({ name: "secretKey", label: "Secret key", kind: "secret", required: true });
    expect(secretKey.help).toMatch(/^From your Nango dashboard: Environment Settings → Secret Key\./);
    expect(secretKey).not.toHaveProperty("value");
    expect(serverUrl).toMatchObject({
      name: expect.stringMatching(/^serverUrl:[0-9a-f]{64}$/),
      label: "Server URL",
      kind: "url",
      required: false,
      placeholder: "https://api.nango.dev",
      help: "Leave blank to use the default hosted service. Set this only if you run your own Nango instance.",
    });
    expect(serverUrl).not.toHaveProperty("value");
  });

  it("with a saved key: connected, the key is never returned, the stored server URL is", async () => {
    const { provider } = setup({ stored: { secretKey: "sk-saved", serverUrl: "https://nango.example" } });
    const result = await provider.describe();
    expect(result.connected).toBe(true);
    const [secretKey, serverUrl] = result.fields;
    expect(secretKey.required).toBe(false);
    expect(secretKey.help).toBe("Leave blank to keep the current saved key.");
    expect(secretKey).not.toHaveProperty("value");
    expect(JSON.stringify(result)).not.toContain("sk-saved");
    expect(serverUrl.value).toBe("https://nango.example");
  });

  it("with an env-managed server URL: the field stays blank and says so", async () => {
    const { provider } = setup({
      stored: { serverUrl: "https://stored.example" },
      env: { secretKey: "sk-env", serverUrl: "https://env.example" },
    });
    const result = await provider.describe();
    expect(result.connected).toBe(true);
    const [secretKey, serverUrl] = result.fields;
    expect(secretKey.required).toBe(false);
    expect(JSON.stringify(result)).not.toContain("sk-env");
    expect(serverUrl).not.toHaveProperty("value");
    expect(serverUrl.help).toBe(
      "Set by this instance's environment (NANGO_SERVER_URL) — leave blank to keep it. " +
        "That value decides which Nango is used, hosted or your own.",
    );
  });
});

describe("save()", () => {
  it("fails CLOSED when the guard service is missing: nothing persists", async () => {
    const { provider, writes } = setup();
    const formData = new FormData();
    formData.set("secretKey", "sk-new");
    await expect(provider.save(formData)).rejects.toThrow(/action-guard service is not registered/);
    expect(writes).toHaveLength(0);
  });

  it("a denying guard blocks persistence", async () => {
    const { provider, registry, writes } = setup();
    registry.set("@cinatra-ai/host:extension-action-guard", [
      {
        packageName: "@cinatra-ai/host",
        impl: {
          require: async () => {
            throw new Error("forbidden");
          },
        },
      },
    ]);
    const formData = new FormData();
    formData.set("secretKey", "sk-new");
    await expect(provider.save(formData)).rejects.toThrow("forbidden");
    expect(writes).toHaveLength(0);
  });

  it("runs the manage guard first, saves the trimmed fields and does not redirect", async () => {
    const { provider, registry, store } = setup({ stored: { secretKey: "sk-old", serverUrl: "https://old.example" } });
    const guarded: string[] = [];
    allowGuard(registry, guarded);
    const formData = new FormData();
    formData.set("secretKey", "  sk-new  ");
    formData.set((await provider.describe()).fields[1]!.name, "");
    formData.set("redirectTo", "/setup");
    await provider.save(formData);
    expect(guarded).toEqual(["@cinatra-ai/nango-connector:manage"]);
    expect(store.get("nango")).toEqual({ secretKey: "sk-new", serverUrl: "https://old.example" });
    expect(redirectCalls).toEqual([]);
  });
});
