/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Mint and verify single-use POST authorization tokens bound to
 * snapshot / action / origin / method / fields / principal / expiry. HMAC-SHA256 via
 * Web Crypto. Raw tokens are never logged; only their SHA-256 hash
 * is persisted. Token format: "v1.<base64url(payload)>.<base64url(hmac)>".
 */

export const TOKEN_VERSION = "v1";
export const AUTHORIZATION_TTL_MS = 5 * 60 * 1000;

export interface AuthorizationPayload {
  snapshot_id: string;
  action_ref: string;
  target_origin: string;
  method: "POST";
  fields_hash: string;
  principal_hash: string;
  nonce: string;
  expires_at: string;
}

export interface MintedAuthorization {
  token: string;
  tokenHash: string;
  payload: AuthorizationPayload;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function base64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
  let end = b64.length;
  while (end > 0 && b64[end - 1] === "=") end--;
  return b64.slice(0, end);
}

function base64urlDecode(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Decode a base64url signature part to hex; null if it is not decodable. */
function decodeSignatureHex(sig: string): string | null {
  try {
    return bytesToHex(base64urlDecode(sig));
  } catch {
    return null;
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** Canonical, order-independent hash of a field map. */
export async function hashFields(fields: Record<string, string>): Promise<string> {
  const canonical: Record<string, string> = {};
  const keys = Object.keys(fields);
  keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) canonical[key] = fields[key] ?? "";
  return sha256Hex(JSON.stringify(canonical));
}

/** Sign any payload as "v1.<base64url(payload)>.<base64url(hmac)>". */
async function signTokenPayload<T extends object>(secret: string, payload: T): Promise<string> {
  const key = await importKey(secret);
  const encoded = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${TOKEN_VERSION}.${encoded}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64urlEncode(new Uint8Array(sig))}`;
}

interface TokenVerifyResult<T> {
  valid: boolean;
  reason?: string;
  payload?: T;
}

/**
 * Shared token verification: structure, payload decode, and constant-time HMAC check.
 * Callers add their own expiry check on the decoded payload.
 */
async function verifyTokenPayload<T>(
  token: string,
  secret: string,
  parsePayload: (raw: string) => T,
): Promise<TokenVerifyResult<T>> {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "MALFORMED" };
  const [version, encoded, providedSig] = parts;
  if (version !== TOKEN_VERSION || !encoded || !providedSig) {
    return { valid: false, reason: "MALFORMED" };
  }
  let payload: T;
  try {
    payload = parsePayload(new TextDecoder().decode(base64urlDecode(encoded)));
  } catch {
    return { valid: false, reason: "MALFORMED" };
  }
  const key = await importKey(secret);
  const signingInput = `${version}.${encoded}`;
  const expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  const expectedHex = bytesToHex(new Uint8Array(expected));
  const providedHex = decodeSignatureHex(providedSig);
  if (providedHex === null || !constantTimeEqual(expectedHex, providedHex)) {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }
  return { valid: true, payload };
}

export async function mintAuthorization(
  secret: string,
  payload: AuthorizationPayload,
): Promise<MintedAuthorization> {
  const token = await signTokenPayload(secret, payload);
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash, payload };
}

export interface VerifyResult {
  valid: boolean;
  reason?: string;
  payload?: AuthorizationPayload;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

function hasFiniteExpiry(v: unknown): v is string {
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

/**
 * Strict payload shape: every binding field must be a non-empty string,
 * method must be POST, and expiry must parse to a finite time. Previously
 * a garbage expiry parsed to NaN and `NaN <= now` was false, reading as
 * never-expiring at this layer (the DB expiry backstopped it; defense in
 * depth now rejects malformed payloads outright).
 */
function parseAuthorizationPayload(raw: string): AuthorizationPayload {
  const p: unknown = JSON.parse(raw);
  if (!isRecord(p)) throw new Error("payload not object");
  if (
    !isNonEmptyString(p["snapshot_id"]) ||
    !isNonEmptyString(p["action_ref"]) ||
    !isNonEmptyString(p["target_origin"]) ||
    p["method"] !== "POST" ||
    !isNonEmptyString(p["fields_hash"]) ||
    !isNonEmptyString(p["principal_hash"]) ||
    !isNonEmptyString(p["nonce"]) ||
    !hasFiniteExpiry(p["expires_at"])
  ) {
    throw new Error("payload shape invalid");
  }
  return p as unknown as AuthorizationPayload;
}

function parseSnapshotPayload(raw: string): SnapshotTokenPayload {
  const p: unknown = JSON.parse(raw);
  if (!isRecord(p)) throw new Error("payload not object");
  if (!isNonEmptyString(p["id"]) || !isNonEmptyString(p["owner"]) || !hasFiniteExpiry(p["exp"])) {
    throw new Error("payload shape invalid");
  }
  return p as unknown as SnapshotTokenPayload;
}

export async function verifyAuthorization(token: string, secret: string): Promise<VerifyResult> {
  const result = await verifyTokenPayload<AuthorizationPayload>(
    token,
    secret,
    parseAuthorizationPayload,
  );
  if (!result.valid || !result.payload) return result;
  if (new Date(result.payload.expires_at).getTime() <= Date.now()) {
    return { valid: false, reason: "EXPIRED" };
  }
  return { valid: true, payload: result.payload };
}

/* ----------------------------- Snapshot tokens ----------------------------- */

export interface SnapshotTokenPayload {
  id: string;
  owner: string;
  exp: string;
}

export async function mintSnapshotToken(
  secret: string,
  payload: SnapshotTokenPayload,
): Promise<string> {
  return signTokenPayload(secret, payload);
}

/**
 * Snapshot-access check: token must be valid and bound to this snapshot ID and owner.
 * Binding failure is indistinguishable from an unknown snapshot (SNAPSHOT_NOT_FOUND upstream).
 */
export async function verifySnapshotAccess(
  token: string,
  secret: string,
  snapshotId: string,
  ownerHash: string,
): Promise<boolean> {
  const result = await verifyTokenPayload<SnapshotTokenPayload>(
    token,
    secret,
    parseSnapshotPayload,
  );
  if (!result.valid || !result.payload) return false;
  if (new Date(result.payload.exp).getTime() <= Date.now()) return false;
  return result.payload.id === snapshotId && result.payload.owner === ownerHash;
}

export interface SnapshotVerifyResult {
  valid: boolean;
  reason?: string;
  payload?: SnapshotTokenPayload;
}

export async function verifySnapshotToken(
  token: string,
  secret: string,
): Promise<SnapshotVerifyResult> {
  const result = await verifyTokenPayload<SnapshotTokenPayload>(
    token,
    secret,
    parseSnapshotPayload,
  );
  if (!result.valid || !result.payload) return result;
  if (new Date(result.payload.exp).getTime() <= Date.now()) {
    return { valid: false, reason: "EXPIRED" };
  }
  return { valid: true, payload: result.payload };
}
