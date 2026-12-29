import { FETCH_MS, listen } from '../shared/http.mjs';
import {
  deploymentBlockList,
  fetchPublicDownload,
  fetchPublicPage,
  publicDnsResolver,
} from './public-page.mjs';
import { interactiveAuthority } from './interactive.mjs';

const deploymentBlocked = deploymentBlockList(process.env.BROWSER_EGRESS_BLOCK_CIDRS ?? '');
const resolve = publicDnsResolver(process.env.BROWSER_EGRESS_DNS_SERVERS, deploymentBlocked);
const dependencies = { deploymentBlocked, resolve };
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
