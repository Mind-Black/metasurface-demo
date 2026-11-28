import { FIN_CELL_TABLE } from './finCellTable';
import { ASI_FIN_CELL_TABLE } from './asiFinCellTable';
import type { MaterialId } from './materials';
import type { Complex } from './polarization';

interface FinCellTable {
  readonly pitchNm: number;
  readonly heightNm: number;
  readonly lengthsNm: readonly number[];
  readonly widthsNm: readonly number[];
  readonly wavelengthsNm: readonly number[];
  readonly longRe: readonly number[];
  readonly longIm: readonly number[];
  readonly shortRe: readonly number[];
  readonly shortIm: readonly number[];
}

const FIN_CELL_TABLES: Record<MaterialId, FinCellTable> = {
  TiO2: FIN_CELL_TABLE,
  Si: ASI_FIN_CELL_TABLE,
};

export interface FinResponse {
  lengthNm: number;
  widthNm: number;
  tL: Complex;   // long-axis transmission
  tS: Complex;   // short-axis transmission
  c: Complex;    // (tL + tS)/2: co-polarized leakage amplitude
  d: Complex;    // (tL − tS)/2: helicity-converted (PB) amplitude
}

const designs = new Map<string, number>();
const responses = new Map<string, FinResponse>();

/** Fin `g` (index l * nW + k) at wavelength λ [nm], linear in λ between table rows, clamped at the ends. */
function finAt(g: number, wavelengthNm: number, material: MaterialId = 'TiO2'): { tL: Complex; tS: Complex } {
  const table = FIN_CELL_TABLES[material];
  const nL = table.lengthsNm.length;
  const nW = table.widthsNm.length;
  const lams = table.wavelengthsNm;
  const clamped = Math.max(lams[0], Math.min(lams[lams.length - 1], wavelengthNm));
  let w = 0;
  while (w < lams.length - 2 && lams[w + 1] < clamped) w++;
  const u = (clamped - lams[w]) / (lams[w + 1] - lams[w]);
  const a = w * nL * nW + g;
  const b = (w + 1) * nL * nW + g;
  const mix = (src: readonly number[]) => (1 - u) * src[a] + u * src[b];
  return {
    tL: { re: mix(table.longRe), im: mix(table.longIm) },
    tS: { re: mix(table.shortRe), im: mix(table.shortIm) },
  };
}

/** The tabulated fin with the highest helicity conversion |d|² at the design wavelength. */
function designFin(designWavelengthNm: number, material: MaterialId = 'TiO2'): number {
  const key = `${material}|${designWavelengthNm}`;
  let best = designs.get(key);
  if (best !== undefined) return best;
  const table = FIN_CELL_TABLES[material];
  const count = table.lengthsNm.length * table.widthsNm.length;
  best = 0;
  let value = -1;
  for (let g = 0; g < count; g++) {
    const { tL, tS } = finAt(g, designWavelengthNm, material);
    const v = (tL.re - tS.re) ** 2 + (tL.im - tS.im) ** 2;
    if (v > value) { value = v; best = g; }
  }
  designs.set(key, best);
  return best;
}

/** Response at λ of the fin chosen for the design wavelength λ₀ (both in µm). */
export function pbResponse(designWavelengthUm: number, wavelengthUm: number, material: MaterialId = 'TiO2'): FinResponse {
  const key = `${material}|${designWavelengthUm}|${wavelengthUm}`;
  let result = responses.get(key);
  if (result) return result;
  const table = FIN_CELL_TABLES[material];
  const nW = table.widthsNm.length;
  const g = designFin(Math.round(designWavelengthUm * 1000), material);
  const { tL, tS } = finAt(g, wavelengthUm * 1000, material);
  result = {
    lengthNm: table.lengthsNm[Math.floor(g / nW)],
    widthNm: table.widthsNm[g % nW],
    tL, tS,
    c: { re: (tL.re + tS.re) / 2, im: (tL.im + tS.im) / 2 },
    d: { re: (tL.re - tS.re) / 2, im: (tL.im - tS.im) / 2 },
  };
  if (responses.size >= 128) responses.clear();
  responses.set(key, result);
  return result;
}

export const FIN_HEIGHT_NM = FIN_CELL_TABLE.heightNm;
export const FIN_TABLE_SIZE = { lengths: FIN_CELL_TABLE.lengthsNm, widths: FIN_CELL_TABLE.widthsNm, wavelengths: FIN_CELL_TABLE.wavelengthsNm };
