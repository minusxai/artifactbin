/* @jsxImportSource solid-js */
import { createEffect, createSignal, Show, useContext, type Accessor, type JSX } from 'solid-js';
import ArrowUpRight from 'lucide-solid/icons/arrow-up-right';
import ImageIcon from 'lucide-solid/icons/image';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import type { CommentImageWire } from '@artifactbin/contracts/comment-image';
import { CommentImageSource } from './comment-display';

/** The address to show for `url`: itself, or once `source` has read it (undefined until then, and when refused). */
function shown(source: ((url: string) => Promise<string | null>) | undefined, url: Accessor<string | null>): Accessor<string | undefined> {
  if (!source) return () => url() ?? undefined;
  const [address, setAddress] = createSignal<string | undefined>();
  createEffect(() => {
    const asked = url();
    setAddress(undefined);
    if (asked) void source(asked).then((read) => { if (url() === asked) setAddress(read ?? undefined); }, () => {});
  });
  return address;
}

/**
 * A saved comment image — a small preview and an explicit full-size reader. A captured shot is a "Screenshot";
 * an attached one (pasted, dropped, picked: `method: 'upload'`) is an "Image". An older read carries no method.
 */
export function CommentScreenshot(props: { image: CommentImageWire }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  // Read at another access than the browser's own (./comment-display CommentImageSource): each variant through it, and
  // nothing shown or linked until it has been; otherwise the image's own addresses.
  const source = useContext(CommentImageSource);
  const thumbnail = shown(source, () => props.image.thumbnailUrl);
  const preview = shown(source, () => open() ? props.image.previewUrl : null);
  const noun = () => (props.image.method === 'upload' ? 'Image' : 'Screenshot');
  const word = () => noun().toLowerCase();
  const show = () => setOpen(true);
  return <div class="mt-2">
    {/* The card is the thumbnail over a ghost Button that opens the reader; a press on the picture itself does the same for a pointer. */}
    <div class="overflow-hidden rounded-panel border border-edge bg-surface">
      <img src={thumbnail()} width={props.image.width} height={props.image.height} loading="lazy" alt={`${noun()} attached to comment`} onClick={show} class="h-auto max-h-48 w-full cursor-zoom-in object-contain" />
      <div class="border-t border-edge p-1">
        <Button variant="ghost" size="sm" aria-label={`Open comment ${word()}`} onClick={show} class="w-full justify-start">
          <ImageIcon size={13} aria-hidden="true" />{noun()}<ArrowUpRight size={13} aria-hidden="true" class="ml-auto" />
        </Button>
      </div>
    </div>
    <Show when={open()}>
      <Dialog title={`Comment ${word()}`} description={new Date(props.image.capturedAt).toLocaleString()} closeLabel={`Close ${word()}`}
        size="xl" body="flush" lockScroll onClose={() => setOpen(false)}
        footer={<Show when={preview()}>{(address) => <Button variant="secondary" size="sm" href={address()} target="_blank" rel="noreferrer" aria-label={`Open ${word()} at full size`}>Open full size<ArrowUpRight size={14} /></Button>}</Show>}>
        <div class="flex justify-center border-y border-edge bg-raised p-5 sm:p-8"><img src={preview()} width={props.image.width} height={props.image.height} alt={`Full comment ${word()}`} class="h-auto max-h-[68dvh] max-w-full rounded-chip object-contain shadow-lg" /></div>
      </Dialog>
    </Show>
  </div>;
}
