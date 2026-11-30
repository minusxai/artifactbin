import { withAgentOrBrowserAuth } from '@/lib/authentication';
import { json } from '@/lib/http';
import { refreshPageData } from '@/lib/page-doors';
/** POST: "Refresh data" (lib/page-doors `refreshPageData`): the page's owner and editors drop its live datasets' kept reads. */
export const POST = withAgentOrBrowserAuth(async (_request, { actor, params }) => {
  const reply = await refreshPageData(actor, params.id!);
  return json(reply.body, reply.status);
});
