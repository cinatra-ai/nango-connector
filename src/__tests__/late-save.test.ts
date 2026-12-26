import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setNangoConfigStore } from "../config-store";
import {
  importNangoConnection,
  listSavedNangoConnections,
  removeNangoConnectionRecord,
  saveNangoConnectionRecord,
} from "../nango";
import { handleNangoConnectionSaveRequest, handleNangoWebhookRequest } from "../route-handlers";

const lookup = vi.hoisted(() => vi.fn(async (): Promise<object> => ({ metadata: { source: "current" } })));
const post = vi.hoisted(() => vi.fn(async () => ({ data: { ok: true } })));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {}, post };
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("../nango", async (original) => ({
  ...await original<typeof import("../nango")>(),
  getNangoConnection: lookup,
}));
vi.mock("../connection-materializer", () => ({ materializeNangoConnection: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  const rows = new Map<string, unknown>([["nango", { secretKey: "secret" }]]);
  rows.set("nango_connections", { connections: {} });
  setNangoConfigStore({
    read: <T>(key: string, fallback: T) => rows.has(key) ? rows.get(key) as T : fallback,
    write: (key, value) => rows.set(key, value),
    delete: (key) => rows.delete(key),
  });
});

function dialog(connectionId: string, userId?: string, connectorKey = "openai", siteUrl?: string) {
  const body = JSON.stringify({
    connectorKey, connectionId, providerConfigKey: `cinatra-${connectorKey}`,
    scope: userId ? "user" : "app", siteUrl,
  });
  return handleNangoConnectionSaveRequest(new Request("https://local/save", { method: "POST", body }), { userId });
}

function webhook(connectionId: string, connectorKey = "openai") {
  const body = JSON.stringify({
    type: "auth", success: true, connectionId, providerConfigKey: `cinatra-${connectorKey}`,
  });
  return handleNangoWebhookRequest(new Request("https://local/webhook", {
    method: "POST", body,
    headers: { "X-Nango-Hmac-Sha256": createHmac("sha256", "secret").update(body).digest("hex") },
  }));
}

async function pause(start: () => ReturnType<typeof dialog>) {
  let resume!: () => void;
  const started = new Promise<void>((ready) => {
    lookup.mockImplementationOnce(() => new Promise((resolve) => {
      resume = () => resolve({ metadata: { source: "late" } });
      ready();
    }));
  });
  const result = start();
  await started;
  return () => {
    resume();
    return result;
  };
}

const conflict = {
  status: 400,
  body: { error: "The connection was changed or disconnected meanwhile. Nothing was saved. Try again." },
};
const ok = { body: { ok: true } };
const success = { body: { success: true } };

describe.each([undefined, "alice"])("OpenAI save for %s", (userId) => {
  const save = (id: string) => dialog(id, userId);
  const own = () => listSavedNangoConnections("openai", { scope: userId ? "user" : "app", userId });

  beforeEach(async () => {
    await dialog("other", "bob");
    if (userId) await dialog("shared");
  });

  function checkOthers() {
    expect(listSavedNangoConnections("openai", { scope: "user", userId: "bob" }))
      .toMatchObject([{ connectionId: "changed" }]);
    if (userId) {
      expect(listSavedNangoConnections("openai", { scope: "app" }))
        .toMatchObject([{ connectionId: "shared" }]);
    }
  }

  describe.each(["dialog", "webhook"])("%s", (route) => {
    it.each(["disconnect", "replacement"])("respects a later %s", async (action) => {
      await save("old");
      const finish = await pause(() => route === "dialog" ? save("old") : webhook("old"));
      await dialog("changed", "bob");
      if (action === "replacement") await save("new");
      else await removeNangoConnectionRecord("openai", "old");
      const remaining = listSavedNangoConnections("openai");
      expect(await finish()).toEqual(route === "dialog" ? conflict : ok);
      expect(listSavedNangoConnections("openai")).toEqual(remaining);
      expect(own().map((entry) => entry.connectionId)).toEqual(action === "replacement" ? ["new"] : []);
      checkOthers();
    });
  });

  it.each(["first save", "replacement"])("allows a %s while another person reconnects", async (action) => {
    if (action === "replacement") await save("old");
    const finish = await pause(() => save("new"));
    await dialog("changed", "bob");
    expect(await finish()).toMatchObject(success);
    expect(own()).toMatchObject([{ connectionId: "new" }]);
    checkOthers();
  });

  it.each(["same", "different"])("handles a concurrent first save with the %s id", async (id) => {
    const finish = await pause(() => save("same"));
    expect(await save(id)).toMatchObject(success);
    expect(await finish()).toMatchObject(id === "same" ? success : conflict);
    expect(own()).toMatchObject([{ connectionId: id }]);
  });

  it("accepts both saves of the same id", async () => {
    await save("same");
    const finish = await pause(() => webhook("same"));
    await dialog("changed", "bob");
    expect(await save("same")).toMatchObject(success);
    expect(await finish()).toEqual(ok);
    checkOthers();
    expect(own()).toMatchObject([{ connectionId: "same", metadata: { source: "late" } }]);
  });
});

describe.each(["dialog", "webhook"])("%s after a disconnect and a new save under another owner", (route) => {
  it.each([
    [undefined, "alice"], ["alice", "bob"], ["alice", undefined],
  ])("respects the change from %s to %s", async (before, after) => {
    await dialog("same", before);
    const finish = await pause(() => route === "dialog" ? dialog("same", before) : webhook("same"));
    await removeNangoConnectionRecord("openai", "same");
    expect(await dialog("same", after)).toMatchObject(success);
    const saved = listSavedNangoConnections("openai");
    expect(saved).toMatchObject([{ connectionId: "same", scope: after ? "user" : "app", userId: after }]);
    expect(await finish()).toEqual(route === "dialog" ? conflict : ok);
    expect(listSavedNangoConnections("openai")).toEqual(saved);
  });
});

it("allows other LinkedIn accounts to change but respects removal of the refreshed account", async () => {
  const save = (id: string) => dialog(id, undefined, "linkedin");
  await save("one");
  await save("two");
  const finish = await pause(() => save("one"));
  await removeNangoConnectionRecord("linkedin", "two");
  await save("three");
  expect(await finish()).toMatchObject(success);
  expect(listSavedNangoConnections("linkedin")).toMatchObject([{ connectionId: "three" }, { connectionId: "one" }]);

  const refresh = await pause(() => webhook("one", "linkedin"));
  await removeNangoConnectionRecord("linkedin", "one");
  expect(await refresh()).toEqual(ok);
  expect(listSavedNangoConnections("linkedin")).toMatchObject([{ connectionId: "three" }]);
});

it.each([true, false])("saves under the named connector when the record names another one (several: %s)", async (multiple) => {
  await dialog("installation", undefined, "linkedin");
  await dialog("bob's", "bob", "linkedin");
  await dialog("repository", undefined, "github");
  const [record] = listSavedNangoConnections("github");
  await saveNangoConnectionRecord("linkedin", { ...record, connectionId: "new", providerConfigKey: "cinatra-linkedin" }, { multiple });
  const kept = multiple ? ["installation", "bob's", "new"] : ["bob's", "new"];
  expect(listSavedNangoConnections("linkedin")).toMatchObject(
    kept.map((connectionId) => ({ connectorKey: "linkedin", connectionId })),
  );
  expect(listSavedNangoConnections("github")).toEqual([record]);
});

describe.each([
  ["alice", "bob"], ["alice", undefined], [undefined, "alice"],
])("a connection saved for %s", (owner, other) => {
  beforeEach(async () => {
    await dialog("same", owner);
    lookup.mockClear();
  });

  it(`is refused to ${other} before anything is asked`, async () => {
    const saved = listSavedNangoConnections("openai");
    expect(await dialog("same", other)).toEqual({
      status: 400,
      body: { error: other ? "You can only reconnect your own connection." : "This connection cannot be reconnected." },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(listSavedNangoConnections("openai")).toEqual(saved);
  });

  it.each(["dialog", "webhook"])("stays with its owner on a %s save", async (route) => {
    lookup.mockResolvedValueOnce({ metadata: { source: "again" } });
    if (route === "dialog") expect(await dialog("same", owner)).toMatchObject(success);
    else expect(await webhook("same")).toEqual(ok);
    expect(listSavedNangoConnections("openai")).toMatchObject([
      { connectionId: "same", scope: owner ? "user" : "app", userId: owner, metadata: { source: "again" } },
    ]);
  });
});

describe("every other save follows the same ownership rule", () => {
  const record = { connectionId: "same", providerConfigKey: "cinatra-openai" };
  const saved = () => listSavedNangoConnections("openai");
  const owner = (userId?: string) => userId
    ? { scope: "user" as const, userId }
    : { scope: "app" as const };

  it.each([
    ["alice", "bob"], ["alice", undefined], [undefined, "alice"],
  ])("refuses a connector's own save of a connection of %s for %s", async (before, after) => {
    await saveNangoConnectionRecord("openai", { ...record, ...owner(before) });
    const initial = structuredClone(saved());
    const error = after ? "You can only reconnect your own connection." : "This connection cannot be reconnected.";
    await expect(saveNangoConnectionRecord("openai", { ...record, ...owner(after) })).rejects.toThrow(error);
    await expect(saveNangoConnectionRecord("openai", record, owner(after))).rejects.toThrow(error);
    expect(saved()).toEqual(initial);
  });

  it.each([undefined, "alice"])("saves a connection of %s again for its owner", async (userId) => {
    await saveNangoConnectionRecord("openai", { ...record, ...owner(userId) });
    await saveNangoConnectionRecord("openai", { ...record, ...owner(userId), metadata: { source: "again" } });
    expect(saved()).toMatchObject([{ ...record, ...owner(userId), metadata: { source: "again" } }]);
  });

  it.each(["import", "record"])("refuses a %s whose keys belong to two connectors", async (route) => {
    await saveNangoConnectionRecord("openai", { ...record, ...owner("alice") });
    const initial = structuredClone(saved());
    await expect(route === "import"
      ? importNangoConnection({ ...record, connectorKey: "apify", credentials: { type: "API_KEY", apiKey: "test" } })
      : saveNangoConnectionRecord("apify", record)).rejects.toThrow("do not belong together");
    expect(post).not.toHaveBeenCalled();
    expect(saved()).toEqual(initial);
    expect(listSavedNangoConnections("apify")).toEqual([]);
  });

  describe.each(["openai" as const, undefined])("import with connector key %s", (connectorKey) => {
    const input = { ...record, connectorKey, credentials: { type: "API_KEY" as const, apiKey: "test" } };

    it("refuses a personal connection before sending the request", async () => {
      await saveNangoConnectionRecord("openai", { ...record, ...owner("alice") });
      const initial = structuredClone(saved());
      await expect(importNangoConnection(input)).rejects.toThrow("This connection cannot be reconnected.");
      expect(post).not.toHaveBeenCalled();
      expect(saved()).toEqual(initial);
    });

    it("imports a saved installation-wide connection", async () => {
      await saveNangoConnectionRecord("openai", record);
      expect(await importNangoConnection(input)).toEqual({ ok: true });
      expect(post).toHaveBeenCalledTimes(1);
      expect(saved()).toMatchObject([{ ...record, scope: "app" }]);
    });
  });
});

describe("a refresh", () => {
  const full = {
    metadata: { source: "current", note: "kept" },
    end_user: { display_name: "Sample", email: "sample@example.com" }, credentials: { type: "OAUTH2" },
  };

  it.each(["dialog", "webhook"])("keeps what the service leaves out on a %s save", async (route) => {
    lookup.mockResolvedValueOnce(full);
    await dialog("same");
    lookup.mockResolvedValueOnce({ metadata: { source: "again", note: "" }, end_user: { display_name: "", email: null } });
    if (route === "dialog") expect(await dialog("same")).toMatchObject(success);
    else expect(await webhook("same")).toEqual(ok);
    expect(listSavedNangoConnections("openai")).toMatchObject([{
      displayName: "Sample", email: "sample@example.com", authMode: "OAUTH2", metadata: { source: "again", note: "kept" },
    }]);
  });

  it.each(["dialog", "webhook"])("keeps the saved site address on a %s save without one", async (route) => {
    await dialog("site", undefined, "wordpress", "https://example.com");
    lookup.mockResolvedValueOnce({});
    if (route === "dialog") expect(await dialog("site", undefined, "wordpress")).toMatchObject(success);
    else expect(await webhook("site", "wordpress")).toEqual(ok);
    expect(listSavedNangoConnections("wordpress")).toMatchObject([{ metadata: { siteUrl: "https://example.com" } }]);
  });

  it("saves nothing without a site address", async () => {
    expect(await dialog("site", undefined, "wordpress")).toEqual({
      status: 400, body: { error: "Enter the WordPress site domain before connecting with Nango." },
    });
    expect(listSavedNangoConnections("wordpress")).toEqual([]);
  });
});
