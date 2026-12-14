import './chrome-types.js';

// Open the native Side Panel when the user clicks the browser toolbar icon.
// Strictly no background listeners or passive browsing capture.
chrome?.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
