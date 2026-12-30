// The manifest declares which field of the connector's settings row is secret,
// and the connector's own save writes that field into that row.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";

// The service accepts every key here.
vi.mock("@nangohq/node", () => ({
  Nango: class {
    http = { defaults: {} };
    listIntegrations = async () => ({ configs: [] });
  },
}));

import { saveNangoSettings } from "../nango";
import { _resetNangoConfigStoreForTests, setNangoConfigStore } from "../config-store";

const manifest = JSON.parse(readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
const rows = new Map<string, unknown>();

beforeEach(() => {
  rows.clear();
  _resetNangoConfigStoreForTests();
  setNangoConfigStore({
    read: (id, fallback) => (rows.has(id) ? (rows.get(id) as never) : (fallback as never)),
    write: (id, value) => {
      rows.set(id, value);
    },
    delete: (id) => {
      rows.delete(id);
    },
    resolveEnvOverrides: () => ({}),
  });
});

describe("cinatra.secretSettingsFields", () => {
  it("declares the secret field of the settings row", () => {
    // red-first-expect: the manifest declares the secret field
    expect(manifest.cinatra.secretSettingsFields, "the manifest declares the secret field").toEqual({
      nango: ["secretKey"],
    });
  });

  it("names the row and the field the save writes", async () => {
    await saveNangoSettings({ secretKey: "dummy-secret", serverUrl: "https://vault.example.test" });
    const declared = Object.entries(manifest.cinatra.secretSettingsFields ?? {}) as [string, string[]][];
    const written = declared.flatMap(([row, fields]) =>
      fields.map((field) => (rows.get(row) as Record<string, unknown> | undefined)?.[field]),
    );
    // red-first-expect: the save writes the declared field
    expect(written, "the save writes the declared field").toEqual(["dummy-secret"]);
  });
});
