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
import { saveNangoSettings } from "./nango";

const nangoConnectorSchema = z.object({
  secretKey: z.string().optional(),
  serverUrl: z.string().optional(),
  redirectTo: z.string().optional(),
});

function parseNangoConnectorForm(formData: FormData) {
  return nangoConnectorSchema.parse({
    secretKey: formData.get("secretKey") ?? undefined,
    serverUrl: formData.get("serverUrl") ?? undefined,
    redirectTo: formData.get("redirectTo") ?? undefined,
  });
}

/** Parse the secret key and server URL from the form and save them. A blank
 * field keeps the stored value. The caller runs the manage guard first. */
export async function saveNangoSettingsFromForm(formData: FormData): Promise<void> {
  const parsed = parseNangoConnectorForm(formData);
  try {
    await saveNangoSettings({
      secretKey: parsed.secretKey?.trim() || undefined,
      serverUrl: parsed.serverUrl?.trim() || undefined,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to save Nango settings.";
    throw new Error(message);
  }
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
