import { FETCH_MS, listen } from './http.mjs';
import { fetchPublicPage } from './public-page.mjs';

await listen('/run/along-egress/egress.sock', {
  budget: FETCH_MS,
  concurrency: 2,
  handle: fetchPublicPage,
});
