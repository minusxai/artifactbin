/**
 * THE EDGE'S BYTE DELIVERY, the one contract between the app and an nginx in front of it.
 *
 * nginx sets this request header to `1` on every request it proxies, overwriting any copy the client sent. On a
 * request that carries it, the app answers a stored object's bytes, after its own access decision, with headers only
 * and `X-Accel-Redirect: /_objects/…` (app lib/object-store delivery); nginx fetches the object once from the store,
 * keeps it on its own disk and serves every later request, ranges included, from there. Every hop between nginx and
 * the app forwards the header unchanged; a request without it (no nginx, or a service calling the app directly) is
 * answered with the bytes.
 */
export const OBJECT_DELIVERY_HEADER = 'x-artifactbin-objects';
