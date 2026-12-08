import { FETCH_MS, listen } from './http.mjs';
import { deploymentBlockList, fetchPublicDownload, fetchPublicPage } from './public-page.mjs';

const deploymentBlocked = deploymentBlockList(process.env.BROWSER_EGRESS_BLOCK_CIDRS ?? '');
const dependencies = { deploymentBlocked };

await listen('/run/along-egress/egress.sock', {
  budget: FETCH_MS,
  concurrency: 2,
  handle: (input, signal) => fetchPublicPage(input, signal, dependencies),
  download: {
    field: 'pageUrl',
    handle: (url, pageUrl, signal) => fetchPublicDownload(url, pageUrl, signal, dependencies),
  },
});
