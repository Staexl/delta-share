/* Runs before the first paint: the host (and the previews) name the theme in the address, so the window never
   flashes another one. app.js takes over from here. */
(() => {
  const wanted = new URLSearchParams(location.search).get('theme');
  if (['midnight', 'caramella', 'grid', 'ocean'].includes(wanted)) document.documentElement.dataset.theme = wanted;
})();
