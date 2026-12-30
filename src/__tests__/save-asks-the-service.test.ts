// A new key or address is stored only after the connection service accepted it.
// A refused one leaves the working settings as they are, and the reason goes to
// the caller as a code that the host has a sentence for.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { log, service } = vi.hoisted(() => ({
  log: [] as unknown[],
  service: { answer: async (): Promise<unknown> => ({ configs: [] }) },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => log.push(["redirect", to]) }));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {} as Record<string, unknown>, get: async () => ({ data: {} }), put: async () => undefined };
    serverUrl = "https://nango.test";
    secretKey: string;
    constructor(private input: { secretKey: string; host?: string }) {
      this.secretKey = input.secretKey;
    }
    listIntegrations = () => {
      log.push(["asked", this.input, { ...this.http.defaults, signal: this.http.defaults.signal instanceof AbortSignal }]);
      return service.answer();
    };
  },
}));

import { makeSaveNangoConnectionAction } from "../actions-core";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { makeConnectionServiceSetupProvider } from "../connection-service-setup";

const OLD = { secretKey: "old-key", serverUrl: "https://old.test", other: "stays" };
let stored: Record<string, unknown>;
let env: Record<string, string>;

const guard = async () => void log.push("guard");
const ROADS = {
  "the setup step": (form: FormData) => makeConnectionServiceSetupProvider(guard).save(form),
  "the save action": (form: FormData) => makeSaveNangoConnectionAction(guard)(form),
};
const asked = (secretKey: string, host?: string) => [
  "asked",
  host === undefined ? { secretKey } : { secretKey, host },
  { proxy: false, maxRedirects: 0, signal: true },
];
const written = (value: object) => ["written", "nango", value];

function form(secretKey: string, serverUrl: string) {
  const data = new FormData();
  data.set("secretKey", secretKey);
  data.set("serverUrl", serverUrl);
  return data;
}

beforeEach(() => {
  log.length = 0;
  stored = { ...OLD };
  env = {};
  service.answer = async () => ({ configs: [] });
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => (id === "nango" ? (stored as never) : fallback),
    write: (id, value) => {
      log.push(["written", id, value]);
      stored = value as Record<string, unknown>;
    },
    delete: () => {},
    resolveEnvOverrides: () => env,
  });
});

const httpError = (status: number) =>
  Object.assign(new Error("Request failed for new-key"), { response: { status, data: { error: "new-key" } } });
const KEY = "The connection service (Nango) did not accept this secret key. Nothing was changed. Copy the secret key of your Nango environment, then try again.";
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
  ["no answer", () => Promise.reject(Object.assign(new Error("connect new-key"), { code: "ECONNREFUSED" })), "unreachable", REACH],
];

describe.each(Object.entries(ROADS))("%s", (road, save) => {
  const redirected = road === "the save action" ? [["redirect", "/configuration/environment?tab=connections"]] : [];

  it.each(REFUSALS)("stores nothing when the service answers with %s", async (_what, answer, code, message) => {
    service.answer = answer;
    const error = await Promise.resolve(save(form("new-key", ""))).catch((reason: unknown) => reason);
    expect(error).toStrictEqual(Object.assign(new Error(message), { code }));
    expect(Object.entries(error as object)).toEqual([["code", code]]);
    expect((error as Error).cause).toBeUndefined();
    expect(log).toEqual(["guard", asked("new-key", "https://old.test")]);
    expect(stored).toEqual(OLD);
  });

  it("asks with the key and the address that apply after the save, and then stores what is entered", async () => {
    for (const [secretKey, serverUrl, question, value] of [
      [" new-key ", "", asked("new-key", "https://old.test"), { ...OLD, secretKey: "new-key" }],
      ["new-key", " https://new.test ", asked("new-key", "https://new.test"), { ...OLD, secretKey: "new-key", serverUrl: "https://new.test" }],
      ["old-key", "https://new.test", asked("old-key", "https://new.test"), { ...OLD, serverUrl: "https://new.test" }],
    ] as const) {
      log.length = 0;
      stored = { ...OLD };
      await save(form(secretKey, serverUrl));
      expect(log).toEqual(["guard", question, written(value), ...redirected]);
    }
  });

  // [the environment, the key and the address that are entered]
  it.each<[Record<string, string>, string, string]>([
    [{}, "", "https://new.test"],
    [{ secretKey: "env-key" }, "", "https://new.test"],
    [{ secretKey: "env-key" }, "new-key", "https://new.test"],
  ])("sends no key to a new address that it was not entered with (environment %j, key %j)", async (values, secretKey, serverUrl) => {
    env = values;
    const error = await Promise.resolve(save(form(secretKey, serverUrl))).catch((reason: unknown) => reason);
    expect(error).toStrictEqual(Object.assign(new Error(REQUIRED), { code: "secret-key-required" }));
    expect(log).toEqual(["guard"]);
    expect(stored).toEqual(OLD);
  });

  // [the environment, the key and the address that are entered, what is asked, what is stored]
  it.each<[Record<string, string>, string, string, unknown[], object]>([
    [{ serverUrl: "https://env.test" }, "new-key", "https://new.test", [asked("new-key", "https://env.test")], { ...OLD, secretKey: "new-key" }],
    [{ serverUrl: "https://env.test" }, "", "https://new.test", [], OLD],
    [{ secretKey: "env-key" }, "env-key", "https://new.test", [asked("env-key", "https://new.test")], { ...OLD, serverUrl: "https://new.test" }],
    [{ secretKey: "env-key" }, "new-key", "", [], OLD],
    [{ secretKey: "env-key", serverUrl: "https://env.test" }, "new-key", "https://new.test", [], OLD],
  ])("keeps a value that the environment %j fixes (key %j, address %j)", async (values, secretKey, serverUrl, questions, value) => {
    env = values;
    await save(form(secretKey, serverUrl));
    expect(log).toEqual(["guard", ...questions, written(value), ...redirected]);
  });

  it("asks again when another save ended meanwhile", async () => {
    service.answer = async () => {
      if (stored.serverUrl === OLD.serverUrl) stored = { ...OLD, serverUrl: "https://other.test" };
      return { configs: [] };
    };
    await save(form("new-key", ""));
    expect(log).toEqual([
      "guard", asked("new-key", "https://old.test"), asked("new-key", "https://other.test"),
      written({ ...OLD, secretKey: "new-key", serverUrl: "https://other.test" }), ...redirected,
    ]);
  });

  it("asks the hosted service when there is no address", async () => {
    stored = {};
    await save(form("new-key", ""));
    expect(log).toEqual(["guard", asked("new-key"), written({ secretKey: "new-key", serverUrl: undefined }), ...redirected]);
  });

  it("goes on without a question when nothing new is entered, also while the service is down", async () => {
    service.answer = () => Promise.reject(httpError(500));
    await save(form("", "https://old.test"));
    expect(log).toEqual(["guard", written(OLD), ...redirected]);
  });
});
