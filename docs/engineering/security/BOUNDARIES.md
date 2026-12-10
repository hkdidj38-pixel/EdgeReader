# Public security and release boundaries

See [SECURITY.md](../../../SECURITY.md) for the existing reporting policy and documented Worker limits. This record is defensive and intentionally does not add exploit examples, sensitive traces, or reproduction steps.

- Keep current Workers/D1 compatibility. Public Internet features require an independently verified policy at connection time, not just application checks. Per-destination robots policy, request bounds, protocol restrictions and route parity are separate defensive review gates.
- Security denials are terminal for the request: no browser escalation, no success row, and no successful-read charge.
- Rendering produces untrusted data. Live DOM was exported in owned fixtures, including some metadata and original script tags. The current library probe enforces an output cap only after allocating the string. A bounded serializer and independent process-level time/memory limits are still required before production integration.
- [Apify actor isolation](https://docs.apify.com/security/architecture) and optional [proxy routing](https://docs.apify.com/proxy) do not by themselves establish the browser's all-request connection policy. Keep fallback disabled; do not present a local sandbox as provider proof.
- Keep the proposed Actor static-only and unmetered. A private hosted validation, credentials, production migrations, pricing, and publication all require separate scope and approval.
