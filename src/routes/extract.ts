/**
 * Responsibility: Extract route handler.
 */
export async function extractHandler(): Promise<Response> {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
}
