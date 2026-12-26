import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { deleteNangoConnectionStrict, fetchGoogleUserinfoProfile, importNangoConnection } from "../nango";

const secretKey = "loopback-test-secret";
const apiKey = "loopback-test-credential";
const providerConfigKey = "example-integration";
const connectionId = "example-connection";
const failure =
  "The connection service (Nango) could not be reached or did not accept the request. Check that it is running and that this instance uses its secret key, then try again.";

let server: Server;

beforeEach(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: req.headers.authorization } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const serverUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
  setNangoConfigStore({
    read: (_id, fallback) => fallback,
    write: () => undefined,
    delete: () => undefined,
    resolveEnvOverrides: () => ({ secretKey, serverUrl }),
  });
});

async function closeServer() {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  _resetNangoConfigStoreForTests();
  if (server.listening) await closeServer();
});

function importConnection() {
  return importNangoConnection({ providerConfigKey, connectionId, credentials: { type: "API_KEY", apiKey } });
}

async function expectFailure(request: Promise<unknown>, detail: { status: number } | { code: string }) {
  const error = await request.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ name: "Error", message: failure, ...detail });
  expect(Reflect.ownKeys(error as Error).sort()).toEqual(["message", "stack", ...Object.keys(detail)].sort());
  const inspected = inspect(error, { depth: null, showHidden: true });
  expect(inspected).not.toContain(secretKey);
  expect(inspected).not.toContain(apiKey);
}

it.each([
  ["connection import", importConnection],
  ["Google userinfo", () => fetchGoogleUserinfoProfile(providerConfigKey, connectionId)],
  ["strict connection delete", () => deleteNangoConnectionStrict(providerConfigKey, connectionId)],
] as const)("%s preserves the HTTP status and omits the echoed authorization header", async (_name, request) => {
  await expectFailure(request(), { status: 403 });
});

it("connection import preserves the connection refusal code", async () => {
  await closeServer();
  await expectFailure(importConnection(), { code: "ECONNREFUSED" });
});
