/**
 * Whether a CORS request may proceed. CORS governs browsers only: a request without an Origin header comes from a
 * server, a bot or a health check, never from a cross-site page, so it is always allowed.
 */
export const isCorsOriginAllowed = (allowed: string[], requestOrigin: string | undefined): boolean => {
  if (!requestOrigin) return true;
  if (allowed.includes('*')) return true;
  return allowed.includes(requestOrigin);
};
