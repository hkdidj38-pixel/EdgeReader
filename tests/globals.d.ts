/**
 * Ambient module declarations for test-time asset imports. Vite transforms `?raw` imports at
 * transform time (no runtime fs access), which keeps fixture loading offline-safe in both the
 * workerd test pool and the Node coverage run.
 */

declare module "*.html?raw" {
  const content: string;
  export default content;
}
