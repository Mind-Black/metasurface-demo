import { opticsStore, OpticsState, DeviceType, RenderMode, ActiveGradients, MAX_HOLOGRAM_ITERATIONS, MaterialType } from '@/lib/store/useOpticsStore';
import { METAATOM_LIBRARIES } from '@/lib/optics/materials';
import { WavefieldRenderer } from './WavefieldCanvas';
import { NanostructureLatticeViewer } from './NanostructureLattice';
import { XYProfileRenderer } from './XYProfileCanvas';
import { FarFieldRenderer } from './FarFieldCanvas';
import {
  getDemonstrationIntensityScale,
  formatIntensityValue,
  IntensityScaleRange,
  calculateDeflectionAngle,
  calculateChromaticFocalShift,
  calculateAxiconDepthOfFocus,
  calculateBesselSpotFWHM,
  calculateAxiconPeriod,
} from '@/lib/optics/phaseProfiles';
import { deviceFromState, fieldClient } from '@/lib/optics/fieldClient';
import { pbResponse } from '@/lib/optics/finLut';
import { Analyzer, cabs2, ellipseFromStokes, jonesFromStokes, PhaseMechanism, Stokes, stokesFromEllipse } from '@/lib/optics/polarization';
import { MetasurfaceControls } from './MetasurfaceControls';
import { designKey } from '@/lib/optics/metasurface';

/** Input polarization presets as (ψ, χ) in degrees. */
const POLARIZATION_PRESETS: Record<string, [number, number]> = {
  rcp: [0, 45], lcp: [0, -45], h: [0, 0], v: [90, 0], d: [45, 0], a: [-45, 0],
};

/** SVG path of the field tip Re[(Ex, Ey)·e^{−iωt}] over one period (y up), and an arrow along the motion. */
export function polarizationEllipsePath(stokes: Stokes, radius = 26): { trace: string; arrow: string } {
  const { ex, ey } = jonesFromStokes(stokes);
  const at = (t: number): [number, number] => [
    radius * (ex.re * Math.cos(t) + ex.im * Math.sin(t)),
    -radius * (ey.re * Math.cos(t) + ey.im * Math.sin(t)),
  ];
  const points: string[] = [];
  for (let i = 0; i <= 64; i++) {
    const [x, y] = at((i / 64) * 2 * Math.PI);
    points.push(`${i ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`);
  }
  const [x0, y0] = at(Math.PI / 2 - 0.25);
  const [x1, y1] = at(Math.PI / 2);
  const len = Math.hypot(x1 - x0, y1 - y0) || 1;
  const ux = (x1 - x0) / len;
  const uy = (y1 - y0) / len;
  const head = 6;
  const arrow = `M${(x1 - head * ux - head * 0.6 * uy).toFixed(2)},${(y1 - head * uy + head * 0.6 * ux).toFixed(2)}`
    + `L${x1.toFixed(2)},${y1.toFixed(2)}`
    + `L${(x1 - head * ux + head * 0.6 * uy).toFixed(2)},${(y1 - head * uy - head * 0.6 * ux).toFixed(2)}`;
  return { trace: `${points.join('')}Z`, arrow };
}

export class DualViewport {
  private container: HTMLElement;
  private wavefieldRenderer: WavefieldRenderer | null = null;
  private latticeViewer: NanostructureLatticeViewer | null = null;
  private xyRenderer: XYProfileRenderer | null = null;
  private farFieldRenderer: FarFieldRenderer | null = null;
  private syncFrame: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  /** Canvas sizes from the ResizeObserver, so the scale rulers never force a layout. */
  private canvasSizes = new Map<Element, { w: number; h: number }>();
  private unsubscribe: (() => void) | null = null;
  private focusZ: number | null = null;
  private metasurfaceControls: MetasurfaceControls | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    this.render();
    this.initComponents();
    this.attachEventListeners();
  }

  public static getTemplate(): string {
    // Raw, so the LaTeX in the math labels keeps its backslashes (\lambda, \Phi, \text{...}).
    return String.raw`
      <div class="dual-viewport-root">
        <!-- Sticky Header Controls Bar -->
        <header class="viewport-toolbar">
          <div class="toolbar-section">
            <span class="toolbar-title">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="m4.93 4.93 4.24 4.24"/><path d="m14.83 9.17 4.24-4.24"/><path d="m14.83 14.83 4.24 4.24"/><path d="m9.17 14.83-4.24 4.24"/></svg>
              Metasurface Visualizer
            </span>

          </div>

          <div class="toolbar-section">
            <!-- Action buttons -->
            <button class="icon-btn" id="btn-toggle-play" title="Play / Pause Animation" aria-label="Pause Animation">
              <svg id="icon-pause" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
              <svg id="icon-play" class="hidden" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            </button>

          </div>
        </header>

        <div class="viewport-workspace">
          <div class="viewport-main">
            <div class="mobile-viewport-tabs" role="tablist" aria-label="Visualization">
              <button type="button" id="tab-lattice" role="tab" aria-selected="true" aria-controls="lattice-card" data-viewport-tab="lattice-card" class="active">Lattice</button>
              <button type="button" id="tab-wavefield" role="tab" aria-selected="false" aria-controls="wavefield-card" data-viewport-tab="wavefield-card" tabindex="-1">Wavefield</button>
              <button type="button" id="tab-xy" role="tab" aria-selected="false" aria-controls="xy-card" data-viewport-tab="xy-card" tabindex="-1">XY Profile</button>
              <button type="button" id="tab-farfield" role="tab" aria-selected="false" aria-controls="farfield-card" data-viewport-tab="farfield-card" tabindex="-1">Far Field</button>
            </div>

            <!-- Viewports Split Screen -->
            <div class="split-viewports">
          <!-- Left: 3D Nanostructure Lattice View -->
          <div class="viewport-card mobile-active" id="lattice-card">
            <div class="viewport-header-badge">
              <span class="badge-label">3D Nanostructure Lattice</span>
              <span class="badge-info"><span id="lattice-pitch">250</span> nm pitch · <span id="lattice-material">TiO₂</span> · D = <span id="lattice-diameter">30.0</span> µm</span>
            </div>
            <div class="viewport-actions"><button class="icon-btn" id="btn-reset-cam" title="Reset 3D Camera" aria-label="Reset Camera">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
            </button></div>
            <div class="canvas-wrapper" id="lattice-container">
              <canvas id="lattice-canvas"></canvas>
              <div class="lattice-phase-inset" aria-label="Lattice phase map">
                <span>Phase map</span>
                <canvas id="lattice-phase-map" width="128" height="128" role="img" aria-label="Ideal design phase across the circular aperture, from 0 to 2 pi"></canvas>
                <div class="lattice-phase-scale"><span>0</span><span>Phase</span><span>2π</span></div>
                <div class="lattice-phase-channel" role="group" aria-label="Phase map profile">
                  <button type="button" class="active" data-phase-map-channel="0" aria-pressed="true">Profile 1</button>
                  <button type="button" data-phase-map-channel="1" aria-pressed="false">Profile 2</button>
                </div>
                <span class="lattice-phase-axes">+y ↑ · +x →</span>
              </div>
            </div>
          </div>

          <!-- Right: 2D Wavefield Cross-Section -->
          <div class="viewport-card" id="wavefield-card">
            <div class="viewport-header-badge">
              <span class="badge-label">Wavefield Cross-Section</span>
              <span class="badge-info">Pillar field, y = 0 slice</span>
            </div>

            <div class="viewport-actions"><button class="icon-btn" id="btn-toggle-rays" title="Toggle Geometric Rays Overlay" aria-label="Toggle Rays">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/><path d="m20 16-4-4 4-4"/><path d="m4 8 4 4-4 4"/></svg>
            </button></div>
            ${DualViewport.renderModeSelector('Wavefield')}

            <div class="segmented-control viewport-zoom" role="group" aria-label="Wavefield zoom">
              <span class="viewport-zoom-label">Zoom</span>
              <button type="button" class="seg-btn active" data-xz-zoom="1" aria-pressed="true">1×</button>
              <button type="button" class="seg-btn" data-xz-zoom="2" aria-pressed="false">2×</button>
              <button type="button" class="seg-btn" data-xz-zoom="5" aria-pressed="false">5×</button>
            </div>
            <!-- Physical Spatial Scale Ruler -->
            <div class="wavefield-scale-ruler" id="wavefield-scale-ruler" title="Wavefield spatial scale">
              <div class="scale-ruler-bar" id="scale-ruler-bar"></div>
              <span class="scale-ruler-label" id="wavefield-scale-label">10 µm</span>
            </div>

            <div class="canvas-wrapper" id="wavefield-container">
              <canvas id="wavefield-canvas"></canvas>
            </div>
          </div>

          <!-- Panel 3: Transverse XY Profile Slice View (or Inset PiP) -->
          <div class="viewport-card" id="xy-card">
            <div class="viewport-header-badge">
              <span class="badge-label">Transverse XY Profile</span>
              <span class="badge-info">Plane <span class="math-tex">z = </span><span id="xy-badge-z-val">25.0</span> µm</span>
            </div>

            ${DualViewport.renderModeSelector('XY profile')}

            <div class="segmented-control viewport-zoom" role="group" aria-label="XY profile zoom">
              <span class="viewport-zoom-label">Zoom</span>
              <button type="button" class="seg-btn active" data-xy-zoom="1" aria-pressed="true">1×</button>
              <button type="button" class="seg-btn" data-xy-zoom="2" aria-pressed="false">2×</button>
              <button type="button" class="seg-btn" data-xy-zoom="5" aria-pressed="false">5×</button>
            </div>

            <!-- Physical Spatial Scale Ruler for Transverse XY Profile -->
            <div class="xy-scale-ruler" id="xy-scale-ruler" title="Transverse spatial scale">
              <div class="xy-scale-ruler-bar" id="xy-scale-ruler-bar"></div>
              <span class="xy-scale-ruler-label" id="xy-scale-ruler-label">10 µm</span>
            </div>

            <div class="canvas-wrapper" id="xy-container">
              <canvas id="xy-profile-canvas"></canvas>
            </div>
          </div>
          <!-- Panel 4: Far-field (Fourier transform of the aperture field) -->
          <div class="viewport-card" id="farfield-card">
            <div class="viewport-header-badge">
              <span class="badge-label">Far-Field (Fourier Transform)</span>
              <span class="badge-info" title="Fraunhofer far-field of the pillar lattice = 2D Fourier transform; sinθ = λ·f. Dashed circle: sinθ = 1, beyond it light is evanescent.">FT{E} vs. sin θ</span>
            </div>
            <div class="segmented-control farfield-render-mode" role="tablist" aria-label="Far-field render mode">
              <button type="button" class="seg-btn active" data-render="field" role="tab" aria-selected="true">Wave</button>
              <button type="button" class="seg-btn" data-render="intensity" role="tab" aria-selected="false">Intensity</button>
              <button type="button" class="seg-btn" data-render="phase" role="tab" aria-selected="false">Phase</button>
            </div>
            <div class="segmented-control farfield-scale-toggle hidden" role="tablist" aria-label="Far-field intensity scale">
              <button class="seg-btn active" data-ff-scale="linear" role="tab" aria-selected="true">Linear</button>
              <button class="seg-btn" data-ff-scale="log" role="tab" aria-selected="false">Log</button>
            </div>
            <div class="segmented-control viewport-zoom farfield-zoom-toggle" role="group" aria-label="Far-field angular range">
              <span class="viewport-zoom-label">Zoom</span>
              <button class="seg-btn active" aria-pressed="true" data-ff-zoom="1" title="Full range sin θ ∈ [-1, 1]">1×</button>
              <button class="seg-btn" aria-pressed="false" data-ff-zoom="0.5" title="sin θ ∈ [-0.5, 0.5]">2×</button>
              <button class="seg-btn" aria-pressed="false" data-ff-zoom="0.25" title="sin θ ∈ [-0.25, 0.25]">4×</button>
              <button class="seg-btn" aria-pressed="false" data-ff-zoom="0.125" title="sin θ ∈ [-0.125, 0.125]">8×</button>
              <button class="seg-btn" aria-pressed="false" data-ff-zoom="0.0625" title="sin θ ∈ [-0.0625, 0.0625]">16×</button>
            </div>
            <div class="canvas-wrapper" id="farfield-container">
              <canvas id="farfield-canvas"></canvas>
            </div>
          </div>

        </div>

        <div class="viewport-control-dock">
            <!-- XY slice controls -->
            <div class="xy-profile-controls-overlay" id="xy-controls-overlay" role="region" aria-label="Transverse Slice Controls">
              <div class="xy-controls-row">
                <div class="xy-probe-scrub-group">
                  <label for="xy-probe-slider" class="xy-ctrl-label">XY probe <span class="math-tex">z</span>:</label>
                  <input
                    type="range"
                    id="xy-probe-slider"
                    class="xy-probe-slider"
                    min="0"
                    max="60"
                    step="0.5"
                    value="25"
                    aria-label="Probe Z coordinate in micrometers"
                  />
                  <span class="xy-probe-val-text" id="xy-probe-val-display">25.0 µm</span>
                </div>

                <!-- View Mode Toggle: 3-Panel Split vs Picture-in-Picture Inset -->
                <button class="xy-mode-toggle-btn" id="btn-toggle-xy-mode" title="Toggle 3-Panel Split vs Inset Picture-in-Picture">
                  <svg class="icon-split-view" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/></svg>
                  <span id="xy-mode-btn-text">Inset</span>
                </button>
              </div>

              <!-- Quick snap buttons & Zoom level -->
              <div class="xy-quick-row">
                <div class="xy-snap-chips">
                  <button type="button" class="xy-snap-chip" data-snap-z="0" title="Snap to Metasurface Substrate (z = 0)">z = 0</button>
                  <button type="button" class="xy-snap-chip active" data-snap-z="focal" title="Snap to the brightest focus">z = f</button>
                  <button type="button" class="xy-snap-chip" data-snap-z="50" title="Snap to z = 50 µm. This is still the near field: the Fraunhofer distance 2D²/λ is thousands of micrometers.">z = 50µm</button>
                </div>
              </div>
            </div>

          <!-- Shared Intensity Max Display Slider (drives both XZ and XY views) -->
          <div class="wavefield-intensity-panel hidden" id="wavefield-intensity-panel" role="region" aria-label="Intensity Scale Controls (XZ and XY views)">
            <div class="intensity-panel-header">
              <span class="intensity-label">Max Display <span class="math-tex">|E|²</span> (XZ + XY):</span>
              <span class="intensity-value-display" id="intensity-max-display">4.61</span>
            </div>
            <div class="intensity-slider-row">
              <input
                type="range"
                id="slider-intensity-max"
                class="intensity-range-slider"
                min="0.23"
                max="9.45"
                step="0.092"
                value="4.61"
                aria-label="Adjust maximum displayed intensity for both views"
              />
            </div>
            <div class="slider-ticks" id="intensity-slider-ticks">
              <span id="intensity-tick-min">0.23</span>
              <span id="intensity-tick-mid" class="clickable-tick" title="Click to reset to nominal peak intensity">Peak: 4.61</span>
              <span id="intensity-tick-max">9.45</span>
            </div>
            <div class="intensity-scale-bar" title="Inferno colormap normalization [0, Max]">
              <span class="scale-min">0</span>
              <div class="inferno-gradient-bar"></div>
              <span class="scale-max" id="intensity-scale-max">4.61</span>
            </div>
          </div>
          <div class="wavefield-intensity-panel fft-intensity-panel hidden" id="fft-intensity-panel" role="region" aria-label="Far-field intensity range">
            <div class="intensity-panel-header">
              <label class="intensity-label" for="fft-intensity-max">FFT intensity max (relative to peak)</label>
              <span class="intensity-value-display" id="fft-intensity-value">1.00</span>
            </div>
            <div class="intensity-slider-row">
              <input type="range" id="fft-intensity-max" class="intensity-range-slider" min="0.01" max="1" step="0.01" value="1" aria-label="Far-field maximum displayed intensity relative to peak" />
            </div>
            <div class="slider-ticks"><span>0.01</span><span>1.00</span></div>
            <div class="intensity-scale-bar" title="Inferno colormap normalization [0, Max]">
              <span class="scale-min">0</span><div class="inferno-gradient-bar"></div><span class="scale-max" id="fft-scale-max">1.00</span>
            </div>
          </div>
        </div>
          </div>

        <!-- Demonstration Sliders & Interactive Parameters Side Panel -->
        <div class="viewport-controls-shell">
        <aside class="viewport-controls-panel" id="viewport-controls-panel" aria-label="Demonstration Parameters">
          <div class="panel-header">
            <div class="panel-header-left">
              <span class="panel-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/>
                  <line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/>
                  <line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/>
                  <line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>
                </svg>
                Demonstration Controls
              </span>
              <span class="panel-mode-tag" id="demo-mode-tag">Metalens Parameters</span>
            </div>
          </div>

          <div id="metasurface-controls-host"></div>

          <!-- Multi-Gradient Superposition Combiner Bar -->
          <div class="multi-gradient-section" id="multi-gradient-section">
            <div class="multi-gradient-header">
              <div class="multi-gradient-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                  <circle cx="12" cy="12" r="9"/>
                  <line x1="12" y1="8" x2="12" y2="16"/>
                  <line x1="8" y1="12" x2="16" y2="12"/>
                </svg>
                Phase Gradient Superposition <span class="math-tex">(\Phi_{\text{total}} = \sum \Phi_i)</span>:
              </div>
            </div>

            <!-- Active Gradient Toggle Chips -->
            <div class="gradient-toggles-bar" role="group" aria-label="Toggle Active Phase Gradients">
              <button type="button" class="gradient-toggle-btn active" data-gradient="lens">
                <span class="grad-check">✓</span> Lens Focus <span class="math-tex">(\Phi_{\text{lens}})</span>
              </button>
              <button type="button" class="gradient-toggle-btn" data-gradient="deflect">
                <span class="grad-check">+</span> Beam Deflection <span class="math-tex">(\Phi_{\text{deflect}})</span>
              </button>
              <button type="button" class="gradient-toggle-btn" data-gradient="vortex">
                <span class="grad-check">+</span> Optical Vortex <span class="math-tex">(\Phi_{\text{vortex}})</span>
              </button>
              <button type="button" class="gradient-toggle-btn" data-gradient="axicon">
                <span class="grad-check">+</span> Axicon <span class="math-tex">(\Phi_{\text{axicon}})</span>
              </button>
              <button type="button" class="gradient-toggle-btn" data-gradient="hologram">
                <span class="grad-check">+</span> CGH Hologram <span class="math-tex">(\Phi_{\text{holo}})</span>
              </button>
            </div>

            <!-- Instant Preset Combination Chips -->
            <div class="gradient-presets-bar">
              <span class="presets-label">Demonstration Presets:</span>
              <button type="button" class="gradient-preset-chip active" data-preset="single-lens">Metalens</button>
              <button type="button" class="gradient-preset-chip" data-preset="single-deflect">Deflector</button>
              <button type="button" class="gradient-preset-chip" data-preset="single-vortex">Vortex Singlet</button>
              <button type="button" class="gradient-preset-chip" data-preset="single-axicon">Axicon</button>
              <button type="button" class="gradient-preset-chip" data-preset="single-hologram">Hologram</button>
              <button type="button" class="gradient-preset-chip" data-preset="offaxis-lens">Off-Axis Metalens (Lens + Deflect)</button>
              <button type="button" class="gradient-preset-chip" data-preset="focused-vortex">Focused Vortex (Lens + OAM)</button>
              <button type="button" class="gradient-preset-chip" data-preset="steered-vortex">Steered Vortex (Deflect + OAM)</button>
              <button type="button" class="gradient-preset-chip" data-preset="offaxis-vortex">Off-Axis Vortex (Lens + Deflect + OAM)</button>
              <button type="button" class="gradient-preset-chip" data-preset="bessel-vortex">Higher-Order Bessel (Axicon + OAM)</button>
              <button type="button" class="gradient-preset-chip" data-preset="ring-focus">Ring Focus (Lens + Axicon)</button>
            </div>
          </div>

          <!-- Phase mechanism and polarization -->
          <div class="multi-gradient-section polarization-section" id="polarization-section">
            <div class="multi-gradient-header">
              <div class="multi-gradient-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                  <ellipse cx="12" cy="12" rx="9" ry="5" transform="rotate(-30 12 12)"/>
                </svg>
                Phase Mechanism &amp; Polarization
              </div>
              <div class="segmented-control" role="group" aria-label="Phase mechanism">
                <button type="button" class="seg-btn active" data-mechanism="dynamic" aria-pressed="true" title="Circular pillars: the phase delay depends on diameter">Dynamic phase</button>
                <button type="button" class="seg-btn" data-mechanism="pb" aria-pressed="false" title="Identical rotated nanofins: Pancharatnam–Berry (geometric) phase">PB phase</button>
              </div>
            </div>
            <details id="legacy-polarization-help" class="metasurface-help">
              <summary>Learn more about polarization</summary>
              <div class="demo-helper-note" id="pol-mechanism-note"></div>
              <div class="demo-helper-note" id="pol-fin-readout"></div>
            </details>
            <div class="polarization-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <span class="demo-label">Input polarization:</span>
                  <span id="pol-stokes" class="demo-val" title="Normalized Stokes parameters (S₁, S₂, S₃); S₃ &gt; 0 is RCP"></span>
                </div>
                <div class="demo-presets-row" role="group" aria-label="Input polarization presets">
                  <button type="button" class="demo-chip" data-pol="rcp" title="Right circular (IEEE: clockwise viewed from the source, S₃ = +1)">RCP</button>
                  <button type="button" class="demo-chip" data-pol="lcp" title="Left circular (S₃ = −1)">LCP</button>
                  <button type="button" class="demo-chip" data-pol="h">H</button>
                  <button type="button" class="demo-chip" data-pol="v">V</button>
                  <button type="button" class="demo-chip" data-pol="d">+45°</button>
                  <button type="button" class="demo-chip" data-pol="a">−45°</button>
                </div>
                <div class="polarization-sliders">
                  <div class="polarization-slider">
                    <label for="pol-slider-psi" class="demo-label">Orientation <span class="math-tex">\psi</span> <span id="pol-label-psi" class="demo-val">0°</span></label>
                    <input type="range" id="pol-slider-psi" class="demo-slider-input" min="-90" max="90" step="1" value="0" aria-label="Polarization orientation">
                  </div>
                  <div class="polarization-slider">
                    <label for="pol-slider-chi" class="demo-label">Ellipticity <span class="math-tex">\chi</span> <span id="pol-label-chi" class="demo-val">45°</span></label>
                    <input type="range" id="pol-slider-chi" class="demo-slider-input" min="-45" max="45" step="1" value="45" aria-label="Polarization ellipticity">
                  </div>
                </div>
              </div>
              <figure class="polarization-glyph" title="Field tip over one period, looking back at the source (beam towards you), x right, y up">
                <svg viewBox="-34 -34 68 68" width="76" height="76" aria-hidden="true">
                  <line x1="-32" y1="0" x2="32" y2="0" class="pol-axis"/>
                  <line x1="0" y1="-32" x2="0" y2="32" class="pol-axis"/>
                  <path id="pol-ellipse" class="pol-trace" d=""/>
                  <path id="pol-arrow" class="pol-arrow" d=""/>
                </svg>
                <figcaption id="pol-handedness">RCP</figcaption>
              </figure>
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <span class="demo-label">Output analyzer (all field views):</span>
                </div>
                <div class="segmented-control analyzer-control" role="group" aria-label="Output analyzer">
                  <button type="button" class="seg-btn active" data-analyzer="none" aria-pressed="true" title="No analyzer: Intensity is the total |E|²; Wave and Phase show Eₓ">None</button>
                  <button type="button" class="seg-btn" data-analyzer="rcp" aria-pressed="false" title="Transmit only the RCP component">RCP</button>
                  <button type="button" class="seg-btn" data-analyzer="lcp" aria-pressed="false" title="Transmit only the LCP component">LCP</button>
                  <button type="button" class="seg-btn" data-analyzer="x" aria-pressed="false" title="Linear polarizer along x">X</button>
                  <button type="button" class="seg-btn" data-analyzer="y" aria-pressed="false" title="Linear polarizer along y">Y</button>
                  <button type="button" class="seg-btn" data-analyzer="channel1" aria-pressed="false" title="Analyze output channel 1">Channel 1</button>
                  <button type="button" class="seg-btn" data-analyzer="channel2" aria-pressed="false" title="Analyze output channel 2">Channel 2</button>
                </div>
              </div>
            </div>
          </div>

          <div class="demo-all-controls">
          <!-- Shared optical parameters -->
          <div class="demo-mode-panel" id="demo-controls-shared">
            <div class="demo-controls-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <span class="demo-label">Metaatom Library:</span>
                  <span id="demo-label-material" class="demo-val">TiO₂</span>
                </div>
                <div class="demo-btn-group" id="demo-material-picker" role="group" aria-label="Metaatom Material Library">
                  <button type="button" class="demo-toggle-btn active" data-demo-mat="TiO2" aria-pressed="true">TiO₂ (532 nm)</button>
                  <button type="button" class="demo-toggle-btn" data-demo-mat="Si" aria-pressed="false">a-Si (1030 nm)</button>
                </div>
                <div class="demo-helper-note" id="demo-material-note">
                  SiO₂ substrate · 250 nm pitch · 600 nm height · λ₀ = 532 nm
                </div>
              </div>

              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-diameter" class="demo-label">
                    <span>Aperture Diameter (<span class="math-tex">D</span>):</span>
                  </label>
                  <span id="demo-label-diameter" class="demo-val">30.0 µm</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-diameter"
                  class="demo-slider-input"
                  min="15"
                  max="50"
                  step="1"
                  value="30"
                  aria-label="Demonstration Aperture Diameter"
                />
                <div class="demo-presets-row">
                  <button type="button" class="demo-chip" data-demo-diam="20">D = 20 µm</button>
                  <button type="button" class="demo-chip active" data-demo-diam="30">D = 30 µm</button>
                  <button type="button" class="demo-chip" data-demo-diam="40">D = 40 µm</button>
                </div>
              </div>

              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-wavelength" class="demo-label">
                    <span>Wavelength (<span class="math-tex">\lambda</span>):</span>
                  </label>
                  <span id="demo-label-wavelength" class="demo-val">532 nm</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-wavelength"
                  class="demo-slider-input"
                  min="400"
                  max="1550"
                  step="10"
                  value="532"
                  aria-label="Demonstration Wavelength"
                />
                <div class="demo-presets-row">
                  <button type="button" class="demo-chip chip-wl-blue" data-demo-wl="400">400nm (Blue)</button>
                  <button type="button" class="demo-chip chip-wl-green active" data-demo-wl="532">532nm (Green)</button>
                  <button type="button" class="demo-chip chip-wl-red" data-demo-wl="650">650nm (Red)</button>
                  <button type="button" class="demo-chip chip-wl-nir" data-demo-wl="1030">1030nm (NIR)</button>
                  <button type="button" class="demo-chip chip-wl-nir" data-demo-wl="1550">1550nm (NIR)</button>
                </div>
              </div>
            </div>
          </div>

          <!-- 1. Metalens Mode Controls -->
          <div class="demo-mode-panel" id="demo-controls-metalens">
            <div class="demo-controls-grid">
              <!-- Focal Length Slider & Manual Input -->
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-focal" class="demo-label">
                    <span>Paraxial Focal Length at Current Wavelength (<span class="math-tex">f</span>):</span>
                  </label>
                  <span id="demo-label-focal" class="demo-val">25.0 µm</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-focal"
                  class="demo-slider-input"
                  min="-45"
                  max="45"
                  step="any"
                  value="25"
                  aria-label="Demonstration Focal Length"
                />
                <div class="demo-number-row">
                  <label for="demo-input-focal" class="demo-number-label">Manual <span class="math-tex">f</span>:</label>
                  <span class="demo-number-field">
                    <input
                      type="number"
                      id="demo-input-focal"
                      class="demo-number-input"
                      step="any"
                      value="25"
                      aria-label="Manual Focal Length in micrometers"
                    />
                    <small>µm</small>
                  </span>
                </div>
                <div class="demo-presets-row">
                  <button type="button" class="demo-chip" data-demo-focal="-25">Negative (-25 µm)</button>
                  <button type="button" class="demo-chip" data-demo-focal="15">Short (15 µm)</button>
                  <button type="button" class="demo-chip active" data-demo-focal="25">Nominal (25 µm)</button>
                  <button type="button" class="demo-chip" data-demo-focal="38">Long (38 µm)</button>
                </div>
              </div>
            </div>
          </div>

          <!-- 2. Deflector Mode Controls -->
          <div class="demo-mode-panel hidden" id="demo-controls-deflector">
            <div class="demo-controls-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-deflection" class="demo-label">
                    <span>Design Deflection Angle (<span class="math-tex">\theta_0</span>):</span>
                  </label>
                  <span id="demo-label-deflection" class="demo-val">+20.0°</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-deflection"
                  class="demo-slider-input"
                  min="-60"
                  max="60"
                  step="1"
                  value="20"
                  aria-label="Demonstration Deflection Angle"
                />
                <div class="demo-helper-note" id="demo-actual-angle"></div>
                <div class="demo-presets-row">
                  <button type="button" class="demo-chip" data-demo-deg="-30">-30°</button>
                  <button type="button" class="demo-chip" data-demo-deg="0">0°</button>
                  <button type="button" class="demo-chip active" data-demo-deg="20">+20°</button>
                  <button type="button" class="demo-chip" data-demo-deg="45">+45°</button>
                </div>
              </div>

              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-period" class="demo-label">
                    <span>Phase Gradient Period (<span class="math-tex">\Gamma</span>):</span>
                  </label>
                  <span id="demo-label-period" class="demo-val">1.56 µm</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-period"
                  class="demo-slider-input"
                  min="0.6"
                  max="3.5"
                  step="0.05"
                  value="1.56"
                  aria-label="Demonstration Phase Gradient Period"
                />
                <div class="demo-helper-note">
                  <span class="math-tex">\Gamma = \lambda_0 / \sin\theta_0</span>
                </div>
              </div>

            </div>
          </div>

          <!-- 3. Vortex Mode Controls -->
          <div class="demo-mode-panel hidden" id="demo-controls-vortex">
            <div class="demo-controls-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-charge" class="demo-label">Topological Charge (<span class="math-tex">\ell</span>):</label>
                  <span id="demo-label-charge" class="demo-val">ℓ = +1</span>
                </div>
                <input type="range" id="demo-slider-charge" class="demo-slider-input" min="-10" max="10" step="1" value="1" aria-label="Topological charge" />
                <div class="demo-btn-group" id="demo-charge-selector">
                  <button type="button" class="demo-toggle-btn" data-demo-charge="-2">ℓ = -2</button>
                  <button type="button" class="demo-toggle-btn" data-demo-charge="-1">ℓ = -1</button>
                  <button type="button" class="demo-toggle-btn active" data-demo-charge="1">ℓ = +1</button>
                  <button type="button" class="demo-toggle-btn" data-demo-charge="2">ℓ = +2</button>
                </div>
                <div class="demo-helper-note">
                  OAM carried = <span class="math-tex">\ell \hbar</span> per photon
                </div>
              </div>

            </div>
          </div>

          <!-- 4. Axicon Mode Controls -->
          <div class="demo-mode-panel hidden" id="demo-controls-axicon">
            <div class="demo-controls-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-axicon-na" class="demo-label">
                    <span>Design Axicon NA (<span class="math-tex">\text{NA}_0 = \sin\theta_{a,0}</span>):</span>
                  </label>
                  <span id="demo-label-axicon-na" class="demo-val">+0.35</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-axicon-na"
                  class="demo-slider-input"
                  min="-0.85"
                  max="0.85"
                  step="0.01"
                  value="0.35"
                  aria-label="Demonstration Axicon Numerical Aperture"
                />
                <div class="demo-helper-note" id="demo-axicon-info"></div>
                <div class="demo-presets-row">
                  <button type="button" class="demo-chip" data-demo-axicon-na="-0.35">-0.35 (Diverging)</button>
                  <button type="button" class="demo-chip" data-demo-axicon-na="0.20">0.20</button>
                  <button type="button" class="demo-chip active" data-demo-axicon-na="0.35">0.35</button>
                  <button type="button" class="demo-chip" data-demo-axicon-na="0.50">0.50</button>
                  <button type="button" class="demo-chip" data-demo-axicon-na="0.70">0.70</button>
                </div>
              </div>

              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-axicon-angle" class="demo-label">
                    <span>Cone Half-Angle (<span class="math-tex">\theta_{a,0}</span>):</span>
                  </label>
                  <span id="demo-label-axicon-angle" class="demo-val">+20.5°</span>
                </div>
                <input
                  type="range"
                  id="demo-slider-axicon-angle"
                  class="demo-slider-input"
                  min="-58.2"
                  max="58.2"
                  step="0.5"
                  value="20.5"
                  aria-label="Demonstration Axicon Cone Half-Angle"
                />
                <div class="demo-helper-note">
                  <span class="math-tex">\Phi_{\text{axicon}}(r) = -k_0 r \, \text{NA}_0</span> · <span id="demo-axicon-period">Λᵣ = 1.52 µm</span>
                </div>
              </div>

            </div>
          </div>

          <!-- 5. Hologram Mode Controls -->
          <div class="demo-mode-panel hidden" id="demo-controls-hologram">
            <div class="demo-controls-grid">
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <span class="demo-label">Hologram Target Pattern:</span>
                  <span id="demo-label-holo-target" class="demo-val">Optics Crest</span>
                </div>
                <div class="demo-btn-group" id="demo-hologram-targets">
                  <button type="button" class="demo-toggle-btn active" data-demo-cgh="crest" aria-pressed="true">Optics Crest</button>
                  <button type="button" class="demo-toggle-btn" data-demo-cgh="smiley" aria-pressed="false">Diffraction Smiley</button>
                  <button type="button" class="demo-toggle-btn" data-demo-cgh="mu" aria-pressed="false">Micro-Mu (µ)</button>
                </div>
                <div class="demo-helper-note">View the reconstructed pattern in Far Field → Intensity. The XY and wavefield panels show propagation near the surface.</div>
              </div>
              <div class="demo-control-group">
                <div class="demo-control-label-row">
                  <label for="demo-slider-holo-iterations" class="demo-label">Gerchberg–Saxton iterations:</label>
                  <span id="demo-label-holo-iterations" class="demo-val">15</span>
                </div>
                <input type="range" id="demo-slider-holo-iterations" class="demo-slider-input" min="1" max="${MAX_HOLOGRAM_ITERATIONS}" step="1" value="15">
              </div>

            </div>
          </div>
          </div>
        </aside>
        </div>
        </div>

      </div>
    `;
  }

  private static renderModeSelector(view: string): string {
    return `
      <div class="segmented-control viewport-render-mode" role="tablist" aria-label="${view} render mode">
        <button type="button" class="seg-btn active" data-render="field" role="tab" aria-selected="true" title="Instantaneous electric field">Wave</button>
        <button type="button" class="seg-btn" data-render="intensity" role="tab" aria-selected="false" title="Optical intensity">Intensity</button>
        <button type="button" class="seg-btn" data-render="phase" role="tab" aria-selected="false" title="Transmitted phase">Phase</button>
      </div>
      <div class="segmented-control nearfield-scale-toggle hidden" role="tablist" aria-label="${view} intensity scale (shared)" title="Log scale shows a 40 dB range">
        <button type="button" class="seg-btn active" data-near-scale="linear" role="tab" aria-selected="true">Linear</button>
        <button type="button" class="seg-btn" data-near-scale="log" role="tab" aria-selected="false">Log</button>
      </div>`;
  }

  private render(): void {
    this.container.innerHTML = DualViewport.getTemplate();
  }

  private initComponents(): void {
    const metasurfaceHost = this.container.querySelector<HTMLElement>('#metasurface-controls-host');
    if (metasurfaceHost) this.metasurfaceControls = new MetasurfaceControls(metasurfaceHost);
    const wavefieldCanvas = this.container.querySelector<HTMLCanvasElement>('#wavefield-canvas');
    if (wavefieldCanvas) {
      this.wavefieldRenderer = new WavefieldRenderer(wavefieldCanvas);
      this.wavefieldRenderer.start();
    }

    const xyCanvas = this.container.querySelector<HTMLCanvasElement>('#xy-profile-canvas');
    if (xyCanvas) {
      this.xyRenderer = new XYProfileRenderer(xyCanvas);
      this.xyRenderer.start();
    }

    const farCanvas = this.container.querySelector<HTMLCanvasElement>('#farfield-canvas');
    if (farCanvas) {
      this.farFieldRenderer = new FarFieldRenderer(farCanvas);
      this.farFieldRenderer.update();
      const zoomBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-ff-zoom]');
      zoomBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          this.farFieldRenderer?.setSinMax(parseFloat(btn.dataset.ffZoom || '1'));
          zoomBtns.forEach((b) => {
            b.classList.toggle('active', b === btn);
            b.setAttribute('aria-pressed', String(b === btn));
          });
        });
      });
      const fftIntensity = this.container.querySelector<HTMLInputElement>('#fft-intensity-max');
      fftIntensity?.addEventListener('input', () => {
        const value = Number(fftIntensity.value);
        this.farFieldRenderer?.setIntensityMax(value);
        const display = value.toFixed(2);
        const label = this.container.querySelector('#fft-intensity-value');
        const max = this.container.querySelector('#fft-scale-max');
        if (label) label.textContent = display;
        if (max) max.textContent = display;
      });
      const ffBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-ff-scale]');
      ffBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          this.farFieldRenderer?.setLogScale(btn.dataset.ffScale === 'log');
          ffBtns.forEach((b) => {
            const on = b === btn;
            b.classList.toggle('active', on);
            b.setAttribute('aria-selected', on ? 'true' : 'false');
          });
        });
      });
    }

    const latticeContainer = this.container.querySelector<HTMLElement>('#lattice-container');
    const latticeCanvas = this.container.querySelector<HTMLCanvasElement>('#lattice-canvas');
    if (latticeContainer && latticeCanvas) {
      this.latticeViewer = new NanostructureLatticeViewer(latticeContainer, latticeCanvas);
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) this.canvasSizes.set(entry.target, { w: entry.contentRect.width, h: entry.contentRect.height });
        this.updateScaleRuler();
        this.updateXyScaleRuler();
      });
      for (const canvas of [wavefieldCanvas, xyCanvas]) if (canvas) this.resizeObserver.observe(canvas);
    }

    // Handle window resize
    window.addEventListener('resize', this.handleResize);

    // Initial resize trigger
    setTimeout(() => {
      this.handleResize();
    }, 100);
  }

  private sizeOf(element: HTMLElement): { w: number; h: number } {
    return this.canvasSizes.get(element) ?? { w: element.clientWidth, h: element.clientHeight };
  }

  private handleResize = (): void => {
    if (this.wavefieldRenderer) this.wavefieldRenderer.resize();
    if (this.xyRenderer) this.xyRenderer.resize();
    if (this.farFieldRenderer) this.farFieldRenderer.resize();
    if (this.latticeViewer) this.latticeViewer.resize();
    this.updateScaleRuler();
    this.updateXyScaleRuler();
  };

  private updateScaleRuler = (): void => {
    const wavefieldCanvas = this.container.querySelector<HTMLCanvasElement>('#wavefield-canvas');
    const rulerBar = this.container.querySelector<HTMLElement>('#scale-ruler-bar');
    if (!wavefieldCanvas || !rulerBar) return;
    const { w, h } = this.sizeOf(wavefieldCanvas);
    if (w <= 0 || h <= 0) return;
    const aspect = w / Math.max(1, h);
    const zoom = opticsStore.getState().wavefieldZoom || 1;
    const xMax = Math.max(30.0, 30.0 * aspect) / zoom;
    const scaleUm = zoom >= 5 ? 2 : (zoom >= 2 ? 5 : 10);
    rulerBar.style.width = `${Math.round(w * scaleUm / (2.0 * xMax))}px`;
    const label = this.container.querySelector('#wavefield-scale-label');
    if (label) label.textContent = `${scaleUm} µm`;
  };

  private updateXyScaleRuler = (): void => {
    const xyCanvas = this.container.querySelector<HTMLCanvasElement>('#xy-profile-canvas');
    const rulerBar = this.container.querySelector<HTMLElement>('#xy-scale-ruler-bar');
    const rulerLabel = this.container.querySelector<HTMLElement>('#xy-scale-ruler-label');
    if (!xyCanvas || !rulerBar || !rulerLabel) return;
    const { w } = this.sizeOf(xyCanvas);
    if (w <= 0) return;
    const zoom = opticsStore.getState().xyZoom || 1.0;
    const halfSpan = 25.0 / zoom;
    const totalSpanUm = 2.0 * halfSpan;
    const scaleUm = zoom >= 5.0 ? 2.0 : (zoom >= 2.0 ? 5.0 : 10.0);
    const rulerPx = Math.round(w * (scaleUm / totalSpanUm));
    rulerBar.style.width = `${rulerPx}px`;
    rulerLabel.textContent = `${scaleUm} µm`;
  };

  private attachEventListeners(): void {
    const viewportTabs = Array.from(this.container.querySelectorAll<HTMLButtonElement>('[data-viewport-tab]'));
    const selectViewport = (selected: HTMLButtonElement): void => {
      viewportTabs.forEach((tab) => {
        const active = tab === selected;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        const card = this.container.querySelector<HTMLElement>(`#${tab.dataset.viewportTab}`);
        card?.classList.toggle('mobile-active', active);
      });
      this.handleResize();
    };
    viewportTabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectViewport(tab));
      tab.addEventListener('keydown', (event) => {
        let next = index;
        if (event.key === 'ArrowRight') next = (index + 1) % viewportTabs.length;
        else if (event.key === 'ArrowLeft') next = (index + viewportTabs.length - 1) % viewportTabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = viewportTabs.length - 1;
        else return;
        event.preventDefault();
        selectViewport(viewportTabs[next]);
        viewportTabs[next].focus();
      });
    });
    // Render mode buttons
    const renderBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-render]');
    renderBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.render as RenderMode;
        opticsStore.getState().setRenderMode(mode);
        renderBtns.forEach((b) => {
          const active = b.dataset.render === mode;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
      });
    });

    const nearScaleBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-near-scale]');
    const nearScaleControls = this.container.querySelectorAll<HTMLElement>('.nearfield-scale-toggle');
    nearScaleBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        opticsStore.getState().setIntensityScale(btn.dataset.nearScale as 'linear' | 'log');
      });
    });

    // Play/Pause button
    const playBtn = this.container.querySelector<HTMLButtonElement>('#btn-toggle-play');
    const iconPause = this.container.querySelector('#icon-pause');
    const iconPlay = this.container.querySelector('#icon-play');

    playBtn?.addEventListener('click', () => {
      const state = opticsStore.getState();
      const nextPlay = !state.isPlaying;
      state.setIsPlaying(nextPlay);
      if (nextPlay) {
        iconPause?.classList.remove('hidden');
        iconPlay?.classList.add('hidden');
        playBtn.setAttribute('aria-label', 'Pause Animation');
      } else {
        iconPause?.classList.add('hidden');
        iconPlay?.classList.remove('hidden');
        playBtn.setAttribute('aria-label', 'Play Animation');
      }
    });

    // Toggle rays button
    const raysBtn = this.container.querySelector<HTMLButtonElement>('#btn-toggle-rays');
    raysBtn?.addEventListener('click', () => {
      if (this.wavefieldRenderer) {
        const active = this.wavefieldRenderer.toggleRays();
        raysBtn.classList.toggle('active', active);
      }
    });

    // Reset camera button
    const resetCamBtn = this.container.querySelector<HTMLButtonElement>('#btn-reset-cam');
    resetCamBtn?.addEventListener('click', () => {
      this.latticeViewer?.resetCamera();
    });

    // --- Phase mechanism & polarization ---
    const mechanismBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-mechanism]');
    mechanismBtns.forEach((btn) => btn.addEventListener('click', () => {
      opticsStore.getState().setPhaseMechanism(btn.dataset.mechanism as PhaseMechanism);
    }));
    const analyzerBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-analyzer]');
    analyzerBtns.forEach((btn) => btn.addEventListener('click', () => {
      opticsStore.getState().setAnalyzer(btn.dataset.analyzer as Analyzer);
    }));
    const phaseMapBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-phase-map-channel]');
    phaseMapBtns.forEach((btn) => btn.addEventListener('click', () => {
      opticsStore.getState().setPhaseMapChannel(Number(btn.dataset.phaseMapChannel) as 0 | 1);
    }));
    const polChips = this.container.querySelectorAll<HTMLButtonElement>('[data-pol]');
    const psiSlider = this.container.querySelector<HTMLInputElement>('#pol-slider-psi');
    const chiSlider = this.container.querySelector<HTMLInputElement>('#pol-slider-chi');
    const setEllipse = (psiDeg: number, chiDeg: number) => {
      if (psiSlider) psiSlider.value = String(psiDeg);
      if (chiSlider) chiSlider.value = String(chiDeg);
      opticsStore.getState().setStokes(stokesFromEllipse((psiDeg * Math.PI) / 180, (chiDeg * Math.PI) / 180));
    };
    polChips.forEach((chip) => chip.addEventListener('click', () => {
      const preset = POLARIZATION_PRESETS[chip.dataset.pol ?? ''];
      if (preset) setEllipse(preset[0], preset[1]);
    }));
    const onEllipseInput = () => setEllipse(Number(psiSlider?.value ?? 0), Number(chiSlider?.value ?? 0));
    psiSlider?.addEventListener('input', onEllipseInput);
    chiSlider?.addEventListener('input', onEllipseInput);

    // --- Multi-Gradient Superposition Listeners ---
    const gradientBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-gradient]');
    gradientBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const grad = btn.dataset.gradient as keyof ActiveGradients;
        if (grad) {
          opticsStore.getState().toggleGradient(grad);
        }
      });
    });

    const presetChips = this.container.querySelectorAll<HTMLButtonElement>('[data-preset]');
    presetChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const preset = chip.dataset.preset;
        if (preset === 'single-lens') {
          opticsStore.getState().setActiveGradients({ lens: true, deflect: false, vortex: false, axicon: false, hologram: false });
        } else if (preset === 'single-deflect') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: true, vortex: false, axicon: false, hologram: false });
        } else if (preset === 'single-vortex') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: false, vortex: true, axicon: false, hologram: false });
        } else if (preset === 'single-axicon') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: false, vortex: false, axicon: true, hologram: false });
        } else if (preset === 'single-hologram') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: false, vortex: false, axicon: false, hologram: true });
        } else if (preset === 'offaxis-lens') {
          opticsStore.getState().setActiveGradients({ lens: true, deflect: true, vortex: false, axicon: false, hologram: false });
        } else if (preset === 'focused-vortex') {
          opticsStore.getState().setActiveGradients({ lens: true, deflect: false, vortex: true, axicon: false, hologram: false });
        } else if (preset === 'steered-vortex') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: true, vortex: true, axicon: false, hologram: false });
        } else if (preset === 'offaxis-vortex') {
          opticsStore.getState().setActiveGradients({ lens: true, deflect: true, vortex: true, axicon: false, hologram: false });
        } else if (preset === 'bessel-vortex') {
          opticsStore.getState().setActiveGradients({ lens: false, deflect: false, vortex: true, axicon: true, hologram: false });
        } else if (preset === 'ring-focus') {
          opticsStore.getState().setActiveGradients({ lens: true, deflect: false, vortex: false, axicon: true, hologram: false });
        }
      });
    });

    // --- Transverse XY Profile Slice View Listeners ---
    const xyProbeSlider = this.container.querySelector<HTMLInputElement>('#xy-probe-slider');
    const xyProbeValDisplay = this.container.querySelector<HTMLElement>('#xy-probe-val-display');
    const xyBadgeZVal = this.container.querySelector<HTMLElement>('#xy-badge-z-val');

    xyProbeSlider?.addEventListener('input', () => {
      const z = parseFloat(xyProbeSlider.value);
      if (!isNaN(z)) {
        opticsStore.getState().setProbeZ(z);
      }
    });

    const snapChips = this.container.querySelectorAll<HTMLButtonElement>('[data-snap-z]');
    snapChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const target = chip.dataset.snapZ;
        if (target === '0') {
          opticsStore.getState().setProbeZ(0.0);
        } else if (target === 'focal') {
          const state = opticsStore.getState();
          const paraxial = calculateChromaticFocalShift(state.designWavelength, state.wavelength, state.focalLength).operationalFocalLength;
          const legacyFallback = state.activeGradients.axicon && !state.activeGradients.lens
            ? (() => {
              const zMax = calculateAxiconDepthOfFocus(state.diameter, state.designWavelength, state.wavelength, state.axiconNA);
              return Number.isFinite(zMax) && zMax > 0 ? Math.min(60, zMax / 2) : state.probeZ;
            })()
            : paraxial;
          opticsStore.getState().setProbeZ(Math.max(0, Math.min(60, this.focusZ ?? (state.design.kind === 'legacy' ? legacyFallback : state.probeZ))));
        } else if (target === '50') {
          opticsStore.getState().setProbeZ(50.0);
        }
      });
    });

    const xzZoomBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-xz-zoom]');
    xzZoomBtns.forEach((btn) => btn.addEventListener('click', () => {
      opticsStore.getState().setWavefieldZoom(Number(btn.dataset.xzZoom));
      this.updateScaleRuler();
    }));

    const zoomChips = this.container.querySelectorAll<HTMLButtonElement>('[data-xy-zoom]');
    zoomChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const zoom = parseFloat(chip.dataset.xyZoom || '1');
        opticsStore.getState().setXyZoom(zoom);
        this.updateXyScaleRuler();
      });
    });

    const toggleXyModeBtn = this.container.querySelector<HTMLButtonElement>('#btn-toggle-xy-mode');
    const xyCard = this.container.querySelector<HTMLElement>('#xy-card');
    const splitViewports = this.container.querySelector<HTMLElement>('.split-viewports');
    const xyModeBtnText = this.container.querySelector<HTMLElement>('#xy-mode-btn-text');

    toggleXyModeBtn?.addEventListener('click', () => {
      const currentMode = opticsStore.getState().xyViewMode || 'panel';
      const nextMode = currentMode === 'panel' ? 'inset' : 'panel';
      opticsStore.getState().setXyViewMode(nextMode);
    });

    // --- Demonstration Controls Panel Listeners ---
    // Metalens controls
    const demoFocalSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-focal');
    const demoFocalInput = this.container.querySelector<HTMLInputElement>('#demo-input-focal');
    const demoDiamSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-diameter');
    const demoWlSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-wavelength');
    const demoMatBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-mat]');
    const demoFocalChips = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-focal]');
    const demoDiamChips = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-diam]');
    const demoWlChips = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-wl]');

    demoFocalSlider?.addEventListener('input', () => {
      const f = parseFloat(demoFocalSlider.value);
      if (Number.isFinite(f) && f !== 0) {
        const state = opticsStore.getState();
        state.setFocalLength(f * state.wavelength / state.designWavelength);
      }
    });

    demoFocalSlider?.addEventListener('change', () => {
      const f = parseFloat(demoFocalSlider.value);
      if (f === 0) {
        const state = opticsStore.getState();
        const operationalFocal = calculateChromaticFocalShift(state.designWavelength, state.wavelength, state.focalLength).operationalFocalLength;
        demoFocalSlider.value = operationalFocal.toString();
      }
    });

    demoFocalInput?.addEventListener('input', () => {
      if (demoFocalInput.value === '') return;
      const f = Number(demoFocalInput.value);
      if (Number.isFinite(f) && f !== 0) {
        const state = opticsStore.getState();
        state.setFocalLength(f * state.wavelength / state.designWavelength);
      }
    });

    demoFocalInput?.addEventListener('blur', () => {
      const state = opticsStore.getState();
      const operationalFocal = calculateChromaticFocalShift(state.designWavelength, state.wavelength, state.focalLength).operationalFocalLength;
      demoFocalInput.value = Number(operationalFocal.toFixed(4)).toString();
    });

    demoDiamSlider?.addEventListener('input', () => {
      const d = parseFloat(demoDiamSlider.value);
      if (!isNaN(d)) {
        opticsStore.getState().setDiameter(d);
      }
    });

    demoWlSlider?.addEventListener('input', () => {
      const nm = parseFloat(demoWlSlider.value);
      if (!isNaN(nm)) {
        opticsStore.getState().setWavelength(nm / 1000.0);
      }
    });

    demoFocalChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const val = parseFloat(chip.dataset.demoFocal || '25');
        const state = opticsStore.getState();
        state.setFocalLength(val * state.wavelength / state.designWavelength);
      });
    });

    demoDiamChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const val = parseFloat(chip.dataset.demoDiam || '30');
        opticsStore.getState().setDiameter(val);
      });
    });

    demoWlChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const val = parseFloat(chip.dataset.demoWl || '532');
        opticsStore.getState().setWavelength(val / 1000.0);
      });
    });

    demoMatBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mat = btn.dataset.demoMat as MaterialType | undefined;
        if (mat) opticsStore.getState().setMaterial(mat);
      });
    });

    // Deflector controls
    const demoDeflectSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-deflection');
    const demoPeriodSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-period');
    const demoDegChips = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-deg]');

    demoDeflectSlider?.addEventListener('input', () => {
      const deg = parseFloat(demoDeflectSlider.value);
      if (!isNaN(deg)) {
        const rad = (deg * Math.PI) / 180.0;
        opticsStore.getState().setDeflectionAngle(rad);

        // Sync period slider
        const lambda0 = opticsStore.getState().designWavelength;
        const sinTheta = Math.abs(Math.sin(rad));
        if (sinTheta > 0.01 && demoPeriodSlider) {
          const periodUm = Math.min(3.5, Math.max(0.6, lambda0 / sinTheta));
          demoPeriodSlider.value = periodUm.toFixed(2);
          const labelPeriod = this.container.querySelector('#demo-label-period');
          if (labelPeriod) labelPeriod.textContent = `${periodUm.toFixed(2)} µm`;
        }
      }
    });

    demoPeriodSlider?.addEventListener('input', () => {
      const periodUm = parseFloat(demoPeriodSlider.value);
      if (!isNaN(periodUm)) {
        const lambda0 = opticsStore.getState().designWavelength;
        const thetaRad = calculateDeflectionAngle(lambda0, (2 * Math.PI) / periodUm);
        if (!Number.isNaN(thetaRad)) {
          opticsStore.getState().setDeflectionAngle(thetaRad);
          if (demoDeflectSlider) {
            demoDeflectSlider.value = ((thetaRad * 180) / Math.PI).toFixed(1);
          }
        }
      }
    });

    demoDegChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const deg = parseFloat(chip.dataset.demoDeg || '20');
        const rad = (deg * Math.PI) / 180.0;
        opticsStore.getState().setDeflectionAngle(rad);
      });
    });

    // Vortex controls
    const demoChargeSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-charge');
    const demoChargeBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-charge]');
    demoChargeSlider?.addEventListener('input', () => {
      opticsStore.getState().setTopologicalCharge(Number(demoChargeSlider.value));
    });

    demoChargeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const charge = parseInt(btn.dataset.demoCharge || '1', 10);
        opticsStore.getState().setTopologicalCharge(charge);
      });
    });

    // Axicon controls
    const demoAxiconNaSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-axicon-na');
    const demoAxiconAngleSlider = this.container.querySelector<HTMLInputElement>('#demo-slider-axicon-angle');
    const demoAxiconNaChips = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-axicon-na]');

    demoAxiconNaSlider?.addEventListener('input', () => {
      const na = parseFloat(demoAxiconNaSlider.value);
      if (!isNaN(na)) {
        opticsStore.getState().setAxiconNA(na);
        if (demoAxiconAngleSlider) {
          const deg = (Math.asin(Math.max(-0.85, Math.min(0.85, na))) * 180) / Math.PI;
          demoAxiconAngleSlider.value = deg.toFixed(1);
        }
      }
    });

    demoAxiconAngleSlider?.addEventListener('input', () => {
      const deg = parseFloat(demoAxiconAngleSlider.value);
      if (!isNaN(deg)) {
        const na = Math.max(-0.85, Math.min(0.85, Math.sin((deg * Math.PI) / 180)));
        opticsStore.getState().setAxiconNA(na);
        if (demoAxiconNaSlider) {
          demoAxiconNaSlider.value = na.toFixed(2);
        }
      }
    });

    demoAxiconNaChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        const na = parseFloat(chip.dataset.demoAxiconNa || '0.35');
        if (!isNaN(na)) opticsStore.getState().setAxiconNA(na);
      });
    });

    // Hologram controls
    const demoCghBtns = this.container.querySelectorAll<HTMLButtonElement>('[data-demo-cgh]');
    const demoHoloIterations = this.container.querySelector<HTMLInputElement>('#demo-slider-holo-iterations');
    demoHoloIterations?.addEventListener('input', () => {
      const label = this.container.querySelector('#demo-label-holo-iterations');
      if (label) label.textContent = demoHoloIterations.value;
    });
    demoHoloIterations?.addEventListener('change', () => {
      opticsStore.getState().setHologramIterations(Number(demoHoloIterations.value));
    });

    demoCghBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.demoCgh as 'crest' | 'smiley' | 'mu';
        if (target) opticsStore.getState().setHologramTarget(target);
      });
    });

    // Intensity modality max value slider controls
    const intensityPanel = this.container.querySelector<HTMLElement>('#wavefield-intensity-panel');
    const intensitySlider = this.container.querySelector<HTMLInputElement>('#slider-intensity-max');
    const intensityDisplay = this.container.querySelector<HTMLElement>('#intensity-max-display');
    const scaleMaxDisplay = this.container.querySelector<HTMLElement>('#intensity-scale-max');
    const tickMin = this.container.querySelector<HTMLElement>('#intensity-tick-min');
    const tickMid = this.container.querySelector<HTMLElement>('#intensity-tick-mid');
    const tickMax = this.container.querySelector<HTMLElement>('#intensity-tick-max');

    let currentScale: IntensityScaleRange = getDemonstrationIntensityScale(1);
    let relativePosition = 0.475; // ~50% default on slider, corresponding to nominal peak
    let lastDemonstrationKey = '';
    let lastDeviceType = opticsStore.getState().deviceType;

    const applyScaleRange = (scale: IntensityScaleRange, preserveRelative: boolean = true) => {
      currentScale = scale;
      if (!intensitySlider) return;

      intensitySlider.min = scale.min.toString();
      intensitySlider.max = scale.max.toString();
      intensitySlider.step = scale.step.toString();

      let targetVal: number;
      if (preserveRelative) {
        targetVal = scale.min + relativePosition * (scale.max - scale.min);
      } else {
        targetVal = scale.nominalPeak;
        relativePosition = Math.max(0, Math.min(1, (targetVal - scale.min) / (scale.max - scale.min)));
      }

      intensitySlider.value = targetVal.toString();
      opticsStore.getState().setIntensityMax(targetVal);

      const formatted = formatIntensityValue(targetVal);
      if (intensityDisplay) intensityDisplay.textContent = formatted;
      if (scaleMaxDisplay) scaleMaxDisplay.textContent = formatted;

      if (tickMin) tickMin.textContent = formatIntensityValue(scale.min);
      if (tickMid) tickMid.textContent = `Peak: ${formatIntensityValue(scale.nominalPeak)}`;
      if (tickMax) tickMax.textContent = formatIntensityValue(scale.max);
    };

    // Calibrates the display to the solved field and finds the true focus.
    const calibrate = (preserveRelative: boolean) => {
      const state = opticsStore.getState();
      this.focusZ = null;
      snapChips.forEach(chip => { if (chip.dataset.snapZ === 'focal' && state.design.kind !== 'legacy') chip.disabled = true; });
      fieldClient.request({ kind: 'overview', device: deviceFromState(state), halfX: 30, halfV: 60, nx: 256, nv: 128 }, ({ field }) => {
        if (!field) return;
        this.focusZ = state.design.kind !== 'legacy' || state.activeGradients.lens || state.activeGradients.axicon ? field.peakV : null;
        applyScaleRange(getDemonstrationIntensityScale(field.peak), preserveRelative);
      });
    };

    // Initial state setup for intensity panel
    const initialStore = opticsStore.getState();
    applyScaleRange(currentScale, false);
    calibrate(false);
    intensityPanel?.classList.toggle('hidden', initialStore.renderMode !== 'intensity');
    this.container.querySelector('#fft-intensity-panel')?.classList.toggle('hidden', initialStore.renderMode !== 'intensity');
    this.container.querySelector('.farfield-scale-toggle')?.classList.toggle('hidden', initialStore.renderMode !== 'intensity');
    this.farFieldRenderer?.setMode(initialStore.renderMode);

    intensitySlider?.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      const val = parseFloat(target.value);
      if (!isNaN(val)) {
        if (currentScale.max > currentScale.min) {
          relativePosition = Math.max(0, Math.min(1, (val - currentScale.min) / (currentScale.max - currentScale.min)));
        }
        opticsStore.getState().setIntensityMax(val);
        const formatted = formatIntensityValue(val);
        if (intensityDisplay) intensityDisplay.textContent = formatted;
        if (scaleMaxDisplay) scaleMaxDisplay.textContent = formatted;
        this.wavefieldRenderer?.requestRender();
      }
    });

    tickMid?.addEventListener('click', () => {
      if (currentScale && intensitySlider) {
        relativePosition = (currentScale.nominalPeak - currentScale.min) / (currentScale.max - currentScale.min);
        intensitySlider.value = currentScale.nominalPeak.toString();
        opticsStore.getState().setIntensityMax(currentScale.nominalPeak);
        const formatted = formatIntensityValue(currentScale.nominalPeak);
        if (intensityDisplay) intensityDisplay.textContent = formatted;
        if (scaleMaxDisplay) scaleMaxDisplay.textContent = formatted;
        this.wavefieldRenderer?.requestRender();
      }
    });

    // Phase mechanism & polarization readouts. Run once now: the store only notifies on changes.
    const syncPolarization = (state: OpticsState): void => {
      const pb = state.phaseMechanism === 'pb';
      mechanismBtns.forEach((btn) => {
        const active = btn.dataset.mechanism === state.phaseMechanism;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      analyzerBtns.forEach((btn) => {
        const active = btn.dataset.analyzer === state.analyzer;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      phaseMapBtns.forEach((btn) => {
        const active = Number(btn.dataset.phaseMapChannel) === state.phaseMapChannel;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      const [, s1, s2, s3] = state.stokes;
      const polNorm = Math.hypot(s1, s2, s3) || 1;
      const { psi, chi } = ellipseFromStokes(state.stokes);
      const psiDeg = Math.round((psi * 180) / Math.PI);
      const chiDeg = Math.round((chi * 180) / Math.PI);
      const circular = Math.abs(chiDeg) >= 45;
      // ψ is undefined for circular light; keep that slider where the user left it.
      if (psiSlider && document.activeElement !== psiSlider && !circular) psiSlider.value = String(psiDeg);
      if (chiSlider && document.activeElement !== chiSlider) chiSlider.value = String(chiDeg);
      const labelPsi = this.container.querySelector('#pol-label-psi');
      if (labelPsi) labelPsi.textContent = circular ? '—' : `${psiDeg}°`;
      const labelChi = this.container.querySelector('#pol-label-chi');
      if (labelChi) labelChi.textContent = `${chiDeg}°`;
      polChips.forEach((chip) => {
        const preset = POLARIZATION_PRESETS[chip.dataset.pol ?? ''];
        if (!preset) return;
        const target = stokesFromEllipse((preset[0] * Math.PI) / 180, (preset[1] * Math.PI) / 180);
        const match = Math.hypot(target[1] - s1 / polNorm, target[2] - s2 / polNorm, target[3] - s3 / polNorm) < 0.02;
        chip.classList.toggle('active', match);
      });
      const stokesLabel = this.container.querySelector('#pol-stokes');
      const signed = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v / polNorm).toFixed(2)}`;
      if (stokesLabel) stokesLabel.textContent = `S = (${signed(s1)}, ${signed(s2)}, ${signed(s3)})`;
      const glyph = polarizationEllipsePath(state.stokes);
      this.container.querySelector('#pol-ellipse')?.setAttribute('d', glyph.trace);
      // Linear light has no sense of rotation, so no arrowhead.
      this.container.querySelector('#pol-arrow')?.setAttribute('d', chiDeg === 0 ? '' : glyph.arrow);
      const handedness = this.container.querySelector('#pol-handedness');
      if (handedness) {
        handedness.textContent = circular ? (chiDeg > 0 ? 'RCP' : 'LCP')
          : chiDeg === 0 ? `Linear ${psiDeg}°` : `${chiDeg > 0 ? 'Right' : 'Left'} elliptical`;
      }
      this.container.querySelector('#legacy-polarization-help')?.toggleAttribute('hidden', state.design.kind !== 'legacy');
      const mechanismNote = this.container.querySelector('#pol-mechanism-note');
      const matLabel = METAATOM_LIBRARIES[state.material].shortLabel;
      if (mechanismNote) {
        mechanismNote.textContent = pb
          ? `Identical ${matLabel} nanofins, each rotated by θ = φ/2. RCP in → LCP out carries +φ (the designed device); LCP in → RCP out carries −φ (a diverging lens, mirrored deflection, ℓ → −ℓ, a diverging axicon, the twin hologram). The unconverted part keeps its polarization and gets no phase profile.`
          : `Circular ${matLabel} pillars are isotropic: the phase delay depends on diameter only, and the transmitted polarization equals the input.`;
      }
      const finReadout = this.container.querySelector('#pol-fin-readout');
      if (finReadout) {
        if (pb) {
          const fin = pbResponse(state.designWavelength, state.wavelength, state.material);
          finReadout.textContent = `Fin ${fin.lengthNm} × ${fin.widthNm} × ${state.heightNm} nm, chosen at λ₀ = ${(state.designWavelength * 1000).toFixed(0)} nm. `
            + `At ${(state.wavelength * 1000).toFixed(0)} nm, ${(cabs2(fin.d) * 100).toFixed(0)}% of the incident power is helicity-converted and ${(cabs2(fin.c) * 100).toFixed(0)}% passes unconverted.`;
        } else {
          finReadout.textContent = 'With dynamic phase the analyzer only scales the field; it never changes its shape.';
        }
      }
    };
    syncPolarization(opticsStore.getState());

    // Sync button active classes if store changed externally
    const syncFromStore = (state: OpticsState): void => {
      nearScaleControls.forEach((control) => control.classList.toggle('hidden', state.renderMode !== 'intensity'));
      this.container.querySelector('.farfield-scale-toggle')?.classList.toggle('hidden', state.renderMode !== 'intensity');
      this.farFieldRenderer?.setMode(state.renderMode);
      nearScaleBtns.forEach((btn) => {
        const active = btn.dataset.nearScale === state.intensityScale;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      renderBtns.forEach((btn) => {
        const active = btn.dataset.render === state.renderMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });

      // Update visibility of the intensity slider when renderMode changes
      const isIntensity = state.renderMode === 'intensity';
      intensityPanel?.classList.toggle('hidden', !isIntensity);
      this.container.querySelector('#fft-intensity-panel')?.classList.toggle('hidden', !isIntensity);

      // Active gradients resolution
      const ag = state.activeGradients || {
        lens: state.deviceType === 'metalens',
        deflect: state.deviceType === 'deflector',
        vortex: state.deviceType === 'vortex',
        axicon: state.deviceType === 'axicon',
        hologram: state.deviceType === 'hologram',
      };

      // Sync active gradient buttons
      gradientBtns.forEach((btn) => {
        const grad = btn.dataset.gradient as keyof ActiveGradients;
        const isActive = Boolean(ag[grad]);
        btn.classList.toggle('active', isActive);
        const check = btn.querySelector('.grad-check');
        if (check) check.textContent = isActive ? '✓' : '+';
      });

      // Sync preset chips
      presetChips.forEach((chip) => {
        const preset = chip.dataset.preset;
        const isMatch =
          (preset === 'single-lens' && ag.lens && !ag.deflect && !ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'single-deflect' && !ag.lens && ag.deflect && !ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'single-vortex' && !ag.lens && !ag.deflect && ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'single-axicon' && !ag.lens && !ag.deflect && !ag.vortex && ag.axicon && !ag.hologram) ||
          (preset === 'single-hologram' && !ag.lens && !ag.deflect && !ag.vortex && !ag.axicon && ag.hologram) ||
          (preset === 'offaxis-lens' && ag.lens && ag.deflect && !ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'focused-vortex' && ag.lens && !ag.deflect && ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'steered-vortex' && !ag.lens && ag.deflect && ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'offaxis-vortex' && ag.lens && ag.deflect && ag.vortex && !ag.axicon && !ag.hologram) ||
          (preset === 'bessel-vortex' && !ag.lens && !ag.deflect && ag.vortex && ag.axicon && !ag.hologram) ||
          (preset === 'ring-focus' && ag.lens && !ag.deflect && !ag.vortex && ag.axicon && !ag.hologram);
        chip.classList.toggle('active', Boolean(isMatch));
      });

      // Update demonstration mode panels visibility based on active gradients
      const modePanels = {
        metalens: this.container.querySelector('#demo-controls-metalens'),
        deflector: this.container.querySelector('#demo-controls-deflector'),
        vortex: this.container.querySelector('#demo-controls-vortex'),
        axicon: this.container.querySelector('#demo-controls-axicon'),
        hologram: this.container.querySelector('#demo-controls-hologram'),
      };
      modePanels.metalens?.classList.toggle('hidden', !ag.lens && state.deviceType !== 'metalens');
      modePanels.deflector?.classList.toggle('hidden', !ag.deflect && state.deviceType !== 'deflector');
      modePanels.vortex?.classList.toggle('hidden', !ag.vortex && state.deviceType !== 'vortex');
      modePanels.axicon?.classList.toggle('hidden', !ag.axicon && state.deviceType !== 'axicon');
      modePanels.hologram?.classList.toggle('hidden', !ag.hologram && state.deviceType !== 'hologram');

      const modeTag = this.container.querySelector('#demo-mode-tag');
      if (modeTag) {
        const modeLabels: Record<DeviceType, string> = {
          metalens: 'Metalens Parameters',
          deflector: 'Beam Deflector Parameters',
          vortex: 'Optical Vortex Parameters',
          axicon: 'Axicon Parameters',
          hologram: 'Hologram Parameters',
        };
        const activeNames: string[] = [];
        if (ag.lens) activeNames.push('Lens');
        if (ag.deflect) activeNames.push('Deflector');
        if (ag.vortex) activeNames.push('Vortex');
        if (ag.axicon) activeNames.push('Axicon');
        if (ag.hologram) activeNames.push('Hologram');

        modeTag.textContent = activeNames.length > 1
          ? `Superposition: ${activeNames.join(' + ')}`
          : (modeLabels[state.deviceType] || 'Demonstration Parameters');
        if (state.design.kind !== 'legacy') modeTag.textContent = state.design.kind === 'orthogonal' ? 'Orthogonal polarization functions' : 'Dynamic + PB functions';
      }

      syncPolarization(state);

      // Sync Transverse XY Profile controls
      const selectedProfile = state.design.kind === 'legacy' ? null : state.design.profiles[state.phaseMapChannel];
      const designFocal = selectedProfile?.focalLength ?? state.focalLength;
      const operationalFocal = calculateChromaticFocalShift(state.designWavelength, state.wavelength, designFocal).operationalFocalLength;
      const pZ = state.probeZ ?? 25.0;
      if (xyProbeSlider && document.activeElement !== xyProbeSlider) {
        xyProbeSlider.value = pZ.toFixed(1);
      }
      if (xyProbeValDisplay) xyProbeValDisplay.textContent = `${pZ.toFixed(1)} µm`;
      if (xyBadgeZVal) xyBadgeZVal.textContent = pZ.toFixed(1);

      snapChips.forEach((chip) => {
        const target = chip.dataset.snapZ;
        if (target === 'focal') {
          chip.textContent = state.design.kind === 'legacy' ? 'z = f' : 'z = peak';
          chip.title = state.design.kind === 'legacy' ? 'Snap to the brightest focus' : 'Snap to the brightest point in the displayed XZ field';
          chip.disabled = state.design.kind !== 'legacy' && this.focusZ === null;
        }
        let isSnapActive = false;
        if (target === '0') isSnapActive = Math.abs(pZ - 0.0) < 0.25;
        else if (target === 'focal') isSnapActive = Math.abs(pZ - (this.focusZ ?? operationalFocal)) < 0.25;
        else if (target === '50') isSnapActive = Math.abs(pZ - 50.0) < 0.25;
        chip.classList.toggle('active', isSnapActive);
      });

      zoomChips.forEach((chip) => {
        const zoom = parseFloat(chip.dataset.xyZoom || '1');
        const active = Math.abs((state.xyZoom || 1.0) - zoom) < 0.05;
        chip.classList.toggle('active', active);
        chip.setAttribute('aria-pressed', String(active));
      });

      xzZoomBtns.forEach((btn) => {
        const active = Number(btn.dataset.xzZoom) === state.wavefieldZoom;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      this.updateScaleRuler();

      const isInset = state.xyViewMode === 'inset';
      xyCard?.classList.toggle('xy-inset-mode', isInset);
      splitViewports?.classList.toggle('inset-active', isInset);
      if (xyModeBtnText) xyModeBtnText.textContent = isInset ? '3-Panel' : 'Inset';
      this.updateXyScaleRuler();

      // Sync Metalens controls
      const labelDemoFocal = this.container.querySelector('#demo-label-focal');
      if (labelDemoFocal) labelDemoFocal.textContent = `${operationalFocal.toFixed(1)} µm`;
      if (demoFocalSlider && document.activeElement !== demoFocalSlider) {
        const nextMin = Math.min(-45, operationalFocal).toString();
        const nextMax = Math.max(45, operationalFocal).toString();
        const nextVal = operationalFocal.toString();
        if (demoFocalSlider.min !== nextMin) demoFocalSlider.min = nextMin;
        if (demoFocalSlider.max !== nextMax) demoFocalSlider.max = nextMax;
        if (demoFocalSlider.value !== nextVal) demoFocalSlider.value = nextVal;
      }
      if (demoFocalInput && document.activeElement !== demoFocalInput) {
        const nextInputVal = Number(operationalFocal.toFixed(4)).toString();
        if (demoFocalInput.value !== nextInputVal) demoFocalInput.value = nextInputVal;
      }

      const lib = METAATOM_LIBRARIES[state.material];
      const latticePitch = this.container.querySelector('#lattice-pitch');
      if (latticePitch) latticePitch.textContent = String(state.pitchNm);
      const latticeMaterial = this.container.querySelector('#lattice-material');
      if (latticeMaterial) latticeMaterial.textContent = lib.shortLabel;
      const latticeDiameter = this.container.querySelector('#lattice-diameter');
      if (latticeDiameter) latticeDiameter.textContent = state.diameter.toFixed(1);
      const labelDemoDiam = this.container.querySelector('#demo-label-diameter');
      if (labelDemoDiam) labelDemoDiam.textContent = `${state.diameter.toFixed(1)} µm`;
      if (demoDiamSlider && document.activeElement !== demoDiamSlider) {
        demoDiamSlider.value = state.diameter.toString();
      }

      const wlNm = state.wavelength * 1000;
      const labelDemoWl = this.container.querySelector('#demo-label-wavelength');
      if (labelDemoWl) labelDemoWl.textContent = `${wlNm.toFixed(0)} nm`;
      if (demoWlSlider && document.activeElement !== demoWlSlider) {
        demoWlSlider.value = wlNm.toString();
      }

      const labelDemoMat = this.container.querySelector('#demo-label-material');
      if (labelDemoMat) labelDemoMat.textContent = lib.shortLabel;
      const materialNote = this.container.querySelector('#demo-material-note');
      if (materialNote) {
        materialNote.textContent = `${lib.substrate} substrate · ${state.pitchNm} nm pitch · ${state.heightNm} nm height · λ₀ = ${(state.designWavelength * 1000).toFixed(0)} nm`;
      }
      demoMatBtns.forEach((b) => {
        const active = b.dataset.demoMat === state.material;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });

      demoFocalChips.forEach((chip) => {
        const val = parseFloat(chip.dataset.demoFocal || '0');
        chip.classList.toggle('active', Math.abs(operationalFocal - val) < 0.2);
      });

      demoDiamChips.forEach((chip) => {
        const val = parseFloat(chip.dataset.demoDiam || '0');
        chip.classList.toggle('active', Math.abs(state.diameter - val) < 0.5);
      });

      demoWlChips.forEach((chip) => {
        const val = parseFloat(chip.dataset.demoWl || '0');
        chip.classList.toggle('active', Math.abs(wlNm - val) < 2);
      });

      // Sync Deflector controls

      const deg = (state.deflectionAngle * 180) / Math.PI;
      const labelDemoDeflect = this.container.querySelector('#demo-label-deflection');
      if (labelDemoDeflect) labelDemoDeflect.textContent = `${deg >= 0 ? '+' : ''}${deg.toFixed(1)}°`;
      if (demoDeflectSlider && document.activeElement !== demoDeflectSlider) {
        demoDeflectSlider.value = deg.toFixed(1);
      }

      const sinTheta = Math.abs(Math.sin(state.deflectionAngle));
      const periodUm = sinTheta > 0.01 ? Math.min(3.5, Math.max(0.6, state.designWavelength / sinTheta)) : 3.5;
      const actualSin = (state.wavelength / state.designWavelength) * Math.sin(state.deflectionAngle);
      const actualAngle = this.container.querySelector('#demo-actual-angle');
      if (actualAngle) {
        const nm = (state.wavelength * 1000).toFixed(0);
        actualAngle.textContent = Math.abs(actualSin) < 1
          ? `At ${nm} nm this order leaves at ${((Math.asin(actualSin) * 180) / Math.PI).toFixed(1)}°`
          : `At ${nm} nm this order is evanescent, so it carries no power`;
      }
      const labelDemoPeriod = this.container.querySelector('#demo-label-period');
      if (labelDemoPeriod) labelDemoPeriod.textContent = `${periodUm.toFixed(2)} µm`;
      if (demoPeriodSlider && document.activeElement !== demoPeriodSlider) {
        demoPeriodSlider.value = periodUm.toFixed(2);
      }


      demoDegChips.forEach((chip) => {
        const val = parseFloat(chip.dataset.demoDeg || '0');
        chip.classList.toggle('active', Math.abs(deg - val) < 0.5);
      });

      // Sync Vortex controls
      const labelDemoCharge = this.container.querySelector('#demo-label-charge');
      if (labelDemoCharge) labelDemoCharge.textContent = `ℓ = ${state.topologicalCharge > 0 ? '+' : ''}${state.topologicalCharge}`;
      if (demoChargeSlider && document.activeElement !== demoChargeSlider) demoChargeSlider.value = state.topologicalCharge.toString();
      demoChargeBtns.forEach((b) => {
        const val = parseInt(b.dataset.demoCharge || '0', 10);
        b.classList.toggle('active', val === state.topologicalCharge);
      });



      // Sync Axicon controls
      const axNa = state.axiconNA;
      const axDeg = (Math.asin(Math.max(-1, Math.min(1, axNa))) * 180) / Math.PI;
      const labelDemoAxiconNa = this.container.querySelector('#demo-label-axicon-na');
      if (labelDemoAxiconNa) labelDemoAxiconNa.textContent = `${axNa >= 0 ? '+' : ''}${axNa.toFixed(2)}`;
      if (demoAxiconNaSlider && document.activeElement !== demoAxiconNaSlider) {
        demoAxiconNaSlider.value = axNa.toFixed(2);
      }
      const labelDemoAxiconAngle = this.container.querySelector('#demo-label-axicon-angle');
      if (labelDemoAxiconAngle) labelDemoAxiconAngle.textContent = `${axDeg >= 0 ? '+' : ''}${axDeg.toFixed(1)}°`;
      if (demoAxiconAngleSlider && document.activeElement !== demoAxiconAngleSlider) {
        demoAxiconAngleSlider.value = axDeg.toFixed(1);
      }
      const axiconPeriodEl = this.container.querySelector('#demo-axicon-period');
      if (axiconPeriodEl) {
        axiconPeriodEl.textContent = Math.abs(axNa) < 1e-4
          ? 'Flat (Λᵣ = ∞)'
          : `Λᵣ = ${calculateAxiconPeriod(state.designWavelength, axNa).toFixed(2)} µm`;
      }
      const axiconInfoEl = this.container.querySelector('#demo-axicon-info');
      if (axiconInfoEl) {
        const nm = (state.wavelength * 1000).toFixed(0);
        const opSin = (state.wavelength / state.designWavelength) * axNa;
        if (Math.abs(axNa) < 1e-4) {
          axiconInfoEl.textContent = 'NA = 0: flat phase (no conical refraction)';
        } else if (Math.abs(opSin) >= 1) {
          axiconInfoEl.textContent = `At ${nm} nm this conical order is evanescent (|sin θ| ≥ 1), so it carries no power`;
        } else if (axNa > 0) {
          const opDeg = (Math.asin(opSin) * 180) / Math.PI;
          const zMax = calculateAxiconDepthOfFocus(state.diameter, state.designWavelength, state.wavelength, axNa);
          const fwhmNm = calculateBesselSpotFWHM(state.designWavelength, axNa) * 1000;
          axiconInfoEl.textContent = `At ${nm} nm: θ = ${opDeg.toFixed(1)}°, Bessel zone z_max ≈ ${zMax.toFixed(1)} µm, core FWHM ≈ ${fwhmNm.toFixed(0)} nm`;
        } else {
          const opDeg = (Math.asin(Math.abs(opSin)) * 180) / Math.PI;
          axiconInfoEl.textContent = `Diverging cone at ${nm} nm (θ = −${opDeg.toFixed(1)}°): expanding hollow ring, no on-axis Bessel zone`;
        }
      }
      demoAxiconNaChips.forEach((chip) => {
        const val = parseFloat(chip.dataset.demoAxiconNa || '0');
        chip.classList.toggle('active', Math.abs(axNa - val) < 0.005);
      });

      // Sync Hologram controls
      demoCghBtns.forEach((b) => {
        const selected = b.dataset.demoCgh === state.hologramTarget;
        b.classList.toggle('active', selected);
        b.setAttribute('aria-pressed', String(selected));
      });
      if (demoHoloIterations) demoHoloIterations.value = String(state.hologramIterations);
      const iterationLabel = this.container.querySelector('#demo-label-holo-iterations');
      if (iterationLabel) iterationLabel.textContent = String(state.hologramIterations);
      const labelDemoHoloTarget = this.container.querySelector('#demo-label-holo-target');
      if (labelDemoHoloTarget) {
        const targetNames: Record<string, string> = { crest: 'Optics Crest', smiley: 'Diffraction Smiley', mu: 'Micro-Mu (µ)' };
        labelDemoHoloTarget.textContent = targetNames[state.hologramTarget] || 'Target Pattern';
      }



      // Check if demonstration or optical parameters changed
      const demonstrationKey = `${state.deviceType}_${ag.lens}_${ag.deflect}_${ag.vortex}_${ag.axicon}_${ag.hologram}_${state.wavelength}_${state.designWavelength}_${state.focalLength}_${state.diameter}_${state.deflectionAngle}_${state.topologicalCharge}_${state.axiconNA}_${state.hologramTarget}_${state.hologramIterations}_${Boolean(state.cghPhaseMask)}_${state.phaseMechanism}_${state.stokes.join(',')}_${state.analyzer}_${designKey(state.design)}_${state.responseModel}_${state.phaseMapChannel}_${state.material}_${state.pitchNm}_${state.heightNm}`;
      if (demonstrationKey !== lastDemonstrationKey) {
        lastDemonstrationKey = demonstrationKey;
        const deviceChanged = lastDeviceType !== state.deviceType;
        lastDeviceType = state.deviceType;
        calibrate(!deviceChanged);
        this.wavefieldRenderer?.requestRender();
        this.xyRenderer?.requestRender();
      } else if (intensitySlider && document.activeElement !== intensitySlider && state.intensityMax !== undefined) {
        // If external store update directly changed intensityMax
        const currentSliderVal = parseFloat(intensitySlider.value);
        if (Math.abs(currentSliderVal - state.intensityMax) > 1e-4) {
          intensitySlider.value = state.intensityMax.toString();
          const formatted = formatIntensityValue(state.intensityMax);
          if (intensityDisplay) intensityDisplay.textContent = formatted;
          if (scaleMaxDisplay) scaleMaxDisplay.textContent = formatted;
          if (currentScale.max > currentScale.min) {
            relativePosition = Math.max(0, Math.min(1, (state.intensityMax - currentScale.min) / (currentScale.max - currentScale.min)));
          }
        }
      }

      this.xyRenderer?.requestRender();
      this.farFieldRenderer?.update();
    };
    // Sliders and pointer drags notify at input rate; one DOM sync per frame, on the latest state, is enough.
    this.unsubscribe = opticsStore.subscribe(() => {
      if (this.syncFrame !== null) return;
      this.syncFrame = requestAnimationFrame(() => {
        this.syncFrame = null;
        syncFromStore(opticsStore.getState());
      });
    });
  }

  public destroy(): void {
    window.removeEventListener('resize', this.handleResize);
    if (this.syncFrame !== null) cancelAnimationFrame(this.syncFrame);
    this.syncFrame = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.wavefieldRenderer?.destroy();
    this.xyRenderer?.destroy();
    this.farFieldRenderer?.destroy();
    this.latticeViewer?.destroy();
    this.metasurfaceControls?.destroy();
    this.metasurfaceControls = null;
  }
}

