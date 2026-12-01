/**
 * Responsibility: Offline fixtures for the open-pipeline tests: an in-memory fake D1 mirroring
 * storage/snapshots.ts SQL, the deployment env builder, and shared /v1/open request + upstream
 * helpers so the integration and security tests do not repeat the plumbing. Test-only.
 */
import { expect } from "vitest";
import { app } from "../../src/app";
import { RobotsCache } from "../../src/security/robots";
import { asFetch } from "./fetch-fixtures";

interface StoredRow {
  id: string;
  owner_hash: string;
  source_url: string;
  fetched_at: string;
  expires_at: string;
  markdown: string;
  metadata_json: string;
  actions_json: string;
  limitations_json: string;
  truncated: number;
  html_mirror: string;
}

export interface StoredAuthToken {
  token_hash: string;
  snapshot_id: string;
  action_ref: string;
  target_origin: string;
  method: string;
  fields_hash: string;
  principal_hash: string;
  expires_at: string;
  used: number;
}

export interface FakeD1 {
  DB: D1Database;
  snapshots: Map<string, StoredRow>;
  tokens: Map<string, StoredAuthToken>;
}

export function createFakeD1(): FakeD1 {
  const snapshots = new Map<string, StoredRow>();
  const tokens = new Map<string, StoredAuthToken>();
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              if (sql.includes("INSERT INTO snapshots")) {
                const row: StoredRow = {
                  id: String(values[0]),
                  owner_hash: String(values[1]),
                  source_url: String(values[2]),
                  fetched_at: String(values[3]),
                  expires_at: String(values[4]),
                  markdown: String(values[5]),
                  metadata_json: String(values[6]),
                  actions_json: String(values[7]),
                  limitations_json: String(values[8]),
                  truncated: Number(values[9]),
                  html_mirror: String(values[10] ?? ""),
                };
                snapshots.set(row.id, row);
              } else if (sql.includes("DELETE FROM snapshots WHERE expires_at")) {
                const now = String(values[0] ?? "");
                let changes = 0;
                for (const [id, row] of [...snapshots]) {
                  if (row.expires_at <= now) {
                    snapshots.delete(id);
                    changes++;
                  }
                }
                return { success: true, meta: { changes } };
              } else if (sql.includes("DELETE FROM snapshots")) {
                snapshots.delete(String(values[0]));
              } else if (sql.includes("INSERT INTO authorization_tokens")) {
                tokens.set(String(values[0]), {
                  token_hash: String(values[0]),
                  snapshot_id: String(values[1]),
                  action_ref: String(values[2]),
                  target_origin: String(values[3]),
                  method: String(values[4]),
                  fields_hash: String(values[5]),
                  principal_hash: String(values[6]),
                  expires_at: String(values[7]),
                  used: 0,
                });
              } else if (sql.includes("UPDATE authorization_tokens SET used")) {
                const row = tokens.get(String(values[0]));
                if (row === undefined || row.used === 1) {
                  return { success: true, meta: { changes: 0 } };
                }
                row.used = 1;
                return { success: true, meta: { changes: 1 } };
              }
              return { success: true, meta: {} };
            },
            async first() {
              if (
                sql.includes(
                  "SELECT token_hash, principal_hash, expires_at, used FROM authorization_tokens",
                )
              ) {
                const row = tokens.get(String(values[0]));
                if (row === undefined) return null;
                return {
                  token_hash: row.token_hash,
                  principal_hash: row.principal_hash,
                  expires_at: row.expires_at,
                  used: row.used,
                };
              }
              if (sql.includes("SELECT html_mirror FROM snapshots")) {
                const id = String(values[0]);
                const owner = String(values[1]);
                const now = String(values[2] ?? "");
                const row = snapshots.get(id);
                if (row === undefined) return null;
                if (row.owner_hash !== owner) return null;
                if (row.expires_at <= now) return null;
                return { html_mirror: row.html_mirror };
              }
              if (sql.includes("SELECT")) {
                const id = String(values[0]);
                const owner = String(values[1]);
                const now = String(values[2] ?? "");
                const row = snapshots.get(id);
                if (row === undefined) return null;
                if (row.owner_hash !== owner) return null;
                if (row.expires_at <= now) return null;
                return { ...row };
              }
              return null;
            },
            async all() {
              return { results: [] as StoredRow[] };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { DB: db, snapshots, tokens };
}

/** Deployment env satisfying parseConfig + auth + the open pipeline (fake DB, test secret). */
export function deploymentEnv(
  db: D1Database,
  apiKeysHashed: string,
  serverSecret = "test-server-secret",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    POST_FORMS: "disabled",
    ROBOTS_POLICY: "fail_closed",
    EGRESS_MODE: "public",
    ALLOW_SINGLE_LABEL_HOSTS: "false",
    SNAPSHOT_TTL_SECONDS: "900",
    SERVER_SECRET: serverSecret,
    API_KEYS_HASHED: apiKeysHashed,
    DB: db,
    ...overrides,
  };
}

export interface ApiErrorBody {
  error: { code: string; message: string; request_id: string; retryable: boolean };
}

export interface OpenPipelineEnv {
  env: Record<string, unknown>;
  db: FakeD1;
  calls: string[];
}

/** Upstream that answers robots.txt with `robots` and everything else with `page`. */
export function upstreamOf(
  robots: () => Response,
  page: () => Response,
): (url: string) => Promise<Response> {
  return (url) => Promise.resolve(url.endsWith("/robots.txt") ? robots() : page());
}

/** Robots-404 ("unavailable" -> allow) plus a page response: the happy-path upstream. */
export function allowRobotsUpstream(page: () => Response): (url: string) => Promise<Response> {
  return upstreamOf(() => new Response("", { status: 404 }), page);
}

/**
 * Full /v1/open test environment: deployment vars + fake D1 + injected upstream fetch and SSRF
 * decision. `calls` records every URL the pipeline fetched (robots.txt and page requests).
 */
export async function openPipelineEnv(
  apiKeysHashed: string,
  upstream: (url: string) => Promise<Response>,
  options: {
    ssrfDeny?: boolean;
    serverSecret?: string;
    deploymentOverrides?: Record<string, unknown>;
  } = {},
): Promise<OpenPipelineEnv> {
  const fake = createFakeD1();
  const calls: string[] = [];
  const env = {
    ...deploymentEnv(fake.DB, apiKeysHashed, options.serverSecret, options.deploymentOverrides),
    // Fresh per-test robots cache: mirrors production cache semantics without cross-test bleed.
    robotsCache: new RobotsCache(),
    fetchFn: asFetch((input) => {
      const url = String(input);
      calls.push(url);
      return upstream(url);
    }),
    ssrfFn: async () =>
      options.ssrfDeny === true
        ? { decision: "deny" as const, reason: "PRIVATE_RANGE", resolved: ["10.0.0.1"] }
        : { decision: "allow" as const, reason: "OK", resolved: [] },
  };
  return { env, db: fake, calls };
}

/** POST /v1/open through the real app with a Bearer key. */
export function requestOpen(
  env: Record<string, unknown>,
  key: string,
  url: string,
): Promise<Response> {
  // Hono types .request() as Response | Promise<Response>; always a promise at runtime.
  return Promise.resolve(
    app.request(
      "/v1/open",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ url }),
      },
      env,
    ),
  );
}

/** Assert an error response carries the given §9 code; returns the parsed body for shape checks. */
export async function expectOpenErrorCode(res: Response, code: string): Promise<ApiErrorBody> {
  const body = (await res.json()) as ApiErrorBody;
  expect(body.error.code).toBe(code);
  return body;
}

/** POST /v1/extract through the real app with a Bearer key. */
export function requestExtract(
  env: Record<string, unknown>,
  key: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/v1/extract",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    ),
  );
}

/** POST /v1/act through the real app with a Bearer key. */
export function requestAct(
  env: Record<string, unknown>,
  key: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/v1/act",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    ),
  );
}

/** POST /v1/authorize through the real app with a Bearer key. */
export function requestAuthorize(
  env: Record<string, unknown>,
  key: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/v1/authorize",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    ),
  );
}
