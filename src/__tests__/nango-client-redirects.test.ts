// The connection service client follows no redirect: a 3xx answer fails the
// call, so requests go only to the configured service address. The cases run
// the real client against local servers on the loopback interface. The key that
// is entered is the one that the service gets before a save.

import { gzipSync } from "node:zlib";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { askNangoForIntegrations } from "../connection-service";
import { getNangoClient, importNangoConnection, saveNangoSettings } from "../nango";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";

const servers: Server[] = [];

/** Starts a server on the loopback interface at a free port and answers its base address. */
async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const port = (server.address() as AddressInfo).port;
  return `http://localhost:${port}`;
}

/** Binds the settings store with the service address the client uses. */
function bindSettings(serverUrl: string) {
  const rows = new Map<string, unknown>([["nango", { secretKey: "loopback-test-key", serverUrl }]]);
  const write = vi.fn((id: string, value: unknown) => void rows.set(id, value));
  setNangoConfigStore({
    write,
    read: (id, fallback) => (rows.has(id) ? (rows.get(id) as never) : (fallback as never)),
    delete: (id) => {
      rows.delete(id);
    },
    resolveEnvOverrides: () => ({}),
  });
  return write;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  _resetNangoConfigStoreForTests();
});

describe("getNangoClient", () => {
  it("the client it builds follows no redirect", async () => {
    const address = await startServer((req, res) => {
      req.resume();
      req.on("end", () => res.end());
    });
    bindSettings(address);

    const client = getNangoClient();

    expect(client.http.defaults.maxRedirects).toBe(0);
    expect(client.http.defaults.proxy).toBe(false);
  });

  it.each([307, 308])("a connection write answered with %i fails and the second server receives no request", async (status) => {
    let secondCount = 0;
    const second = await startServer((req, res) => {
      secondCount += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    let firstCount = 0;
    const first = await startServer((req, res) => {
      firstCount += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(status, { location: second + "/connections" });
        res.end();
      });
    });
    bindSettings(first);

    await expect(
      importNangoConnection({
        providerConfigKey: "example-integration",
        connectionId: "example-connection",
        credentials: { type: "API_KEY", apiKey: "loopback-test-api-key" },
      }),
    ).rejects.toThrow();
    expect(firstCount).toBe(1);
    expect(secondCount).toBe(0);
  });
});

/** The address with a user name and a password in it. */
const withUser = (address: string, username: string, password = "") => Object.assign(new URL(address), { username, password }).href;

describe("the question before a save", () => {
  it("reads an answer up to a limit, counted unpacked, and stores nothing after a larger one", async () => {
    // Spaces are allowed in JSON: each of these is a list of integrations, only its size differs.
    const list = (bytes: number) => Buffer.from(JSON.stringify({ data: [] }).padEnd(bytes, " "));
    let body = Buffer.alloc(0);
    let headers = {};
    const address = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(body);
    });
    const write = bindSettings("http://localhost");
    const asks = () => askNangoForIntegrations({ secretKey: "entered-test-key", serverUrl: address }, 10_000);
    for (const [size, answer] of [[5_000_000, "accepted"], [5_000_001, "another answer"]] as const) {
      [body, headers] = [list(size), {}];
      expect(await asks()).toBe(answer);
      [body, headers] = [gzipSync(list(size)), { "content-encoding": "gzip" }];
      expect(await asks()).toBe(answer);
    }
    await expect(saveNangoSettings({ secretKey: "entered-test-key", serverUrl: address })).rejects.toMatchObject({ code: "service-unavailable" });
    expect(write).not.toHaveBeenCalled();
  });

  it("sends nothing with settings that could not be read", async () => {
    let requests = 0;
    const address = await startServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
    });
    const settings = { secretKey: "entered-test-key", serverUrl: address };
    expect(await askNangoForIntegrations({ ...settings, unread: true }, 10_000)).toBe("unreachable");
    expect(requests).toBe(0);
    expect(await askNangoForIntegrations(settings, 10_000)).toBe("accepted");
    expect(requests).toBe(1);
  });

  it("takes an answer that breaks off for no answer of the service", async () => {
    for (const headers of [{}, { "content-encoding": "gzip" }]) {
      const address = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json", ...headers });
        // The first bytes arrive; packed ones would begin otherwise.
        res.write('{"data":[', () => "content-encoding" in headers ? res.end() : res.destroy());
      });
      expect(await askNangoForIntegrations({ secretKey: "entered-test-key", serverUrl: address }, 10_000)).toBe("another answer");
    }
  });

  it("follows no redirect", async () => {
    const paths: unknown[] = [];
    const address = await startServer((req, res) => {
      paths.push(req.url);
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    expect(await askNangoForIntegrations({ secretKey: "entered-test-key", serverUrl: address }, 10_000)).toBe(302);
    expect(paths).toEqual(["/integrations"]);
  });

  it("carries the entered key, and none goes to an address with a user name, a password, a query or a fragment", async () => {
    const got: unknown[] = [];
    const address = await startServer((req, res) => {
      got.push([req.method, req.url, req.headers.authorization]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    bindSettings("http://localhost");
    for (const wrong of [withUser(address, "name", "word"), withUser(address, "name"), `${address}?x=`, `${address}#x`]) {
      await expect(saveNangoSettings({ secretKey: "entered-test-key", serverUrl: wrong })).rejects.toMatchObject({ code: "unreachable" });
    }
    expect(got).toEqual([]);
    await saveNangoSettings({ secretKey: "entered-test-key", serverUrl: `${address}/base` });
    expect(got[0]).toEqual(["GET", "/base/integrations", "Bearer entered-test-key"]);
  });

  it("ends after ten seconds, also while the server still sends", async () => {
    const limit = AbortSignal.timeout.bind(AbortSignal);
    const limits = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => limit(ms / 50));
    let sent = 0;
    const address = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => void (sent += res.write(" ") ? 1 : 0), 10);
      res.on("close", () => clearInterval(timer));
    });
    bindSettings(address);
    try {
      const end = await Promise.race([
        saveNangoSettings({ secretKey: "entered-test-key" }).catch((error: { code?: string }) => error.code),
        new Promise((resolve) => setTimeout(resolve, 3_000, "still waiting")),
      ]);
      expect(end).toBe("unreachable");
      expect(limits.mock.calls).toEqual([[10_000]]);
      expect(sent).toBeGreaterThan(1);
    } finally {
      limits.mockRestore();
    }
  });
});
