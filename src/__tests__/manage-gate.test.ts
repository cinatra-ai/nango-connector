/**
 * Security proof, by behaviour: every road that saves the connection-service
 * credentials runs behind the host's manage guard.
 *
 * There are three roads to the same write, and the test takes each one from
 * where its caller takes it:
 *   - the server action that `../actions` exports, guarded by the REAL
 *     `requireExtensionAction` of the extension SDK (a recording guard is bound
 *     to its host slot);
 *   - the save action on the `nango-system` provider and the save of the
 *     `connection-service-setup` provider, both as `register(ctx)` REGISTERED
 *     them, guarded by the host's action-guard service.
 *
 * The settings store, the network client and the redirect record their calls.
 * For each road:
 *   - the guard denies: the save rejects with the guard's error and the guard
 *     call is the only recorded call (so the guard also comes first and is
 *     awaited);
 *   - the guard is absent: the save rejects and nothing is called;
 *   - the guard allows: it was asked for "manage" on this package, once and
 *     first, and the write IS reached (so the two denials prove something).
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import {
  _resetExtensionActionGuardForTests,
  setExtensionActionGuard,
} from "@cinatra-ai/sdk-extensions";
import { afterEach, describe, expect, it, vi } from "vitest";

const PACKAGE_NAME = "@cinatra-ai/nango-connector";
const DENIED = "denied by the host guard";

/** Every call on a port, in order. */
const { calls, REDIRECT } = vi.hoisted(() => ({
  calls: [] as Array<{ port: string; args: unknown[] }>,
  REDIRECT: "test redirect",
}));

vi.mock("server-only", () => ({}));
// Next's redirect ends an action by throwing.
vi.mock("next/navigation", () => ({
  redirect: (...args: unknown[]) => {
    calls.push({ port: "redirect", args });
    throw new Error(REDIRECT);
  },
}));
// The service client, kept off the network. A save asks it before the write, and uses it once more after it.
vi.mock("@nangohq/node", () => ({
  Nango: class {
    serverUrl = "https://nango.test";
    secretKey = "secret";
    listIntegrations = async () => {
      calls.push({ port: "network.list", args: [] });
      return { configs: [] };
    };
    http = {
      defaults: {},
      get: async (...args: unknown[]) => {
        calls.push({ port: "network.get", args });
        return { data: {} };
      },
      put: async (...args: unknown[]) => void calls.push({ port: "network.put", args }),
    };
  },
}));

import { saveNangoConnectionAction } from "../actions";
import { addressFieldName } from "../actions-core";
import { _resetNangoConfigStoreForTests } from "../config-store";
import { _resetNangoConnectionMaterializerForTests } from "../connection-materializer";
import { register } from "../register";
import { _resetNangoRuntimeForTests } from "../runtime-store";

type Save = (formData: FormData) => Promise<void>;
type Guard = "allows" | "denies" | "absent";

/** Activate the connector on a fake host; returns what it registered. */
function activate(guard: Guard) {
  const requireGuard = async (...args: unknown[]) => {
    calls.push({ port: "guard", args });
    // Settles on a later tick, so a save that does not await it goes on.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (guard === "denies") throw new Error(DENIED);
  };
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (key: string, fallback: unknown) => {
        calls.push({ port: "store.read", args: [key] });
        return fallback;
      },
      write: (...args: unknown[]) => void calls.push({ port: "store.write", args }),
      delete: (...args: unknown[]) => void calls.push({ port: "store.delete", args }),
    },
  };
  _resetExtensionActionGuardForTests();
  if (guard !== "absent") {
    services["@cinatra-ai/host:extension-action-guard"] = { require: requireGuard };
    setExtensionActionGuard(requireGuard);
  }

  const registered: Array<{ capability: string; impl: unknown }> = [];
  register({
    runtime: { mode: "production" },
    capabilities: {
      registerProvider: (capability: string, provider: { impl: unknown }) =>
        registered.push({ capability, impl: provider.impl }),
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
  } as unknown as Parameters<typeof register>[0]);

  calls.length = 0;
  return <T>(capability: string): T => {
    const matches = registered.filter((entry) => entry.capability === capability);
    expect(matches, `"${capability}" is registered exactly once`).toHaveLength(1);
    return matches[0]!.impl as T;
  };
}

afterEach(() => {
  _resetExtensionActionGuardForTests();
  _resetNangoConfigStoreForTests();
  _resetNangoConnectionMaterializerForTests();
  _resetNangoRuntimeForTests();
});

type Registered = ReturnType<typeof activate>;

const SAVE_ROADS: Array<{ road: string; saveOf: (registered: Registered) => Save }> = [
  { road: "the exported server action", saveOf: () => saveNangoConnectionAction },
  {
    road: "the nango-system save action",
    saveOf: (registered) =>
      registered<{ saveNangoConnectionAction: Save }>("nango-system").saveNangoConnectionAction,
  },
  {
    road: "the connection-service-setup save",
    saveOf: (registered) => {
      const provider = registered<{ save: Save }>("connection-service-setup");
      return (formData) => provider.save(formData);
    },
  },
];

function credentials(): FormData {
  const formData = new FormData();
  formData.set("secretKey", "secret");
  formData.set(addressFieldName({}), "https://nango.test");
  return formData;
}

describe.each(SAVE_ROADS)("$road runs behind the host's manage guard", ({ saveOf }) => {
  it("rejects with the guard's error and touches nothing when the guard denies", async () => {
    const save = saveOf(activate("denies"));
    await expect(save(credentials())).rejects.toThrow(DENIED);
    expect(calls).toEqual([{ port: "guard", args: [PACKAGE_NAME, "manage"] }]);
  });

  it("fails closed and touches nothing when the guard is absent", async () => {
    const save = saveOf(activate("absent"));
    await expect(save(credentials())).rejects.toThrow(/guard/);
    expect(calls).toEqual([]);
  });

  it("reaches the write once the guard allows manage on this package", async () => {
    const save = saveOf(activate("allows"));
    await save(credentials()).catch((error: Error) => {
      if (error.message !== REDIRECT) throw error;
    });
    expect(calls[0]).toEqual({ port: "guard", args: [PACKAGE_NAME, "manage"] });
    expect(calls.filter((call) => call.port === "guard")).toHaveLength(1);
    const ports = calls.map((call) => call.port);
    expect(ports.indexOf("network.list")).toBeGreaterThan(0);
    expect(ports.indexOf("store.write")).toBeGreaterThan(ports.indexOf("network.list"));
    expect(calls).toContainEqual({
      port: "store.write",
      args: ["nango", expect.objectContaining({ secretKey: "secret", serverUrl: "https://nango.test" })],
    });
  });
});
