import { FETCH_MS, listen } from './http.mjs';
import { deploymentBlockList, fetchPublicPage } from './public-page.mjs';

const deploymentBlocked = deploymentBlockList(process.env.BROWSER_EGRESS_BLOCK_CIDRS ?? '');

await listen('/run/along-egress/egress.sock', {
  budget: FETCH_MS,
  concurrency: 2,
  handle: (input, signal) => fetchPublicPage(input, signal, { deploymentBlocked }),
});
