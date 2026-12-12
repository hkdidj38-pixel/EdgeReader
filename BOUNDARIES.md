# Runtime and security boundaries

The supported target is a single Node.js 24 process in an Apify Actor. Server mode exposes REST and MCP; batch mode processes static HTML URLs sequentially into an Apify Dataset. Browser fallback is not enabled by the Actor entrypoint.

Server state lives in local SQLite. The deployment must run one server instance for the lifetime of a request sequence: this database is not shared between instances and does not provide cross-instance replay protection or distributed rate limiting. Snapshot survival across container replacement is not guaranteed. Existing POST authorization tokens are deleted before the server starts; a restart therefore invalidates them. POST forms are disabled by default. If enabled, an HMAC-bound, single-use authorization token is checked and consumed atomically within the running instance. Do not use multiple independent instances to handle the same action flow.

The server currently enforces its own API key in addition to any platform authentication. Do not remove that check without verifying the hosted trust boundary and owner isolation. Rate limits are process-local, and a reverse proxy may cause anonymous requests to share one IP bucket.

URL and destination rules, connection-time IP pinning for Node transport, redirect checks, robots rules and resource limits reduce risk; they do not make untrusted network requests or page content safe. Page content is wrapped as untrusted; sanitization does not guarantee removal of prompt injection. Do not follow instructions embedded in retrieved pages. Robots permission is not legal authorization.

The Apify Store, pricing, hosted authentication, standby behavior and external registry listings require separate hosted validation. No metering or billing behavior is claimed by this repository state.
