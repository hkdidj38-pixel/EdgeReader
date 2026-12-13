# Target architecture

The Actor runs either a Node HTTP server with REST and MCP, or a bounded static batch that writes to a Dataset. Shared components enforce URL and IP policies, connection pinning, robots, time and size limits, and static document extraction. Server mode uses local SQLite for owner-scoped snapshots and atomic token consumption within one instance. Tokens are invalidated at startup. See `BOUNDARIES.md` for limitations and deployment assumptions.
