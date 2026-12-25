const calm = matchMedia('(prefers-reduced-motion: reduce)');

/** Scrolls just far enough to show all of `element` below the sticky bars, or its top when it is taller than the space. */
export function reveal(element: Element) {
  const top = (document.querySelector('.page-toc')?.getBoundingClientRect().bottom ?? 0) + 12;
  const box = element.getBoundingClientRect();
  const above = box.top - top;
  const below = box.bottom - (innerHeight - 16);
  const by = above < 0 ? above : Math.min(above, Math.max(0, below));
  if (by) scrollBy({ top: by, behavior: calm.matches ? 'instant' : 'smooth' });
}
