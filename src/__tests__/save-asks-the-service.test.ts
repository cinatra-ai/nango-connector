// A new key or address is stored only after the connection service accepted it.
// A refused one leaves the working settings as they are, and the reason goes to
// the caller as a code that the host has a sentence for. Every request to the
// service is noted, those after the save too.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { log, redirects, service } = vi.hoisted(() => ({
  log: [] as unknown[],
  redirects: [] as string[],
  service: {
    answer: async (): Promise<unknown> => ({ configs: [] }),
    administration: async (): Promise<unknown> => ({}),
    administrationWritten: (_body: unknown) => {},
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => void redirects.push(to) }));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    defaults: Record<string, unknown> = {};
    http = {
      defaults: this.defaults,
      get: async (url: string, options: { headers: object }) => {
        log.push(["GET", url, options.headers, this.defaults.maxContentLength]);
        return { data: await service.administration() };
      },
      put: async (url: string, body: unknown, options: { headers: object }) => {
        log.push(["PUT", url, options.headers, this.defaults.maxContentLength]);
        service.administrationWritten(body);
      },
    };
    serverUrl: string;
    secretKey: string;
    constructor(private input: { secretKey: string; host?: string }) {
      this.secretKey = input.secretKey;
      this.serverUrl = input.host ?? "https://hosted.test";
    }
    listIntegrations = () => {
      log.push(["asked", this.input, { ...this.http.defaults, signal: this.http.defaults.signal instanceof AbortSignal }]);
      return service.answer();
    };
  },
}));

import { addressFieldName, makeSaveNangoConnectionAction } from "../actions-core";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { makeConnectionServiceSetupProvider } from "../connection-service-setup";
import { getNangoSettings } from "../nango";

/** How the connect window looks, as somebody set it. */
const LOOK = { defaultTheme: "dark", theme: { light: { primary: "#123456" }, dark: { primary: "#abcdef" } } };
const OLD = { secretKey: "old-key", serverUrl: "https://old.test", other: "stays" };
let stored: Record<string, unknown>;
let env: Record<string, string>;
/** The error of the next reading. */
let unreadable: Error | null;
/** The error of every write. */
let unwritable: Error | null;

const guard = async () => void log.push("guard");
const ROADS = {
  "the setup step": (form: FormData) => makeConnectionServiceSetupProvider(guard).save(form),
  "the save action": (form: FormData) => makeSaveNangoConnectionAction(guard)(form),
};
const asked = (secretKey: string, host?: string) => [
  "asked",
  host === undefined ? { secretKey } : { secretKey, host },
  { proxy: false, maxRedirects: 0, maxContentLength: 5_000_000, signal: true },
];
/** What is stored, and then what the connect window is told, at the same address and with the same key. */
const written = (value: object, secretKey: string, host = "https://hosted.test") => [
  ["written", "nango", value],
  ...["GET", "PUT"].map((method) => [method, `${host}/api/v1/connect-ui-administration?env=prod`, { Authorization: `Bearer ${secretKey}` }, 5_000_000]),
];
/** What is written to the console. */
const consoleOutput = (["error", "warn", "log", "info"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
/** How the save ends, once everything it started has ended. It writes nothing to the console: an error can repeat the key. */
const ended = async (save: Promise<unknown>) => {
  const end = await save.then((value) => ({ value }), (refusal: unknown) => ({ refusal }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const output of consoleOutput) expect(output).not.toHaveBeenCalled();
  return end;
};

/** The form as it is opened now. */
function form(secretKey: string, serverUrl: string) {
  const data = new FormData();
  data.set("secretKey", secretKey);
  data.set(addressFieldName(getNangoSettings()), serverUrl);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  log.length = 0;
  redirects.length = 0;
  stored = { ...OLD };
  env = {};
  unreadable = null;
  unwritable = null;
  service.answer = async () => ({ configs: [] });
  service.administration = async () => ({ data: { showWatermark: true, ...LOOK } });
  service.administrationWritten = () => {};
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => {
      const error = unreadable;
      unreadable = null;
      if (error) throw error;
      return id === "nango" ? (stored as never) : fallback;
    },
    write: (id, value) => {
      if (unwritable) throw unwritable;
      log.push(["written", id, value]);
      stored = value as Record<string, unknown>;
    },
    delete: (id) => void log.push(["deleted", id]),
    resolveEnvOverrides: () => env,
  });
});

const httpError = (status: number) =>
  Object.assign(new Error("Request failed for new-key"), { response: { status, data: { error: "new-key" } } });

it.each<[what: string, administration: () => Promise<unknown>, writes: object[]]>([
  ["is there", async () => ({ data: { showWatermark: true, ...LOOK } }), [{ showWatermark: false, ...LOOK }]],
  ["is too large", () => Promise.reject(Object.assign(new Error("maxContentLength size of 5000000 exceeded"), { code: "ERR_BAD_RESPONSE" })), []],
  ["is refused", () => Promise.reject(httpError(403)), []],
  ["is not answered", () => Promise.reject(new Error("connect ECONNREFUSED")), []],
  ["is no answer at all", async () => null, []],
  ["is empty", async () => ({ data: null }), []],
  ["is a page of another server", async () => "<html></html>", []],
  ["has no theme", async () => ({ data: { showWatermark: true, defaultTheme: "dark" } }), []],
  ["has only the light half of a theme", async () => ({ data: { ...LOOK, theme: { light: LOOK.theme.light } } }), []],
  ["has only the dark half of a theme", async () => ({ data: { ...LOOK, theme: { dark: LOOK.theme.dark } } }), []],
  ["has a light half without a color", async () => ({ data: { ...LOOK, theme: { ...LOOK.theme, light: {} } } }), []],
  ["has a dark half without a color", async () => ({ data: { ...LOOK, theme: { ...LOOK.theme, dark: {} } } }), []],
  ["names no default", async () => ({ data: { showWatermark: true, theme: LOOK.theme } }), []],
  ["has something else as default", async () => ({ data: { ...LOOK, defaultTheme: { name: "dark" } } }), []],
  ["has a default that is no theme", async () => ({ data: { ...LOOK, defaultTheme: "blue" } }), []],
  ["has a number as light color", async () => ({ data: { ...LOOK, theme: { ...LOOK.theme, light: { primary: 123456 } } } }), []],
  ["has a number as dark color", async () => ({ data: { ...LOOK, theme: { ...LOOK.theme, dark: { primary: 123456 } } } }), []],
  ["has a blank light color", async () => ({ data: { ...LOOK, theme: { ...LOOK.theme, light: { primary: " " } } } }), []],
  ["follows the system", async () => ({ data: { ...LOOK, defaultTheme: "system" } }), [{ showWatermark: false, ...LOOK, defaultTheme: "system" }]],
  ["is light", async () => ({ data: { ...LOOK, defaultTheme: "light" } }), [{ showWatermark: false, ...LOOK, defaultTheme: "light" }]],
])("the look of the connect window stays after a save when it %s", async (_what, administration, writes) => {
  const looks: unknown[] = [];
  service.administration = administration;
  service.administrationWritten = (body) => void looks.push(body);
  await ended(ROADS["the save action"](form("new-key", "")));
  expect(stored.secretKey).toBe("new-key");
  expect(looks).toEqual(writes);
});
const KEY = "The connection service (Nango) did not accept this secret key. Nothing was changed. Copy the secret key of your Nango environment, then try again.";
const FIXED = "The environment of this instance sets the secret key or the server URL. Nothing was changed. Leave that field blank, or change the value in the environment.";
/** The address with a user name and a password in it. */
const withUser = (address: string, username: string, password = "") => Object.assign(new URL(address), { username, password }).href;
const CHANGED = "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.";
const REQUIRED = "A new server URL needs the secret key of that service with it. Nothing was changed. Enter both, then try again.";
const REACH = "The connection service (Nango) could not be reached. Nothing was changed. Check that it is running and that the server URL is right, then try again.";
const FAILED = "The connection service (Nango) answered with an error. Nothing was changed. Check the server URL and the Nango server logs, then try again.";

const REFUSALS: [what: string, answer: () => Promise<unknown>, code: string, message: string][] = [
  ["401", () => Promise.reject(httpError(401)), "secret-key-rejected", KEY],
  ["403", () => Promise.reject(httpError(403)), "secret-key-rejected", KEY],
  ["500", () => Promise.reject(httpError(500)), "service-unavailable", FAILED],
  ["302", () => Promise.reject(httpError(302)), "service-unavailable", FAILED],
  ["404", () => Promise.reject(httpError(404)), "service-unavailable", FAILED],
  ["a page of another server", async () => ({ configs: undefined }), "service-unavailable", FAILED],
  ["a list with nothing in it", async () => ({ configs: [null] }), "service-unavailable", FAILED],
  ["a list of something else", async () => ({ configs: [{ unique_key: "chat" }, { name: "mail" }] }), "service-unavailable", FAILED],
  ["an integration without a name", async () => ({ configs: [{ unique_key: "chat" }, { unique_key: "" }] }), "service-unavailable", FAILED],
  ["an integration with a blank name", async () => ({ configs: [{ unique_key: "  " }] }), "service-unavailable", FAILED],
  // The client cannot read an empty answer.
  ["nothing", () => Promise.reject(new TypeError("null has no data of new-key")), "unreachable", REACH],
  ["no answer", () => Promise.reject(Object.assign(new Error("connect new-key"), { code: "ECONNREFUSED" })), "unreachable", REACH],
];

describe.each(Object.entries(ROADS))("%s", (road, save) => {
  /** A good save: what was called, and where the road ends. */
  const saves = async (data: FormData, ...calls: unknown[]) => {
    log.length = 0;
    redirects.length = 0;
    expect(await ended(save(data))).toEqual({ value: undefined });
    expect(log).toEqual(["guard", ...calls]);
    expect(redirects).toEqual(road === "the save action" ? ["/configuration/environment?tab=connections"] : []);
  };
  /** A refused save: what was called, with nothing stored and no way on. */
  const refuses = async (data: FormData, code: string, message: string, ...calls: unknown[]) => {
    const end = await ended(save(data));
    expect(Object.keys(end)).toEqual(["refusal"]);
    const error = (end as { refusal: unknown }).refusal;
    expect(error).toStrictEqual(Object.assign(new Error(message), { code }));
    expect(Object.entries(error as object)).toEqual([["code", code]]);
    expect((error as Error).cause).toBeUndefined();
    expect(log).toEqual(["guard", ...calls]);
    expect(redirects).toEqual([]);
  };

  it.each(REFUSALS)("stores nothing when the service answers with %s", async (_what, answer, code, message) => {
    service.answer = answer;
    await refuses(form("new-key", ""), code, message, asked("new-key", "https://old.test"));
  });

  it.each(["new\u200bkey", "\u2022\u2022key", "new key"])("does not send or store a key that cannot be sent as it is (%j)", async (secretKey) => {
    await refuses(form(secretKey, ""), "secret-key-rejected", KEY);
  });

  it("does not ask at, or store, an address with a query or a fragment, also one that is saved", async () => {
    for (const address of [withUser("https://new.test", "name"), withUser("https://new.test", "name", "word"), withUser("https://new.test", "", "word"), "ftp://new.test", "file:///new.test", "new.test", "https://"]) {
      log.length = 0;
      await refuses(form("new-key", address), "unreachable", REACH);
    }
    for (const end of ["/integrations#", "?", "/?next=", "#top"]) {
      log.length = 0;
      await refuses(form("new-key", `https://new.test${end}`), "unreachable", REACH);
    }
    log.length = 0;
    stored = { ...OLD, serverUrl: "https://old.test/integrations#" };
    await refuses(form("new-key", ""), "unreachable", REACH);
  });

  it("takes an answer that lists integrations", async () => {
    service.answer = async () => ({ configs: [{ unique_key: "chat", provider: "chat" }, { unique_key: "mail" }] });
    await saves(form("new-key", ""), asked("new-key", "https://old.test"), ...written({ ...OLD, secretKey: "new-key" }, "new-key", "https://old.test"));
  });

  it("asks with the key and the address that apply after the save, and then stores them", async () => {
    await saves(form(" new-key ", ""), asked("new-key", "https://old.test"), ...written({ ...OLD, secretKey: "new-key" }, "new-key", "https://old.test"));
    stored = { ...OLD };
    await saves(form("new-key", " https://new.test "), asked("new-key", "https://new.test"),
      ...written({ ...OLD, secretKey: "new-key", serverUrl: "https://new.test" }, "new-key", "https://new.test"));
    stored = { ...OLD };
    await saves(form("old-key", "https://new.test"), asked("old-key", "https://new.test"), ...written({ ...OLD, serverUrl: "https://new.test" }, "old-key", "https://new.test"));
    stored = {};
    await saves(form("new-key", ""), asked("new-key"), ...written({ secretKey: "new-key", serverUrl: undefined }, "new-key"));
  });

  // [the environment, what is stored, the key and the address that are entered]
  it.each<[Record<string, string>, object, string, string]>([
    [{}, OLD, "", "https://new.test"],
    [{}, {}, "", "https://new.test"],
    [{ secretKey: "env-key" }, OLD, "", "https://new.test"],
  ])("takes no new address without the key that goes there (environment %j, stored %j, key %j)", async (values, before, secretKey, serverUrl) => {
    env = values;
    stored = { ...before };
    await refuses(form(secretKey, serverUrl), "secret-key-required", REQUIRED);
  });

  it("stores a new key with the address of the environment, where it was checked", async () => {
    env = { serverUrl: "https://env.test" };
    for (const serverUrl of ["", "https://env.test"]) {
      stored = { ...OLD };
      await saves(form("new-key", serverUrl), asked("new-key", "https://env.test"), ...written({ ...OLD, secretKey: "new-key", serverUrl: "https://env.test" }, "new-key", "https://env.test"));
    }
  });

  it("stores the entered key with its new address, also when it is the one of the environment", async () => {
    env = { secretKey: "env-key" };
    for (const before of [OLD, { other: "stays" }]) {
      stored = { ...before };
      const pair = { secretKey: "env-key", serverUrl: "https://new.test" };
      await saves(form("env-key", "https://new.test"), asked("env-key", "https://new.test"), ...written({ ...before, ...pair }, "env-key", "https://new.test"));
    }
  });

  // [the environment, the key and the address that are entered]
  it.each<[Record<string, string>, string, string]>([
    [{ serverUrl: "https://env.test" }, "new-key", "https://new.test"],
    [{ serverUrl: "https://env.test" }, "", "https://new.test"],
    [{ serverUrl: "https://env.test" }, "new-key", "https://old.test"],
    [{ secretKey: "env-key" }, "new-key", ""],
    [{ secretKey: "env-key" }, "old-key", ""],
    [{ secretKey: "env-key" }, "new-key", "https://new.test"],
    [{ secretKey: "env-key", serverUrl: "https://env.test" }, "new-key", "https://new.test"],
  ])("takes no other value than the one of the environment (environment %j, key %j, address %j)", async (values, secretKey, serverUrl) => {
    env = values;
    await refuses(form(secretKey, serverUrl), "set-by-environment", FIXED);
  });

  // [the environment, what is stored, the key and the address that are entered]
  it.each<[Record<string, string>, object, string, string]>([
    [{}, OLD, "", ""],
    [{}, OLD, " old-key ", "https://old.test"],
    [{}, { secretKey: " old-key ", serverUrl: " https://old.test " }, "old-key", "https://old.test"],
    [{}, {}, "", ""],
    [{ serverUrl: "https://env.test" }, OLD, "", " https://env.test "],
    [{ secretKey: "env-key" }, OLD, "env-key", ""],
    [{ secretKey: "env-key", serverUrl: "https://env.test" }, OLD, "", ""],
  ])("sends and stores nothing without a new value (environment %j, stored %j, key %j, address %j)", async (values, before, secretKey, serverUrl) => {
    env = values;
    stored = { ...before };
    await saves(form(secretKey, serverUrl));
  });

  it("keeps what is saved for a field that the form does not have", async () => {
    const address = form("", "https://new.test");
    address.delete("secretKey");
    await refuses(address, "secret-key-required", REQUIRED);
    const data = form("", "");
    data.delete("secretKey");
    await saves(data);
  });

  it("takes nothing from a form that does not say what it was opened with", async () => {
    for (const entered of [{ secretKey: "new-key" }, { secretKey: "new-key", serverUrl: "" }, { secretKey: "new-key", serverUrl: "https://new.test" }, { secretKey: "new-key", "serverUrl:": "" }]) {
      const data = new FormData();
      for (const [name, value] of Object.entries(entered)) data.set(name, value);
      log.length = 0;
      await refuses(data, "changed-meanwhile", CHANGED);
      expect(stored).toEqual(OLD);
    }
  });

  // The address or the key that applies is another one after the check than before it.
  it.each<[what: string, before: Record<string, string>, meanwhile: Record<string, string>, asks: string]>([
    ["starts to set the address", {}, { serverUrl: "https://env.test" }, "https://old.test"],
    ["starts to set the key", {}, { secretKey: "env-key" }, "https://old.test"],
    ["sets another address", { serverUrl: "https://env.test" }, { serverUrl: "https://other.test" }, "https://env.test"],
    ["sets the address no more", { serverUrl: "https://env.test" }, {}, "https://env.test"],
  ])("refuses when the environment %s meanwhile, and stores nothing", async (_what, before, meanwhile, asks) => {
    env = before;
    service.answer = async () => {
      env = meanwhile;
      return { configs: [] };
    };
    await refuses(form("new-key", ""), "changed-meanwhile", CHANGED, asked("new-key", asks));
    expect(stored).toEqual(OLD);
  });

  // Before the save it changes nothing, but the entered key would go to the old address, or the old key to the new one.
  it.each<[what: string, meanwhile: Record<string, string>]>([
    ["address", { serverUrl: OLD.serverUrl }], ["key", { secretKey: OLD.secretKey }], ["two", { serverUrl: OLD.serverUrl, secretKey: OLD.secretKey }],
  ])("refuses when the environment starts to set the saved %s meanwhile, and stores nothing", async (_what, meanwhile) => {
    service.answer = async () => {
      env = meanwhile;
      return { configs: [] };
    };
    await refuses(form("new-key", "https://new.test"), "changed-meanwhile", CHANGED, asked("new-key", "https://new.test"));
    expect(stored).toEqual(OLD);
  });

  it("refuses when the saved address changed meanwhile, also where the environment sets another one", async () => {
    env = { serverUrl: "https://env.test" };
    const other = { ...OLD, serverUrl: "https://other.test" };
    service.answer = async () => {
      stored = other;
      return { configs: [] };
    };
    await refuses(form("new-key", ""), "changed-meanwhile", CHANGED, asked("new-key", "https://env.test"));
    expect(stored).toEqual(other);
  });

  it.each([
    { ...OLD, secretKey: "other-key" }, { ...OLD, serverUrl: "https://other.test" }, {},
  ])("refuses when the saved settings became %j meanwhile, and leaves them", async (other) => {
    service.answer = async () => {
      stored = other;
      return { configs: [] };
    };
    await refuses(form("new-key", ""), "changed-meanwhile", CHANGED, asked("new-key", "https://old.test"));
    expect(stored).toBe(other);
  });

  it("keeps another setting that changed meanwhile", async () => {
    service.answer = async () => {
      stored = { ...OLD, other: "changed", more: "new" };
      return { configs: [] };
    };
    await saves(form("new-key", ""), asked("new-key", "https://old.test"),
      ...written({ ...OLD, other: "changed", more: "new", secretKey: "new-key" }, "new-key", "https://old.test"));
  });

  it("ends when the settings cannot be written, and leaves them", async () => {
    unwritable = new Error("Timed out while executing Postgres query");
    log.length = 0;
    expect(await ended(save(form("new-key", "https://new.test")))).toEqual({ refusal: unwritable });
    expect(log).toEqual(["guard", asked("new-key", "https://new.test")]);
    expect(stored).toEqual(OLD);
  });

  it("ends when the settings cannot be read any more after the check", async () => {
    const timeout = new Error("Timed out while executing Postgres query");
    service.answer = async () => {
      unreadable = timeout;
      return { configs: [] };
    };
    log.length = 0;
    expect(await ended(save(form("new-key", "")))).toEqual({ refusal: timeout });
    expect(log).toEqual(["guard", asked("new-key", "https://old.test")]);
    expect(stored).toEqual(OLD);
  });

  it("ends when the stored settings cannot be read", async () => {
    const timeout = new Error("Timed out while executing Postgres query");
    for (const data of [form("new-key", ""), form("", "https://new.test"), form("new-key", "https://new.test")]) {
      log.length = 0;
      unreadable = timeout;
      expect(await ended(save(data))).toEqual({ refusal: timeout });
      expect(log).toEqual(["guard"]);
      expect(redirects).toEqual([]);
    }
  });
});
