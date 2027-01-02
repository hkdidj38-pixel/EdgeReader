# EdgeReader engineering knowledge

This directory records what was measured, proposed, and not yet verified. It is not a claim about a deployed service.

- [Current status and review gates](STATUS.md)
- [ADR 001: one repository, static-first](architecture-decisions/001-static-first.md)
- [Verified baseline and experimental evidence](EVIDENCE.md)
- [Browser benchmark results and method](benchmarks/2026-12-10.md)
- [Hosted-container isolation: memory measurement and recommendation](HOSTED-CONTAINER-MEMORY.md)
- [Public security and release boundaries](security/BOUNDARIES.md)

Use **verified** for a pinned source or command with actual evidence, **experimental** for an isolated harness and **proposed** for work not in product source. Add new evidence to the closest record instead of opening duplicate notes. Keep fixture code out of runtime entry points and ordinary CI discovery. Never publish credentials, customer data, or exploitation instructions.
