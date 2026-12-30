// Regression coverage (CWE-863) — Nango reconnect sessions must be bound to the existing connection's owner.
// A caller must not be able to mint a reconnect token for a connection id they
// do not own (which would let them complete OAuth and rebind the victim's
// connector identity). Authorization source = the Cinatra store.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const createReconnectSessionSpy = vi.fn(async () => ({ data: { token: "reconnect-token" } }));

// Keep the real listSavedNangoConnections / isNangoConfigured (run over the
// injected store); mock the Nango client + integration ensure so no network.
vi.mock("../nango", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../nango")>();
  return {
    ...actual,
    isNangoConfigured: vi.fn(() => true),
    ensureNangoIntegration: vi.fn(async (input: unknown) => input),
    readNangoOAuth2IntegrationCredentials: vi.fn(async () => null),
    getNangoGoogleOAuthClientCredentials: vi.fn(async () => ({})),
    getNangoClient: vi.fn(() => ({
      createReconnectSession: createReconnectSessionSpy,
      createConnectSession: vi.fn(async () => ({ data: { token: "connect-token" } })),
    })),
  };
});

import { createNangoConnectSession } from "../nango-connect-ui";
import {
  clearNangoConnectionRecords,
  getPrimarySavedNangoConnection,
  getPrimarySavedNangoConnections,
  listSavedNangoConnections,
  removeNangoConnectionRecord,
  saveNangoConnectionRecord,
  type NangoConnectorKey,
} from "../nango";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";

const configRows = new Map<string, unknown>();

const VICTIM_CONNECTION = "victim-connection-id";
const OWNER_USER = "owner-user-1";
const ATTACKER_USER = "attacker-user-2";
const APP_CONNECTION = "app-connection-id";

beforeEach(() => {
  vi.clearAllMocks();
  createReconnectSessionSpy.mockClear();
  configRows.clear();
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => (configRows.has(id) ? (configRows.get(id) as never) : (fallback as never)),
    write: (id, value) => {
      configRows.set(id, value);
    },
    delete: (id) => {
      configRows.delete(id);
    },
  });
  // openai uses Connect UI. Seed a victim USER-scope connection owned by
  // OWNER_USER, plus an APP-scope connection.
  configRows.set("nango_connections", {
    connections: {
      openai: [
        {
          connectorKey: "openai",
          connectionId: VICTIM_CONNECTION,
          providerConfigKey: "cinatra-openai",
          connectedAt: new Date().toISOString(),
          scope: "user",
          userId: OWNER_USER,
        },
        {
          connectorKey: "openai",
          connectionId: APP_CONNECTION,
          providerConfigKey: "cinatra-openai",
          connectedAt: new Date().toISOString(),
          scope: "app",
        },
      ],
    },
  });
});

describe("createNangoConnectSession — reconnect ownership (CWE-863)", () => {
  it("DENIES a cross-user reconnect of a victim's connection id", async () => {
    await expect(
      createNangoConnectSession({
        connectorKey: "openai",
        reconnectConnectionId: VICTIM_CONNECTION,
        scope: "user",
        userId: ATTACKER_USER,
      }),
    ).rejects.toThrow(/only reconnect your own connection/i);
    expect(createReconnectSessionSpy).not.toHaveBeenCalled();
  });

  it("REJECTS a user-scope reconnect with no userId", async () => {
    await expect(
      createNangoConnectSession({
        connectorKey: "openai",
        reconnectConnectionId: VICTIM_CONNECTION,
        scope: "user",
      }),
    ).rejects.toThrow(/sign in again/i);
    expect(createReconnectSessionSpy).not.toHaveBeenCalled();
  });

  it("ALLOWS the owner to reconnect their own connection id", async () => {
    const token = await createNangoConnectSession({
      connectorKey: "openai",
      reconnectConnectionId: VICTIM_CONNECTION,
      scope: "user",
      userId: OWNER_USER,
    });
    expect(token).toBe("reconnect-token");
    expect(createReconnectSessionSpy).toHaveBeenCalledWith({
      connection_id: VICTIM_CONNECTION,
      integration_id: "cinatra-openai",
    });
  });

  it("DENIES an app/unset-scope reconnect of an arbitrary (unknown) connection id", async () => {
    await expect(
      createNangoConnectSession({
        connectorKey: "openai",
        reconnectConnectionId: "never-saved-connection",
        scope: "app",
      }),
    ).rejects.toThrow(/cannot be reconnected/i);
    expect(createReconnectSessionSpy).not.toHaveBeenCalled();
  });

  it("ALLOWS an app-scope reconnect of an existing app-saved connection id", async () => {
    const token = await createNangoConnectSession({
      connectorKey: "openai",
      reconnectConnectionId: APP_CONNECTION,
      scope: "app",
    });
    expect(token).toBe("reconnect-token");
    expect(createReconnectSessionSpy).toHaveBeenCalledTimes(1);
  });
});

// cinatra#7095 — a saved connection belongs to the installation or to one
// person. A save replaces only the owner's own earlier connection, and a read
// that names no person gets the installation-wide one.
function savePersonal(userId: string, connectionId: string, connectorKey: NangoConnectorKey = "gmail") {
  return saveNangoConnectionRecord(
    connectorKey,
    { connectionId, providerConfigKey: `cinatra-${connectorKey}`, scope: "user", userId },
    { scope: "user", userId },
  );
}

function saveInstallationWide(connectionId: string, connectorKey: NangoConnectorKey = "gmail") {
  return saveNangoConnectionRecord(connectorKey, {
    connectionId,
    providerConfigKey: `cinatra-${connectorKey}`,
  });
}

function savedIds(connectorKey: NangoConnectorKey = "gmail") {
  return listSavedNangoConnections(connectorKey)
    .map((entry) => entry.connectionId)
    .sort();
}

describe("saveNangoConnectionRecord — one connection per owner", () => {
  it("keeps two people's connections side by side", async () => {
    await savePersonal("ada", "ada-1");
    await savePersonal("ben", "ben-1");

    expect(savedIds()).toEqual(["ada-1", "ben-1"]);
    expect(getPrimarySavedNangoConnection("gmail", { scope: "user", userId: "ada" })?.connectionId).toBe("ada-1");
    expect(getPrimarySavedNangoConnection("gmail", { scope: "user", userId: "ben" })?.connectionId).toBe("ben-1");
  });

  it("leaves one connection for a person who connects again", async () => {
    await savePersonal("ada", "ada-1");
    await savePersonal("ben", "ben-1");
    await savePersonal("ada", "ada-2");

    expect(savedIds()).toEqual(["ada-2", "ben-1"]);
  });

  it("keeps an installation-wide and a personal connection side by side", async () => {
    await saveInstallationWide("shared-1");
    await savePersonal("ada", "ada-1");

    expect(savedIds()).toEqual(["ada-1", "shared-1"]);
  });

  it("replaces only the installation-wide connection on an installation-wide save", async () => {
    await savePersonal("ada", "ada-1");
    await saveInstallationWide("shared-1");
    await saveInstallationWide("shared-2");

    expect(savedIds()).toEqual(["ada-1", "shared-2"]);
  });

  it("keeps several installation-wide connections of a multiple connector", async () => {
    for (const connectionId of ["one", "two"]) {
      await saveNangoConnectionRecord(
        "a2aServer",
        { connectionId, providerConfigKey: "cinatra-a2a-server" },
        { multiple: true },
      );
    }

    expect(savedIds("a2aServer")).toEqual(["one", "two"]);
  });
});

describe("removal of one person's connection", () => {
  it("leaves the other person's when one record is removed", async () => {
    await savePersonal("ada", "ada-1");
    await savePersonal("ben", "ben-1");
    await removeNangoConnectionRecord("gmail", "ben-1", { scope: "user", userId: "ben" });

    expect(savedIds()).toEqual(["ada-1"]);
  });

  it("leaves the other person's and the installation-wide one when a person's records are cleared", async () => {
    await saveInstallationWide("shared-1");
    await savePersonal("ada", "ada-1");
    await savePersonal("ben", "ben-1");
    await clearNangoConnectionRecords("gmail", { scope: "user", userId: "ada" });

    expect(savedIds()).toEqual(["ben-1", "shared-1"]);
  });
});

describe("a read that names no person", () => {
  it("gets the installation-wide connection, also when a person's is stored before it", async () => {
    await savePersonal("ada", "ada-1");
    await saveInstallationWide("shared-1");
    await savePersonal("ben", "ben-1");

    expect(getPrimarySavedNangoConnection("gmail")?.connectionId).toBe("shared-1");
    expect(getPrimarySavedNangoConnections().gmail?.connectionId).toBe("shared-1");
  });

  it("gets nothing when only people's own connections are saved", async () => {
    await savePersonal("ada", "ada-1", "googleOAuth");
    await savePersonal("ben", "ben-1", "googleOAuth");

    expect(getPrimarySavedNangoConnection("googleOAuth")).toBeNull();
    expect(getPrimarySavedNangoConnections().googleOAuth).toBeNull();
  });

  it("still lists every record for a caller that asks for the list", async () => {
    await saveInstallationWide("shared-1");
    await savePersonal("ada", "ada-1");

    expect(listSavedNangoConnections("gmail")).toHaveLength(2);
  });
});

describe("GitHub — one connection for the installation", () => {
  it("is the only key that the definitions name as holding one connection", async () => {
    const { NANGO_CONNECTOR_DEFINITIONS } = await import("../nango-connectors");
    const named = Object.values(NANGO_CONNECTOR_DEFINITIONS).filter((definition) => definition.oneForInstallation);

    expect(named.map((definition) => definition.key)).toEqual(["github"]);
  });

  it("is returned to a read without a person although it is stored under a person", async () => {
    await savePersonal("ada", "ada-gh", "github");

    expect(getPrimarySavedNangoConnection("github")?.connectionId).toBe("ada-gh");
    expect(getPrimarySavedNangoConnections().github?.connectionId).toBe("ada-gh");
  });

  it("is replaced by the next save, so a disconnect leaves no older one behind", async () => {
    await savePersonal("ada", "ada-gh", "github");
    await savePersonal("ben", "ben-gh", "github");
    await removeNangoConnectionRecord("github", "ben-gh");

    expect(savedIds("github")).toEqual([]);
  });
});
