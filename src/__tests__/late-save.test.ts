import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setNangoConfigStore } from "../config-store";
import {
  listSavedNangoConnections,
  removeNangoConnectionRecord,
  saveNangoConnectionRecord,
} from "../nango";
import { handleNangoConnectionSaveRequest, handleNangoWebhookRequest } from "../route-handlers";

const lookup = vi.hoisted(() => vi.fn(async () => ({ metadata: { source: "current" } })));
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {} };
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

it.each([true, false])("saves under the named connector when the record names another one (several: %s)", async (multiple) => {
  await dialog("installation", undefined, "linkedin");
  await dialog("bob's", "bob", "linkedin");
  await dialog("repository", undefined, "github");
  const [record] = listSavedNangoConnections("github");
  await saveNangoConnectionRecord("linkedin", { ...record, connectionId: "new" }, { multiple });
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
