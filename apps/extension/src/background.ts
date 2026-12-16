import './chrome-types.js';

// Open the native Side Panel when the user clicks the browser toolbar icon.
// Strictly no background listeners or passive browsing capture.
// Guard with typeof so non-extension environments without a global `chrome` binding degrade cleanly.
if (typeof chrome !== 'undefined') {
  chrome?.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
}
