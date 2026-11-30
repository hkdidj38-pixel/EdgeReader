/**
 * Responsibility: Open route handler.
 */
export async function openHandler(): Promise<Response> {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
}
