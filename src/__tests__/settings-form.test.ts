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
      return answer();
    };
  },
}));

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { makeConnectionServiceSetupProvider } from "../connection-service-setup";
import { getNangoClient, getNangoFrontendConfig, getNangoOAuthCallbackUrl, getNangoStatus, isNangoConfigured } from "../nango";
import { NangoSettingsSection } from "../pages/nango-settings-page";

const KEPT = { secretKey: "kept-key", serverUrl: "https://kept.test" };
let stored: Record<string, unknown>;
let env: Record<string, string>;
/** The read of the saved settings. */
let read: () => unknown;
/** What was read from the database, in its order. */
const reads: string[] = [];

/** The form as a browser shows it, and what a submit of it ends with. */
type Form = { markup: string; keyIsRequired: boolean; fields: Record<string, string>; submit: (entered: Record<string, string>) => Promise<unknown> };

/** The address field has more in its name than what it is. */
const shortName = (name: string) => name.split(":")[0] as string;

async function settingsPage(): Promise<Form> {
  const element = (await NangoSettingsSection({ redirectTo: "/done" })) as ReactNode;
  // All that the page hands to its parts, also what they do not draw.
  const handedOn = inspect(element, { depth: Infinity });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(element));
  const form = container.querySelector("form") as HTMLFormElement;
  const field = (name: string) => [...form.querySelectorAll("input")].find((input) => shortName(input.name) === name) as HTMLInputElement;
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
  const fields = Object.fromEntries(described.map(({ name, value }) => [shortName(name), value ?? ""]));
  return {
    markup: JSON.stringify(described),
    fields,
    keyIsRequired: described.find(({ name }) => name === "secretKey")?.required === true,
    submit: async (entered) => {
      const data = new FormData();
      for (const { name } of described) data.set(name, { ...fields, ...entered }[shortName(name)] as string);
      return provider.save(data).then(() => undefined, (error: unknown) => error);
    },
  };
}

/** What the client gives for the answer of the service. */
let answer: () => unknown;

const FORMS: [name: string, open: () => Promise<Form>, around: [guard: unknown[], ...after: unknown[][]]][] = [
  ["the settings page", settingsPage, [["guard", "@cinatra-ai/nango-connector", "manage"], ["redirect", "/done"]]],
  ["the setup step", setupStep, [["guard"]]],
];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answer = () => ({ configs: [{ unique_key: "ink" }] });
  // Nothing goes past the client.
  vi.stubGlobal("fetch", async (url: string) => void log.push(["fetched", url]));
  document.body.innerHTML = "";
  log.length = 0;
  stored = { ...KEPT };
  env = {};
  read = () => stored;
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => {
      reads.push(id);
      return id === "nango" ? (read() as never) : fallback;
    },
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

  // [what applies when the form is opened, what applies when it is sent], each as the saved settings and the environment
  const HOSTED = { secretKey: "kept-key" };
  const OTHER = { secretKey: "other-key", serverUrl: "https://other.test" };
  it.each<[what: string, opened: [saved: object | "unread", env: Record<string, string>], sent: [saved: object | "unread", env: Record<string, string>]]>([
    ["an address is saved where there was none", [HOSTED, {}], [OTHER, {}]],
    ["another address is saved", [KEPT, {}], [OTHER, {}]],
    ["the saved address is gone", [KEPT, {}], [HOSTED, {}]],
    ["a key and an address are saved where there was nothing", [{}, {}], [OTHER, {}]],
    ["a key is saved where there was none", [{}, {}], [HOSTED, {}]],
    ["the saved key is gone", [KEPT, {}], [{ serverUrl: "https://kept.test" }, {}]],
    ["the environment sets an address", [HOSTED, {}], [HOSTED, { serverUrl: "https://env.test" }]],
    ["the environment sets another address", [KEPT, { serverUrl: "https://env.test" }], [KEPT, { serverUrl: "https://moved.test" }]],
    ["the environment sets the address no more", [KEPT, { serverUrl: "https://env.test" }], [KEPT, {}]],
    ["the settings can still not be read", ["unread", {}], ["unread", {}]],
    ["the settings can still not be read, with a key of the environment", ["unread", { secretKey: "env-key" }], ["unread", { secretKey: "env-key" }]],
    ["the settings can still not be read, with an address of the environment", ["unread", { serverUrl: "https://env.test" }], ["unread", { serverUrl: "https://env.test" }]],
    ["the settings can still not be read, and the environment sets both now", ["unread", {}], ["unread", { secretKey: "env-key", serverUrl: "https://env.test" }]],
    ["the settings can be read again", ["unread", {}], [KEPT, {}]],
    ["the settings can be read again, with nothing in them", ["unread", {}], [{}, {}]],
  ])("asks, stores and sends nothing when %s after the form was opened", async (_what, [savedThen, envThen], [savedNow, envNow]) => {
    for (const entered of [{ secretKey: "new-key" }, { secretKey: "new-key", serverUrl: "" }, { secretKey: "new-key", serverUrl: "https://new.test" }] as Record<string, string>[]) {
      const applies = (saved: object | "unread", values: Record<string, string>) => {
        env = values;
        stored = saved === "unread" ? {} : { ...saved };
        read = () => {
          if (saved === "unread") throw new Error("Timed out while executing Postgres query");
          return stored;
        };
      };
      applies(savedThen, envThen);
      const form = await opened();
      applies(savedNow, envNow);
      const before = stored;
      expect(await form.submit(entered)).toMatchObject({
        code: "changed-meanwhile",
        message: "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.",
      });
      expect(log).toEqual([guard]);
      expect(stored).toBe(before);
    }
  });

  it("goes on when only the saved key was replaced after the form was opened, at the address it was opened with", async () => {
    const form = await opened();
    stored = { ...KEPT, secretKey: "other-key" };
    expect(await form.submit({ secretKey: "new-key" })).toBeUndefined();
    const next = { ...KEPT, secretKey: "new-key" };
    expect(log).toEqual([guard, ["asked", { secretKey: "new-key", host: "https://kept.test" }], ["written", "nango", next], ...after]);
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

describe("a refresh of the settings page while something is typed", () => {
  const TYPED = { secretKey: "typed-key", serverUrl: "https://typed.test" };
  const cannotBeRead = () => { throw new Error("Timed out while executing Postgres query"); };

  /** Draws the page, types into the form, draws the page again as a refresh does, and gives the form that is there then. */
  async function typedThenRefreshed(meanwhile: () => void) {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const draw = async () => {
      const element = (await NangoSettingsSection({ redirectTo: "/done" })) as ReactNode;
      await act(async () => root.render(element));
      const form = document.querySelector("form") as HTMLFormElement;
      // Only what this form sends counts, not an input somewhere else on the page.
      return { form, input: (name: string) => [...form.querySelectorAll("input")].find((one) => shortName(one.name) === name) as HTMLInputElement };
    };
    const first = await draw();
    for (const [name, value] of Object.entries(TYPED)) first.input(name).value = value;
    meanwhile();
    const { form, input } = await draw();
    log.length = 0;
    return { form, entered: { secretKey: input("secretKey").value, serverUrl: input("serverUrl").value } };
  }

  it.each<[what: string, before: () => void, meanwhile: () => void, shown: string]>([
    ["another address was saved", () => {}, () => { stored = { ...KEPT, serverUrl: "https://other.test" }; }, "https://other.test"],
    ["a key was saved", () => { stored = { serverUrl: "https://kept.test" }; }, () => { stored = { ...KEPT }; }, "https://kept.test"],
    ["the environment sets the address", () => {}, () => { env = { serverUrl: "https://env.test" }; }, ""],
    ["the settings can be read again", () => { read = cannotBeRead; }, () => { read = () => stored; }, "https://kept.test"],
  ])("empties the form and shows the settings of now when %s, and its submit saves nothing typed before", async (_what, before, meanwhile, shown) => {
    before();
    const { form, entered } = await typedThenRefreshed(meanwhile);
    expect(entered).toEqual({ secretKey: "", serverUrl: shown });
    const now = stored;
    await act(async () => form.requestSubmit());
    expect(log).toEqual([["guard", "@cinatra-ai/nango-connector", "manage"], ["redirect", "/done"]]);
    expect(stored).toBe(now);
  });

  it("keeps what is typed when the same settings apply, and its submit saves it", async () => {
    const { form, entered } = await typedThenRefreshed(() => {});
    expect(entered).toEqual(TYPED);
    await act(async () => form.requestSubmit());
    expect(stored).toEqual(TYPED);
  });
});

it("the page checks the key at the address where it is used", async () => {
  await settingsPage();
  stored = { secretKey: "kept-key" };
  await settingsPage();
  expect(log).toEqual([["asked", { secretKey: "kept-key", host: "https://kept.test" }], ["asked", { secretKey: "kept-key" }]]);
});

/** The address with a user name and a password in it. */
const withUser = (address: string, username: string, password = "") => Object.assign(new URL(address), { username, password }).href;
it("the page sends no key to an address that cannot take it, saved or of the environment", async () => {
  for (const address of [withUser("https://kept.test", "name", "word"), withUser("https://kept.test", "name"), "https://kept.test?x=", "https://kept.test/#x", "ftp://kept.test", "kept.test"]) {
    for (const from of ["saved", "environment"]) {
      stored = { ...KEPT, ...(from === "saved" && { serverUrl: address }) };
      env = from === "saved" ? {} : { serverUrl: address };
      const { markup } = await settingsPage();
      expect(markup).toContain("Unable to reach the connection service.");
      expect(markup).not.toContain("Secret key accepted");
    }
  }
  expect(log).toEqual([]);
});

it("the page says that the key is accepted only for a list of integrations", async () => {
  const UNREACHED = "Unable to reach the connection service.";
  const fails = (error: object) => () => Promise.reject(Object.assign(new Error("failed with kept-key"), error));
  for (const [given, sentence] of [
    [() => ({ configs: [] }), "Secret key accepted by the connection service."],
    [() => ({ configs: undefined }), UNREACHED],
    [() => ({ configs: [{ unique_key: "ink" }, { unique_key: " " }] }), UNREACHED],
    [fails({ code: "ECONNREFUSED" }), UNREACHED],
    [fails({ code: "ERR_BAD_RESPONSE" }), UNREACHED],
    [fails({ response: { status: 302 } }), "Connection service responded with HTTP 302."],
    [fails({ response: { status: 401 } }), "Connection service responded with HTTP 401."],
  ] as const) {
    answer = given;
    const { markup } = await settingsPage();
    expect(["Secret key accepted by the connection service.", UNREACHED, "Connection service responded with HTTP 302.", "Connection service responded with HTTP 401."]
      .filter((text) => markup.includes(text))).toEqual([sentence]);
    expect(markup).not.toContain("kept-key");
  }
});

// Where the key and the address come from: the environment, the saved settings, nowhere, or saved settings that cannot be read.
const ENV = { secretKey: "env-key", serverUrl: "https://env.test" };
const UNREAD = "The saved settings of the connection service could not be read.";
type State = {
  env: Partial<typeof ENV>;
  saved: Partial<typeof KEPT> | "unread";
  /** What requests are sent with now, or why none is sent. */
  uses: { key: string; host?: string } | "no key" | "unread";
  /** What a save of the key "new-key" alone asks with and stores, or its refusal. */
  save: { host?: string } | "set-by-environment" | "changed-meanwhile";
};
const STATES: State[] = [
  { env: ENV, saved: KEPT, uses: { key: "env-key", host: "https://env.test" }, save: "set-by-environment" },
  { env: ENV, saved: {}, uses: { key: "env-key", host: "https://env.test" }, save: "set-by-environment" },
  { env: ENV, saved: "unread", uses: { key: "env-key", host: "https://env.test" }, save: "set-by-environment" },
  { env: { secretKey: "env-key" }, saved: KEPT, uses: { key: "env-key", host: "https://kept.test" }, save: "set-by-environment" },
  { env: { secretKey: "env-key" }, saved: { serverUrl: "https://kept.test" }, uses: { key: "env-key", host: "https://kept.test" }, save: "set-by-environment" },
  { env: { secretKey: "env-key" }, saved: {}, uses: { key: "env-key" }, save: "set-by-environment" },
  { env: { secretKey: "env-key" }, saved: "unread", uses: "unread", save: "changed-meanwhile" },
  { env: { serverUrl: "https://env.test" }, saved: KEPT, uses: { key: "kept-key", host: "https://env.test" }, save: { host: "https://env.test" } },
  { env: { serverUrl: "https://env.test" }, saved: {}, uses: "no key", save: { host: "https://env.test" } },
  { env: { serverUrl: "https://env.test" }, saved: "unread", uses: "unread", save: "changed-meanwhile" },
  { env: {}, saved: KEPT, uses: { key: "kept-key", host: "https://kept.test" }, save: { host: "https://kept.test" } },
  { env: {}, saved: { secretKey: "kept-key" }, uses: { key: "kept-key" }, save: {} },
  { env: {}, saved: { serverUrl: "https://kept.test" }, uses: "no key", save: { host: "https://kept.test" } },
  { env: {}, saved: {}, uses: "no key", save: {} },
  { env: {}, saved: "unread", uses: "unread", save: "changed-meanwhile" },
];

/** The state, and for settings that cannot be read each way in which the read ends. */
const CASES = STATES.flatMap((state) => (state.saved === "unread" ? ["Timed out while executing Postgres query", "connect ECONNREFUSED"] : [""]).map((failure) => ({ ...state, failure })));

describe.each(CASES)("with $env in the environment and $saved saved $failure", ({ env: values, saved, uses, save, failure }) => {
  beforeEach(() => {
    env = values;
    if (saved !== "unread") stored = { ...saved };
    else read = () => { throw new Error(failure); };
  });

  it("the status, the setup step and the client agree on whether requests can be sent", async () => {
    const sends = typeof uses === "object";
    const { host } = sends ? uses : {};
    expect(getNangoStatus()).toEqual({
      status: sends ? "connected" : "not_connected",
      detail: uses === "unread" ? UNREAD : uses === "no key" ? "Add a secret key to enable API and OAuth connections."
        : host ? `Using the configured connection service at ${host}` : "Using the default hosted connection service.",
    });
    expect(isNangoConfigured()).toBe(sends);
    expect((await makeConnectionServiceSetupProvider(async () => {}).describe()).connected).toBe(sends);
    if (sends) await getNangoClient().listIntegrations();
    else expect(getNangoClient).toThrow(uses === "unread" ? "could not be read" : "is not configured");
    expect(log).toEqual(sends ? [["asked", { secretKey: uses.key, ...(host && { host }) }]] : []);
  });

  it("the connect window and the callback get the address in use, and none while it is not known", () => {
    if (uses === "unread") {
      for (const more of [{}, { connectUrl: "https://window.test" }] as Record<string, string>[]) {
        env = { ...values, ...more };
        expect(getNangoFrontendConfig).toThrow(new Error("The settings of the connection service could not be read. Try again."));
        // The environment can set the address alone: then the callback is known.
        expect(getNangoOAuthCallbackUrl()).toBe(values.serverUrl ? `${values.serverUrl}/oauth/callback` : "");
      }
      return;
    }
    const address = values.serverUrl ?? (saved as Partial<typeof KEPT>).serverUrl;
    expect(getNangoFrontendConfig()).toEqual(address ? { apiURL: address, baseURL: address } : {});
    expect(getNangoOAuthCallbackUrl()).toBe(`${address ?? "https://api.nango.dev"}/oauth/callback`);
  });

  it("the page asks with the same key at the same address, or says why it asks nobody", async () => {
    const { markup, keyIsRequired } = await settingsPage();
    expect(log).toEqual(typeof uses === "object" ? [["asked", { secretKey: uses.key, ...(uses.host && { host: uses.host }) }]] : []);
    expect(markup).toContain(uses === "unread" ? "The saved settings could not be read." : uses === "no key" ? "Not configured" : "Secret key accepted");
    expect(keyIsRequired).toBe(uses === "no key");
  });

  it("both forms show the saved address only, and ask for a key only where there is none", async () => {
    const shown = values.serverUrl || saved === "unread" ? "" : saved.serverUrl ?? "";
    const [page, step] = [await settingsPage(), await setupStep()];
    expect(step).toMatchObject({ fields: { secretKey: "", serverUrl: shown }, keyIsRequired: uses === "no key" });
    // Without a key and an address the page proposes the local one.
    const proposed = uses === "no key" && !values.serverUrl ? "http://localhost:3003" : "";
    expect(page).toMatchObject({ fields: { secretKey: "", serverUrl: shown || proposed }, keyIsRequired: uses === "no key" });
  });

  it.each(FORMS)("a save of a key on %s asks at the address in use, or changes nothing", async (_name, open, [guard, ...after]) => {
    const form = await open();
    log.length = reads.length = 0;
    // Not the proposed or shown address: a blank field keeps the one in use.
    const refusal = await form.submit({ secretKey: "new-key", serverUrl: "" });
    if (typeof save === "string") {
      expect(refusal).toMatchObject({ code: save });
      expect(log).toEqual([guard]);
      // The environment sets both, or the form saw no settings: the database is not asked at all. Otherwise once.
      expect(reads).toEqual((values.secretKey && values.serverUrl) || saved === "unread" ? [] : ["nango"]);
      return;
    }
    expect(refusal).toBeUndefined();
    const next = { ...(saved as object), secretKey: "new-key", serverUrl: save.host };
    expect(log).toEqual([guard, ["asked", { secretKey: "new-key", ...save }], ["written", "nango", next], ...after]);
    expect(stored).toEqual(next);
  });
});

it("the page without a key proposes the local address and asks for a key", async () => {
  stored = {};
  const form = await settingsPage();
  expect(form.fields).toEqual({ secretKey: "", serverUrl: "http://localhost:3003" });
  expect(form.markup).not.toContain("Leave blank to keep");
  expect(form.keyIsRequired).toBe(true);
  expect(log).toEqual([]);
  expect(await form.submit({ secretKey: "new-key" })).toBeUndefined();
  const pair = { secretKey: "new-key", serverUrl: "http://localhost:3003" };
  expect(log).toEqual([
    ["guard", "@cinatra-ai/nango-connector", "manage"],
    ["asked", { secretKey: "new-key", host: "http://localhost:3003" }],
    ["written", "nango", pair],
    ["redirect", "/done"],
  ]);
});

it("the page says that the service cannot be reached, without the text of the error, which has the key in it", async () => {
  stored = { secretKey: "kept-key", serverUrl: "https://kept.test" };
  answer = () => Promise.reject(new Error("not sent: Bearer kept-key"));
  const { markup } = await settingsPage();
  expect(log).toEqual([["asked", { secretKey: "kept-key", host: "https://kept.test" }]]);
  expect(markup).toContain("Unable to reach the connection service.");
  expect(markup).not.toContain("kept-key");
  expect(markup).not.toContain("not sent");
});

it("the page sends nothing with a key that would be changed on the way", async () => {
  stored = { secretKey: "kept\nkey", serverUrl: "https://kept.test" };
  const { markup } = await settingsPage();
  expect(log).toEqual([]);
  expect(markup).toContain("Unable to reach the connection service.");
  expect(markup).not.toMatch(/kept\s+key/);
});
