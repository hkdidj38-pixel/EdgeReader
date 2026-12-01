/**
 * Responsibility: zod/mini schema for POST /v1/authorize (AGENT.md §13, verbatim).
 */
import * as z from "zod/mini";

export const AuthorizeRequestSchema = z.object({
  snapshot_id: z.string(),
  action_ref: z.string(),
  fields: z.record(z.string(), z.string()),
});
