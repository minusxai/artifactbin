/* @jsxImportSource solid-js */
import { createSignal, Show, type JSX } from 'solid-js';
import Trash2 from 'lucide-solid/icons/trash-2';
import { pageDataChanged } from '@/solid/lib/page-data-events';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';

export function DeleteAction(props: { id: string; title: string; onDeleted: () => void }): JSX.Element {
  const [asked, setAsked] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  /** A leader's followers go to the trash with it (lib/artifacts trash): asked when the confirmation opens, so it can say how many. */
  const [followers, setFollowers] = createSignal(0);
  const ask = () => {
    setAsked(true);
    void fetch(`/api/my/artifacts/${encodeURIComponent(props.id)}/sharing`).then(async (response) => response.ok ? ((await response.json()) as { followers?: number }).followers ?? 0 : 0)
      .then(setFollowers).catch(() => {});
  };
  const followersLine = () => followers() > 0 ? ` ${followers()} follower${followers() === 1 ? '' : 's'} go${followers() === 1 ? 'es' : ''} to the trash with it and come${followers() === 1 ? 's' : ''} back when it is restored.` : '';
  const remove = async () => {
    if (busy()) return;
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/my/artifacts/${encodeURIComponent(props.id)}`, { method: 'DELETE' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? 'Could not move this artifact to trash. Try again.');
      }
      pageDataChanged(); props.onDeleted(); setAsked(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not move this artifact to trash. Try again.'); }
    finally { setBusy(false); }
  };
  return <><Button variant="ghost" size="sm" aria-label={`Delete ${props.title}`} onClick={ask} class="w-full justify-start"><span class="inline-flex items-center gap-2 text-danger"><Trash2 size={14} />delete</span></Button>
    <Show when={asked()}><ConfirmDialog title={`Delete “${props.title}”?`} description={`Delete "${props.title}"? The link stops working. It goes to the trash, where you can restore it any time.${followersLine()}`}
      action="Move to trash" confirmLabel="Confirm delete" cancelLabel="Cancel delete" danger busy={busy()} error={error()} onConfirm={() => void remove()} onCancel={() => setAsked(false)} /></Show>
  </>;
}
