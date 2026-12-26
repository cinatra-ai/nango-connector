export * from "./nango";
export * from "./nango-connectors";
// Surface the relocated `requireExtensionAction`-gated connection action on the
// package's public index so the host's already-baselined `@/lib/nango` (`export *`)
// shim re-exports it WITHOUT core(src/) ever naming this extension directly
// (IoC doctrine: combine host->connector through the single index entry).
export { saveNangoConnectionAction } from "./actions";
export * from "./nango-connect-ui";
export * from "./nango-operations-card";
export * from "./route-handlers";
export * from "./first-party-mcp";
