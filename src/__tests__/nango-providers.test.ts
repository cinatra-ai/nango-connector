import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";
import { ensureNangoIntegration, type NangoConnectorKey } from "../nango";
import { ensureNangoConnectorIntegration } from "../nango-connect-ui";
import { NANGO_CONNECTOR_DEFINITIONS } from "../nango-connectors";
import { nangoServer } from "./fixtures/nango-server";

vi.mock("../nango", async (importOriginal) => {
  const oauth = async () => ({ clientId: "test-id", clientSecret: "test-secret" });
  const recordIntegration = vi.fn();
  return {
    ...await importOriginal<typeof import("../nango")>(),
    getNangoGoogleOAuthClientCredentials: oauth,
    getNangoOAuth2IntegrationCredentials: oauth,
    readNangoOAuth2IntegrationCredentials: oauth,
    ensureNangoIntegration: recordIntegration,
    createNangoIntegrationIfMissing: recordIntegration,
  };
});

afterEach(_resetNangoConfigStoreForTests);

it(`checks the Nango ${nangoServer.version} provider fixture against core's image pin`, () => {
  const compose = readFileSync(path.join(__dirname, "../../../../../docker-compose.yml"), "utf8");
  const image = compose.match(/^\s*image:\s*nangohq\/nango-server:hosted@(sha256:[a-f0-9]{64})\s*$/m);
  expect(image, "Expected a pinned nango-server image in docker-compose.yml").not.toBeNull();
  expect(image?.[1], "Recheck the providers in the new Nango image").toBe(nangoServer.digest);
});

const keys = Object.keys(NANGO_CONNECTOR_DEFINITIONS) as NangoConnectorKey[];
it.each(keys)("%s sends only providers known to the pinned Nango service", async (key) => {
  setNangoConfigStore({ read: (_, fallback) => fallback, write() {}, delete() {} });
  const recorder = vi.mocked(ensureNangoIntegration).mockClear();
  await ensureNangoConnectorIntegration(key);

  // Only the OAuth variant of Tailscale configures an integration here.
  if (key === "tailscale") {
    expect(recorder).not.toHaveBeenCalled();
    return;
  }
  expect(recorder).toHaveBeenCalled();
  for (const [input] of recorder.mock.calls) {
    expect(nangoServer.providers).toContain(input.provider);
  }
});
