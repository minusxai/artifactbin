/** Tab wrapping shared by the app's modal shell (dialog-shell) and the af-dialog component. */

/** Whether a stop is drawn: no hidden or inert ancestor, and nothing up to `root` undisplayed or invisible. */
export function rendered(node: HTMLElement, root: Element): boolean {
  if (node.closest('[hidden],[inert]')) return false;
  for (let at: HTMLElement | null = node; at && at !== root; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

/** Pick the wrap target from a dialog's ordered, rendered Tab stops. */
export function tabWrapTarget(
  stops: readonly HTMLElement[],
  active: Element | null,
  backwards: boolean,
  entering: boolean,
): HTMLElement | undefined {
  const first = stops[0];
  const last = stops.at(-1);
  if (backwards) return entering || active === first ? last : undefined;
  return entering || active === last ? first : undefined;
}
