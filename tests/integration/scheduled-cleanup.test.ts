/**
 * Responsibility: EDR-007 integration regression — the cron trigger in wrangler.toml
 * is wired to the existing scheduled handler, and running it deletes expired snapshot
 * rows while leaving live ones. Offline; D1 is the real local binding.
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import m1 from "../../migrations/0001_initial.sql?raw";
import m2 from "../../migrations/0002_authorization_tokens.sql?raw";
import m3 from "../../migrations/0003_snapshot_content_html.sql?raw";
import type { Env } from "../../src/config";
import worker from "../../src/index";
import wranglerToml from "../../wrangler.toml?raw";

const DB = (env as unknown as { DB: D1Database }).DB;

function splitSql(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isoOffset(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

async function insertSnapshot(id: string, expiresAt: string): Promise<void> {
  await DB.prepare(
    `INSERT INTO snapshots
      (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      `owner-${id}`,
      "https://93.184.216.34/page",
      isoOffset(-600),
      expiresAt,
      "# kept",
      "{}",
      "[]",
      "[]",
      0,
      "",
    )
    .run();
}

async function rowExists(id: string): Promise<boolean> {
  const row = await DB.prepare("SELECT id FROM snapshots WHERE id=?").bind(id).first();
  return row !== null;
}

async function runScheduledCron(): Promise<void> {
  const controller = {
    scheduledTime: Date.now(),
    cron: "0 * * * *",
    noRetry: () => {},
  } as unknown as ScheduledController;
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  await worker.scheduled(controller, env as unknown as Env, ctx);
}

beforeAll(async () => {
  await applyD1Migrations(DB, [
    { name: "0001_initial", queries: splitSql(m1) },
    { name: "0002_authorization_tokens", queries: splitSql(m2) },
    { name: "0003_snapshot_content_html", queries: splitSql(m3) },
  ]);
});

describe("EDR-007: D1 cleanup cron", () => {
  it("wrangler.toml declares the cron trigger wired to the scheduled handler", () => {
    expect(wranglerToml).toContain("[triggers]");
    expect(wranglerToml).toContain('crons = ["0 * * * *"]');
  });

  it("scheduled() deletes expired snapshots and leaves live ones", async () => {
    await insertSnapshot("snap-expired", isoOffset(-60));
    await insertSnapshot("snap-live", isoOffset(1800));
    expect(await rowExists("snap-expired")).toBe(true);
    expect(await rowExists("snap-live")).toBe(true);

    await runScheduledCron();

    expect(await rowExists("snap-expired")).toBe(false);
    expect(await rowExists("snap-live")).toBe(true);
  });
});
