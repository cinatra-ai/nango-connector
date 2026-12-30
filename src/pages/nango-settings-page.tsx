import { saveNangoConnectionAction } from "../actions";
import { getNangoSettings, getNangoSettingsEnvManaged, isIntegrationList, isUsableServerUrl } from "../nango";
import { isNangoDevelopmentRuntime } from "../runtime-store";
import { Alert, AlertDescription, AlertTitle } from "@cinatra-ai/design-primitives";
import { Button } from "@cinatra-ai/design-primitives";
import { Card, CardContent } from "@cinatra-ai/design-primitives";
import { LinkIcon } from "lucide-react";
import { Input } from "@cinatra-ai/design-primitives";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@cinatra-ai/design-primitives";
import { Field, FieldDescription, FieldLabel } from "@cinatra-ai/design-primitives";
import { Label } from "@cinatra-ai/design-primitives";
import { Link } from "../ui/link";

type SettingsNangoPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
  redirectTo?: string;
};

function pickSearchParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function normalizeDashboardUrl(value?: string) {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return new URL(trimmed).toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function getDefaultServerUrl(settingsServerUrl?: string) {
  // `settingsServerUrl` already reflects the operator's `NANGO_SERVER_URL`
  // override when set: `getNangoSettings()` resolves it HOST-SIDE from this
  // package's manifest `cinatra.envOverrides` (env-first-else-DB), so the page
  // no longer reads `process.env.NANGO_SERVER_URL` directly (cinatra-ai/cinatra#982).
  if (settingsServerUrl?.trim()) {
    return settingsServerUrl;
  }
  // Dev-vs-prod default comes from the host runtime port (ctx.runtime.mode),
  // captured at activation — never `process.env.CINATRA_RUNTIME_MODE` / `NODE_ENV`.
  if (isNangoDevelopmentRuntime()) {
    return "http://localhost:3003";
  }
  return "";
}

async function checkNangoConnection({
  secretKey,
  serverUrl,
}: {
  secretKey?: string;
  serverUrl: string;
}): Promise<{ status: "connected" | "not_connected" | "error"; label: string; detail: string }> {
  if (!secretKey?.trim()) {
    return {
      status: "not_connected",
      label: "Not configured",
      detail: "Add a secret key to enable API and OAuth connections.",
    };
  }

  const baseUrl = serverUrl.trim() || "https://api.nango.dev";
  try {
    if (!isUsableServerUrl(baseUrl)) throw new Error("not a usable address");
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/integrations`, {
      headers: { Authorization: `Bearer ${secretKey.trim()}` },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });

    if (response.ok) {
      const answer = (await response.json()) as { data?: unknown } | null;
      if (!isIntegrationList(answer?.data)) throw new Error("not the connection service");
      return {
        status: "connected",
        label: "Connected",
        detail: "Secret key accepted by the connection service.",
      };
    }

    return {
      status: "error",
      label: "Check failed",
      detail: `Connection service responded with HTTP ${response.status}.`,
    };
  } catch {
    // Also an answer of another server. The error's own text can repeat the key.
    return {
      status: "error",
      label: "Check failed",
      detail: "Unable to reach the connection service.",
    };
  }
}

export async function NangoSettingsSection({ searchParams, redirectTo = "/configuration/environment?tab=connections" }: SettingsNangoPageProps) {
  const resolvedSearchParams: Record<string, string | string[] | undefined> =
    await (searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>));
  const settings = getNangoSettings();
  // Which fields are supplied by an operator env override (host-resolved from
  // the manifest, cinatra-ai/cinatra#982) — used to blank the write-only field
  // and skip `required`, replacing the former `process.env.NANGO_*` checks.
  const envManaged = getNangoSettingsEnvManaged();
  const dashboardUrl = normalizeDashboardUrl(settings.serverUrl);
  const errorMessage = pickSearchParam(resolvedSearchParams.error);
  const saved = pickSearchParam(resolvedSearchParams.saved) === "1";
  // One that could not be read now is not taken for a missing one.
  const hasKey = envManaged.secretKey || Boolean(settings.secretKey?.trim()) || settings.unread === true;
  // The page checks the key at the address where it is used now, and shows that address unless the environment sets it.
  // Only without a key it proposes one. An address that could not be read is neither asked nor replaced.
  const serverUrlDefault = hasKey ? (settings.serverUrl ?? "") : getDefaultServerUrl(settings.serverUrl);
  const status = settings.unread
    ? { status: "error" as const, label: "Check failed", detail: "The saved settings could not be read. Load the page again." }
    : await checkNangoConnection({
        secretKey: settings.secretKey,
        serverUrl: serverUrlDefault,
      });

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <Alert
        variant={status.status === "connected" ? "success" : status.status === "error" ? "destructive" : "default"}
        className="rounded-panel"
      >
        <AlertTitle>{status.label}</AlertTitle>
        <AlertDescription>{status.detail}</AlertDescription>
      </Alert>

      {errorMessage ? (
        <div className="rounded-control border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">{errorMessage}</div>
      ) : null}

      {saved ? (
        <div className="rounded-control border border-success/30 bg-success/10 px-4 py-3 text-sm text-success">
          Nango administration were saved.
        </div>
      ) : null}

      <Card>
        <CardContent className="p-6">
          <form action={saveNangoConnectionAction} className="grid gap-4">
            <Input type="hidden" name="redirectTo" value={redirectTo} />
            <p className="text-sm leading-6 text-muted-foreground">
              Configure the shared connection service Cinatra uses to store and reuse external API credentials and OAuth
              connections.
            </p>
            <Label className="grid gap-2">
              Secret key
              <Input
                name="secretKey"
                type="password"
                required={!hasKey}
              />
              {hasKey ? (
                <span className="text-xs font-normal text-muted-foreground">Leave blank to keep the current saved key.</span>
              ) : null}
            </Label>
            <Field>
              <FieldLabel>Server URL</FieldLabel>
              <InputGroup>
                <InputGroupAddon>
                  <LinkIcon aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  name="serverUrl"
                  type="url"
                  defaultValue={envManaged.serverUrl ? "" : serverUrlDefault}
                  placeholder="http://localhost:3003"
                />
              </InputGroup>
              <FieldDescription>
                {envManaged.serverUrl
                  ? "Set by this instance's environment. Leave blank to keep it."
                  : settings.serverUrl?.trim() || settings.unread
                    ? "Leave blank to keep the saved address. For the hosted service enter https://api.nango.dev."
                    : "Leave blank to use the default hosted service. For a local Nango enter its address."}
              </FieldDescription>
            </Field>
            <div className="flex flex-wrap gap-3">
              {dashboardUrl ? (
                <Button asChild variant="outline">
                  <Link href={dashboardUrl} target="_blank" rel="noreferrer">Open dashboard</Link>
                </Button>
              ) : null}
              <Button type="submit">Save credentials</Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

export async function NangoSettingsPage({ searchParams }: SettingsNangoPageProps) {
  return (
    <main className="min-h-screen px-5 py-8 sm:px-8 lg:px-6 lg:py-6">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <NangoSettingsSection searchParams={searchParams} redirectTo="/configuration/environment?tab=connections" />
      </div>
    </main>
  );
}
