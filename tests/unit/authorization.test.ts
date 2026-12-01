/**
 * Unit tests for security/authorization.ts (AGENT.md §8.5): mint/consume round-trip, atomic
 * single-use consumption (replay denial), binding mismatches (snapshot/action/origin/fields/
 * principal), expiry, malformed tokens, and hash-only storage. Offline (fake D1).
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import {
  canonicalFieldsHash,
  consumeAuthorizationToken,
  mintAuthorizationToken,
} from "../../src/security/authorization";
import { createFakeD1 } from "../helpers/snapshot-fixtures";

const SECRET = "unit-test-secret";
const PRINCIPAL = "principal-hash";

async function mintAndConsumeSetup() {
  const fake = createFakeD1();
  const minted = await mintAuthorizationToken({
    serverSecret: SECRET,
    snapshotId: "snap-1",
    actionRef: "act_1",
    targetOrigin: "https://example.com",
    fields: { title: "t", body: "b" },
    principalHash: PRINCIPAL,
    db: fake.DB,
    now: 1_700_000_000_000,
  });
  return { fake, minted };
}

const BASE_CONSUME = {
  serverSecret: SECRET,
  token: "",
  snapshotId: "snap-1",
  actionRef: "act_1",
  targetOrigin: "https://example.com",
  fields: { title: "t", body: "b" },
  principalHash: PRINCIPAL,
};

describe("authorization tokens", () => {
  it("mint stores only the SHA-256 hash and returns the raw token once", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    expect(minted.token).not.toContain("+");
    expect(minted.token).not.toContain("/");
    const tokenHash = await sha256Hex(minted.token);
    const row = fake.tokens.get(tokenHash);
    expect(row).toBeDefined();
    expect(row?.used).toBe(0);
    expect(row?.principal_hash).toBe(PRINCIPAL);
    expect(row?.fields_hash).toBe(await canonicalFieldsHash({ title: "t", body: "b" }));
    // Raw token is never stored.
    expect(row?.token_hash).not.toBe(minted.token);
  });

  it("canonicalFieldsHash is order-independent and value-sensitive", async () => {
    const a = await canonicalFieldsHash({ title: "t", body: "b" });
    const b = await canonicalFieldsHash({ body: "b", title: "t" });
    const c = await canonicalFieldsHash({ title: "t", body: "b", extra: "x" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("valid token consumes atomically (ok) and a second consume fails (replay)", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    const first = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      now: 1_700_000_010_000,
    });
    expect("ok" in first).toBe(true);
    const replay = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      now: 1_700_000_011_000,
    });
    expect("error" in replay).toBe(true);
    if (!("error" in replay)) return;
    expect(replay.error.code).toBe("AUTHORIZATION_INVALID");
  });

  it("wrong field values -> AUTHORIZATION_INVALID (binding mismatch)", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    const result = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      fields: { title: "changed", body: "b" },
    });
    expect("error" in result).toBe(true);
  });

  it("wrong principal -> AUTHORIZATION_INVALID", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    const result = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      principalHash: "someone-else",
    });
    expect("error" in result).toBe(true);
  });

  it("expired token -> AUTHORIZATION_INVALID before any DB access", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    const result = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      now: 1_700_000_000_000 + 6 * 60 * 1000, // 6 minutes later (> 5-minute TTL)
    });
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error.code).toBe("AUTHORIZATION_INVALID");
  });

  it("wrong snapshot/action/origin binding -> AUTHORIZATION_INVALID", async () => {
    const { fake, minted } = await mintAndConsumeSetup();
    const wrongSnapshot = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      snapshotId: "snap-2",
    });
    expect("error" in wrongSnapshot).toBe(true);
    const wrongAction = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      actionRef: "act_9",
    });
    expect("error" in wrongAction).toBe(true);
    const wrongOrigin = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: minted.token,
      targetOrigin: "https://evil.example",
    });
    expect("error" in wrongOrigin).toBe(true);
  });

  it("malformed tokens -> AUTHORIZATION_INVALID", async () => {
    const fake = createFakeD1();
    for (const bad of ["", "garbage", "a.b", "sig.nonce.notanumber", "sig..123"]) {
      const result = await consumeAuthorizationToken({
        db: fake.DB,
        ...BASE_CONSUME,
        token: bad,
      });
      expect("error" in result).toBe(true);
    }
  });

  it("unknown token (not minted) -> AUTHORIZATION_INVALID even with valid structure", async () => {
    const fake = createFakeD1();
    // A structurally valid token minted with a DIFFERENT secret fails HMAC verification.
    const other = await mintAuthorizationToken({
      serverSecret: "other-secret",
      snapshotId: "snap-1",
      actionRef: "act_1",
      targetOrigin: "https://example.com",
      fields: { title: "t", body: "b" },
      principalHash: PRINCIPAL,
      db: createFakeD1().DB,
    });
    const result = await consumeAuthorizationToken({
      db: fake.DB,
      ...BASE_CONSUME,
      token: other.token,
    });
    expect("error" in result).toBe(true);
  });

  it("expiry is 5 minutes (300s)", async () => {
    const { minted } = await mintAndConsumeSetup();
    const expiresAt = new Date(minted.expires_at).getTime();
    void expiresAt;
    // mint at 1_700_000_000_000 with 300s TTL.
    expect(minted.expires_at).toBe(new Date(1_700_000_000_000 + 300_000).toISOString());
  });
});
