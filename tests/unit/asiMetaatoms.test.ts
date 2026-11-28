import { describe, expect, it } from 'vitest';
import { Silicon_Dispersion } from '@/lib/optics/materials';
import { ASI_UNIT_CELL_TABLE } from '@/lib/optics/asiUnitCellTable';
import { ASI_FIN_CELL_TABLE } from '@/lib/optics/asiFinCellTable';
import { phaseResponse, queryUnitCellLUT, targetPhaseToDiameter } from '@/lib/optics/rcwaLut';
import { pbResponse } from '@/lib/optics/finLut';
import { librarySupport, defaultOrthogonalDesign } from '@/lib/optics/metasurface';
import { vectorDiagnostics } from '@/lib/optics/vectorDevice';
import { cabs2, Stokes } from '@/lib/optics/polarization';
import { computeXY, computeXZ } from '@/lib/optics/propagation';
import { computeFarField, type FarFieldInput } from '@/lib/optics/farField';

const TAU = 2 * Math.PI;
const circularError = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

function orderEfficiency(designWavelengthUm: number, wavelengthUm: number, material: 'TiO2' | 'Si'): number {
  const { re, im } = phaseResponse(designWavelengthUm, wavelengthUm, material);
  let sr = 0;
  let si = 0;
  for (let b = 0; b < re.length; b++) {
    const phase = ((b + 0.5) / re.length) * TAU;
    sr += re[b] * Math.cos(phase) + im[b] * Math.sin(phase);
    si += im[b] * Math.cos(phase) - re[b] * Math.sin(phase);
  }
  return (sr ** 2 + si ** 2) / re.length ** 2;
}

describe('amorphous silicon (a-Si:H) dispersion', () => {
  it('matches PECVD a-Si:H optical constants at 1030 nm and stays pole-free across NIR', () => {
    const at1030 = Silicon_Dispersion.getRefractiveIndex(1030);
    expect(at1030.n).toBeGreaterThan(3.5);
    expect(at1030.n).toBeLessThan(3.65);
    expect(at1030.k).toBeLessThan(1e-4);

    // Smooth and finite around 1135 nm (no Sellmeier pole artifacts).
    const n1134 = Silicon_Dispersion.getRefractiveIndex(1134).n;
    const n1135 = Silicon_Dispersion.getRefractiveIndex(1135).n;
    const n1136 = Silicon_Dispersion.getRefractiveIndex(1136).n;
    expect(Number.isFinite(n1135)).toBe(true);
    expect(Math.abs(n1135 - n1134)).toBeLessThan(0.01);
    expect(Math.abs(n1136 - n1135)).toBeLessThan(0.01);

    const at532 = Silicon_Dispersion.getRefractiveIndex(532);
    expect(at532.k).toBeGreaterThan(0.3);
  });
});

describe('a-Si RCWA circular pillar library (1030 nm)', () => {
  it('contains only finite, passive entries', () => {
    expect(ASI_UNIT_CELL_TABLE.pitchNm).toBe(450);
    expect(ASI_UNIT_CELL_TABLE.heightNm).toBe(550);
    for (let i = 0; i < ASI_UNIT_CELL_TABLE.re.length; i++) {
      const re = ASI_UNIT_CELL_TABLE.re[i];
      const im = ASI_UNIT_CELL_TABLE.im[i];
      expect(Number.isFinite(re)).toBe(true);
      expect(Number.isFinite(im)).toBe(true);
      expect(re * re + im * im).toBeLessThanOrEqual(1.001);
    }
  });

  it('achieves high order efficiency at 1030 nm and drops off-design', () => {
    const at1030 = orderEfficiency(1.03, 1.03, 'Si');
    expect(at1030).toBeGreaterThan(0.85);
    expect(orderEfficiency(1.03, 0.532, 'Si')).toBeLessThan(0.3);
    expect(orderEfficiency(1.03, 1.55, 'Si')).toBeLessThan(at1030);
  });

  it('covers 2π phase with fabrication-feasible diameters at 1030 nm', () => {
    for (let i = 0; i < 64; i++) {
      const target = (i / 64) * TAU;
      const d = targetPhaseToDiameter(target, 1030, 550, 450, 'Si');
      const res = queryUnitCellLUT(d, 1030, 550, 450, 'Si');
      expect(res.fabFeasible).toBe(true);
      expect(circularError(res.phase, target)).toBeLessThan(0.5);
    }
  });
});

describe('a-Si RCWA rectangular nanofin library (1030 nm)', () => {
  it('is passive, finite, and satisfies exact 90-degree swap symmetry', () => {
    const nL = ASI_FIN_CELL_TABLE.lengthsNm.length;
    const nW = ASI_FIN_CELL_TABLE.widthsNm.length;
    expect(nL).toBe(nW);
    for (let i = 0; i < ASI_FIN_CELL_TABLE.longRe.length; i++) {
      const tL2 = ASI_FIN_CELL_TABLE.longRe[i] ** 2 + ASI_FIN_CELL_TABLE.longIm[i] ** 2;
      const tS2 = ASI_FIN_CELL_TABLE.shortRe[i] ** 2 + ASI_FIN_CELL_TABLE.shortIm[i] ** 2;
      expect(Number.isFinite(tL2)).toBe(true);
      expect(Number.isFinite(tS2)).toBe(true);
      expect((tL2 + tS2) / 2).toBeLessThanOrEqual(1.001);
    }
    const w1030 = ASI_FIN_CELL_TABLE.wavelengthsNm.indexOf(1030);
    expect(w1030).toBeGreaterThanOrEqual(0);
    const base = w1030 * nL * nW;
    for (let i = 0; i < nL; i++) {
      for (let j = 0; j < nW; j++) {
        const a = base + i * nW + j;
        const b = base + j * nW + i;
        expect(ASI_FIN_CELL_TABLE.longRe[a]).toBe(ASI_FIN_CELL_TABLE.shortRe[b]);
        expect(ASI_FIN_CELL_TABLE.longIm[a]).toBe(ASI_FIN_CELL_TABLE.shortIm[b]);
      }
    }
  });

  it('provides a near-unit-efficiency PB half-waveplate fin at 1030 nm', () => {
    const atDesign = pbResponse(1.03, 1.03, 'Si');
    expect(cabs2(atDesign.d)).toBeGreaterThan(0.85);
    expect(cabs2(pbResponse(1.03, 1.55, 'Si').d)).toBeLessThan(cabs2(atDesign.d));
  });

  it('focuses RCP->LCP and diverges LCP in PB mode at 1030 nm', () => {
    const RCP: Stokes = [1, 0, 0, 1];
    const LCP: Stokes = [1, 0, 0, -1];
    const base: FarFieldInput = {
      material: 'Si', pitchNm: 450, heightNm: 550,
      wavelength: 1.03, designWavelength: 1.03, focalLength: 25, diameter: 30,
      deflectionAngle: 0.35, topologicalCharge: 1,
      lens: true, deflect: false, vortex: false, hologram: false, mechanism: 'pb',
    };
    const rcp = computeXZ({ ...base, stokes: RCP, analyzer: 'lcp' }, 30, 60, 200, 120);
    const lcp = computeXZ({ ...base, stokes: LCP }, 30, 60, 200, 120);
    expect(rcp.peakV).toBeGreaterThan(20);
    expect(rcp.peakV).toBeLessThan(30);
    expect(lcp.peak).toBeLessThan(0.1 * rcp.peak);
  });
});

describe('1030 nm a-Si propagation and two-function library prediction', () => {
  it('focuses a dynamic a-Si metalens at 1030 nm near f = 25 µm with a diffraction-limited spot', () => {
    const lens: FarFieldInput = {
      material: 'Si', pitchNm: 450, heightNm: 550,
      wavelength: 1.03, designWavelength: 1.03, focalLength: 25, diameter: 30,
      deflectionAngle: 0.35, topologicalCharge: 1,
      lens: true, deflect: false, vortex: false, hologram: false,
    };
    const xz = computeXZ(lens, 6, 45, 121, 181);
    expect(Math.abs(xz.peakV - 25)).toBeLessThan(1.0);
    expect(Math.abs(xz.peakX)).toBeLessThan(0.15);

    const cut = computeXY(lens, 25, 4, 0.02, 201, 1);
    const vals = Array.from({ length: 201 }, (_, i) => cut.data[2 * i] ** 2 + cut.data[2 * i + 1] ** 2);
    const peak = vals.indexOf(Math.max(...vals));
    const half = vals[peak] / 2;
    let l = peak; while (l > 0 && vals[l] > half) l--;
    let r = peak; while (r < vals.length - 1 && vals[r] > half) r++;
    const fwhm = ((r - l) * 8) / 201;
    const na = Math.sin(Math.atan(15 / 25));
    expect(fwhm).toBeCloseTo((0.514 * 1.03) / na, 1);

    const far = computeFarField(lens, 64, 0.8);
    expect(far.intensity.length).toBe(64 * 64);
  });

  it('supports two-function orthogonal library predictions at 1030 nm', () => {
    expect(librarySupport(1.03, 1.03, 'Si', 450, 550)).toBeNull();
    const diag = vectorDiagnostics({
      material: 'Si', pitchNm: 450, heightNm: 550,
      wavelength: 1.03, designWavelength: 1.03, focalLength: 25, diameter: 20,
      deflectionAngle: 0.35, topologicalCharge: 1,
      lens: false, deflect: false, vortex: false, hologram: false,
      design: defaultOrthogonalDesign(), responseModel: 'library',
      stokes: [1, 0, 0, 1], analyzer: 'none',
    });
    expect(diag).toBeDefined();
    expect(diag!.transmission).toBeGreaterThan(0.7);
    expect(diag!.rmsJonesError).toBeLessThan(0.25);
  });
});
