export type MaterialId = 'TiO2' | 'Si';

export interface MetaatomLibrarySpec {
  id: MaterialId;
  label: string;
  shortLabel: string;
  substrate: string;
  designWavelengthUm: number;
  pitchNm: number;
  heightNm: number;
}

export const METAATOM_LIBRARIES: Record<MaterialId, MetaatomLibrarySpec> = {
  TiO2: {
    id: 'TiO2',
    label: 'TiO₂ on SiO₂ (532 nm)',
    shortLabel: 'TiO₂',
    substrate: 'SiO₂',
    designWavelengthUm: 0.532,
    pitchNm: 250,
    heightNm: 600,
  },
  Si: {
    id: 'Si',
    label: 'a-Si on SiO₂ (1030 nm)',
    shortLabel: 'a-Si',
    substrate: 'SiO₂',
    designWavelengthUm: 1.03,
    pitchNm: 450,
    heightNm: 550,
  },
};

export interface MaterialDispersion {
  getRefractiveIndex(wavelengthNm: number): { n: number; k: number };
}

/**
 * Amorphous ALD TiO2: the Devore rutile dispersion scaled so n(633 nm) = 2.41, a measured ALD
 * value. ALD index depends on process (reports span roughly 2.1-2.7), so this is representative,
 * not a specific film. The absorption tail is an illustrative Urbach edge, not fitted data.
 * Keep in sync with tools/rcwa/generate_unit_cell_table.py.
 */
export const TiO2_Dispersion: MaterialDispersion = {
  getRefractiveIndex(lambdaNm: number): { n: number; k: number } {
    const lamUm = Math.max(0.35, lambdaNm / 1000.0);
    const rutile2 = 5.913 + 0.2441 / (lamUm * lamUm - 0.0803);
    const n = Math.sqrt(1 + 0.847 * (rutile2 - 1));
    const k = 0.08 * Math.exp(-(lamUm - 0.38) / 0.02);
    return { n, k };
  }
};

/**
 * Jellison-Modine Tauc-Lorentz dispersion model for PECVD hydrogenated amorphous silicon (a-Si:H).
 * Pole-free and Kramers-Kronig consistent across 350-2000+ nm:
 * n(1030 nm) ~ 3.564 (k = 0), n(1550 nm) ~ 3.452 (k = 0), interband absorption below ~775 nm.
 * Keep in sync with tools/rcwa/generate_asi_unit_cell_table.py.
 */
export const Silicon_Dispersion: MaterialDispersion = {
  getRefractiveIndex(lambdaNm: number): { n: number; k: number } {
    const lamUm = Math.max(0.35, lambdaNm / 1000.0);
    const A = 175.0;
    const E0 = 3.60;
    const C = 2.25;
    const Eg = 1.60;
    const epsInf = 1.0;
    const E = 1.239841984 / lamUm;

    const eps2 = E > Eg
      ? (A * E0 * C * (E - Eg) ** 2) / (E * ((E * E - E0 * E0) ** 2 + C * C * E * E))
      : 0.0;

    const aLn = (Eg * Eg - E0 * E0) * E * E + Eg * Eg * C * C - E0 * E0 * (E0 * E0 + 3 * Eg * Eg);
    const aAtan = (E * E - E0 * E0) * (E0 * E0 + Eg * Eg) + Eg * Eg * C * C;
    const alpha = Math.sqrt(4 * E0 * E0 - C * C);
    const gamma = Math.sqrt(E0 * E0 - (C * C) / 2);
    const zeta4 = (E * E - gamma * gamma) ** 2 + (alpha * alpha * C * C) / 4;

    const t1 = ((A * C * aLn) / (2 * Math.PI * zeta4 * alpha * E0)) *
      Math.log((E0 * E0 + Eg * Eg + alpha * Eg) / (E0 * E0 + Eg * Eg - alpha * Eg));
    const t2 = -((A * aAtan) / (Math.PI * zeta4 * E0)) *
      (Math.PI - Math.atan((2 * Eg + alpha) / C) + Math.atan((-2 * Eg + alpha) / C));
    const t3 = ((2 * A * E0 * Eg * (E * E - gamma * gamma)) / (Math.PI * zeta4 * alpha)) *
      (Math.PI + 2 * Math.atan((2 * (gamma * gamma - Eg * Eg)) / (alpha * C)));

    let eps1 = epsInf + t1 + t2 + t3;
    if (Math.abs(E - Eg) > 1e-9) {
      const t4 = -((A * E0 * C * (E * E + Eg * Eg)) / (Math.PI * zeta4 * E)) *
        Math.log(Math.abs(E - Eg) / (E + Eg));
      const t5 = ((2 * A * E0 * C * Eg) / (Math.PI * zeta4)) *
        Math.log((Math.abs(E - Eg) * (E + Eg)) / Math.sqrt((E0 * E0 - Eg * Eg) ** 2 + Eg * Eg * C * C));
      eps1 += t4 + t5;
    }

    const r = Math.hypot(eps1, eps2);
    const n = Math.sqrt((r + eps1) / 2);
    const k = Math.sqrt(Math.max(0, (r - eps1) / 2));
    return { n, k };
  }
};

/**
 * Malitson Sellmeier model for fused silica (SiO2) substrate.
 * n ~ 1.45 across the visible-to-NIR spectrum.
 */
export const SiO2_Dispersion: MaterialDispersion = {
  getRefractiveIndex(lambdaNm: number): { n: number; k: number } {
    const lamUm = Math.max(0.2, lambdaNm / 1000.0);
    const lam2 = lamUm * lamUm;
    const n2 = 1.0 +
      (0.6961663 * lam2) / (lam2 - 0.0684043 ** 2) +
      (0.4079426 * lam2) / (lam2 - 0.1162414 ** 2) +
      (0.8974794 * lam2) / (lam2 - 9.896161 ** 2);
    const n = Math.sqrt(Math.max(1.0, n2));
    return { n, k: 0.0 };
  }
};
