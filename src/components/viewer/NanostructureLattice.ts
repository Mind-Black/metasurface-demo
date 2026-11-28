import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { opticsStore, OpticsState } from '@/lib/store/useOpticsStore';
import { METAATOM_LIBRARIES } from '@/lib/optics/materials';
import { targetPhaseToDiameter } from '@/lib/optics/rcwaLut';
import { aperturePhase, FarFieldInput } from '@/lib/optics/farField';
import { pbResponse } from '@/lib/optics/finLut';
import { pbFinAngle } from '@/lib/optics/polarization';
import { designKey, librarySupport, profilePhase, selectFin, targetJones } from '@/lib/optics/metasurface';
import { deviceFromState } from '@/lib/optics/fieldClient';

export function latticePositions(diameter: number, pitch: number): Array<[number, number]> {
  const radius = diameter / 2;
  const limit = Math.floor(radius / pitch);
  const positions: Array<[number, number]> = [];
  for (let i = -limit; i <= limit; i++) {
    for (let j = -limit; j <= limit; j++) {
      const x = i * pitch;
      const y = j * pitch;
      if (x * x + y * y <= radius * radius) positions.push([x, y]);
    }
  }
  return positions;
}

/** Device description for `aperturePhase`; build once per rebuild rather than once per pillar. */
export function latticePhaseInput(state: OpticsState): FarFieldInput {
  return deviceFromState(state);
}

export function latticeTargetPhase(state: OpticsState, x: number, y: number, input = latticePhaseInput(state)): number {
  const phase = state.design && state.design.kind !== 'legacy'
    ? profilePhase(state.design.profiles[state.phaseMapChannel ?? 0], x, y, state.designWavelength, state.diameter)
    : aperturePhase(input, x, y);
  return ((phase % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
}

/** Geometry is designed at λ0; changing the illumination must not resize it. */
export function latticePillarGeometry(state: OpticsState, x: number, y: number, input = latticePhaseInput(state)) {
  const targetPhase = latticeTargetPhase(state, x, y, input);
  const diameterNm = targetPhaseToDiameter(targetPhase, state.designWavelength * 1000,
    state.heightNm, state.pitchNm, state.material);
  return { targetPhase, diameterNm };
}

/**
 * PB nanofin at (x, y): every fin is the same (chosen for λ0), rotated by θ = φ/2 about z so that
 * RCP in → LCP out picks up the target phase φ.
 */
export function latticeFinGeometry(state: OpticsState, x: number, y: number, input = latticePhaseInput(state)) {
  const targetPhase = latticeTargetPhase(state, x, y, input);
  if (state.design && state.design.kind !== 'legacy') {
    const fin = selectFin(targetJones(state.design, x, y, state.designWavelength, state.diameter), state.designWavelength, state.material);
    return { targetPhase, angle: fin.angle, lengthNm: fin.lengthNm, widthNm: fin.widthNm };
  }
  const fin = pbResponse(state.designWavelength, state.designWavelength, state.material);
  return { targetPhase, angle: pbFinAngle(targetPhase), lengthNm: fin.lengthNm, widthNm: fin.widthNm };
}

/** Phase-map pixel in a top view: screen up is physical +y. */
export function latticePhaseMapCoordinates(row: number, col: number, size: number, diameter: number): [number, number] {
  return [((col + 0.5) / size - 0.5) * diameter, (0.5 - (row + 0.5) / size) * diameter];
}

/** CSS `hsl(h, 85%, 52%)` as sRGB bytes written into `out[at..at+2]`. */
export function phaseColor(hueDegrees: number, out: Uint8ClampedArray, at: number): void {
  const h = (((hueDegrees % 360) + 360) % 360) / 60;
  const lightness = 0.52;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * 0.85;
  const x = chroma * (1 - Math.abs((h % 2) - 1));
  const m = lightness - chroma / 2;
  let r = 0, g = 0, b = 0;
  if (h < 1) { r = chroma; g = x; }
  else if (h < 2) { r = x; g = chroma; }
  else if (h < 3) { g = chroma; b = x; }
  else if (h < 4) { g = x; b = chroma; }
  else if (h < 5) { r = x; b = chroma; }
  else { r = chroma; b = x; }
  out[at] = Math.round((r + m) * 255);
  out[at + 1] = Math.round((g + m) * 255);
  out[at + 2] = Math.round((b + m) * 255);
}

/** RGBA top view of the target phase over the aperture; pixels outside it are transparent. */
export function phaseMapPixels(state: OpticsState, size: number): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(new ArrayBuffer(size * size * 4));
  const input = latticePhaseInput(state);
  const radiusSquared = state.diameter * state.diameter / 4;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const [x, y] = latticePhaseMapCoordinates(row, col, size, state.diameter);
      if (x * x + y * y > radiusSquared) continue;
      const at = (row * size + col) * 4;
      phaseColor(latticeTargetPhase(state, x, y, input) / (2 * Math.PI) * 360, pixels, at);
      pixels[at + 3] = 255;
    }
  }
  return pixels;
}

export class NanostructureLatticeViewer {
  private container: HTMLElement;
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private pillarMesh: THREE.InstancedMesh | null = null;
  private finMesh: THREE.InstancedMesh | null = null;
  private substrate: THREE.Mesh | null = null;
  private animId: number | null = null;
  private unsubscribe: (() => void) | null = null;
  private needsRender: boolean = true;
  private phaseMapKey = '';
  private phaseMapMask: number[][] | null = null;
  private visible = true;
  /** The store changed; rebuild once on the next frame instead of once per notification. */
  private rebuildPending = false;
  private intersection: IntersectionObserver | null = null;

  private readonly MAX_GRID_SIZE = 201; // 50 µm aperture at 250 nm pitch
  private dummy = new THREE.Object3D();
  private color = new THREE.Color();

  constructor(container: HTMLElement, canvas: HTMLCanvasElement) {
    this.container = container;
    this.canvas = canvas;

    // Renderer
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;

    // Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x070913);

    // Camera
    const aspect = this.container.clientWidth / Math.max(1, this.container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(40, aspect, 0.1, 300);
    this.camera.position.set(47, -55, 47);
    this.camera.up.set(0, 0, 1); // Z is vertical

    // Controls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.05;
    this.controls.maxPolarAngle = Math.PI / 2 + 0.1; // Don't flip below ground
    this.controls.minDistance = 5;
    this.controls.maxDistance = 170;
    this.controls.target.set(0, 0, 0.3);
    this.controls.addEventListener('change', () => {
      this.needsRender = true;
    });

    this.setupLighting();
    this.setupSubstrate();
    this.setupLatticeMeshes();

    // Subscribe to store updates
    this.unsubscribe = opticsStore.subscribe(() => {
      this.rebuildPending = true;
    });

    if (typeof IntersectionObserver !== 'undefined') {
      this.intersection = new IntersectionObserver((entries) => {
        const visible = entries[entries.length - 1].isIntersecting;
        if (visible === this.visible) return;
        this.visible = visible;
        if (!visible) return;
        this.resize();
        this.needsRender = true;
      });
      this.intersection.observe(container);
    }

    this.start();
  }

  private setupLighting(): void {
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.7);
    this.scene.add(ambientLight);

    const dirLight1 = new THREE.DirectionalLight(0xffffff, 1.8);
    dirLight1.position.set(10, -10, 20);
    this.scene.add(dirLight1);

    const dirLight2 = new THREE.DirectionalLight(0x38bdf8, 0.8);
    dirLight2.position.set(-10, 10, -5);
    this.scene.add(dirLight2);
  }

  private setupSubstrate(): void {
    const size = 30;
    const substrateGeom = new THREE.BoxGeometry(size * 1.15, size * 1.15, 0.5);
    const substrateMat = new THREE.MeshPhysicalMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.15,
      roughness: 0.1,
      metalness: 0.05,
      ior: 1.45 // Fused silica
    });
    this.substrate = new THREE.Mesh(substrateGeom, substrateMat);
    this.substrate.position.set(0, 0, -0.25);
    this.scene.add(this.substrate);


  }

  private setupLatticeMeshes(): void {
    const count = this.MAX_GRID_SIZE * this.MAX_GRID_SIZE;

    const mat = new THREE.MeshStandardMaterial({
      roughness: 0.25,
      metalness: 0.2,
      envMapIntensity: 1.0
    });

    // Circular nanopillars encode the phase for every device mode.
    const cylGeom = new THREE.CylinderGeometry(1, 1, 1, 16);
    // The lower cap sits on the substrate and is never seen, so drop it: a quarter fewer triangles.
    // CylinderGeometry emits the torso, then the top cap, then the bottom cap.
    const bottomCap = cylGeom.groups[2];
    cylGeom.setIndex(Array.from(cylGeom.index!.array.slice(0, bottomCap.start)));
    cylGeom.groups.length = 2;
    cylGeom.rotateX(Math.PI / 2); // Orient along Z axis
    this.pillarMesh = new THREE.InstancedMesh(cylGeom, mat, count);
    this.pillarMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.pillarMesh);

    // Rectangular nanofins for the PB mechanism, long axis along x before rotation. BoxGeometry emits
    // its faces as +x, −x, +y, −y, +z, −z; the −z face sits on the substrate, so drop it.
    const boxGeom = new THREE.BoxGeometry(1, 1, 1);
    const bottomFace = boxGeom.groups[5];
    boxGeom.setIndex(Array.from(boxGeom.index!.array.slice(0, bottomFace.start)));
    boxGeom.groups.length = 5;
    this.finMesh = new THREE.InstancedMesh(boxGeom, mat, 1);
    this.finMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.finMesh.visible = false;
    this.scene.add(this.finMesh);

    this.updateLattice();
  }

  public updateLattice(): void {
    if (!this.pillarMesh || !this.finMesh) return;
    const state = opticsStore.getState();
    const ag = state.activeGradients;
    const vector = state.design && state.design.kind !== 'legacy';
    const fins = vector || state.phaseMechanism === 'pb';
    const unsupported = vector ? librarySupport(state.designWavelength, state.designWavelength,
      state.material, state.pitchNm, state.heightNm) : null;
    const key = [state.diameter, state.designWavelength, state.focalLength,
      state.deflectionAngle, state.topologicalCharge, state.axiconNA, state.heightNm, state.pitchNm,
      state.material, state.phaseMechanism,
      ag.lens, ag.deflect, ag.vortex, ag.axicon, ag.hologram,
      designKey(state.design ?? { kind: 'legacy' }), state.phaseMapChannel, state.responseModel].join(':');
    if (key === this.phaseMapKey && state.cghPhaseMask === this.phaseMapMask) return;

    const markerScale = state.diameter / 30;
    this.substrate?.scale.set(markerScale, markerScale, 1);
    const heightUm = state.heightNm / 1000;
    const pitch = state.pitchNm / 1000;
    const positions = unsupported ? [] : latticePositions(state.diameter, pitch);
    let targetMesh = fins ? this.finMesh : this.pillarMesh;
    if (positions.length > targetMesh.instanceMatrix.count) {
      const old = targetMesh;
      targetMesh = new THREE.InstancedMesh(old.geometry, old.material, positions.length);
      targetMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.scene.remove(old);
      old.dispose();
      this.scene.add(targetMesh);
      if (fins) this.finMesh = targetMesh;
      else this.pillarMesh = targetMesh;
    }
    this.pillarMesh.visible = !fins;
    this.finMesh.visible = fins && !unsupported;
    const note = document.getElementById('metasurface-geometry-note');
    if (note && vector) note.textContent = unsupported
      ? `Candidate geometry unavailable: ${unsupported} The phase map still shows the ideal target.`
      : `${state.responseModel === 'ideal' ? 'Candidate implementation; fields show the exact ideal target.' : 'Fields use the displayed library-selected nanofins.'} ${METAATOM_LIBRARIES[state.material].shortLabel}, ${state.pitchNm} nm pitch, ${state.heightNm} nm height. Colors show ${state.design.kind === 'hybrid' ? (state.phaseMapChannel === 1 ? 'PB phase' : 'dynamic phase') : `target phase for channel ${state.phaseMapChannel === 1 ? 2 : 1}`}.`;
    const phaseInput = latticePhaseInput(state);
    let index = 0;
    for (const [x, y] of positions) {
      let sample: { targetPhase: number };
      this.dummy.position.set(x, y, heightUm / 2);
      if (fins) {
        const fin = latticeFinGeometry(state, x, y, phaseInput);
        this.dummy.scale.set(fin.lengthNm / 1000, fin.widthNm / 1000, heightUm);
        this.dummy.rotation.set(0, 0, fin.angle);
        sample = fin;
      } else {
        const pillar = latticePillarGeometry(state, x, y, phaseInput);
        this.dummy.scale.set(pillar.diameterNm / 2000, pillar.diameterNm / 2000, heightUm);
        this.dummy.rotation.set(0, 0, 0);
        sample = pillar;
      }
      this.dummy.updateMatrix();
      targetMesh.setMatrixAt(index, this.dummy.matrix);
      // CSS map colors are sRGB; convert the same hues for Three's linear scene.
      this.color.setHSL(sample.targetPhase / (2 * Math.PI), 0.85, 0.52, THREE.SRGBColorSpace);
      targetMesh.setColorAt(index++, this.color);
    }
    targetMesh.count = index;
    targetMesh.computeBoundingSphere();
    // Upload only the instances in use; the buffers are sized for the largest aperture.
    targetMesh.instanceMatrix.clearUpdateRanges();
    targetMesh.instanceMatrix.addUpdateRange(0, index * 16);
    targetMesh.instanceMatrix.needsUpdate = true;
    if (targetMesh.instanceColor) {
      targetMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      targetMesh.instanceColor.clearUpdateRanges();
      targetMesh.instanceColor.addUpdateRange(0, index * 3);
      targetMesh.instanceColor.needsUpdate = true;
    }
    this.updatePhaseMap(state);
    this.phaseMapKey = key;
    this.phaseMapMask = state.cghPhaseMask;
    this.needsRender = true;
  }

  private updatePhaseMap(state: OpticsState): void {
    const canvas = this.container.querySelector<HTMLCanvasElement>('#lattice-phase-map');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const size = canvas.width;
    ctx.putImageData(new ImageData(phaseMapPixels(state, size), size, size), 0, 0);
  }

  public resetCamera(): void {
    this.controls.target.set(0, 0, 0.3);
    this.camera.position.set(47, -55, 47);
    this.controls.update();
    this.needsRender = true;
  }

  public resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.needsRender = true;
  }

  public start(): void {
    if (this.animId !== null) return;
    this.needsRender = true;
    const animate = () => {
      if (this.rebuildPending && this.visible) {
        this.rebuildPending = false;
        this.updateLattice();
      }
      const controlsChanged = this.controls.update();
      if (this.visible && (controlsChanged || this.needsRender)) {
        this.renderer.render(this.scene, this.camera);
        this.needsRender = false;
      }
      this.animId = requestAnimationFrame(animate);
    };
    this.animId = requestAnimationFrame(animate);
  }

  public stop(): void {
    if (this.animId !== null) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
  }

  public destroy(): void {
    this.stop();
    this.intersection?.disconnect();
    this.intersection = null;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.controls.dispose();
    this.renderer.dispose();
  }
}
