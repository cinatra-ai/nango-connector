// Provider names read from the Nango server 0.71.4 image
// sha256:d37c3d60d5114658865ade5e1dc243e0bf994c27e9938935386dc9174d7c43f7.
// Read the list again by hand when the host changes that image.
export const nangoServer = {
  version: "0.71.4",
  providers: [
    "openai", "google-mail", "google-calendar", "google-gemini", "google",
    "apollo", "anthropic", "github", "linkedin", "youtube", "private-api-basic",
    "private-api-bearer", "tailscale", "apify",
  ],
};
