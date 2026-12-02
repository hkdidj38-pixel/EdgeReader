/**
 * Responsibility: Mint and verify single-use POST authorization tokens bound to
 * snapshot / action / origin / method / fields / principal / expiry. HMAC-SHA256 via
 * Web Crypto (Workers-supported). Raw tokens are never logged; only their SHA-256 hash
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
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** Canonical, order-independent hash of a field map. */
export async function hashFields(fields: Record<string, string>): Promise<string> {
  const canonical: Record<string, string> = {};
  for (const key of Object.keys(fields).sort()) canonical[key] = fields[key] ?? "";
  return sha256Hex(JSON.stringify(canonical));
}

export async function mintAuthorization(
  secret: string,
  payload: AuthorizationPayload,
): Promise<MintedAuthorization> {
  const key = await importKey(secret);
  const encoded = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${TOKEN_VERSION}.${encoded}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  const token = `${signingInput}.${base64urlEncode(new Uint8Array(sig))}`;
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash, payload };
}

export interface VerifyResult {
  valid: boolean;
  reason?: string;
  payload?: AuthorizationPayload;
}

export async function verifyAuthorization(token: string, secret: string): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "MALFORMED" };
  const [version, encoded, providedSig] = parts;
  if (version !== TOKEN_VERSION || !encoded || !providedSig) {
    return { valid: false, reason: "MALFORMED" };
  }
  let payload: AuthorizationPayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(base64urlDecode(encoded)),
    ) as AuthorizationPayload;
  } catch {
    return { valid: false, reason: "MALFORMED" };
  }
  const key = await importKey(secret);
  const signingInput = `${version}.${encoded}`;
  const expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  const expectedHex = bytesToHex(new Uint8Array(expected));
  let providedSigBytes: Uint8Array;
  try {
    providedSigBytes = base64urlDecode(providedSig);
  } catch {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }
  const providedHex = bytesToHex(providedSigBytes);
  if (!constantTimeEqual(expectedHex, providedHex)) {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }
  if (new Date(payload.expires_at).getTime() <= Date.now()) {
    return { valid: false, reason: "EXPIRED" };
  }
  return { valid: true, payload };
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
  const key = await importKey(secret);
  const encoded = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${TOKEN_VERSION}.${encoded}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64urlEncode(new Uint8Array(sig))}`;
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
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "MALFORMED" };
  const [version, encoded, providedSig] = parts;
  if (version !== TOKEN_VERSION || !encoded || !providedSig) {
    return { valid: false, reason: "MALFORMED" };
  }
  let payload: SnapshotTokenPayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(base64urlDecode(encoded)),
    ) as SnapshotTokenPayload;
  } catch {
    return { valid: false, reason: "MALFORMED" };
  }
  const key = await importKey(secret);
  const signingInput = `${version}.${encoded}`;
  const expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  const expectedHex = bytesToHex(new Uint8Array(expected));
  let providedSigBytes: Uint8Array;
  try {
    providedSigBytes = base64urlDecode(providedSig);
  } catch {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }
  const providedHex = bytesToHex(providedSigBytes);
  if (!constantTimeEqual(expectedHex, providedHex)) {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }
  if (new Date(payload.exp).getTime() <= Date.now()) {
    return { valid: false, reason: "EXPIRED" };
  }
  return { valid: true, payload };
}
