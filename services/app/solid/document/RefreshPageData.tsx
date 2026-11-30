/* @jsxImportSource solid-js */
/**
 * "REFRESH DATA", for a page's owner and editors when it links a live dataset: drops the kept reads of its live
 * datasets (lib/page-doors `refreshPageData`), and the page's open readers, this one included, read them afresh
 * through their `data` wakeup. One request; the row says how it went.
 */
import { createSignal, onCleanup, Show, type JSX } from 'solid-js';
import DatabaseZap from 'lucide-solid/icons/database-zap';
import { Button } from '../ui/Button';

export function RefreshPageData(props: { id: string }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<string | null>(null);
  let alive = true;
  onCleanup(() => { alive = false; });
  const refresh = () => {
    if (busy()) return;
    setBusy(true); setResult(null);
    void (async () => {
      try {
        const response = await fetch(`/api/artifacts/${encodeURIComponent(props.id)}/data/refresh`, { method: 'POST', credentials: 'same-origin' });
        if (alive) setResult(response.ok ? 'reading the live data again' : `could not refresh (${response.status})`);
      } catch { if (alive) setResult('could not refresh — try again'); }
      finally { if (alive) setBusy(false); }
    })();
  };
  return <>
    <Button variant="ghost" size="sm" aria-label="Refresh data" disabled={busy()} onClick={refresh} class="w-full justify-start"><DatabaseZap size={14} />{busy() ? 'refreshing…' : 'refresh data'}</Button>
    <Show when={result()}>{line => <p role="status" aria-label="Refresh data result" class="px-2 text-xs text-muted">{line()}</p>}</Show>
  </>;
}
