/**
 * Responsibility: zod/mini schema for POST /v1/authorize (AGENT.md §13).
 */
import * as z from "zod/mini";

export const AuthorizeRequestSchema = z.object({
  snapshot_id: z.string().check(z.maxLength(200)),
  action_ref: z.string().check(z.maxLength(200)),
  fields: z.record(z.string(), z.string()),
});
