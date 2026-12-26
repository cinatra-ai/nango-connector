import { describe, it, expect } from "vitest";

import { NANGO_CONNECTOR_DEFINITIONS } from "../nango-connectors";

describe("Drupal connector definition", () => {
  it("links Manage to the Drupal connector setup page", () => {
    expect(NANGO_CONNECTOR_DEFINITIONS.drupal.manageHref).toBe(
      "/connectors/cinatra-ai/drupal-mcp-connector/setup",
    );
  });
});
