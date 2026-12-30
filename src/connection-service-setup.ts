// The `connection-service-setup` capability provider (SDK ABI 2.13.0,
// cinatra-ai/cinatra#5329 S2): this connector describes the setup step of
// the connection service and saves its form, so the host draws the step from
// these fields instead of naming the vendor itself.
//
// The texts are the ones the host's setup secrets page shows today. `value`
// is never set for the secret field: a saved key is never sent back, and a
// blank save keeps it. `save` runs behind the same manage guard as the
// connector's save action and does not redirect; the host decides where the
// step goes next.
//
// HOST-PEER HYGIENE: this module is part of the serverEntry graph, so the SDK
// import is TYPE-ONLY and the guard arrives injected.

import type { ConnectionServiceSetupProvider } from "@cinatra-ai/sdk-extensions";
import { addressFieldName, saveNangoSettingsFromForm } from "./actions-core";
import { nangoStatusOf } from "./connection-service";
import { getNangoSettings, getNangoSettingsEnvManaged } from "./nango";

type ConnectionServiceSetup = Awaited<ReturnType<ConnectionServiceSetupProvider["describe"]>>;
type ConnectionServiceSetupField = ConnectionServiceSetup["fields"][number];

export const CONNECTION_SERVICE_SETUP_DESCRIPTION =
  "Cinatra hands its secrets to Nango, which stores and manages external API credentials " +
  "and OAuth connections. Point this instance at the Nango it should use.";

const SECRET_KEY_HELP_SAVED = "Leave blank to keep the current saved key.";
const SECRET_KEY_HELP_NEW =
  "From your Nango dashboard: Environment Settings → Secret Key. Running the bundled local " +
  "Nango? Read its seeded key with docker compose exec -T nango-db psql -U nango -d nango -tAc " +
  "\"SELECT secret_key FROM _nango_environments WHERE name='dev' LIMIT 1;\". A made-up value " +
  "is not accepted — the local server still checks the API key.";
const SERVER_URL_HELP_ENV_MANAGED =
  "Set by this instance's environment (NANGO_SERVER_URL) — leave blank to keep it. " +
  "That value decides which Nango is used, hosted or your own.";
const SERVER_URL_HELP_DEFAULT =
  "Leave blank to use the default hosted service. Set this only if you run your own Nango instance.";

const SERVER_URL_HELP_SAVED =
  "Leave blank to keep the saved address. For the hosted service enter https://api.nango.dev.";

export function makeConnectionServiceSetupProvider(
  requireManage: () => Promise<void>,
): ConnectionServiceSetupProvider {
  return {
    async describe() {
      const settings = getNangoSettings();
      const connected = nangoStatusOf(settings).status === "connected";
      const envManaged = getNangoSettingsEnvManaged();
      // A key is already on file (env override or a previous save), so the
      // field is a rotate-or-keep, not a first-time entry. One that could not be
      // read now is not taken for a missing one.
      const hasSavedSecretKey = envManaged.secretKey || Boolean(settings.secretKey?.trim()) || settings.unread === true;

      const secretKey: ConnectionServiceSetupField = {
        name: "secretKey",
        label: "Secret key",
        kind: "secret",
        required: !hasSavedSecretKey,
        help: hasSavedSecretKey ? SECRET_KEY_HELP_SAVED : SECRET_KEY_HELP_NEW,
      };
      const serverUrl: ConnectionServiceSetupField = {
        name: addressFieldName(settings),
        label: "Server URL",
        kind: "url",
        required: false,
        placeholder: "https://api.nango.dev",
        help: envManaged.serverUrl
          ? SERVER_URL_HELP_ENV_MANAGED
          : settings.serverUrl?.trim() || settings.unread ? SERVER_URL_HELP_SAVED : SERVER_URL_HELP_DEFAULT,
      };
      // An env-managed server URL wins host-side, so the field stays blank.
      const storedServerUrl = envManaged.serverUrl ? "" : (settings.serverUrl ?? "");
      if (storedServerUrl) serverUrl.value = storedServerUrl;

      return {
        connected,
        description: CONNECTION_SERVICE_SETUP_DESCRIPTION,
        fields: [secretKey, serverUrl],
      };
    },
    async save(formData: FormData) {
      await requireManage();
      await saveNangoSettingsFromForm(formData);
    },
  };
}
