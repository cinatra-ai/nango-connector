/**
 * Security proof: the connection save action is gated on the manage permission
 * as its FIRST executable statement. It writes the workspace-wide Nango gateway
 * secret. All three layers are pinned:
 *   1. actions.ts binds the factory to the SDK gate
 *      `requireExtensionAction(NANGO_PACKAGE_ID, "manage")`, and the const is
 *      this package's id;
 *   2. the actions-core body gates FIRST on `await requireManage();`;
 *   3. the guard that register.ts injects calls
 *      `guard.require(PACKAGE_NAME, "manage")` and THROWS when the host service
 *      is absent (fail-closed).
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** This package's own `src/`, relative to this test file. */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Strip leading whitespace + line/block comments so the remainder begins at the
 * first EXECUTABLE statement. Asserting against THIS (not merely the first
 * `await`) closes the hole where a synchronous statement (e.g. a config read or
 * a credential write) is slipped in before the gate.
 */
function firstExecutableStatement(body: string): string {
  let s = body;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, "");
    if (s.startsWith("//")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1);
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2);
    }
    if (s === before) break;
  }
  return s;
}

const ACTIONS_SOURCE = readFileSync(
  join(SRC, "actions.ts"),
  "utf-8",
);
const CORE_SOURCE = readFileSync(
  join(SRC, "actions-core.ts"),
  "utf-8",
);
const REGISTER_SOURCE = readFileSync(
  join(SRC, "register.ts"),
  "utf-8",
);

function extractCoreFunctionBody(source: string, fnName: string): string {
  const marker = `async function ${fnName}`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`fn ${fnName} not found`);
  let i = source.indexOf("{", start);
  const bodyStart = i;
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return source.slice(bodyStart + 1, i);
}

describe("nango connection action — extension manage gate", () => {
  it("NANGO_PACKAGE_ID resolves to the nango-connector package id", () => {
    expect(ACTIONS_SOURCE).toContain(`const NANGO_PACKAGE_ID = "@cinatra-ai/nango-connector"`);
  });

  it('the "use server" build site binds the factory to the SDK manage gate', () => {
    expect(ACTIONS_SOURCE).toContain(
      `makeSaveNangoConnectionAction(() =>
  requireExtensionAction(NANGO_PACKAGE_ID, "manage"),
)`,
    );
  });

  it("actions-core saveNangoConnectionAction: the FIRST executable statement is the injected manage gate", () => {
    const body = extractCoreFunctionBody(CORE_SOURCE, "saveNangoConnectionAction");
    expect(firstExecutableStatement(body).startsWith("await requireManage();")).toBe(true);
  });

  it("the serverEntry build site's guard requires manage on the right package and fails closed when absent", () => {
    expect(REGISTER_SOURCE).toContain('await guard.require(PACKAGE_NAME, "manage");');
    expect(REGISTER_SOURCE).toContain('const PACKAGE_NAME = "@cinatra-ai/nango-connector"');
    // Fail-closed branch: a missing host guard service throws BEFORE any body runs.
    expect(REGISTER_SOURCE).toMatch(
      /if \(!guard \|\| typeof guard\.require !== "function"\) \{[\s\S]{0,80}?throw new Error\(/,
    );
  });
});
