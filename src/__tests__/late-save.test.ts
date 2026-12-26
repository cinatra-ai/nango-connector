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

const lookup = vi.hoisted(() => vi.fn(async () => ({ metadata: { source: "current" } })));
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

function dialog(connectionId: string, userId?: string, connectorKey = "openai") {
  const body = JSON.stringify({
    connectorKey, connectionId, providerConfigKey: `cinatra-${connectorKey}`,
    scope: userId ? "user" : "app",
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

describe("a save follows the same ownership rule as a reconnect", () => {
  const record = { connectionId: "same", providerConfigKey: "cinatra-openai" };
  const saved = () => listSavedNangoConnections("openai");
  const owner = (userId?: string) => userId
    ? { scope: "user" as const, userId }
    : { scope: "app" as const };

  describe.each([
    ["alice", "bob"], ["alice", undefined], [undefined, "alice"],
  ])("saved by %s and submitted by %s", (before, after) => {
    const error = after
      ? "You can only reconnect your own connection."
      : "This connection cannot be reconnected.";

    beforeEach(async () => {
      await saveNangoConnectionRecord("openai", { ...record, ...owner(before) });
    });

    it("refuses the dialog save before looking up the connection", async () => {
      const initial = structuredClone(saved());
      expect(await dialog("same", after)).toEqual({ status: 400, body: { error } });
      expect(lookup).not.toHaveBeenCalled();
      expect(saved()).toEqual(initial);
    });

    it.each(["record", "options"])("checks the owner from the %s", async (source) => {
      const initial = structuredClone(saved());
      const result = source === "record"
        ? saveNangoConnectionRecord("openai", { ...record, ...owner(after) })
        : saveNangoConnectionRecord("openai", record, owner(after));
      await expect(result).rejects.toThrow(error);
      expect(saved()).toEqual(initial);
    });
  });

  describe.each([undefined, "alice"])("saved by %s", (userId) => {
    beforeEach(async () => {
      await saveNangoConnectionRecord("openai", record, owner(userId));
    });

    it.each(["dialog", "record", "webhook"])("keeps the owner on a %s save", async (route) => {
      const metadata = { source: "current" };
      if (route === "dialog") expect(await dialog("same", userId)).toMatchObject(success);
      else if (route === "webhook") expect(await webhook("same")).toEqual(ok);
      else await saveNangoConnectionRecord("openai", { ...record, ...owner(userId), metadata });
      expect(saved()).toMatchObject([{ ...record, ...owner(userId), metadata }]);
    });
  });

  describe.each(["openai" as const, undefined])("import with connector key %s", (connectorKey) => {
    const input = { ...record, connectorKey, credentials: { type: "API_KEY" as const, apiKey: "test" } };

    it("refuses a personal connection before sending the request", async () => {
      await saveNangoConnectionRecord("openai", record, owner("alice"));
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
