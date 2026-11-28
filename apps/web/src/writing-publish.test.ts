import type { LibraryExportResult, LibraryOutline } from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import { createLayout, isSettled, neighbours, settle, step, zoomAt } from './writing-graph';
import {
  clipboardPayload,
  downloadName,
  ficOfPath,
  headingOffset,
  threadGrid,
} from './writing-publish';

describe('force layout', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'd', to: 'e' },
  ];
  const place = (seed: number) =>
    settle(createLayout(ids, edges, seed)).nodes.map((node) => [node.x, node.y]);

  it('is deterministic for a seed', () => {
    expect(place(7)).toEqual(place(7));
    expect(place(7)).not.toEqual(place(8));
  });
  it('settles within its budget and keeps every position finite', () => {
    const layout = createLayout(ids, edges, 3);
    settle(layout);
    expect(layout.tick).toBeLessThanOrEqual(layout.budget);
    expect(layout.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(
      true,
    );
    expect(step(layout)).toBeLessThan(1);
  });
  it('draws linked nodes closer than unlinked ones', () => {
    const { nodes } = settle(createLayout(ids, edges, 1));
    const gap = (a: number, b: number) =>
      Math.hypot((nodes[a]?.x ?? 0) - (nodes[b]?.x ?? 0), (nodes[a]?.y ?? 0) - (nodes[b]?.y ?? 0));
    expect(gap(0, 1)).toBeLessThan(gap(0, 5));
  });
  it('separates nodes that start on one spot', () => {
    const layout = createLayout(['x', 'y'], [], 1);
    for (const node of layout.nodes) Object.assign(node, { x: 0, y: 0 });
    settle(layout);
    expect(Math.hypot(layout.nodes[0]?.x ?? 0, layout.nodes[0]?.y ?? 0)).toBeGreaterThan(0);
  });
  it('keeps the work for 1500 linked nodes bounded', () => {
    const many = Array.from({ length: 1500 }, (_, i) => `n${i}`);
    const links = many.slice(1).map((id, i) => ({ from: `n${Math.floor(i / 3)}`, to: id }));
    const layout = createLayout(many, links, 2);
    let worst = 0;
    const start = performance.now();
    for (let energy = Infinity; !isSettled(layout, energy); ) {
      energy = step(layout);
      worst = Math.max(worst, layout.pairs);
    }
    expect(layout.tick).toBeLessThanOrEqual(layout.budget);
    // Far fewer than all 1.1 million pairs, because only nearby nodes repel.
    expect(worst).toBeLessThan(400_000);
    // A loose smoke guard only.
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('keeps the point under the cursor still when zooming', () => {
    const view = { x: 10, y: -5, k: 1 };
    const at = { x: 100, y: 50 };
    const next = zoomAt(view, at, 2);
    expect(next.k).toBe(2);
    // The graph point under `at` before and after is the same.
    expect((at.x - view.x) / view.k).toBeCloseTo((at.x - next.x) / next.k);
    expect((at.y - view.y) / view.k).toBeCloseTo((at.y - next.y) / next.k);
    expect(zoomAt(view, at, 100).k).toBe(4);
  });
  it('finds neighbours', () => {
    expect([...neighbours(edges, 'b')].sort()).toEqual(['a', 'c']);
  });
});

describe('publish helpers', () => {
  it('puts the HTML on the clipboard as rich text and as source', () => {
    expect(clipboardPayload('<p>x</p>')).toEqual({
      'text/html': '<p>x</p>',
      'text/plain': '<p>x</p>',
    });
  });
  it('names downloads safely', () => {
    const result = {
      format: 'txt',
      metadata: [
        { key: 'title', label: 'Title', value: 'Dawn: A/B?' },
        { key: 'chapter_title', label: 'Chapter title', value: 'Dusk' },
      ],
    } as LibraryExportResult;
    expect(downloadName(result)).toBe('Dawn AB - Dusk.txt');
    expect(downloadName({ ...result, format: 'html', metadata: [] })).toBe('story.html');
  });
  it('finds the fic folder of a path', () => {
    expect(ficOfPath('Naruto/Fics/Dawn/Chapters/01 A.md')).toBe('Naruto/Fics/Dawn');
    expect(ficOfPath('Crossovers/Mix/Fic.md')).toBe('Crossovers/Mix');
    expect(ficOfPath('Naruto/Canon/Characters/Sasuke.md')).toBeNull();
  });
  it('finds a scene heading in a chapter', () => {
    const text = '## One\nx\n## Two\ny\n';
    expect(headingOffset(text, 'two')).toBe(text.indexOf('## Two'));
    expect(headingOffset(text, 'Three')).toBeNull();
  });
  it('builds the thread grid', () => {
    const outline = {
      chapters: [
        { path: 'c1', title: 'One' },
        { path: 'c2', title: 'Two' },
      ],
      threads: [{ name: 'Revenge', path: null, status: 'open', chapters: ['c2'] }],
    } as unknown as LibraryOutline;
    expect(threadGrid(outline)).toEqual({
      columns: [
        { path: 'c1', title: 'One' },
        { path: 'c2', title: 'Two' },
      ],
      rows: [{ name: 'Revenge', path: null, status: 'open', cells: [false, true] }],
    });
  });
});
