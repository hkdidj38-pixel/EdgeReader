/**
 * Responsibility: Capabilities route handler.
 */
export async function capabilitiesHandler(): Promise<Response> {
  return new Response(
    JSON.stringify({
      version: "1.0.0",
      capabilities: { javascript_execution: false, post_forms: "disabled" },
    }),
    { headers: { "content-type": "application/json" } },
  );
}
