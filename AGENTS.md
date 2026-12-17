# Agent guidance

Read [AGENT.md](AGENT.md) for historical design context. Do not edit that file.
Use the current [boundaries](BOUNDARIES.md), [security policy](SECURITY.md),
and active OpenSpec change for current behavior when historical guidance differs.

Keep Node.js 24 as the canonical runtime. Keep the static image as the default.
Use the existing `hybrid-runtime-completion` change for hybrid work.

Run the root lint, typecheck, build, tests, security tests and the Apify tests.
Run the locked Rust tests and container checks when the environment permits.
Record skipped checks and their reasons.

Do not merge, deploy, publish, enable unrestricted browser execution, or
change hosted resources without owner authorization. Preserve historical
engineering evidence and keep secrets out of source, logs and reports.
