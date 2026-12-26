"use client";

import NangoFrontend from "@nangohq/frontend";

export type ConnectWindowInput = {
  settings?: Readonly<Record<string, string | undefined>>;
  onConnected(connection: { providerConfigKey: string; connectionId: string }): void | Promise<void>;
  onError(message: string | undefined): void;
  onClosed(): void;
};

export type ConnectWindow = {
  setSessionToken(token: string): void;
  close(): void;
};

export function openConnectWindow(input: ConnectWindowInput): ConnectWindow {
  const { baseURL, apiURL } = input.settings ?? {};
  const connectWindow = new NangoFrontend().openConnectUI({
    ...(typeof baseURL === "string" && baseURL.length > 0 && { baseURL }),
    ...(typeof apiURL === "string" && apiURL.length > 0 && { apiURL }),
    onEvent(event) {
      switch (event.type) {
        case "connect": {
          const { providerConfigKey, connectionId } = event.payload;
          return input.onConnected({ providerConfigKey, connectionId });
        }
        case "error":
          return input.onError(event.payload.errorMessage);
        case "close":
          return input.onClosed();
      }
    },
  });

  return {
    setSessionToken(token) {
      connectWindow.setSessionToken(token);
    },
    close() {
      connectWindow.close();
    },
  };
}
