import { describe, expect, it } from "vitest";
import {
  type AuthorizationPayload,
  hashFields,
  mintAuthorization,
  mintSnapshotToken,
  sha256Hex,
  verifyAuthorization,
  verifySnapshotToken,
} from "../../src/security/authorization";

const SECRET = "test-secret";

function payload(overrides: Partial<AuthorizationPayload> = {}): AuthorizationPayload {
  return {
    snapshot_id: "snap_1",
    action_ref: "act_1",
    target_origin: "https://example.com",
    method: "POST",
    fields_hash: "fh",
    principal_hash: "ph",
    nonce: "n1",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

describe("authorization tokens", () => {
  it("mints and verifies a valid token", async () => {
    const m = await mintAuthorization(SECRET, payload());
    const v = await verifyAuthorization(m.token, SECRET);
    expect(v.valid).toBe(true);
    expect(v.payload?.action_ref).toBe("act_1");
  });

  it("rejects a tampered token", async () => {
    const m = await mintAuthorization(SECRET, payload());
    const tampered = `${m.token.slice(0, -2)}xy`;
    const v = await verifyAuthorization(tampered, SECRET);
    expect(v.valid).toBe(false);
    expect(v.reason).toBe("BAD_SIGNATURE");
  });

  it("rejects a malformed token", async () => {
    const v = await verifyAuthorization("not-a-token", SECRET);
    expect(v.valid).toBe(false);
    expect(v.reason).toBe("MALFORMED");
  });

  // Strict payload shape: garbage expiry must not read as never-expiring
  // (NaN <= now is false), and method must be exactly POST.
  it("rejects tokens with unparseable expiry or non-POST method", async () => {
    const badExp = await mintAuthorization(SECRET, payload({ expires_at: "not-a-date" }));
    const v1 = await verifyAuthorization(badExp.token, SECRET);
    expect(v1.valid).toBe(false);
    expect(v1.reason).toBe("MALFORMED");
    const badMethod = await mintAuthorization(
      SECRET,
      payload({ method: "GET" as AuthorizationPayload["method"] }),
    );
    const v2 = await verifyAuthorization(badMethod.token, SECRET);
    expect(v2.valid).toBe(false);
    expect(v2.reason).toBe("MALFORMED");
  });

  it("rejects snapshot tokens with garbage expiry", async () => {
    const token = await mintSnapshotToken(SECRET, { id: "snap_1", owner: "owner", exp: "junk" });
    const v = await verifySnapshotToken(token, SECRET);
    expect(v.valid).toBe(false);
    expect(v.reason).toBe("MALFORMED");
  });

  it("rejects an expired token", async () => {
    const m = await mintAuthorization(SECRET, payload({ expires_at: "2000-01-01T00:00:00Z" }));
    const v = await verifyAuthorization(m.token, SECRET);
    expect(v.valid).toBe(false);
    expect(v.reason).toBe("EXPIRED");
  });

  it("rejects a wrong secret", async () => {
    const m = await mintAuthorization(SECRET, payload());
    const v = await verifyAuthorization(m.token, "other-secret");
    expect(v.valid).toBe(false);
  });

  it("hashes fields order-independently", async () => {
    const a = await hashFields({ b: "2", a: "1" });
    const b = await hashFields({ a: "1", b: "2" });
    expect(a).toBe(b);
  });
});

describe("snapshot tokens", () => {
  it("mints and verifies", async () => {
    const t = await mintSnapshotToken(SECRET, {
      id: "snap_1",
      owner: "owner",
      exp: new Date(Date.now() + 60_000).toISOString(),
    });
    const v = await verifySnapshotToken(t, SECRET);
    expect(v.valid).toBe(true);
    expect(v.payload?.id).toBe("snap_1");
  });

  it("rejects expiry", async () => {
    const t = await mintSnapshotToken(SECRET, { id: "s", owner: "o", exp: "2000-01-01T00:00:00Z" });
    const v = await verifySnapshotToken(t, SECRET);
    expect(v.reason).toBe("EXPIRED");
  });

  it("sha256Hex is stable", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
