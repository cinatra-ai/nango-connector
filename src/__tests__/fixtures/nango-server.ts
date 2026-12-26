// Provider names used by this connector, checked against the pinned image's catalog.
// Recheck the catalog when core changes the image digest.
export const nangoServer = {
  version: "0.71.4",
  digest: "sha256:d37c3d60d5114658865ade5e1dc243e0bf994c27e9938935386dc9174d7c43f7",
  providers: [
    "openai", "google-mail", "google-calendar", "google-gemini", "google",
    "apollo", "anthropic", "github", "linkedin", "youtube", "private-api-basic",
    "private-api-bearer", "tailscale", "apify",
  ],
};
