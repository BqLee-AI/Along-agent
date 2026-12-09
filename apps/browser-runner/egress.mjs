import { FETCH_MS, listen } from './http.mjs';
import { deploymentBlockList, fetchPublicDownload, fetchPublicPage } from './public-page.mjs';
import { interactiveAuthority } from './interactive-egress.mjs';

const deploymentBlocked = deploymentBlockList(process.env.BROWSER_EGRESS_BLOCK_CIDRS ?? '');
const dependencies = { deploymentBlocked };
const interactive = interactiveAuthority();

await listen('/run/along-egress/egress.sock', {
  budget: FETCH_MS,
  concurrency: 2,
  handle: (input, signal) => fetchPublicPage(input, signal, dependencies),
  download: {
    field: 'pageUrl',
    handle: (url, pageUrl, signal) => fetchPublicDownload(url, pageUrl, signal, dependencies),
  },
  interactive: {
    budget: FETCH_MS,
    concurrency: 16,
    limit: 24 * 1024,
    handle: (input, signal) => interactive(input, signal, dependencies),
  },
});
