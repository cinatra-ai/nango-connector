// The Nango connection save-action CORE — a factory parameterized by the
// manage-permission guard, shared by the two delivery paths:
//   - `./actions.ts` ("use server") injects the SDK `requireExtensionAction`
//     slot (the host action endpoint path), and
//   - `./register.ts` (serverEntry) injects the host's
//     `@cinatra-ai/host:extension-action-guard` service resolved through
//     `ctx.capabilities` — so the serverEntry import graph carries NO SDK
//     VALUE import (host-peer-value-import ban).
//
// The guard is awaited FIRST (fail-closed: org_owner/org_admin/platform_admin)
// — public signature and behavior identical across both paths.
//
// The parse-and-save step is `saveNangoSettingsFromForm`, shared with the
// `connection-service-setup` provider (./connection-service-setup.ts), whose
// save runs behind the same guard and does not redirect.

import { redirect } from "next/navigation";
import { z } from "zod";
import { nangoSettingsMark, saveNangoSettings } from "./nango";

const nangoConnectorSchema = z.object({
  secretKey: z.string().optional(),
  serverUrl: z.string().optional(),
  redirectTo: z.string().optional(),
});

const ADDRESS_FIELD = "serverUrl:";

/** The name of the address field. It carries the mark of the settings that the form is opened with: the host draws
 * the setup step from the described fields only, so there is no other place for it that is not shown. */
export function addressFieldName(settings: Parameters<typeof nangoSettingsMark>[0]): string {
  return ADDRESS_FIELD + nangoSettingsMark(settings);
}

function parseNangoConnectorForm(formData: FormData) {
  const addressField = [...formData.keys()].find((name) => name.startsWith(ADDRESS_FIELD));
  const parsed = nangoConnectorSchema.parse({
    secretKey: formData.get("secretKey") ?? undefined,
    serverUrl: (addressField && formData.get(addressField)) ?? undefined,
    redirectTo: formData.get("redirectTo") ?? undefined,
  });
  // A form without the mark is not known to be opened with the settings of now.
  return { ...parsed, openedAt: addressField?.slice(ADDRESS_FIELD.length) ?? "" };
}

/** Parse the secret key and server URL from the form and save them. A blank
 * field keeps the stored value. A form that was opened with other settings than
 * those of now changes and sends nothing. The caller runs the manage guard first. */
export async function saveNangoSettingsFromForm(formData: FormData): Promise<void> {
  const parsed = parseNangoConnectorForm(formData);
  // A refusal goes on as it is: the host reads the reason from its `code`.
  await saveNangoSettings(
    {
      secretKey: parsed.secretKey?.trim() || undefined,
      serverUrl: parsed.serverUrl?.trim() || undefined,
    },
    parsed.openedAt,
  );
}

export function makeSaveNangoConnectionAction(
  requireManage: () => Promise<void>,
): (formData: FormData) => Promise<void> {
  return async function saveNangoConnectionAction(formData: FormData) {
    await requireManage();
    const parsed = parseNangoConnectorForm(formData);
    const redirectTo = parsed.redirectTo?.trim() || "/configuration/environment?tab=connections";
    await saveNangoSettingsFromForm(formData);
    redirect(redirectTo);
  };
}
