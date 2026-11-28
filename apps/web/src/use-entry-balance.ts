import { type RefObject, useLayoutEffect } from 'react';

/**
 * Centres an entry view's content on the visible area, not just on the space below its heading.
 * The pane is a column with the heading on top, so margin-block:auto centres the content in what
 * is left, a little low. Padding the pane's bottom by the height of everything above the content
 * puts the content's centre at the pane's centre, which is the centre of the visible area. When
 * the heading and content together are too tall for that, nothing is changed.
 */
export function useEntryBalance(workspace: RefObject<HTMLElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const section = workspace.current;
    const pane = section?.parentElement;
    if (!active || !section || !pane) return;
    const content = section.querySelector<HTMLElement>(
      ':scope > .empty-stage, :scope > .chat-composer',
    );
    if (!content) return;
    const saved = pane.style.paddingBottom;
    const balance = () => {
      // The natural top of the content: under the last in-flow element before it, or the section's
      // own top, plus the section's row gap.
      let above: Element | null = content.previousElementSibling;
      while (above && getComputedStyle(above).position === 'absolute')
        above = above.previousElementSibling;
      const style = getComputedStyle(section);
      const gap = above ? Number.parseFloat(style.rowGap) || 0 : 0;
      const top = (above ?? section).getBoundingClientRect();
      const edge = above ? top.bottom + gap : top.top;
      const paneTop = pane.getBoundingClientRect().top;
      const lead = Math.max(0, Math.round(edge - paneTop));
      // The pane is as tall as the viewport allows. Centring only works if the content, centred in
      // it, still clears everything above it; otherwise leave the default padding so the content
      // sits just under the heading and the page scrolls as usual, with no empty space added.
      const available = window.innerHeight - (paneTop + window.scrollY);
      const fits = lead + content.getBoundingClientRect().height <= available - lead;
      const next = fits ? `${lead}px` : saved;
      if (pane.style.paddingBottom !== next) pane.style.paddingBottom = next;
    };
    balance();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(balance);
    observer?.observe(section);
    observer?.observe(pane);
    for (const child of Array.from(section.children))
      if (child !== content) observer?.observe(child);
    window.addEventListener('resize', balance);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', balance);
      pane.style.paddingBottom = saved;
    };
  }, [workspace, active]);
}
