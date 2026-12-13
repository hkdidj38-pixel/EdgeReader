/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Select exactly one decompression pass for an already-counted,
 * encoded-entity byte stream. Runtime-neutral: the default decoder uses the
 * web DecompressionStream; a Node.js caller injects its
 * own decoder (node:zlib, incl. Brotli) via createNodeBodyDecoder(). This
 * module performs no I/O and imports no runtime-specific APIs.
 */

/** Maps an encoded stream to its decoded stream. Must throw on unsupported encodings. */
export type BodyDecoder = (
  source: ReadableStream<Uint8Array>,
  encoding: string,
) => ReadableStream<Uint8Array>;

/** Default web-stream decoder: identity passthrough, else a single DecompressionStream pass. */
export const webBodyDecoder: BodyDecoder = (source, encoding) => {
  const enc = encoding.trim().toLowerCase();
  if (enc === "" || enc === "identity") return source;
  if (enc !== "gzip" && enc !== "deflate" && enc !== "br") {
    throw new Error(`unsupported content-encoding: ${enc}`);
  }
  // Same cast as the pre-S2 fetcher: HTTP "br" is passed through unchanged
  // on the default path; the Node decoder maps it to Brotli explicitly. The
  // stream cast bridges DOM and Node typings of DecompressionStream.
  return source.pipeThrough(
    new DecompressionStream(enc as "gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
};
