import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openConnectWindow, type ConnectWindowInput } from "../connect-window";

type Options = {
  baseURL?: string;
  apiURL?: string;
  onEvent(event: { type: string; payload?: Record<string, string> }): unknown;
};

const { recordOptions, fakeWindow } = vi.hoisted(() => ({
  recordOptions: vi.fn<(options: Options) => void>(),
  fakeWindow: { setSessionToken: vi.fn(), close: vi.fn(), extra: true },
}));

vi.mock("@nangohq/frontend", () => ({
  default: class {
    openConnectUI(options: Options) {
      recordOptions(options);
      return fakeWindow;
    }
  },
}));

function open(settings?: ConnectWindowInput["settings"]) {
  const pending = Promise.resolve();
  const onConnected = vi.fn(() => pending);
  const onError = vi.fn();
  const onClosed = vi.fn();
  const handle = openConnectWindow({ settings, onConnected, onError, onClosed });
  const [options] = recordOptions.mock.calls[0];
  return { handle, options, pending, onConnected, onError, onClosed };
}

describe("openConnectWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseURL = "https://connect.example";
  const apiURL = "https://api.example";

  it.each([
    [undefined, {}],
    [{ baseURL: "", apiURL: "" }, {}],
    [{ baseURL }, { baseURL }],
    [{ baseURL: "", apiURL }, { apiURL }],
    [{ baseURL, apiURL }, { baseURL, apiURL }],
  ])("passes only non-empty addresses from %j", (settings, expected) => {
    expect(open(settings).options).toStrictEqual({ ...expected, onEvent: expect.any(Function) });
  });

  it("reports only the connection ids and returns the callback promise", () => {
    const { options, pending, onConnected, onError, onClosed } = open();
    const ids = { providerConfigKey: "mail.example", connectionId: "account.example" };
    const result = options.onEvent({ type: "connect", payload: { ...ids, extra: "ignored" } });
    expect(result).toBe(pending);
    expect(onConnected.mock.calls).toStrictEqual([[ids]]);
    expect(onError).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("reports only the error message", () => {
    const { options, onConnected, onError, onClosed } = open();
    options.onEvent({ type: "error", payload: { errorType: "expired", errorMessage: "Session expired" } });
    expect(onError.mock.calls).toStrictEqual([["Session expired"]]);
    expect(onConnected).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("reports closure without arguments", () => {
    const { options, onConnected, onError, onClosed } = open();
    options.onEvent({ type: "close" });
    expect(onClosed.mock.calls).toStrictEqual([[]]);
    expect(onConnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("ignores ready", () => {
    const { options, onConnected, onError, onClosed } = open();
    options.onEvent({ type: "ready" });
    expect(onConnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("exposes only the two window controls and forwards their arguments", () => {
    const { handle } = open();
    expect(handle).not.toBe(fakeWindow);
    expect(Object.keys(handle).sort()).toEqual(["close", "setSessionToken"]);
    handle.setSessionToken("session.example");
    handle.close();
    expect(fakeWindow.setSessionToken.mock.calls).toStrictEqual([["session.example"]]);
    expect(fakeWindow.close.mock.calls).toStrictEqual([[]]);
  });

  it("has a dedicated package export", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(manifest.exports["./connect-window"]).toBe("./src/connect-window.ts");
  });
});
