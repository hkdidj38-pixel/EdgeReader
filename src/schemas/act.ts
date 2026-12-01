/**
 * Responsibility: zod/mini schema for POST /v1/act (AGENT.md §13, verbatim).
 */
import * as z from "zod/mini";

export const ActRequestSchema = z.object({
  snapshot_id: z.string(),
  snapshot_token: z.string(),
  action_ref: z.string(),
  fields: z.optional(z.record(z.string(), z.string())),
  authorization_token: z.optional(z.string()),
});
