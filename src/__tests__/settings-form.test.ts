// @vitest-environment jsdom
// The settings are saved through the forms themselves: the settings page is drawn and submitted, and the
// form of the setup step is filled as the host does it. A form does not carry the saved key.

import { inspect } from "node:util";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { log } = vi.hoisted(() => ({ log: [] as unknown[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => void log.push(["redirect", to]) }));
vi.mock("@cinatra-ai/sdk-extensions", () => ({ requireExtensionAction: async (...args: unknown[]) => void log.push(["guard", ...args]) }));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {}, get: async () => ({ data: {} }), put: async () => {} };
    serverUrl = "https://hosted.test";
    constructor(private input: object) {}
    listIntegrations = async () => {
      log.push(["asked", this.input]);
      return { configs: [] };
    };
  },
}));

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { makeConnectionServiceSetupProvider } from "../connection-service-setup";
import { getNangoClient, getNangoStatus } from "../nango";
import { NangoSettingsSection } from "../pages/nango-settings-page";

const KEPT = { secretKey: "kept-key", serverUrl: "https://kept.test" };
let stored: Record<string, unknown>;
let env: Record<string, string>;
/** The read of the saved settings. */
let read: () => unknown;

/** The form as a browser shows it, and what a submit of it ends with. */
type Form = { markup: string; keyIsRequired: boolean; fields: Record<string, string>; submit: (entered: Record<string, string>) => Promise<unknown> };

async function settingsPage(): Promise<Form> {
  const element = (await NangoSettingsSection({ redirectTo: "/done" })) as ReactNode;
  // All that the page hands to its parts, also what they do not draw.
  const handedOn = inspect(element, { depth: Infinity });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(element));
  const form = container.querySelector("form") as HTMLFormElement;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  return {
    markup: container.innerHTML + handedOn,
    fields: { secretKey: field("secretKey").value, serverUrl: field("serverUrl").value },
    keyIsRequired: field("secretKey").required,
    submit: async (entered) => {
      for (const [name, value] of Object.entries(entered)) field(name).value = value;
      expect(form.checkValidity()).toBe(true);
      try {
        await act(async () => form.requestSubmit());
      } catch (error) {
        return error;
      }
    },
  };
}

async function setupStep(): Promise<Form> {
  const provider = makeConnectionServiceSetupProvider(async () => void log.push(["guard"]));
  const { fields: described } = await provider.describe();
  const fields = Object.fromEntries(described.map(({ name, value }) => [name, value ?? ""]));
  return {
    markup: JSON.stringify(described),
    fields,
    keyIsRequired: described.find(({ name }) => name === "secretKey")?.required === true,
    submit: async (entered) => {
      const data = new FormData();
      for (const [name, value] of Object.entries({ ...fields, ...entered })) data.set(name, value);
      return provider.save(data).then(() => undefined, (error: unknown) => error);
    },
  };
}

const FORMS: [name: string, open: () => Promise<Form>, around: [guard: unknown[], ...after: unknown[][]]][] = [
  ["the settings page", settingsPage, [["guard", "@cinatra-ai/nango-connector", "manage"], ["redirect", "/done"]]],
  ["the setup step", setupStep, [["guard"]]],
];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, options: { headers: object }) => {
    log.push(["status", url, options.headers]);
    return new Response("{}");
  });
  document.body.innerHTML = "";
  log.length = 0;
  stored = { ...KEPT };
  env = {};
  read = () => stored;
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => (id === "nango" ? (read() as never) : fallback),
    write: (id, value) => {
      log.push(["written", id, value]);
      stored = value as Record<string, unknown>;
    },
    delete: () => {},
    resolveEnvOverrides: () => env,
  });
});

describe.each(FORMS)("%s", (_name, open, [guard, ...after]) => {
  const opened = async () => {
    const form = await open();
    log.length = 0;
    return form;
  };

  it("does not carry the saved key, also one of the environment", async () => {
    for (const values of [{}, { secretKey: "env-key" }] as Record<string, string>[]) {
      env = values;
      const form = await opened();
      expect(form.fields).toEqual({ secretKey: "", serverUrl: "https://kept.test" });
      expect(form.markup).not.toMatch(/kept-key|env-key/);
      expect(form.markup).toContain("Leave blank to keep the current saved key.");
    }
  });

  it("leaves the address empty where the environment sets it", async () => {
    env = { serverUrl: "https://env.test" };
    expect((await opened()).fields).toEqual({ secretKey: "", serverUrl: "" });
  });

  it("says what a blank address means", async () => {
    const KEEPS = "Leave blank to keep the saved address. For the hosted service enter https://api.nango.dev.";
    expect((await opened()).markup).toContain(KEEPS);
    for (const settings of [{}, { secretKey: "kept-key" }]) {
      stored = settings;
      const { markup } = await opened();
      expect(markup).not.toContain(KEEPS);
      expect(markup).toContain("Leave blank to use the default hosted service.");
    }
    read = () => {
      throw new Error("Timed out while executing Postgres query");
    };
    expect((await opened()).markup).toContain(KEEPS);
    env = { serverUrl: "https://env.test" };
    const { markup } = await opened();
    expect(markup).not.toContain(KEEPS);
    expect(markup).toContain("Set by this instance's environment");
  });

  it("asks for a key where the saved one is blank", async () => {
    stored = { secretKey: "  " };
    const form = await opened();
    expect(form.markup).not.toContain("Leave blank to keep the current saved key.");
    expect(form.keyIsRequired).toBe(true);
  });

  it("asks, stores and sends nothing for a changed address where the key field is left as it is", async () => {
    const form = await opened();
    expect(await form.submit({ serverUrl: "https://new.test" })).toMatchObject({ code: "secret-key-required" });
    expect(log).toEqual([guard]);
    expect(stored).toEqual(KEPT);
  });

  it("keeps what is saved where nothing is changed", async () => {
    for (const settings of [KEPT, { secretKey: "kept-key" }]) {
      stored = { ...settings };
      const form = await opened();
      expect(await form.submit({})).toBeUndefined();
      expect(log).toEqual([guard, ...after]);
      expect(stored).toEqual(settings);
    }
  });

  it("saves a new key alone, and a new address with its key", async () => {
    for (const entered of [{ secretKey: "new-key" }, { secretKey: "new-key", serverUrl: "https://new.test" }] as Record<string, string>[]) {
      stored = { ...KEPT };
      const next = { ...KEPT, ...entered };
      const form = await opened();
      expect(await form.submit(entered)).toBeUndefined();
      expect(log).toEqual([guard, ["asked", { secretKey: next.secretKey, host: next.serverUrl }], ["written", "nango", next], ...after]);
    }
  });
});

it("the page checks the key at the address where it is used", async () => {
  await settingsPage();
  stored = { secretKey: "kept-key" };
  await settingsPage();
  expect(log).toEqual(["https://kept.test", "https://api.nango.dev"].map((url) => ["status", `${url}/integrations`, { Authorization: "Bearer kept-key" }]));
});

describe("while the saved settings cannot be read", () => {
  const notRead = () => {
    throw new Error("Timed out while executing Postgres query");
  };

  it.each<Record<string, string>>([{}, { secretKey: "env-key" }, { serverUrl: "https://env.test" }])("the page asks nobody and proposes no address, with %o in the environment", async (values) => {
    env = values;
    read = notRead;
    const { fields, markup } = await settingsPage();
    expect(log).toEqual([]);
    expect(fields).toEqual({ secretKey: "", serverUrl: "" });
    expect(markup).toContain("The saved settings could not be read.");
  });

  it("the page asks with the key and the address of the environment, which need no saved ones", async () => {
    env = { secretKey: "env-key", serverUrl: "https://env.test" };
    read = notRead;
    await settingsPage();
    expect(log).toEqual([["status", "https://env.test/integrations", { Authorization: "Bearer env-key" }]]);
  });

  it("no other request gets a client, except with the key and the address of the environment", async () => {
    read = notRead;
    env = { secretKey: "env-key" };
    expect(getNangoStatus().detail).toBe("The saved settings of the connection service could not be read.");
    expect(getNangoClient).toThrow("The settings of the connection service could not be read. Try again.");
    env = { secretKey: "env-key", serverUrl: "https://env.test" };
    await getNangoClient().listIntegrations();
    expect(log).toEqual([["asked", { secretKey: "env-key", host: "https://env.test" }]]);
  });

  it("a save asks and stores nothing", async () => {
    env = { secretKey: "env-key" };
    const form = await setupStep();
    log.length = 0;
    read = notRead;
    expect(await form.submit({ serverUrl: "https://new.test" })).toMatchObject({ message: "Timed out while executing Postgres query" });
    expect(log).toEqual([["guard"]]);
  });
});

it("the page without a key proposes the local address and asks for a key", async () => {
  stored = {};
  const form = await settingsPage();
  expect(form.fields).toEqual({ secretKey: "", serverUrl: "http://localhost:3003" });
  expect(form.markup).not.toContain("Leave blank to keep");
  expect(form.keyIsRequired).toBe(true);
  expect(log).toEqual([]);
});

it("the page says that the service cannot be reached without the text of the error", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stored = { secretKey: "kept\nkey", serverUrl: "https://kept.test" };
  const { markup } = await settingsPage();
  expect(markup).toContain("Unable to reach the connection service.");
  expect(markup).not.toMatch(/kept\nkey|kept\\nkey/);
});
