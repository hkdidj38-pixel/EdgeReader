/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: zod/mini schema for POST /v1/act (AGENT.md §13).
 */
import * as z from "zod/mini";

export const ActRequestSchema = z.object({
  snapshot_id: z.string().check(z.maxLength(200)),
  snapshot_token: z.string().check(z.maxLength(4096)),
  action_ref: z.string().check(z.maxLength(200)),
  fields: z.optional(z.record(z.string(), z.string())),
  authorization_token: z.optional(z.string().check(z.maxLength(8192))),
});
