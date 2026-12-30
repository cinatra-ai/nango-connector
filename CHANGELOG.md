# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- Fixed: a new secret key or server URL is saved only after the connection service accepted it. Before, a refused key replaced the working one without a word. A save is refused when the settings were changed meanwhile.
- Changed: the settings form does not carry the saved key, and a new server URL is saved only with its key. An empty key field keeps the saved key.
- Fixed: the connect dialog saves an already saved connection again only for its owner, as for a reconnect.
- Fixed: a late dialog or webhook save no longer restores a disconnected connection or overwrites a newer one.
- Added: `./connect-window` exports `openConnectWindow` to open the connect window and report connections, errors and closure.
- Removed: the package index no longer re-exports `NangoUserConnectButton`, `NangoUserConnectCard` or `NangoManagedApiCard` from `@cinatra-ai/sdk-ui/nango`.
- Changed: `cinatra/logo.svg` is now the official Nango logo.
- Fixed: saving a connection replaces only the earlier connection of the same person, or, for an installation-wide connection, the earlier installation-wide one. Before, a second person's connection dropped the first person's (cinatra#7095).
- Changed: `getPrimarySavedNangoConnection` and `getPrimarySavedNangoConnections` without a scope return the installation-wide connection and never a person's own. GitHub keeps its one connection, which these reads return as before.

## 0.1.7
- Nango configuration now flows from the host: the secret key, server URL, and connect URL are declared as manifest environment-overrides and are no longer read from the process environment directly; the host applies manifest-sourced override precedence on the connector-config capability.
- Settings-page server-URL and runtime-mode reads come from the connector runtime context.
- Requires Cinatra 0.1.7. Note: this version is inert in the base Cinatra 0.1.7 install — the app's required-extension lock at release time still pins 0.1.6; the environment-override behavior activates once the host's post-release lock bump pins this version.

## 0.1.6
- Final connection access-scoping declaration: access is fixed to admin-only (cinatra#954).
- Declared the extension-dependency closure (`cinatra.consumes`) for closure-gate enrollment and added the connector display-name metadata.
- Release workflow pinned to the gated reusable extension-release flow (release-approval wall). No change to connector behavior.

## 0.1.5
- Declared the connector's supported Cinatra SDK ABI range in the manifest so the in-instance compatibility badge reads Compatible on a current host.
- Removed stale internal tracker references from workflow comments. No change to connector behavior.
