/**
 * Responsibility: Zod schema for open request.
 */
import * as z from "zod/mini";
export const OpenRequestSchema = z.object({ url: z.string() });
