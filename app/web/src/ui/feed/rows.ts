/**
 * Как разложить снимки по рядам: в ряду одна высота, поэтому она тем меньше, чем больше сумма пропорций. goal — сумма, при
 * которой ряд выглядит как надо; берётся разбиение, где все ряды ближе всего к ней. Поровну — первый снимок стоит один и крупно.
 * least — наименьшая доля ряда на снимок: у́же не видно ни снимка, ни подписи, и такой снимок уходит в другой ряд.
 * Снимков не больше шести (Files.tsx), так что вариантов — до тридцати двух.
 */
export function rowsOf(ratios: readonly number[], goal: number, least: number): number[][] {
  let best: number[][] = [], miss = Infinity;
  for (let cuts = 0; cuts < 2 ** (ratios.length - 1); cuts++) {
    const rows: number[][] = [[]];
    ratios.forEach((r, i) => {
      rows.at(-1)!.push(r);
      if (cuts & (1 << i)) rows.push([]);
    });
    const sums = rows.map((row) => row.reduce((a, b) => a + b, 0));
    if (rows.some((row, i) => Math.min(...row) < least * sums[i]!)) continue;
    const off = sums.reduce((all, sum) => all + (sum - goal) ** 2, 0);
    if (off < miss - 1e-6) (best = rows), (miss = off);
  }
  return best;
}
