import { theme, truncateVisible, visibleLength } from '../ansi.js';

export function buildWindowedPillBar({ items, activeIndex = -1, manualOffset = null, maxWidth, startCol, isAscii = false }) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  const budget = Math.max(4, Math.floor(Number(maxWidth) || 0));
  if (n === 0) return { text: '', visibleItems: [], arrows: [] };

  const totalAllWidth = list.reduce((sum, it, idx) => sum + it.width + (idx > 0 ? 1 : 0), 0);
  if (totalAllWidth <= budget) {
    const parts = [];
    const visibleItems = [];
    let curCol = startCol;
    for (const it of list) {
      parts.push(it.rendered);
      visibleItems.push({ item: it, startCol: curCol, endCol: curCol + it.width - 1 });
      curCol += it.width + 1;
    }
    return { text: parts.join(' '), visibleItems, arrows: [] };
  }

  const leftGlyph = isAscii ? '<' : '‹';
  const rightGlyph = isAscii ? '>' : '›';
  const leftRendered = theme.accent(leftGlyph);
  const rightRendered = theme.accent(rightGlyph);
  const leftW = visibleLength(leftGlyph);
  const rightW = visibleLength(rightGlyph);
  const leftOverhead = leftW + 1;
  const rightOverhead = rightW + 1;

  const spanWidth = (s, e) => {
    let w = 0;
    for (let i = s; i < e; i++) {
      w += list[i].width + (i > s ? 1 : 0);
    }
    return w;
  };

  const fitFromStart = (s) => {
    const lOh = s > 0 ? leftOverhead : 0;
    if (lOh + spanWidth(s, n) <= budget) return n;
    const avail = Math.max(1, budget - lOh - rightOverhead);
    let used = 0;
    let end = s;
    while (end < n) {
      const add = list[end].width + (end > s ? 1 : 0);
      if (used + add > avail && end > s) break;
      used += add;
      end += 1;
    }
    return Math.max(s + 1, end);
  };

  // Compute smallest start index whose tail [s..n) fits with a left arrow and no right arrow
  const tailAvail = Math.max(1, budget - leftOverhead);
  let tailUsed = 0;
  let maxScrollStart = n - 1;
  for (let i = n - 1; i >= 0; i--) {
    const add = list[i].width + (i < n - 1 ? 1 : 0);
    if (tailUsed + add > tailAvail && i < n - 1) break;
    tailUsed += add;
    maxScrollStart = i;
  }

  let start = 0;
  let end = fitFromStart(0);
  if (typeof manualOffset === 'number' && Number.isFinite(manualOffset) && manualOffset >= 0) {
    start = Math.max(0, Math.min(Math.floor(manualOffset), maxScrollStart));
    end = fitFromStart(start);
  } else if (activeIndex >= 0 && activeIndex < n && activeIndex >= end) {
    if (activeIndex >= maxScrollStart) {
      start = maxScrollStart;
      end = n;
    } else {
      const midAvail = Math.max(1, budget - leftOverhead - rightOverhead);
      let used = 0;
      let cand = activeIndex;
      for (let i = activeIndex; i >= 0; i--) {
        const add = list[i].width + (i < activeIndex ? 1 : 0);
        if (used + add > midAvail && i < activeIndex) break;
        used += add;
        cand = i;
      }
      start = Math.min(cand, maxScrollStart);
      end = fitFromStart(start);
      if (activeIndex >= end) {
        start = activeIndex;
        end = Math.min(n, activeIndex + 1);
      }
    }
  }

  const parts = [];
  const visibleItems = [];
  const arrows = [];
  const maxEndCol = startCol + budget - 1;
  let curCol = startCol;

  if (start > 0) {
    let prevOffset = 0;
    if (start > 1) {
      const rightOnlyAvail = Math.max(1, budget - rightOverhead);
      if (spanWidth(0, start) <= rightOnlyAvail) {
        prevOffset = 0;
      } else {
        const pageAvail = Math.max(1, budget - leftOverhead - rightOverhead);
        let used = 0;
        let cand = start - 1;
        for (let i = start - 1; i >= 0; i--) {
          const add = list[i].width + (i < start - 1 ? 1 : 0);
          if (used + add > pageAvail && i < start - 1) break;
          used += add;
          cand = i;
        }
        prevOffset = Math.max(0, Math.min(cand, start - 1));
      }
    }
    parts.push(leftRendered);
    arrows.push({
      dir: 'left',
      startCol: curCol,
      endCol: Math.min(maxEndCol, curCol + leftW - 1),
      targetOffset: prevOffset,
    });
    curCol += leftW + 1;
  }

  for (let i = start; i < end; i++) {
    const it = list[i];
    parts.push(it.rendered);
    if (curCol <= maxEndCol) {
      visibleItems.push({
        item: it,
        startCol: curCol,
        endCol: Math.min(maxEndCol, curCol + it.width - 1),
      });
    }
    curCol += it.width + 1;
  }

  if (end < n) {
    const nextOffset = Math.max(start + 1, Math.min(end, maxScrollStart));
    parts.push(rightRendered);
    if (curCol <= maxEndCol) {
      arrows.push({
        dir: 'right',
        startCol: curCol,
        endCol: Math.min(maxEndCol, curCol + rightW - 1),
        targetOffset: nextOffset,
      });
    }
  }

  return { text: truncateVisible(parts.join(' '), budget), visibleItems, arrows };
}
