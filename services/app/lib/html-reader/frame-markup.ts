/** Native document frame host shared by server and app navigation. */
export const STORY_FRAMED_ATTR = 'data-mx-framed';
/** The document frame's sandbox and permissions: the app page's frame (lib/document-serving/document-frame) and a host
 * page's (./host-shell) carry exactly these. */
export const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation allow-downloads';
/**
 * The same sandbox, less what a host keeps from the frame: without `popups` it cannot open a window or tab by itself (a
 * script's `window.open`, a form's or a link's own `target`); without `topNavigation` it cannot load another document in
 * the whole tab (a script's `top.location`, a `target="_top"` form or link). The reader's links still go through its
 * parent (lib/html-runtime/frame-links).
 */
export const frameSandbox = ({ popups = true, topNavigation = true }: { popups?: boolean; topNavigation?: boolean } = {}): string =>
  FRAME_SANDBOX.split(' ').filter((token) => (popups || !token.startsWith('allow-popups')) && (topNavigation || !token.startsWith('allow-top-navigation'))).join(' ');
export const FRAME_ALLOW = 'fullscreen; clipboard-write';
