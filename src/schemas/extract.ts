/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: zod/mini schema for POST /v1/extract (AGENT.md §13).
 */
import * as z from "zod/mini";

export const ExtractRequestSchema = z.object({
  snapshot_id: z.string().check(z.maxLength(200)),
  snapshot_token: z.string().check(z.maxLength(4096)),
  selectors: z.array(z.string().check(z.maxLength(1000))).check(z.minLength(1), z.maxLength(20)),
  max_results: z.optional(z.number().check(z.int(), z.minimum(1), z.maximum(100))),
});
