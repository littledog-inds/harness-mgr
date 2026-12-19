// All widths are terminal cells. Include gutters in the budget, never in the usable minimum.
export const BREAKPOINTS = Object.freeze({ minimum: 60, standard: 80, split: 104, threePane: 128 });
export const MIN_WIDTH = Object.freeze({ name: 18, doctorTitle: 28, inspector: 36 });

// Icon, space, SKILL and a gutter.
export const TYPE_WIDTH = 8;

export function installedColumns(innerW, cbW) {
  const typeW = TYPE_WIDTH;
  const available = innerW - 3 - cbW - typeW;
  const nameMin = MIN_WIDTH.name + 1;
  const verW = Math.min(10, Math.floor((available - nameMin - 10) / 2));
  const remaining = available - 2 * verW;
  const stW = Math.min(16, remaining - nameMin);
  const space = remaining - stW;
  const showSource = space >= 33;
  const nameW = showSource ? Math.min(40, space - 10) : space;
  return { typeW, verW, latW: verW, nameW, stW, showSource, srcW: space - nameW };
}

export function doctorColumns(innerW, prefixW) {
  const sevW = 10;
  const space = innerW - prefixW - sevW - 1;
  const tierW = space >= MIN_WIDTH.doctorTitle + 10 ? 9 : 0;
  const subW = space >= MIN_WIDTH.doctorTitle + 24 ? 13 : 0;
  const titleW = space - (tierW ? tierW + 1 : 0) - (subW ? subW + 1 : 0);
  return [sevW, titleW, tierW, subW];
}
