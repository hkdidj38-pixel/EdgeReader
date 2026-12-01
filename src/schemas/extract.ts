/**
 * Responsibility: zod/mini schema for POST /v1/extract (AGENT.md §13) with the optional
 * `cursor` continuation field required by the §15 acceptance criterion ("correct next_cursor").
 * The §13 shape is preserved: every §13-conformant request still parses; `cursor` is optional.
 * zod/mini applies constraints through standalone checks (z.maxLength / z.minLength).
 */
import * as z from "zod/mini";

export const ExtractRequestSchema = z.object({
  snapshot_id: z.string(),
  snapshot_token: z.string(),
  selectors: z.array(z.string().check(z.maxLength(1000))).check(z.minLength(1), z.maxLength(20)),
  max_results: z.optional(z.number().check(z.minimum(1), z.maximum(100), z.int())),
  cursor: z.optional(z.string()),
});
