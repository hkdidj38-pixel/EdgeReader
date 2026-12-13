/** Node test harness using an isolated, in-memory SQLite snapshot store. */
import { SqliteSnapshotStore } from "../../apify/src/sqlite-store";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";

export const env: Env = {
  STORE: SqliteSnapshotStore.open(":memory:"),
  API_KEYS_HASHED: "4c806362b613f7496abf284146efd31da90e4b16169fe001841ca17290f427c4",
  SERVER_SECRET: "test-server-secret",
  POST_FORMS: "disabled",
  ROBOTS_POLICY: "fail_closed",
  EGRESS_MODE: "public",
  ALLOW_SINGLE_LABEL_HOSTS: "false",
  SNAPSHOT_TTL_SECONDS: "900",
};

export const SELF = {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    return Promise.resolve(
      createApp(env).fetch(new Request(input, { ...init, duplex: "half" } as RequestInit)),
    );
  },
};
