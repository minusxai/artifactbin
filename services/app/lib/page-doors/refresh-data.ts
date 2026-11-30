/**
 * "REFRESH DATA" (`POST /api/artifacts/<page>/data/refresh`): the page's owner and editors drop the kept reads of the
 * live datasets the page links (lib/query-results), and every reader holding the page open is woken to read them
 * afresh. A reader who cannot open the page gets the uniform 404; one who may only read it, 403. Nothing is read from
 * any connection here: the next read of each query runs it.
 */
import type { HtmlLiveDatasetLink } from '@artifactbin/contracts/html-page';
import { canEdit } from '@artifactbin/contracts/sharing';
import type { AccessActor } from '@/lib/accounts';
import { effectiveRole } from '@/lib/artifact-access';
import { readHtmlPageHeader } from '@/lib/html-publication';
import { forgetKeptReads } from '@/lib/query-results';

export async function refreshPageData(actor: AccessActor, pageId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const opened = await readHtmlPageHeader(actor, pageId).catch(() => null);
  if (!opened) return { status: 404, body: { error: 'not_found' } };
  if (!canEdit(await effectiveRole(opened.head, actor))) return { status: 403, body: { error: 'permission_denied', message: 'only the page\'s owner and editors refresh its data' } };
  const live = opened.page.links.filter((link): link is HtmlLiveDatasetLink => link.kind === 'live-dataset');
  await forgetKeptReads(live.map((link) => link.datasetId));
  return { status: 200, body: { refreshed: live.map((link) => link.name) } };
}
