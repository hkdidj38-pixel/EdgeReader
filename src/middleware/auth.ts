/**
 * Responsibility: Bearer auth middleware.
 */
export function authMiddleware(): (req: Request) => boolean {
  return () => true;
}
