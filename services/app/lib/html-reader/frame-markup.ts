/** Native document frame host shared by server and app navigation. */
export const STORY_FRAMED_ATTR = 'data-mx-framed';
/** The document frame's sandbox and permissions: the app page's frame (lib/document-serving/document-frame) and a host
 * page's (./host-shell) carry exactly these. */
export const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation allow-downloads';
/** The same sandbox without the popup permissions: a frame that cannot open a window or tab by itself (a script's
 * `window.open`, a form's or a link's own `target`), so the reader's new tab goes only through its parent (`newTab`). */
export const FRAME_SANDBOX_NO_POPUPS = FRAME_SANDBOX.split(' ').filter((token) => !token.startsWith('allow-popups')).join(' ');
export const FRAME_ALLOW = 'fullscreen; clipboard-write';
