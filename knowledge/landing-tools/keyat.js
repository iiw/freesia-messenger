// keyat.js: where the figure's key stands along its road while the page
// scrolls. Run its text in the page (the browser pane's javascript_tool, or
// wi.py eval for Safari in the simulator) with STEPS replaced by a list of
// positions of the figure's top, in screen heights: [0.9, 0.6, 0.3, 0, -0.3].
// "along" is 0 at the sender's phone and 1 at the contact's.
(async () => {
  const route = document.querySelector('.route'), road = document.querySelector('.bypass'), icon = road.querySelector('.icon');
  const V = innerHeight, r0 = route.getBoundingClientRect(), top0 = r0.top + scrollY, S = r0.height;
  const cs = getComputedStyle(icon);
  const out = [`${innerWidth}x${V} (visual ${Math.round(visualViewport.height)}), route ${Math.round(S)}, animation ${cs.animationName}, timeline ${cs.animationTimeline}, range ${cs.animationRangeStart} .. ${cs.animationRangeEnd}, supports ${CSS.supports('animation-timeline: view()')}, ua ${navigator.userAgent.match(/Version\/[\d.]+/)}`];
  for (const top of STEPS) {
    scrollTo({ top: top0 - top * V, behavior: 'instant' });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 120));
    const b = road.getBoundingClientRect(), k = icon.getBoundingClientRect();
    const wide = b.width > b.height;
    const along = wide ? ((k.left + k.width / 2) - b.left) / b.width : ((k.top + k.height / 2) - b.top) / b.height;
    out.push(`route top at ${top}V: along ${along.toFixed(2)}, key x ${Math.round(k.left + k.width / 2)} y ${Math.round(k.top + k.height / 2)} (${((k.top + k.height / 2) / V).toFixed(2)}V)`);
  }
  return out.join('\n');
})()
