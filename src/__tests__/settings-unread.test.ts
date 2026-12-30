// The environment sets only the key, and the database does not answer in time: nobody knows which service the key is
// for. Every call that reads or changes something at the service sends nothing then. One whose empty answer decides
// something ends with an error, and one that says "nothing" for every failure says so here too.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { sent, held } = vi.hoisted(() => ({ sent: [] as unknown[], held: { integration: (_asked: string): unknown => null, during: (_call: string, _service: string) => {} } }));

vi.mock("server-only", () => ({}));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    serverUrl: string;
    secretKey: string;
    constructor(input: { secretKey: string; host?: string }) {
      this.serverUrl = input.host ?? "https://hosted.test";
      this.secretKey = input.secretKey;
    }
    http = { defaults: {}, post: async (url: string) => (sent.push(["post", url]), { data: { imported: true } }) };
    listIntegrations = async () => {
      sent.push("listIntegrations");
      held.during("listIntegrations", this.serverUrl);
      return { configs: [{ unique_key: "cinatra-linkedin" }] };
    };
    getIntegration = async ({ uniqueKey }: { uniqueKey: string }) => {
      sent.push("getIntegration");
      held.during("getIntegration", this.serverUrl);
      return { data: held.integration(uniqueKey) };
    };
    updateIntegration = async (_: unknown, body: unknown) => {
      sent.push(["updateIntegration", body]);
      held.during("updateIntegration", this.serverUrl);
    };
    createConnectSession = async () => {
      sent.push("createConnectSession");
      held.during("createConnectSession", this.serverUrl);
      return { data: { token: "session-token" } };
    };
    createIntegration = async () => {
      sent.push("createIntegration");
      held.during("createIntegration", this.serverUrl);
    };
    getConnection = async () => (sent.push("getConnection"), { id: 1 });
    getToken = async () => (sent.push("getToken"), "token");
    get = async () => (sent.push("get"), { data: {} });
    deleteIntegration = async () => void sent.push("deleteIntegration");
    deleteConnection = async () => void sent.push("deleteConnection");
  },
}));

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { buildBearerAuthHeaderFromNango } from "../first-party-mcp";
import * as nango from "../nango";
import { createNangoConnectSession, ensureNangoConnectorIntegration } from "../nango-connect-ui";

const HELD = { type: "OAUTH2", client_id: "held-id", client_secret: "held-secret" };
/** How many readings of the settings of the service fail from now on. */
let failures: number;
let rows: Record<string, unknown>;
const written: unknown[] = [];

beforeEach(() => {
  failures = Infinity;
  rows = { nango: { serverUrl: "https://saved.test" } };
  sent.length = 0;
  written.length = 0;
  held.during = () => {};
  held.integration = (asked) => ({ unique_key: asked, credentials: HELD });
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => {
      if (id === "nango" && failures > 0) {
        failures -= 1;
        throw new Error("Timed out while executing Postgres query");
      }
      return (rows[id] ?? fallback) as never;
    },
    write: (id, value) => void written.push([id, value]),
    delete: () => {},
    resolveEnvOverrides: () => ({ secretKey: "env-key" }),
  });
});

const integration = { provider: "chat", providerConfigKey: "chat-key", displayName: "Chat" };
const credentials = { type: "API_KEY", apiKey: "pasted" } as const;
const CHANGED = "The settings of the connection service changed meanwhile. Try again.";
const UNREAD = "The settings of the connection service could not be read. Try again.";

describe("while the saved settings cannot be read", () => {
  it.each<[name: string, call: () => Promise<unknown>, message?: string]>([
    ["the client of an integration, where a missing one decides", () => nango.readNangoOAuth2IntegrationCredentials("chat-key")],
    ["the Google client that Connect uses", () => nango.getNangoGoogleOAuthClientCredentials()],
    ["the integration that has to be there", () => nango.ensureNangoIntegration(integration)],
    ["the integration that is made when it is missing", () => nango.createNangoIntegrationIfMissing(integration)],
    ["the import of a connection", () => nango.importNangoConnection({ connectorKey: "openai", providerConfigKey: "chat-key", connectionId: "c-1", credentials })],
    ["the integration of LinkedIn", () => ensureNangoConnectorIntegration("linkedin")],
    ["the integration of GitHub", () => ensureNangoConnectorIntegration("github")],
    ["the integration of a connector without a client", () => ensureNangoConnectorIntegration("openai")],
    ["a login", () => createNangoConnectSession({ connectorKey: "github" }), "Configure the connection administration first."],
    ["the profile of a Google account", () => nango.fetchGoogleUserinfoProfile("chat-key", "c-1"), "The connection service (Nango) is not configured."],
    ["the strict removal of a connection", () => nango.deleteNangoConnectionStrict("chat-key", "c-1"),
      "The connection service (Nango) is not configured; cannot confirm the connection was deleted."],
  ])("%s ends with an error", async (_name, call, message = UNREAD) => {
    rows.linkedin = { clientId: "old-id", clientSecret: "old-secret" };
    await expect(call()).rejects.toThrow(new Error(message));
    expect({ sent, written }).toEqual({ sent: [], written: [] });
  });

  // Each of these gives the same answer for every failure of the service.
  it.each<[name: string, call: () => Promise<unknown>, answer: unknown, reads: 1 | 2]>([
    ["an integration for a settings page", () => nango.getNangoIntegration("chat-key"), null, 1],
    ["the client for a settings page", () => nango.getNangoOAuth2IntegrationCredentials("chat-key"), null, 1],
    ["a connection", () => nango.getNangoConnection("chat-key", "c-1"), null, 2],
    ["the credentials of a connection", () => nango.getNangoCredentials("chat-key", "c-1"), null, 2],
    ["the header for a tool server", () => buildBearerAuthHeaderFromNango({ providerConfigKey: "chat-key", connectionId: "c-1", label: "chat" }), null, 2],
    ["the cleanup of an integration", () => nango.deleteNangoIntegration("chat-key"), undefined, 2],
    ["the cleanup of a connection", () => nango.deleteNangoConnection("chat-key", "c-1"), undefined, 2],
  ])("%s gives nothing, also when only a second reading fails", async (_name, call, answer, reads) => {
    expect(await call()).toBe(answer);
    expect({ sent, written }).toEqual({ sent: [], written: [] });
    if (reads === 1) return;
    // The first reading succeeds.
    const store = rows;
    let readings = 0;
    rows = new Proxy(store, {
      get: (target, id: string) => {
        if (id === "nango" && ++readings === 1) failures = Infinity;
        return target[id];
      },
    });
    failures = 0;
    expect(await call()).toBe(answer);
    expect({ sent, written }).toEqual({ sent: [], written: [] });
  });
});

it("a connect of LinkedIn keeps the client at the service when the database answers again in between", async () => {
  rows.linkedin = { clientId: "old-id", clientSecret: "old-secret" };
  failures = 1;
  await expect(ensureNangoConnectorIntegration("linkedin")).rejects.toThrow(new Error(UNREAD));
  expect(sent).toEqual([]);
  // The next one takes the client that the service has.
  await ensureNangoConnectorIntegration("linkedin");
  expect(sent).toEqual(["getIntegration", "listIntegrations", ["updateIntegration", expect.objectContaining({
    credentials: expect.objectContaining({ client_id: "held-id", client_secret: "held-secret" }),
  })]]);
});

it("an import that waits for its integration sends the credential only to the service that has it", async () => {
  const a2a = { connectorKey: "a2aServer", providerConfigKey: "chat-key", connectionId: "c-1", credentials } as const;
  const ready = ["listIntegrations", "createIntegration"];
  let env: Record<string, string>;
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => {
      if (id === "nango" && failures > 0) throw new Error("Timed out while executing Postgres query");
      return (rows[id] ?? fallback) as never;
    },
    write: (id, value) => void written.push([id, value]),
    delete: () => {},
    resolveEnvOverrides: () => env,
  });
  for (const [change, message] of [
    [() => { rows.nango = { serverUrl: "https://other.test" }; }, CHANGED],
    [() => { env = { secretKey: "other-key" }; }, CHANGED],
    [() => { env = {}; }, CHANGED],
    [() => { failures = Infinity; }, UNREAD],
    [() => {}, null],
  ] as const) {
    [env, failures, rows] = [{ secretKey: "env-key" }, 0, { nango: { serverUrl: "https://saved.test" } }];
    held.during = (call) => {
      if (call === "createIntegration") change();
    };
    sent.length = written.length = 0;
    if (message) {
      await expect(nango.importNangoConnection(a2a)).rejects.toThrow(new Error(message));
      expect({ sent, written }).toEqual({ sent: ready, written: [] });
    } else {
      expect(await nango.importNangoConnection(a2a)).toEqual({ imported: true });
      expect(sent).toEqual([...ready, ["post", "https://saved.test/connections"]]);
      expect(written).toHaveLength(1);
    }
  }
});

it("an import makes that service ready to which it sends the credential, also when the settings change and change back", async () => {
  const [mine, other] = [{ serverUrl: "https://saved.test" }, { serverUrl: "https://other.test" }];
  const madeReady: string[] = [];
  failures = 0;
  held.during = (call, service) => {
    if (call !== "createIntegration") return;
    madeReady.push(service);
    rows.nango = mine;
  };
  const imported = nango.importNangoConnection({ connectorKey: "a2aServer", providerConfigKey: "chat-key", connectionId: "c-1", credentials });
  // While the import still loads the module of the setup, and back before the setup compares.
  rows.nango = other;
  held.during = ((during) => (call: string, service: string) => {
    if (call === "listIntegrations") rows.nango = mine;
    during(call, service);
  })(held.during);
  await imported;
  expect(madeReady).toEqual(["https://saved.test"]);
  expect(sent).toEqual(["listIntegrations", "createIntegration", ["post", "https://saved.test/connections"]]);
});

/** Each of these takes the client of its integration from the service and writes it there. */
const FROM_THE_SERVICE = ["linkedin", "github", "googleOAuth", "gmail", "googleCalendar", "youtube"] as const;
const OTHER = { serverUrl: "https://other.test" };

it.each(FROM_THE_SERVICE)("%s: a client is written only to the service that it was read from", async (connectorKey) => {
  const saved = rows.nango;
  const asked: string[][] = [];
  failures = 0;
  // The address changes while the service gives the client, or its list.
  for (const during of ["getIntegration", "listIntegrations"]) {
    rows = { nango: saved, linkedin: { clientId: "old-id", clientSecret: "old-secret" } };
    sent.length = 0;
    held.during = (call) => {
      if (call === during) rows.nango = OTHER;
    };
    await expect(ensureNangoConnectorIntegration(connectorKey)).rejects.toThrow(new Error(CHANGED));
    expect(sent).toEqual(["getIntegration", "listIntegrations"]);
  }
  // It changes and changes back: all goes to the one service.
  rows.nango = saved;
  held.during = (call, service) => {
    asked.push([call, service]);
    rows.nango = call === "getIntegration" ? OTHER : saved;
  };
  const all = ["getIntegration", "listIntegrations", connectorKey === "linkedin" ? "updateIntegration" : "createIntegration"].map((call) => [call, "https://saved.test"]);
  await ensureNangoConnectorIntegration(connectorKey);
  expect(asked.splice(0)).toEqual(all);
  // The same when only the second reading of the settings gives the other address.
  let readings = 0;
  rows = { get nango() { return ++readings === 2 ? OTHER : saved; } };
  held.during = (call, service) => void asked.push([call, service]);
  await ensureNangoConnectorIntegration(connectorKey).catch(() => {});
  expect(asked.filter(([, service]) => service !== "https://saved.test")).toEqual([]);
});

it.each(FROM_THE_SERVICE)("%s: an answer that is not the asked integration is a failed read, and nothing is written", async (connectorKey) => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  failures = 0;
  rows.linkedin = { clientId: "old-id", clientSecret: "old-secret" };
  for (const answer of ["<html></html>", {}, null, undefined, [], { credentials: HELD }, ...[7, "", " ", "cinatra-other"].map((unique_key) => ({ unique_key, credentials: HELD })), { unique_key: "cinatra-other" }]) {
    sent.length = 0;
    held.integration = () => answer;
    await expect(ensureNangoConnectorIntegration(connectorKey)).rejects.toThrow("The connection service (Nango) could not be reached or did not accept the request.");
    expect(sent).toEqual(["getIntegration"]);
  }
  output.mockRestore();
});

it("a login starts at the service that was made ready for it", async () => {
  const saved = rows.nango;
  failures = 0;
  const asked: string[][] = [];
  held.during = (call, service) => {
    asked.push([call, service]);
    if (call === "createIntegration") rows.nango = OTHER;
  };
  await expect(createNangoConnectSession({ connectorKey: "github" })).rejects.toThrow(new Error(CHANGED));
  expect(asked.splice(0).map(([call]) => call)).toEqual(["getIntegration", "listIntegrations", "createIntegration"]);
  rows.nango = saved;
  held.during = (call, service) => {
    asked.push([call, service]);
    rows.nango = call === "getIntegration" ? OTHER : saved;
  };
  expect(await createNangoConnectSession({ connectorKey: "github" })).toBe("session-token");
  expect(asked).toEqual(["getIntegration", "listIntegrations", "createIntegration", "createConnectSession"].map((call) => [call, "https://saved.test"]));
});

it("an import whose service changes during the list makes no integration and sends no credential", async () => {
  failures = 0;
  held.during = () => {
    rows.nango = OTHER;
  };
  await expect(nango.importNangoConnection({ connectorKey: "a2aServer", providerConfigKey: "chat-key", connectionId: "c-1", credentials })).rejects.toThrow(new Error(CHANGED));
  expect({ sent, written }).toEqual({ sent: ["listIntegrations"], written: [] });
});

it("without a key there is no service: each of these calls answers with null", async () => {
  failures = 0;
  rows = {};
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({ read: (_id, fallback) => fallback, write: (id, value) => void written.push([id, value]), delete: () => {}, resolveEnvOverrides: () => ({}) });
  for (const call of [
    () => nango.readNangoOAuth2IntegrationCredentials("chat-key"), () => nango.ensureNangoIntegration(integration), () => nango.createNangoIntegrationIfMissing(integration),
    () => nango.importNangoConnection({ connectorKey: "openai", providerConfigKey: "chat-key", connectionId: "c-1", credentials }),
  ]) expect(await call()).toBeNull();
  expect({ sent, written }).toEqual({ sent: [], written: [] });
});
