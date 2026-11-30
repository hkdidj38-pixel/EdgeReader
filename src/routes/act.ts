/**
 * Responsibility: Act route handler.
 */
export async function actHandler(): Promise<Response> {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
}
