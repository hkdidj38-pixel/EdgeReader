/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: zod/mini schema for POST /v1/open (AGENT.md §13).
 */
import * as z from "zod/mini";

export const OpenRequestSchema = z.object({
  url: z.string().check(z.maxLength(8192)),
});
