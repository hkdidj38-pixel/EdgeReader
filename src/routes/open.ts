/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: POST /v1/open — validate request, run the read pipeline, persist a
 * snapshot, and return its signed reference. No fetch/parse/DB logic here.
 */
import type { Context } from "hono";
import type { Env } from "../config";
import { validateBody } from "../core/errors";
import { openUrl } from "../core/pipeline";
import { readJson } from "../core/request-body";
import { OpenRequestSchema } from "../schemas/open";

export function openRoute(env: Env) {
  return async (c: Context): Promise<Response> => {
    const body = validateBody(OpenRequestSchema, await readJson(c));
    const ownerHash = c.get("ownerHash" as never) as string;
    const { snapshot, snapshotToken } = await openUrl(body.url, ownerHash, env);
    return c.json({ snapshot, snapshot_token: snapshotToken });
  };
}
