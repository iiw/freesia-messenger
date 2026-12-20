// Every language's page at the width the tab has now: which text leaves its box.
// Run it in a tab that shows any page of the built landing, as one expression:
// paste this file and call  boxes('')  for the main page,  boxes('contact/')
// for the contact page. It puts each language's <body> into the open document
// (all pages share one stylesheet and no web font, so the layout is the real one)
// and answers "all 19 fit" or the faults per language.
//   inner   an element whose content is wider than it (a word ran out of a cell)
//   clipped the same, in an element that hides or scrolls the rest
//   outer   an element that crosses the window's edge
const boxes = async (sub) => {
  const codes = 'en zh hi es fr ar bn ru pt id ur de ja mr te tr ta vi ko'.split(' ');
  const sheet = (d) => d.querySelector('link[rel=stylesheet]').getAttribute('href');
  const html = document.documentElement, out = [];
  for (const code of codes) {
    const page = await (await fetch(`/${code}/${sub}?t=${Date.now()}`)).text();
    const doc = new DOMParser().parseFromString(page, 'text/html');
    if (sheet(doc) !== sheet(document)) { out.push(`${code} has another stylesheet`); continue; }
    html.lang = doc.documentElement.lang;
    html.dir = doc.documentElement.dir;
    document.body.className = doc.body.className;
    document.body.innerHTML = doc.body.innerHTML;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const v = html.clientWidth, o = [];
    for (const e of document.querySelectorAll('body *')) {
      // the key's road in the figure is drawn outside its box on purpose
      if (e.closest('svg') || e.matches('.bypass, .bypass *') || e.querySelector('.bypass')) continue;
      const c = getComputedStyle(e);
      if (['inline', 'none', 'contents'].includes(c.display)) continue;
      const r = e.getBoundingClientRect();
      if (!r.width) continue;
      const name = `${e.tagName}.${String(e.className).slice(0, 16)}`;
      if (e.scrollWidth > e.clientWidth + 1) o.push(`${c.overflowX !== 'visible' ? 'clipped' : 'inner'} ${name} ${e.scrollWidth}>${e.clientWidth}`);
      if (r.right > v + 0.5 || r.left < -0.5) o.push(`outer ${name}`);
    }
    if (html.scrollWidth !== v || o.length) out.push(`${code} ${html.scrollWidth} ${JSON.stringify(o.slice(0, 5))}`);
  }
  return `${innerWidth} /${sub}: ${out.length ? out.join(' | ') : `all ${codes.length} fit`}`;
};
