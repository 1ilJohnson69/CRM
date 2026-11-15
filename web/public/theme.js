// The saved light/dark choice, applied before the app draws so the page never flashes the other theme.
try {
  var t = localStorage.getItem('forge.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch (e) {}
