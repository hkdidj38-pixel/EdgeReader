/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: bounded request-body reading for JSON routes — streams the body with a
 * hard cap on ACTUAL bytes consumed (not just the declared Content-Length) and cancels
 * the stream the moment the cap is exceeded. The app-level middleware keeps only the
 * early Content-Length rejection; this module is where actual bytes are enforced, without
 * pre-reading the body in middleware or buffering beyond the cap.
 */
import type { Context } from "hono";
import { ApiError } from "./errors";

export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Read a request body as text while enforcing a hard cap on actual bytes. A body whose
 * actual size exceeds `maxBytes` — with or without a Content-Length — throws
 * RESOURCE_LIMIT_EXCEEDED and the stream is cancelled so no further bytes are read.
 */
export async function readBodyCapped(req: Request, maxBytes: number): Promise<string> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        throw new ApiError("RESOURCE_LIMIT_EXCEEDED", "Request body too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed or errored */
    }
  }
}

/** Read the request body as JSON with the actual-byte cap enforced. */
export async function readJson(c: Context): Promise<unknown> {
  let raw: string;
  try {
    raw = await readBodyCapped(c.req.raw, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // Aborted or corrupted stream: indistinguishable from an invalid body.
    throw new ApiError("INVALID_INPUT", "Invalid JSON body.");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError("INVALID_INPUT", "Invalid JSON body.");
  }
}
