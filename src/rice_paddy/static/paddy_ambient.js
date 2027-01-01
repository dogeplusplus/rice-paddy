/**
 * Rice Paddy — Living Ambient Interactions (Working + Idle)
 *
 * Strictly < 12 draw calls total (max 11 simultaneous, 8-10 typical), ZERO per-frame allocations:
 *   1. Schooling Koi Fish (InstancedMesh, 14 koi, vertex-shader tail wiggle, underwater only) — 1 DC
 *   2. Soaring White Cranes / Egrets (InstancedMesh, 4 cranes, vertex-shader wing flapping) — 1 DC
 *   3. Skimming Jewel Dragonflies (InstancedMesh, 12 dragonflies, daytime only, wing shimmer) — 1 DC (0 at dusk/night)
 *   4. Seasonal Petals (daytime) / Warm Golden Fireflies (dusk/night) (mutually exclusive) — 1 DC
 *   5. Animated Timber Waterwheel (merged vertex-colored wheel, 2.2x speed when working) — 1 DC
 *   6. Bamboo Shishi-Odoshi Deer-Scarer Fountain (static basin/spout + GPU-pivoted rocking tube) — 1 DC
 *   7. Shared Water Splash & Ripple FX (waterwheel foam + shishi-odoshi knock splash + koi ripples) — 1 DC
 *   8. Drifting Wooden Harvest Sampan Boat (hull + canopy + oar + emissive bow lantern via aEmissive) — 1 DC
 *   9. Sampan Miniature Golden Rice Bales (InstancedMesh, up to 8 bales = floor(mergedCount / 2)) — 1 DC (0 when < 2)
 *  10. Dynamic Village Chimney Smoke (InstancedMesh, 24 rising hearth/active-building wisps) — 1 DC
 *  11. Reactive Work Sparks / Calligraphy Ink Motes / Flute Notes (InstancedMesh, 24 motes) — 1 DC (0 when idle/silent)
 */

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const KOI_COUNT = 14;
const CRANE_COUNT = 4;
const DRAGONFLY_COUNT = 12;
const PETAL_COUNT = 28;
const FIREFLY_COUNT = 32;
const WATER_FX_COUNT = 36;
const SAMPAN_MAX_BALES = 8;
const SMOKE_COUNT = 24;
const SPARK_COUNT = 24;

// ---------------------------------------------------------------------------
// Deterministic Helpers
// ---------------------------------------------------------------------------
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function defaultStreamCenterX(z) {
  return 5.8 + Math.sin(z * 0.21 + 0.40) * 2.45 + Math.cos(z * 0.11 - 0.30) * 0.85;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------
// Vertex-Colored Geometry Builders (with optional custom float attribute)
// ---------------------------------------------------------------------------
function bakeColoredGeo(rawGeo, hexColor, matrix = null, extraAttrName = null, extraVal = 0) {
  const g = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo.clone();
  rawGeo.dispose();
  if (matrix) g.applyMatrix4(matrix);
  if (!g.attributes.normal) g.computeVertexNormals();

  const pos = g.attributes.position;
  const count = pos.count;
  const colors = new Float32Array(count * 3);
  const c = new THREE.Color(hexColor);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute("position", pos);
  out.setAttribute("normal", g.attributes.normal);
  out.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  if (extraAttrName) {
    const arr = new Float32Array(count);
    arr.fill(extraVal);
    out.setAttribute(extraAttrName, new THREE.BufferAttribute(arr, 1));
  }
  g.dispose();
  return out;
}

function pushBox(list, w, h, d, hex, x, y, z, rx = 0, ry = 0, rz = 0, attrName = null, attrVal = 0) {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1)
  );
  list.push(bakeColoredGeo(new THREE.BoxGeometry(w, h, d), hex, m, attrName, attrVal));
}

function pushCyl(list, rt, rb, h, seg, hex, x, y, z, rx = 0, ry = 0, rz = 0, attrName = null, attrVal = 0) {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1)
  );
  list.push(bakeColoredGeo(new THREE.CylinderGeometry(rt, rb, h, seg), hex, m, attrName, attrVal));
}

/**
 * 1. Sculpted Koi Fish (nose along +Z, forked tail along -Z for vertex-shader lateral S-wave).
 */
function buildKoiGeometry() {
  const parts = [];
  // Plump streamlined head & torso
  const body = new THREE.SphereGeometry(0.11, 8, 6);
  body.scale(0.62, 0.56, 2.25);
  parts.push(bakeColoredGeo(body, 0xffffff));

  // Tapered tail peduncle
  pushCyl(parts, 0.022, 0.055, 0.22, 6, 0xf2ece4, 0, 0, -0.27, Math.PI / 2, 0, 0);
  // Forked translucent-look caudal tail fin
  pushBox(parts, 0.014, 0.11, 0.17, 0xfff8f0, 0, 0.03, -0.41, 0.28, 0, 0);
  pushBox(parts, 0.014, 0.11, 0.17, 0xfff8f0, 0, -0.03, -0.41, -0.28, 0, 0);
  // Dorsal fin
  pushBox(parts, 0.012, 0.075, 0.16, 0xfff6ec, 0, 0.075, -0.03, -0.18, 0, 0);
  // Pectoral fins
  pushBox(parts, 0.13, 0.012, 0.075, 0xfff6ec, 0.085, -0.02, 0.05, 0, -0.35, -0.15);
  pushBox(parts, 0.13, 0.012, 0.075, 0xfff6ec, -0.085, -0.02, 0.05, 0, 0.35, 0.15);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * 2. Soaring White Crane / Egret (wings spread along +/-X for GPU wing-flapping).
 */
function buildCraneGeometry() {
  const parts = [];
  const WHITE = 0xf8f6f0;
  const CREAM = 0xebe6db;
  const BLACK = 0x1d2326;
  const RED_CROWN = 0xc8382c;
  const BEAK = 0xdba544;

  // Slender avian torso
  const torso = new THREE.SphereGeometry(0.16, 8, 6);
  torso.scale(0.85, 0.65, 2.05);
  parts.push(bakeColoredGeo(torso, WHITE));

  // Graceful outstretched neck + head + vermilion crown + golden beak
  pushCyl(parts, 0.038, 0.055, 0.44, 6, WHITE, 0, 0.06, 0.46, Math.PI / 2 - 0.12, 0, 0);
  const head = new THREE.SphereGeometry(0.065, 7, 5);
  const headM = new THREE.Matrix4().makeTranslation(0, 0.10, 0.69);
  parts.push(bakeColoredGeo(head, WHITE, headM));
  pushBox(parts, 0.05, 0.028, 0.055, RED_CROWN, 0, 0.155, 0.69);
  pushCyl(parts, 0.006, 0.022, 0.22, 5, BEAK, 0, 0.09, 0.84, Math.PI / 2, 0, 0);

  // Dark tail feathers & trailing slender legs
  pushBox(parts, 0.16, 0.025, 0.22, BLACK, 0, 0.01, -0.38);
  pushCyl(parts, 0.012, 0.012, 0.42, 4, BLACK, -0.045, -0.03, -0.44, Math.PI / 2, 0, 0);
  pushCyl(parts, 0.012, 0.012, 0.42, 4, BLACK, 0.045, -0.03, -0.44, Math.PI / 2, 0, 0);

  // Broad sweeping white wings (segmented along X so GPU flap bends organically!) + black wingtips
  for (const sx of [-1, 1]) {
    // Inner wing panel
    pushBox(parts, 0.46, 0.028, 0.34, WHITE, sx * 0.34, 0.03, 0.02, 0, -sx * 0.08, 0);
    // Mid wing panel
    pushBox(parts, 0.44, 0.024, 0.28, CREAM, sx * 0.76, 0.03, -0.03, 0, -sx * 0.16, 0);
    // Trailing black secondary feather edge
    pushBox(parts, 0.42, 0.020, 0.08, BLACK, sx * 0.72, 0.026, -0.17, 0, -sx * 0.15, 0);
    // Obsidian black wingtips
    pushBox(parts, 0.32, 0.018, 0.19, BLACK, sx * 1.10, 0.03, -0.09, 0, -sx * 0.24, 0);
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * 3. Iridescent Jewel Dragonfly (slender body + 4 outstretched wings along +/-X).
 */
function buildDragonflyGeometry() {
  const parts = [];
  // Thorax + elongated needle abdomen (+Z forward)
  pushCyl(parts, 0.022, 0.018, 0.09, 5, 0x2ec4b6, 0, 0, 0.04, Math.PI / 2, 0, 0);
  pushCyl(parts, 0.013, 0.008, 0.22, 5, 0x56cfe1, 0, 0, -0.11, Math.PI / 2, 0, 0);
  // Head
  pushBox(parts, 0.036, 0.028, 0.030, 0xf4c95d, 0, 0.004, 0.10);
  // 4 Delicate outstretched wings
  for (const sx of [-1, 1]) {
    pushBox(parts, 0.17, 0.006, 0.042, 0xd8f8f5, sx * 0.095, 0.012, 0.045, 0, -sx * 0.12, 0);
    pushBox(parts, 0.15, 0.006, 0.036, 0xd8f8f5, sx * 0.085, 0.008, -0.005, 0, sx * 0.14, 0);
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * 4. Timber Waterwheel (hub + dual wooden rims + 8 spokes + 8 angled paddles, rotates around local X).
 */
function buildWaterwheelGeometry() {
  const parts = [];
  const WOOD = 0x7d583d;
  const WOOD_DARK = 0x4f3626;
  const IRON = 0x3b4448;

  // Axle & hub
  pushCyl(parts, 0.16, 0.16, 0.56, 8, WOOD_DARK, 0, 0, 0, 0, 0, Math.PI / 2);
  pushCyl(parts, 0.19, 0.19, 0.08, 8, IRON, -0.18, 0, 0, 0, 0, Math.PI / 2);
  pushCyl(parts, 0.19, 0.19, 0.08, 8, IRON, 0.18, 0, 0, 0, 0, Math.PI / 2);

  // 8 Spokes + 8 rim segments + 8 water paddles
  const spokes = 8;
  const radius = 0.88;
  for (let k = 0; k < spokes; k++) {
    const a = (k / spokes) * Math.PI * 2;
    const aMid = ((k + 0.5) / spokes) * Math.PI * 2;
    const cy = Math.sin(a) * radius;
    const cz = Math.cos(a) * radius;
    // Spoke
    pushBox(parts, 0.08, radius * 2.0, 0.08, WOOD, 0, 0, 0, a, 0, 0);
    // Rim chords on both sides of the wheel
    const ry = Math.sin(aMid) * (radius - 0.08);
    const rz = Math.cos(aMid) * (radius - 0.08);
    for (const sx of [-0.16, 0.16]) {
      pushBox(parts, 0.06, 0.66, 0.08, WOOD_DARK, sx, ry, rz, aMid, 0, 0);
    }
    // Scooped wooden paddle bucket
    pushBox(parts, 0.42, 0.14, 0.28, WOOD_DARK, 0, cy, cz, a + 0.18, 0, 0);
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * 5. Bamboo Shishi-Odoshi Deer-Scarer Fountain (static basin/spout + rocking bamboo tube in 1 DC!).
 * Uses vertex attribute `aRockMask` (0 = static base/spout/basin, 1 = pivoted rocking bamboo tube).
 */
function buildShishiOdoshiGeometry(pivotY) {
  const parts = [];
  const BAMBOO = 0x5c8a56;
  const BAMBOO_LIGHT = 0x76a66a;
  const BAMBOO_DARK = 0x3f643e;
  const STONE = 0x7f8b85;
  const STONE_DARK = 0x5b6661;
  const WATER = 0x78bdb7;
  const CORD = 0x2f2924;

  // --- Static Catch Basin, Strike Stone, Twin Posts & Bamboo Water Spout (aRockMask = 0) ---
  pushCyl(parts, 0.52, 0.58, 0.30, 8, STONE_DARK, 0, 0.05, 0.18, 0, 0, 0, "aRockMask", 0);
  pushCyl(parts, 0.42, 0.42, 0.05, 8, WATER, 0, 0.19, 0.18, 0, 0, 0, "aRockMask", 0);
  // Smooth strike stone behind the pivot (where the back of the bamboo knocks!)
  pushCyl(parts, 0.14, 0.18, 0.16, 7, STONE, 0, 0.10, -0.34, 0, 0, 0, "aRockMask", 0);

  // Twin forked bamboo support posts flanking pivot
  for (const sx of [-0.14, 0.14]) {
    pushCyl(parts, 0.032, 0.038, 0.62, 6, BAMBOO_DARK, sx, 0.28, 0, 0, 0, 0, "aRockMask", 0);
  }
  // Pivot dowel + black hemp lashing
  pushCyl(parts, 0.018, 0.018, 0.34, 5, CORD, 0, pivotY, 0, 0, 0, Math.PI / 2, "aRockMask", 0);

  // Rear tall bamboo water standpipe + angled spout dripping into the front bevel
  pushCyl(parts, 0.042, 0.048, 0.96, 6, BAMBOO, 0, 0.46, 0.56, 0, 0, 0, "aRockMask", 0);
  pushCyl(parts, 0.032, 0.036, 0.42, 6, BAMBOO_LIGHT, 0, 0.84, 0.40, Math.PI / 2 + 0.25, 0, 0, "aRockMask", 0);
  // Slender glistening water trickle from spout down toward tube mouth
  pushCyl(parts, 0.014, 0.018, 0.34, 5, 0xcff2ee, 0, 0.62, 0.24, 0, 0, 0, "aRockMask", 0);

  // --- Pivoted Rocking Bamboo Clapper Tube (aRockMask = 1) ---
  // Tube centered slightly forward of pivot so empty rear end is heavier, filled front tips forward!
  pushCyl(parts, 0.056, 0.062, 0.78, 7, BAMBOO_LIGHT, 0, pivotY, -0.02, Math.PI / 2, 0, 0, "aRockMask", 1);
  // Bamboo node rings + dark bevel mouth at front (+Z)
  pushCyl(parts, 0.065, 0.065, 0.035, 7, BAMBOO_DARK, 0, pivotY, -0.22, Math.PI / 2, 0, 0, "aRockMask", 1);
  pushCyl(parts, 0.065, 0.065, 0.035, 7, BAMBOO_DARK, 0, pivotY, 0.14, Math.PI / 2, 0, 0, "aRockMask", 1);
  pushCyl(parts, 0.042, 0.042, 0.08, 6, 0x263b2a, 0, pivotY + 0.01, 0.36, Math.PI / 2 - 0.35, 0, 0, "aRockMask", 1);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * 6. Drifting Wooden Harvest Sampan Boat (hull + curved bamboo canopy + trailing oar + glowing bow lantern).
 * Uses `aEmissive` vertex attribute (1.0 on bow paper lantern, 0.0 on wood/bamboo) for 1 single DC!
 */
function buildSampanHullGeometry() {
  const parts = [];
  const HULL = 0x7a5438;
  const HULL_DARK = 0x4f3523;
  const DECK = 0x9b744f;
  const CANOPY = 0xb99c6e;
  const CANOPY_TRIM = 0x5c422c;
  const LANTERN_GLOW = 0xffca6b;
  const LANTERN_CAP = 0x8f3428;

  // Flat-bottomed sampan hull with upturned bow (+Z) and stern (-Z)
  pushBox(parts, 0.72, 0.14, 1.56, HULL_DARK, 0, 0.04, 0, 0, 0, 0, "aEmissive", 0);
  // Port & starboard gunwales
  pushBox(parts, 0.08, 0.24, 1.62, HULL, -0.36, 0.16, 0, 0, 0, -0.18, "aEmissive", 0);
  pushBox(parts, 0.08, 0.24, 1.62, HULL, 0.36, 0.16, 0, 0, 0, 0.18, "aEmissive", 0);
  // Slatted inner cargo floor
  pushBox(parts, 0.62, 0.05, 1.44, DECK, 0, 0.12, 0, 0, 0, 0, "aEmissive", 0);
  // Upturned pointed bow (+Z) & stern (-Z)
  pushBox(parts, 0.50, 0.18, 0.52, HULL, 0, 0.16, 0.92, -0.32, 0, 0, "aEmissive", 0);
  pushBox(parts, 0.28, 0.14, 0.30, HULL_DARK, 0, 0.24, 1.18, -0.42, 0, 0, "aEmissive", 0);
  pushBox(parts, 0.54, 0.18, 0.44, HULL, 0, 0.15, -0.90, 0.28, 0, 0, "aEmissive", 0);

  // Arched woven-bamboo cabin awning over the rear half of the sampan
  pushBox(parts, 0.76, 0.06, 0.78, CANOPY, 0, 0.64, -0.34, 0, 0, 0, "aEmissive", 0);
  pushBox(parts, 0.06, 0.44, 0.78, CANOPY, -0.37, 0.44, -0.34, 0, 0, 0.16, "aEmissive", 0);
  pushBox(parts, 0.06, 0.44, 0.78, CANOPY, 0.37, 0.44, -0.34, 0, 0, -0.16, "aEmissive", 0);
  pushBox(parts, 0.78, 0.05, 0.06, CANOPY_TRIM, 0, 0.65, 0.05, 0, 0, 0, "aEmissive", 0);
  pushBox(parts, 0.78, 0.05, 0.06, CANOPY_TRIM, 0, 0.65, -0.73, 0, 0, 0, "aEmissive", 0);

  // Trailing wooden sculling oar at stern
  pushCyl(parts, 0.022, 0.026, 0.95, 5, HULL_DARK, 0.18, 0.20, -1.24, Math.PI / 2 + 0.34, 0.14, 0, "aEmissive", 0);

  // Bow lantern pole + warm glowing paper lantern (aEmissive = 1.0!)
  pushCyl(parts, 0.022, 0.026, 0.68, 5, HULL_DARK, 0, 0.52, 1.14, 0.24, 0, 0, "aEmissive", 0);
  pushBox(parts, 0.05, 0.04, 0.22, HULL_DARK, 0, 0.82, 1.28, 0, 0, 0, "aEmissive", 0);
  pushCyl(parts, 0.08, 0.08, 0.03, 6, LANTERN_CAP, 0, 0.75, 1.36, 0, 0, 0, "aEmissive", 0);
  pushCyl(parts, 0.105, 0.095, 0.19, 7, LANTERN_GLOW, 0, 0.64, 1.36, 0, 0, 0, "aEmissive", 1);
  pushCyl(parts, 0.07, 0.07, 0.03, 6, LANTERN_CAP, 0, 0.53, 1.36, 0, 0, 0, "aEmissive", 0);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Miniature golden rice bale carried inside the drifting Harvest Sampan hull.
 */
function buildSampanBaleGeometry() {
  const parts = [];
  pushCyl(parts, 0.095, 0.095, 0.24, 7, 0xe8b948, 0, 0.095, 0, 0, 0, Math.PI / 2);
  pushCyl(parts, 0.102, 0.102, 0.04, 7, 0xb6392c, 0, 0.095, 0, 0, 0, Math.PI / 2);
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

// ---------------------------------------------------------------------------
// Topology Normalization (Pure Boundary Helpers)
// ---------------------------------------------------------------------------
function normalizeKoiZones(topology) {
  const defaultWaterY = topology?.waterY ?? -0.18;
  const raw = topology?.landmarks?.koiZones;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((z) => ({
      x: z.x ?? z.cx ?? z.center?.x ?? 6.0,
      z: z.z ?? z.cz ?? z.center?.z ?? 0.0,
      rx: Math.max(0.45, z.rx ?? z.radius ?? 1.0),
      rz: Math.max(0.45, z.rz ?? z.radius ?? 1.4),
      waterY: z.waterY ?? defaultWaterY,
    }));
  }
  // Safe Longji river channel pools (strictly inside |x - streamCenterX(z)| < 1.15!)
  return [
    { x: defaultStreamCenterX(-1.4), z: -1.4, rx: 0.92, rz: 1.95, waterY: defaultWaterY },
    { x: defaultStreamCenterX(8.4), z: 8.4, rx: 0.95, rz: 2.20, waterY: defaultWaterY },
  ];
}

function createSampanSampler(topology) {
  const defaultWaterY = topology?.waterY ?? -0.18;
  const sp = topology?.landmarks?.sampanPath;
  const out = { x: 6.0, y: defaultWaterY, z: 0.0 };

  if (typeof sp === "function") {
    return (t) => {
      const pt = sp(((t % 1) + 1) % 1);
      if (pt) {
        out.x = pt.x ?? 6.0;
        out.z = pt.z ?? 0.0;
        out.y = pt.waterY ?? pt.y ?? defaultWaterY;
      }
      return out;
    };
  }
  if (Array.isArray(sp) && sp.length >= 2) {
    const n = sp.length;
    return (t) => {
      const u = (((t % 1) + 1) % 1) * n;
      const i0 = Math.floor(u) % n;
      const i1 = (i0 + 1) % n;
      const f = u - Math.floor(u);
      const a = sp[i0];
      const b = sp[i1];
      out.x = a.x + (b.x - a.x) * f;
      out.z = a.z + (b.z - a.z) * f;
      out.y = (a.waterY ?? a.y ?? defaultWaterY) + ((b.waterY ?? b.y ?? defaultWaterY) - (a.waterY ?? a.y ?? defaultWaterY)) * f;
      return out;
    };
  }
  // Smooth back-and-forth glide along Longji winding jade river channel (z in [-9.2, 11.4])
  return (t) => {
    const phase = (((t % 1) + 1) % 1) * Math.PI * 2;
    const z = 1.1 + Math.sin(phase) * 9.8;
    const side = Math.cos(phase) * 0.28;
    out.x = defaultStreamCenterX(z) + side;
    out.z = z;
    out.y = defaultWaterY;
    return out;
  };
}

// ---------------------------------------------------------------------------
// Public Factory: createAmbientLife
// ---------------------------------------------------------------------------
export function createAmbientLife({ scene, topology, materials, getMat } = {}) {
  const ownedGeometries = [];
  const ownedMaterials = [];
  const trackGeo = (g) => { ownedGeometries.push(g); return g; };
  const trackMat = (m) => { ownedMaterials.push(m); return m; };

  const sampleWorldY = (x, z) => {
    if (typeof topology?.sampleSmoothTerrainHeight === "function") return topology.sampleSmoothTerrainHeight(x, z);
    if (typeof topology?.sampleHeight === "function") return topology.sampleHeight(x, z);
    if (typeof topology?.getHeight === "function") return topology.getHeight(x, z);
    return null;
  };

  const gradientMap = materials?.toonGradient || materials?.wood?.gradientMap || materials?.plaster?.gradientMap || null;
  const lm = topology?.landmarks || {};
  const defaultWaterY = topology?.waterY ?? -0.18;

  const group = new THREE.Group();
  group.name = "ambient_life";

  // Pre-allocated zero-allocation scratch temporaries (NEVER allocate in update()!)
  const _dummy = new THREE.Object3D();
  const _zeroScale = new THREE.Vector3(0, 0, 0);
  const _initZeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  const _colorTmp = new THREE.Color();
  const _sparkPhaseCol = new THREE.Color(0xffd264);
  const _fluteNoteCol = new THREE.Color(0xa6f0d8);

  // =========================================================================
  // 1. SCHOOLING KOI FISH (14 koi, 1 DC, vertex-shader tail wiggle!)
  // =========================================================================
  const koiZones = normalizeKoiZones(topology);
  const koiTimeUniform = { value: 0 };
  const koiGeo = trackGeo(buildKoiGeometry());
  const koiPhases = new Float32Array(KOI_COUNT);
  for (let i = 0; i < KOI_COUNT; i++) koiPhases[i] = hash1(i * 7.3) * Math.PI * 2;
  koiGeo.setAttribute("aPhase", new THREE.InstancedBufferAttribute(koiPhases, 1));

  const koiMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  koiMat.onBeforeCompile = (shader) => {
    shader.uniforms.uKoiTime = koiTimeUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aPhase;\nuniform float uKoiTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
         float tailW = smoothstep(0.16, -0.45, transformed.z);
         float wag = sin(uKoiTime * 6.4 + aPhase - transformed.z * 7.5);
         transformed.x += wag * 0.085 * tailW * tailW;`
      );
  };

  const koiMesh = new THREE.InstancedMesh(koiGeo, koiMat, KOI_COUNT);
  koiMesh.frustumCulled = false;

  const koiPalette = [0xe85a2a, 0xd83a28, 0xf2b938, 0xf5efe6, 0xeb7830, 0xf0c954];
  const koiZoneIdx = new Uint8Array(KOI_COUNT);
  const koiOrbitPhase = new Float32Array(KOI_COUNT);
  const koiOrbitSpeed = new Float32Array(KOI_COUNT);
  const koiOrbitScale = new Float32Array(KOI_COUNT);
  const koiSize = new Float32Array(KOI_COUNT);
  const koiCurX = new Float32Array(KOI_COUNT);
  const koiCurZ = new Float32Array(KOI_COUNT);
  const koiYaw = new Float32Array(KOI_COUNT);
  const koiLureBiasX = new Float32Array(KOI_COUNT);
  const koiLureBiasZ = new Float32Array(KOI_COUNT);

  for (let i = 0; i < KOI_COUNT; i++) {
    const zi = i % koiZones.length;
    const z = koiZones[zi];
    koiZoneIdx[i] = zi;
    koiOrbitPhase[i] = (i / KOI_COUNT) * Math.PI * 2 + hash1(i * 3.1) * 0.9;
    koiOrbitSpeed[i] = (0.42 + hash1(i * 5.7) * 0.28) * (i % 2 === 0 ? 1 : -1);
    koiOrbitScale[i] = 0.42 + hash1(i * 9.3) * 0.36; // <= 0.78 keeps koi strictly underwater
    koiSize[i] = 0.84 + hash1(i * 11.9) * 0.36;
    koiCurX[i] = z.x;
    koiCurZ[i] = z.z;
    koiYaw[i] = 0;
    _colorTmp.setHex(koiPalette[i % koiPalette.length]);
    koiMesh.setColorAt(i, _colorTmp);
    koiMesh.setMatrixAt(i, _initZeroMat);
  }
  koiMesh.instanceMatrix.needsUpdate = true;
  if (koiMesh.instanceColor) koiMesh.instanceColor.needsUpdate = true;
  group.add(koiMesh);

  // =========================================================================
  // 2. SOARING WHITE CRANES / EGRETS (4 birds, 1 DC, GPU wing flapping!)
  // =========================================================================
  const craneTimeUniform = { value: 0 };
  const craneGeo = trackGeo(buildCraneGeometry());
  const cranePhases = new Float32Array(CRANE_COUNT);
  for (let i = 0; i < CRANE_COUNT; i++) cranePhases[i] = i * 1.65;
  craneGeo.setAttribute("aPhase", new THREE.InstancedBufferAttribute(cranePhases, 1));

  const craneMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  craneMat.onBeforeCompile = (shader) => {
    shader.uniforms.uCraneTime = craneTimeUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aPhase;\nuniform float uCraneTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
         float wingDist = max(0.0, abs(transformed.x) - 0.14);
         float glideCycle = smoothstep(-0.25, 0.35, sin(uCraneTime * 0.55 + aPhase));
         float flap = sin(uCraneTime * 4.4 + aPhase * 2.1 - wingDist * 1.65) * (0.28 + 0.72 * glideCycle);
         transformed.y += flap * wingDist * 0.42;
         transformed.x *= 1.0 - abs(flap) * wingDist * 0.08;`
      );
  };

  const craneMesh = new THREE.InstancedMesh(craneGeo, craneMat, CRANE_COUNT);
  craneMesh.frustumCulled = false;
  const craneAngle = new Float32Array(CRANE_COUNT);
  const craneSpeed = new Float32Array(CRANE_COUNT);
  const craneAltOff = new Float32Array(CRANE_COUNT);
  const craneRadOff = new Float32Array(CRANE_COUNT);
  let craneBusyBlend = 0;
  for (let i = 0; i < CRANE_COUNT; i++) {
    craneAngle[i] = (i / CRANE_COUNT) * Math.PI * 2 + 0.4;
    craneSpeed[i] = 0.11 + hash1(i * 4.3) * 0.045;
    craneAltOff[i] = (i - 1.5) * 1.1;
    craneRadOff[i] = (i % 2 === 0 ? -1.8 : 1.8) + (hash1(i * 8.1) - 0.5) * 2.0;
    craneMesh.setMatrixAt(i, _initZeroMat);
  }
  craneMesh.instanceMatrix.needsUpdate = true;
  group.add(craneMesh);

  // =========================================================================
  // 3 & 4. SKIMMING JEWEL DRAGONFLIES + DAY PETALS / NIGHT FIREFLIES (2 active DCs!)
  // =========================================================================
  const dfTimeUniform = { value: 0 };
  const dfGeo = trackGeo(buildDragonflyGeometry());
  const dfPhases = new Float32Array(DRAGONFLY_COUNT);
  for (let i = 0; i < DRAGONFLY_COUNT; i++) dfPhases[i] = i * 2.3;
  dfGeo.setAttribute("aPhase", new THREE.InstancedBufferAttribute(dfPhases, 1));

  const dfMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  dfMat.onBeforeCompile = (shader) => {
    shader.uniforms.uDfTime = dfTimeUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aPhase;\nuniform float uDfTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
         float wSpan = max(0.0, abs(transformed.x) - 0.025);
         transformed.y += sin(uDfTime * 34.0 + aPhase) * wSpan * 0.32;`
      );
  };

  const dragonflyMesh = new THREE.InstancedMesh(dfGeo, dfMat, DRAGONFLY_COUNT);
  dragonflyMesh.frustumCulled = false;
  const dfHomeX = new Float32Array(DRAGONFLY_COUNT);
  const dfHomeY = new Float32Array(DRAGONFLY_COUNT);
  const dfHomeZ = new Float32Array(DRAGONFLY_COUNT);
  const dfPalette = [0x2ec4b6, 0x38d9c0, 0xf2c84b, 0x52b6e8, 0x62e2a0];
  const paddyOriginX = topology?.paddyCenter?.x ?? lm.harvest?.x ?? -7.2;
  const paddyOriginZ = topology?.paddyCenter?.z ?? lm.harvest?.z ?? -5.8;
  for (let i = 0; i < DRAGONFLY_COUNT; i++) {
    const overWater = i < 5;
    if (overWater) {
      const z = koiZones[i % koiZones.length];
      dfHomeX[i] = z.x + (hash1(i * 3.7) - 0.5) * z.rx * 1.4;
      dfHomeZ[i] = z.z + (hash1(i * 4.3) - 0.5) * z.rz * 1.4;
      dfHomeY[i] = z.waterY + 0.58 + hash1(i * 5.1) * 0.45;
    } else {
      const a = ((i - 5) / 7) * Math.PI * 1.65 - 0.8;
      const rad = 5.5 + (i % 3) * 2.8;
      const px = paddyOriginX + Math.cos(a) * rad;
      const pz = paddyOriginZ + Math.sin(a) * rad;
      dfHomeX[i] = px;
      dfHomeZ[i] = pz;
      dfHomeY[i] = (sampleWorldY(px, pz) ?? 2.2) + 0.65 + hash1(i * 6.9) * 0.45;
    }
    _colorTmp.setHex(dfPalette[i % dfPalette.length]);
    dragonflyMesh.setColorAt(i, _colorTmp);
    dragonflyMesh.setMatrixAt(i, _initZeroMat);
  }
  dragonflyMesh.instanceMatrix.needsUpdate = true;
  if (dragonflyMesh.instanceColor) dragonflyMesh.instanceColor.needsUpdate = true;
  group.add(dragonflyMesh);

  // Daytime Seasonal Plum / Sakura Petals (mutually exclusive with Dusk/Night Fireflies)
  const petalGeo = trackGeo(new THREE.PlaneGeometry(0.11, 0.08));
  const petalMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.84,
    side: THREE.DoubleSide,
  }));
  const petalMesh = new THREE.InstancedMesh(petalGeo, petalMat, PETAL_COUNT);
  petalMesh.frustumCulled = false;
  const petalX = new Float32Array(PETAL_COUNT);
  const petalY = new Float32Array(PETAL_COUNT);
  const petalZ = new Float32Array(PETAL_COUNT);
  const petalPhase = new Float32Array(PETAL_COUNT);
  const petalPalette = [0xf7e6e4, 0xf2c8ce, 0xfbeee6, 0xedb8c2];
  for (let i = 0; i < PETAL_COUNT; i++) {
    petalX[i] = (hash1(i * 2.7) - 0.5) * 32;
    petalY[i] = 1.5 + hash1(i * 4.9) * 7.5;
    petalZ[i] = (hash1(i * 8.3) - 0.5) * 30;
    petalPhase[i] = hash1(i * 11.1) * Math.PI * 2;
    _colorTmp.setHex(petalPalette[i % petalPalette.length]);
    petalMesh.setColorAt(i, _colorTmp);
    petalMesh.setMatrixAt(i, _initZeroMat);
  }
  petalMesh.instanceMatrix.needsUpdate = true;
  if (petalMesh.instanceColor) petalMesh.instanceColor.needsUpdate = true;
  group.add(petalMesh);

  // Dusk / Night Warm Golden Fireflies (shown ONLY when moodKey === "sunset" || moodKey === "moonlit")
  const fireflyGeo = trackGeo(new THREE.OctahedronGeometry(0.068, 0));
  const fireflyMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffe27a,
    transparent: true,
    opacity: 0.0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  }));
  const fireflyMesh = new THREE.InstancedMesh(fireflyGeo, fireflyMat, FIREFLY_COUNT);
  fireflyMesh.frustumCulled = false;
  fireflyMesh.visible = false;
  const ffBaseX = new Float32Array(FIREFLY_COUNT);
  const ffBaseY = new Float32Array(FIREFLY_COUNT);
  const ffBaseZ = new Float32Array(FIREFLY_COUNT);
  const ffPhase = new Float32Array(FIREFLY_COUNT);
  for (let i = 0; i < FIREFLY_COUNT; i++) {
    const overPool = i < 12;
    if (overPool) {
      const z = koiZones[i % koiZones.length];
      ffBaseX[i] = z.x + (hash1(i * 3.3) - 0.5) * 3.6;
      ffBaseZ[i] = z.z + (hash1(i * 6.1) - 0.5) * 4.4;
      ffBaseY[i] = z.waterY + 0.75 + hash1(i * 9.7) * 1.45;
    } else {
      const px = (hash1(i * 4.1) - 0.5) * 26;
      const pz = (hash1(i * 7.7) - 0.5) * 24;
      ffBaseX[i] = px;
      ffBaseZ[i] = pz;
      ffBaseY[i] = (sampleWorldY(px, pz) ?? 1.8) + 0.9 + hash1(i * 12.3) * 2.1;
    }
    ffPhase[i] = i * 1.37;
    fireflyMesh.setMatrixAt(i, _initZeroMat);
  }
  fireflyMesh.instanceMatrix.needsUpdate = true;
  group.add(fireflyMesh);

  // =========================================================================
  // 5. ANIMATED TIMBER WATERWHEEL (1 DC, spins 2.2x faster when working!)
  // =========================================================================
  const wwRaw = lm.waterwheel;
  const wwX = wwRaw?.x ?? 7.75;
  const wwZ = wwRaw?.z ?? -0.20;
  const wwGround = sampleWorldY(wwX + 1.0, wwZ);
  const wwY = wwRaw?.y ?? ((wwGround !== null ? wwGround : 0.42) + 0.56);
  const wwRotY = wwRaw?.rotY ?? 0;

  const waterwheelGeo = trackGeo(buildWaterwheelGeometry());
  const waterwheelMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const waterwheelMesh = new THREE.Mesh(waterwheelGeo, waterwheelMat);
  waterwheelMesh.position.set(wwX, wwY, wwZ);
  waterwheelMesh.rotation.y = wwRotY;
  waterwheelMesh.castShadow = true;
  group.add(waterwheelMesh);
  let wheelAngle = 0;

  // =========================================================================
  // 6. BAMBOO SHISHI-ODOSHI DEER-SCARER FOUNTAIN (1 DC with GPU-pivoted tube!)
  // =========================================================================
  const shRaw = lm.shishiOdoshi;
  const shX = shRaw?.x ?? 3.65;
  const shZ = shRaw?.z ?? 8.85;
  const shY = shRaw?.y ?? (sampleWorldY(shX, shZ) ?? 0.48);
  const shRotY = shRaw?.rotY ?? -0.52;
  const SHISHI_PIVOT_Y = 0.44;
  const shishiAngleUniform = { value: -0.34 };
  const shishiPivotUniform = { value: new THREE.Vector3(0, SHISHI_PIVOT_Y, 0) };

  const shishiGeo = trackGeo(buildShishiOdoshiGeometry(SHISHI_PIVOT_Y));
  const shishiMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  shishiMat.onBeforeCompile = (shader) => {
    shader.uniforms.uRockAngle = shishiAngleUniform;
    shader.uniforms.uPivot = shishiPivotUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aRockMask;\nuniform float uRockAngle;\nuniform vec3 uPivot;")
      .replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>
         if (aRockMask > 0.5) {
           float nc = cos(uRockAngle);
           float ns = sin(uRockAngle);
           float ny = objectNormal.y * nc - objectNormal.z * ns;
           float nz = objectNormal.y * ns + objectNormal.z * nc;
           objectNormal.y = ny;
           objectNormal.z = nz;
         }`
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
         if (aRockMask > 0.5) {
           vec3 rel = transformed - uPivot;
           float rc = cos(uRockAngle);
           float rs = sin(uRockAngle);
           transformed.y = uPivot.y + rel.y * rc - rel.z * rs;
           transformed.z = uPivot.z + rel.y * rs + rel.z * rc;
         }`
      );
  };

  const shishiMesh = new THREE.Mesh(shishiGeo, shishiMat);
  shishiMesh.position.set(shX, shY, shZ);
  shishiMesh.rotation.y = shRotY;
  shishiMesh.castShadow = true;
  shishiMesh.receiveShadow = true;
  shishiMesh.matrixAutoUpdate = false;
  shishiMesh.updateMatrix();
  group.add(shishiMesh);

  // =========================================================================
  // 7. SHARED WATER SPLASH & RIPPLE FX (waterwheel foam + shishi-odoshi + koi ripples, 1 DC!)
  // =========================================================================
  const waterFxGeo = trackGeo(new THREE.OctahedronGeometry(0.085, 0));
  const waterFxMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xe6f8f5,
    transparent: true,
    opacity: 0.78,
  }));
  const waterFxMesh = new THREE.InstancedMesh(waterFxGeo, waterFxMat, WATER_FX_COUNT);
  waterFxMesh.frustumCulled = false;
  for (let i = 0; i < WATER_FX_COUNT; i++) waterFxMesh.setMatrixAt(i, _initZeroMat);
  waterFxMesh.instanceMatrix.needsUpdate = true;
  group.add(waterFxMesh);

  // =========================================================================
  // 8 & 9. DRIFTING WOODEN HARVEST SAMPAN BOAT + MINIATURE RICE BALES (2 DCs max)
  // =========================================================================
  const sampleSampan = createSampanSampler(topology);
  const sampanGlowUniform = { value: 0.45 };

  const sampanGroup = new THREE.Group();
  sampanGroup.name = "harvest_sampan";

  const sampanHullGeo = trackGeo(buildSampanHullGeometry());
  const sampanHullMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  sampanHullMat.onBeforeCompile = (shader) => {
    shader.uniforms.uLanternGlow = sampanGlowUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aEmissive;\nvarying float vEmissive;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvEmissive = aEmissive;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uLanternGlow;\nvarying float vEmissive;")
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
         totalEmissiveRadiance += vec3(1.0, 0.68, 0.24) * vEmissive * uLanternGlow;`
      );
  };
  const sampanHullMesh = new THREE.Mesh(sampanHullGeo, sampanHullMat);
  sampanHullMesh.castShadow = true;
  sampanHullMesh.matrixAutoUpdate = false;
  sampanHullMesh.updateMatrix();
  sampanGroup.add(sampanHullMesh);

  // Miniature golden rice bales stacked neatly in the open forward hull (up to 8 bales!)
  const baleGeo = trackGeo(buildSampanBaleGeometry());
  const baleMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const sampanBalesMesh = new THREE.InstancedMesh(baleGeo, baleMat, SAMPAN_MAX_BALES);
  sampanBalesMesh.frustumCulled = false;
  sampanBalesMesh.visible = false;
  const baleSlots = [
    [-0.14, 0.14, 0.22], [0.14, 0.14, 0.22],
    [-0.14, 0.14, 0.46], [0.14, 0.14, 0.46],
    [-0.12, 0.30, 0.30], [0.12, 0.30, 0.30],
    [0.00, 0.30, 0.54],  [0.00, 0.45, 0.34],
  ];
  for (let i = 0; i < SAMPAN_MAX_BALES; i++) {
    sampanBalesMesh.setMatrixAt(i, _initZeroMat);
  }
  sampanBalesMesh.instanceMatrix.needsUpdate = true;
  sampanGroup.add(sampanBalesMesh);
  group.add(sampanGroup);

  let sampanYaw = 0;
  let visibleBales = 0;
  let lastMergedCount = 0;

  // =========================================================================
  // 10. DYNAMIC VILLAGE CHIMNEY SMOKE (InstancedMesh, 24 soft wisps, 1 DC)
  // =========================================================================
  const hearthRaw = lm.hearth || lm.restInn || lm.inn;
  const hearthX = hearthRaw?.x ?? -10.5;
  const hearthZ = hearthRaw?.z ?? 16.4;
  const hearthY = (hearthRaw?.y ?? sampleWorldY(hearthX, hearthZ) ?? 0.55) + 1.45;

  const smokeGeo = trackGeo(new THREE.IcosahedronGeometry(0.22, 1));
  const smokeMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xf0eee8,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  }));
  const chimneySmokeMesh = new THREE.InstancedMesh(smokeGeo, smokeMat, SMOKE_COUNT);
  chimneySmokeMesh.frustumCulled = false;
  for (let i = 0; i < SMOKE_COUNT; i++) chimneySmokeMesh.setMatrixAt(i, _initZeroMat);
  chimneySmokeMesh.instanceMatrix.needsUpdate = true;
  group.add(chimneySmokeMesh);

  // =========================================================================
  // 11. REACTIVE WORK SPARKS / CALLIGRAPHY INK MOTES / FLUTE NOTES (24 motes, 1 DC)
  // =========================================================================
  const sparkGeo = trackGeo(new THREE.OctahedronGeometry(0.082, 0));
  const sparkMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.90,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  }));
  const workSparksMesh = new THREE.InstancedMesh(sparkGeo, sparkMat, SPARK_COUNT);
  workSparksMesh.frustumCulled = false;
  workSparksMesh.visible = false;
  for (let i = 0; i < SPARK_COUNT; i++) {
    workSparksMesh.setMatrixAt(i, _initZeroMat);
    workSparksMesh.setColorAt(i, _sparkPhaseCol);
  }
  workSparksMesh.instanceMatrix.needsUpdate = true;
  if (workSparksMesh.instanceColor) workSparksMesh.instanceColor.needsUpdate = true;
  group.add(workSparksMesh);

  if (scene) scene.add(group);

  // -------------------------------------------------------------------------
  // Mood, Art Style & Merged Count Controls
  // -------------------------------------------------------------------------
  let currentMood = "morning";

  function setMergedCount(count) {
    const next = Math.max(0, Math.floor(Number(count) || 0));
    lastMergedCount = next;
    const bales = Math.min(SAMPAN_MAX_BALES, Math.floor(next / 2));
    if (bales === visibleBales) return;
    visibleBales = bales;
    sampanBalesMesh.visible = bales > 0;
    for (let i = 0; i < SAMPAN_MAX_BALES; i++) {
      if (i < bales) {
        const s = baleSlots[i];
        _dummy.position.set(s[0], s[1], s[2]);
        _dummy.rotation.set(0, (i % 2 === 0 ? 0.08 : -0.08), 0);
        _dummy.scale.set(1, 1, 1);
      } else {
        _dummy.position.set(0, 0, 0);
        _dummy.rotation.set(0, 0, 0);
        _dummy.scale.copy(_zeroScale);
      }
      _dummy.updateMatrix();
      sampanBalesMesh.setMatrixAt(i, _dummy.matrix);
    }
    sampanBalesMesh.instanceMatrix.needsUpdate = true;
  }

  function setMood(moodKey, artStyle) {
    if (moodKey) currentMood = moodKey;
    if (artStyle) {
      const st = String(artStyle).toLowerCase();
      if (st.includes("ink") || st.includes("shuimo") || st.includes("sumi")) {
        _colorTmp.setHex(0xe8eef0);
        smokeMat.color.setHex(0xd6dee0);
      } else if (st.includes("woodblock") || st.includes("ukiyo") || st.includes("warm")) {
        _colorTmp.setHex(0xfff0da);
        smokeMat.color.setHex(0xf6ead8);
      } else {
        _colorTmp.setHex(0xffffff);
        smokeMat.color.setHex(0xf0eee8);
      }
      sampanHullMat.color.copy(_colorTmp);
      waterwheelMat.color.copy(_colorTmp);
      shishiMat.color.copy(_colorTmp);
    }
  }

  // -------------------------------------------------------------------------
  // 60FPS Update Loop (ZERO per-frame allocations!)
  // -------------------------------------------------------------------------
  function update(elapsed, dt, state) {
    const safeDt = Math.min(Math.max(dt || 0, 0), 0.05);
    const activePhase = state?.activePhase || "";
    const isWorking = Boolean(activePhase);
    const moodKey = state?.moodKey || currentMood || "morning";
    currentMood = moodKey;
    const isDuskOrNight = moodKey === "sunset" || moodKey === "moonlit" || Boolean(state?.isNightTime);
    const isNight = moodKey === "moonlit" || Boolean(state?.isNightTime);

    if (typeof state?.mergedCount === "number" && state.mergedCount !== lastMergedCount) {
      setMergedCount(state.mergedCount);
    }

    // Shader time uniforms
    koiTimeUniform.value = elapsed;
    craneTimeUniform.value = elapsed;
    dfTimeUniform.value = elapsed;

    // Sampan bow lantern glow smooth transition
    const wantLanternGlow = isNight ? 1.95 : moodKey === "sunset" ? 1.35 : moodKey === "rain" ? 1.1 : 0.35;
    sampanGlowUniform.value += (wantLanternGlow - sampanGlowUniform.value) * Math.min(1, (safeDt || 0.016) * 3.0);

    // -----------------------------------------------------------------------
    // 1. Schooling Koi Fish (figure-8 / elliptical underwater paths + fishing lure attraction)
    // -----------------------------------------------------------------------
    const fishSpot = state?.fishingSpot || null;
    for (let i = 0; i < KOI_COUNT; i++) {
      const z = koiZones[koiZoneIdx[i]];
      let targetBiasX = 0;
      let targetBiasZ = 0;
      let radiusShrink = 1.0;

      if (fishSpot) {
        const fdx = fishSpot.x - z.x;
        const fdz = fishSpot.z - z.z;
        const fDist = Math.hypot(fdx, fdz);
        if (fDist < 9.5 && fDist > 0.01) {
          // Bias toward the fishing bobber while clamping strictly inside safe underwater ellipse
          const ux = fdx / fDist;
          const uz = fdz / fDist;
          targetBiasX = ux * z.rx * 0.42;
          targetBiasZ = uz * z.rz * 0.42;
          radiusShrink = 0.56;
        }
      }

      const biasLerp = Math.min(1, (safeDt || 0.016) * 1.4);
      koiLureBiasX[i] += (targetBiasX - koiLureBiasX[i]) * biasLerp;
      koiLureBiasZ[i] += (targetBiasZ - koiLureBiasZ[i]) * biasLerp;

      const ang = elapsed * koiOrbitSpeed[i] + koiOrbitPhase[i];
      const os = koiOrbitScale[i] * radiusShrink;
      // Blend figure-8 (even koi) and smooth ellipse (odd koi), strictly bounded inside 0.85 * (rx, rz)
      let lx;
      let lz;
      if ((i & 1) === 0) {
        lx = Math.sin(ang) * z.rx * os;
        lz = Math.sin(ang * 2.0) * 0.5 * z.rz * os;
      } else {
        lx = Math.cos(ang) * z.rx * os;
        lz = Math.sin(ang) * z.rz * os;
      }
      const nextX = z.x + clamp(koiLureBiasX[i] + lx, -z.rx * 0.84, z.rx * 0.84);
      const nextZ = z.z + clamp(koiLureBiasZ[i] + lz, -z.rz * 0.84, z.rz * 0.84);
      const vx = nextX - koiCurX[i];
      const vz = nextZ - koiCurZ[i];
      if (vx * vx + vz * vz > 1e-7) {
        const wantYaw = Math.atan2(vx, vz);
        const diff = ((wantYaw - koiYaw[i] + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        koiYaw[i] += diff * Math.min(1, (safeDt || 0.016) * 8.0);
      }
      koiCurX[i] = nextX;
      koiCurZ[i] = nextZ;

      const sc = koiSize[i];
      _dummy.position.set(nextX, z.waterY - 0.16 + Math.sin(elapsed * 1.4 + i) * 0.025, nextZ);
      _dummy.rotation.set(0, koiYaw[i], 0);
      _dummy.scale.set(sc, sc, sc);
      _dummy.updateMatrix();
      koiMesh.setMatrixAt(i, _dummy.matrix);
    }
    koiMesh.instanceMatrix.needsUpdate = true;

    // -----------------------------------------------------------------------
    // 2. Soaring White Cranes (glide lower when idle, soar wider & higher when busy!)
    // -----------------------------------------------------------------------
    craneBusyBlend += ((isWorking ? 1.0 : 0.0) - craneBusyBlend) * Math.min(1, (safeDt || 0.016) * 0.9);
    const baseRadius = 15.5 + craneBusyBlend * 6.5;
    const baseAlt = 10.6 + craneBusyBlend * 3.8;

    for (let i = 0; i < CRANE_COUNT; i++) {
      craneAngle[i] += craneSpeed[i] * (1.0 + craneBusyBlend * 0.25) * safeDt;
      const a = craneAngle[i];
      const rad = baseRadius + craneRadOff[i] + Math.sin(a * 2.0 + i) * 2.4;
      const cx = Math.cos(a) * rad;
      const cz = Math.sin(a) * rad * 0.88;
      const cy = baseAlt + craneAltOff[i] + Math.sin(elapsed * 0.65 + i * 1.7) * 0.85;

      // Tangent heading along counter-clockwise thermal orbit
      const tx = -Math.sin(a) * rad;
      const tz = Math.cos(a) * rad * 0.88;
      const yaw = Math.atan2(tx, tz);
      const bank = -0.22 - craneBusyBlend * 0.08 + Math.sin(elapsed * 0.8 + i) * 0.05;
      const pitch = Math.cos(elapsed * 0.65 + i * 1.7) * 0.08;

      _dummy.position.set(cx, cy, cz);
      _dummy.rotation.set(pitch, yaw, bank);
      _dummy.scale.set(1.05, 1.05, 1.05);
      _dummy.updateMatrix();
      craneMesh.setMatrixAt(i, _dummy.matrix);
    }
    craneMesh.instanceMatrix.needsUpdate = true;

    // -----------------------------------------------------------------------
    // 3 & 4. Daytime Jewel Dragonflies + Petals  vs  Dusk/Night Golden Fireflies
    // -----------------------------------------------------------------------
    const showDayBugs = !isDuskOrNight;
    dragonflyMesh.visible = showDayBugs;
    petalMesh.visible = showDayBugs;
    fireflyMesh.visible = isDuskOrNight;

    if (showDayBugs) {
      // Hover-pause-dart dragonflies over flooded paddies & river
      for (let i = 0; i < DRAGONFLY_COUNT; i++) {
        const phase = elapsed * 0.55 + i * 1.73;
        // Stepped smooth wave creates authentic dragonfly hover pauses punctuated by quick darts!
        const dartU = phase + Math.sin(phase * 2.0) * 0.42;
        const dx = Math.sin(dartU * 1.3 + i) * 1.45;
        const dz = Math.cos(dartU * 0.95 + i * 0.7) * 1.35;
        const dy = Math.sin(elapsed * 2.6 + i * 1.9) * 0.16;

        const vx = Math.cos(dartU * 1.3 + i) * 1.3;
        const vz = -Math.sin(dartU * 0.95 + i * 0.7) * 0.95;
        _dummy.position.set(dfHomeX[i] + dx, dfHomeY[i] + dy, dfHomeZ[i] + dz);
        _dummy.rotation.set(0.06, Math.atan2(vx, vz), 0);
        _dummy.scale.set(1.15, 1.15, 1.15);
        _dummy.updateMatrix();
        dragonflyMesh.setMatrixAt(i, _dummy.matrix);
      }
      dragonflyMesh.instanceMatrix.needsUpdate = true;

      // Drifting Plum / Sakura Petals
      const windRate = moodKey === "rain" ? 1.8 : 0.85;
      for (let i = 0; i < PETAL_COUNT; i++) {
        petalX[i] += (0.55 * windRate + Math.sin(elapsed * 0.7 + petalPhase[i]) * 0.25) * safeDt;
        petalY[i] -= (0.42 + hash1(i * 6.3) * 0.25) * safeDt;
        petalZ[i] += (0.28 * windRate + Math.cos(elapsed * 0.6 + petalPhase[i]) * 0.22) * safeDt;
        if (petalY[i] < 0.4 || petalX[i] > 18 || petalZ[i] > 18) {
          petalX[i] = -16 + hash1(i * 3.1 + elapsed * 0.01) * 28;
          petalY[i] = 7.5 + hash1(i * 5.3) * 3.2;
          petalZ[i] = -15 + hash1(i * 7.9) * 26;
        }
        _dummy.position.set(petalX[i], petalY[i], petalZ[i]);
        _dummy.rotation.set(
          elapsed * 2.1 + petalPhase[i],
          elapsed * 1.6 + petalPhase[i],
          Math.sin(elapsed * 2.8 + petalPhase[i]) * 0.9
        );
        _dummy.scale.set(1, 1, 1);
        _dummy.updateMatrix();
        petalMesh.setMatrixAt(i, _dummy.matrix);
      }
      petalMesh.instanceMatrix.needsUpdate = true;
    } else {
      // Dusk / Night Warm Golden Fireflies rising softly over paddies & lantern pools
      const wantOp = isNight ? 0.92 : 0.58;
      fireflyMat.opacity += (wantOp - fireflyMat.opacity) * Math.min(1, (safeDt || 0.016) * 2.5);
      for (let i = 0; i < FIREFLY_COUNT; i++) {
        const ph = ffPhase[i];
        const rise = ((elapsed * 0.14 + ph * 0.23) % 1.0);
        const fx = ffBaseX[i] + Math.sin(elapsed * 0.52 + ph) * 1.25;
        const fy = ffBaseY[i] + rise * 1.65 + Math.sin(elapsed * 1.25 + ph) * 0.28;
        const fz = ffBaseZ[i] + Math.cos(elapsed * 0.46 + ph) * 1.25;
        const pulse = (0.45 + 0.55 * Math.sin(elapsed * 2.8 + ph)) * Math.sin(rise * Math.PI);
        const sc = Math.max(0.02, pulse * 1.15);
        _dummy.position.set(fx, fy, fz);
        _dummy.rotation.set(elapsed, elapsed * 0.7, 0);
        _dummy.scale.set(sc, sc, sc);
        _dummy.updateMatrix();
        fireflyMesh.setMatrixAt(i, _dummy.matrix);
      }
      fireflyMesh.instanceMatrix.needsUpdate = true;
    }

    // -----------------------------------------------------------------------
    // 5. Animated Timber Waterwheel (2.2x faster when factory is working!)
    // -----------------------------------------------------------------------
    const wheelSpeed = isWorking ? 0.72 * 2.2 : 0.72;
    wheelAngle -= wheelSpeed * safeDt;
    waterwheelMesh.rotation.x = wheelAngle;

    // -----------------------------------------------------------------------
    // 6. Bamboo Shishi-Odoshi Deer-Scarer Fountain (fill -> tip -> knock -> settle)
    // -----------------------------------------------------------------------
    const cycle = (elapsed % 6.2) / 6.2; // 6.2-second authentic bamboo knock cadence
    let rockAngle = -0.34;
    let shishiSplashAge = -1;
    if (cycle < 0.70) {
      // Slowly filling with water: subtle gradual forward creep
      const u = cycle / 0.70;
      rockAngle = -0.34 + u * u * 0.16;
    } else if (cycle < 0.78) {
      // Crisp tip forward, emptying water into basin!
      const u = (cycle - 0.70) / 0.08;
      rockAngle = -0.18 + u * u * 0.74;
      shishiSplashAge = u * 0.45;
    } else if (cycle < 0.86) {
      // Snappy rock back onto rear strike stone (*thock!*)
      const u = (cycle - 0.78) / 0.08;
      rockAngle = 0.56 - u * 0.90;
      shishiSplashAge = 0.45 + u * 0.55;
    } else {
      // Damped micro-rebound bounce off the strike stone
      const u = (cycle - 0.86) / 0.14;
      rockAngle = -0.34 + Math.abs(Math.sin(u * Math.PI * 2.5)) * 0.11 * (1 - u);
    }
    shishiAngleUniform.value = rockAngle;

    // -----------------------------------------------------------------------
    // 7. Shared Water Splash & Ripple FX (18 wheel droplets + 10 shishi splashes + 8 koi ripples)
    // -----------------------------------------------------------------------
    const cosWW = Math.cos(wwRotY);
    const sinWW = Math.sin(wwRotY);
    const splashSpeed = isWorking ? 1.85 : 1.0;

    // 0..17: Waterwheel splashing foam droplets
    for (let i = 0; i < 18; i++) {
      const u = (elapsed * 1.15 * splashSpeed + i / 18) % 1.0;
      const side = (hash1(i * 4.7) - 0.5) * 0.36;
      const localZ = -0.78 + u * 0.95;
      const localY = -0.58 + Math.sin(u * Math.PI) * (0.48 + (isWorking ? 0.22 : 0)) - u * u * 0.25;
      const wx = wwX + side * cosWW + localZ * sinWW;
      const wz = wwZ - side * sinWW + localZ * cosWW;
      const sc = Math.sin(u * Math.PI) * (isWorking ? 1.15 : 0.82);
      _dummy.position.set(wx, wwY + localY, wz);
      _dummy.rotation.set(elapsed * 3 + i, elapsed * 2, 0);
      _dummy.scale.set(sc, sc, sc);
      _dummy.updateMatrix();
      waterFxMesh.setMatrixAt(i, _dummy.matrix);
    }

    // 18..27: Shishi-Odoshi knock water splash droplets & basin ripple ring
    const cosSh = Math.cos(shRotY);
    const sinSh = Math.sin(shRotY);
    for (let k = 0; k < 10; k++) {
      const idx = 18 + k;
      if (shishiSplashAge >= 0 && shishiSplashAge < 1.0) {
        const u = shishiSplashAge;
        const ang = (k / 10) * Math.PI * 2;
        const spread = 0.08 + u * (k < 6 ? 0.36 : 0.44);
        const lz = 0.24 + Math.cos(ang) * spread;
        const lx = Math.sin(ang) * spread;
        const ly = k < 6 ? (0.22 + Math.sin(u * Math.PI) * 0.34) : 0.21;
        const wx = shX + lx * cosSh + lz * sinSh;
        const wz = shZ - lx * sinSh + lz * cosSh;
        const sc = Math.max(0.01, (1 - u) * (k < 6 ? 0.72 : 1.05));
        _dummy.position.set(wx, shY + ly, wz);
        _dummy.rotation.set(0, ang, 0);
        _dummy.scale.set(sc, k < 6 ? sc : 0.16, sc);
      } else {
        _dummy.position.set(0, 0, 0);
        _dummy.rotation.set(0, 0, 0);
        _dummy.scale.copy(_zeroScale);
      }
      _dummy.updateMatrix();
      waterFxMesh.setMatrixAt(idx, _dummy.matrix);
    }

    // 28..35: Subtle water surface ripples trailing above swimming koi
    for (let r = 0; r < 8; r++) {
      const idx = 28 + r;
      const ki = (r * 2) % KOI_COUNT;
      const z = koiZones[koiZoneIdx[ki]];
      const u = (elapsed * 0.52 + r * 0.37) % 1.0;
      const sc = (0.4 + u * 2.2) * Math.sin(u * Math.PI) * 0.65;
      _dummy.position.set(koiCurX[ki], z.waterY + 0.02, koiCurZ[ki]);
      _dummy.rotation.set(0, elapsed + r, 0);
      _dummy.scale.set(sc, 0.06, sc);
      _dummy.updateMatrix();
      waterFxMesh.setMatrixAt(idx, _dummy.matrix);
    }
    waterFxMesh.instanceMatrix.needsUpdate = true;

    // -----------------------------------------------------------------------
    // 8 & 9. Drifting Wooden Harvest Sampan Boat (glides along sampanPath)
    // -----------------------------------------------------------------------
    const sampanT = (elapsed * 0.014) % 1.0;
    const pNow = sampleSampan(sampanT);
    const sxNow = pNow.x;
    const syNow = pNow.y;
    const szNow = pNow.z;
    const pAhead = sampleSampan((sampanT + 0.004) % 1.0);
    const dxS = pAhead.x - sxNow;
    const dzS = pAhead.z - szNow;
    if (dxS * dxS + dzS * dzS > 1e-6) {
      const wantS = Math.atan2(dxS, dzS);
      const diffS = ((wantS - sampanYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      sampanYaw += diffS * Math.min(1, (safeDt || 0.016) * 4.5);
    }
    sampanGroup.position.set(sxNow, syNow + 0.01 + Math.sin(elapsed * 1.6) * 0.028, szNow);
    sampanGroup.rotation.set(
      Math.sin(elapsed * 1.35) * 0.032,
      sampanYaw,
      Math.cos(elapsed * 1.15) * 0.045
    );

    // -----------------------------------------------------------------------
    // 10. Dynamic Village Chimney Smoke (above busy buildings & Rest Inn hearth)
    // -----------------------------------------------------------------------
    const busy = Array.isArray(state?.busyAnchors) ? state.busyAnchors : null;
    const busyLen = busy ? busy.length : 0;
    const showHearthSmoke = isDuskOrNight || isWorking;
    const showSmoke = busyLen > 0 || showHearthSmoke;
    chimneySmokeMesh.visible = showSmoke;

    if (showSmoke) {
      const emitterCount = busyLen + (showHearthSmoke ? 1 : 0);
      for (let i = 0; i < SMOKE_COUNT; i++) {
        const ei = i % emitterCount;
        let ox = hearthX;
        let oy = hearthY;
        let oz = hearthZ;
        if (ei < busyLen) {
          const anchor = busy[ei];
          ox = anchor.x;
          oy = (anchor.y ?? 1.8) + 0.9;
          oz = anchor.z;
        }
        const u = (elapsed * 0.28 + i / SMOKE_COUNT + hash1(i * 5.9) * 0.3) % 1.0;
        const driftX = Math.sin(elapsed * 0.65 + i) * 0.22 + u * 0.95;
        const driftZ = Math.cos(elapsed * 0.55 + i) * 0.18 + u * 0.45;
        const sc = (0.35 + u * 1.35) * Math.sin(u * Math.PI);
        _dummy.position.set(ox + driftX, oy + u * 2.85, oz + driftZ);
        _dummy.rotation.set(u * 1.2, elapsed * 0.4 + i, 0);
        _dummy.scale.set(sc, sc * 0.85, sc);
        _dummy.updateMatrix();
        chimneySmokeMesh.setMatrixAt(i, _dummy.matrix);
      }
      chimneySmokeMesh.instanceMatrix.needsUpdate = true;
    }

    // -----------------------------------------------------------------------
    // 11. Reactive Work Sparks / Calligraphy Ink Motes / Musical Flute Notes
    // -----------------------------------------------------------------------
    const flute = state?.fluteSpot || null;
    const hasSparks = busyLen > 0 || Boolean(flute);
    workSparksMesh.visible = hasSparks;

    if (hasSparks) {
      // Phase-keyed spark palette
      if (activePhase === "verifier") _sparkPhaseCol.setHex(0x64e6a2);
      else if (activePhase === "judge") _sparkPhaseCol.setHex(0xf26b54);
      else if (activePhase === "scout") _sparkPhaseCol.setHex(0x78c8f4);
      else _sparkPhaseCol.setHex(0xffd264);

      const fluteSlots = flute ? (busyLen > 0 ? 8 : SPARK_COUNT) : 0;
      const workSlots = SPARK_COUNT - fluteSlots;

      for (let i = 0; i < SPARK_COUNT; i++) {
        if (i < workSlots && busyLen > 0) {
          const anchor = busy[i % busyLen];
          const u = (elapsed * 0.72 + i / Math.max(1, workSlots)) % 1.0;
          const swirl = elapsed * 2.4 + i * 1.9;
          const rad = 0.25 + u * 0.65;
          _dummy.position.set(
            anchor.x + Math.cos(swirl) * rad,
            (anchor.y ?? 1.2) + 0.35 + u * 1.85,
            anchor.z + Math.sin(swirl) * rad
          );
          _dummy.rotation.set(swirl, swirl * 1.3, 0);
          const sc = Math.sin(u * Math.PI) * 1.15;
          _dummy.scale.set(sc, sc, sc);
          _dummy.updateMatrix();
          workSparksMesh.setMatrixAt(i, _dummy.matrix);
          workSparksMesh.setColorAt(i, _sparkPhaseCol);
        } else if (flute) {
          // Graceful rising musical flute notes in a melodic sine ribbon
          const fi = i - workSlots;
          const u = (elapsed * 0.45 + fi / Math.max(1, fluteSlots)) % 1.0;
          const wave = Math.sin(elapsed * 2.4 + fi * 1.1) * 0.38;
          _dummy.position.set(
            flute.x + wave,
            (flute.y ?? 1.0) + 0.75 + u * 1.95,
            flute.z + Math.cos(elapsed * 2.0 + fi) * 0.28
          );
          _dummy.rotation.set(0, elapsed * 2.2 + fi, Math.sin(elapsed * 3 + fi) * 0.35);
          const sc = Math.sin(u * Math.PI) * 1.25;
          _dummy.scale.set(sc * 0.85, sc * 1.25, sc * 0.55);
          _dummy.updateMatrix();
          workSparksMesh.setMatrixAt(i, _dummy.matrix);
          workSparksMesh.setColorAt(i, _fluteNoteCol);
        } else {
          _dummy.scale.copy(_zeroScale);
          _dummy.updateMatrix();
          workSparksMesh.setMatrixAt(i, _dummy.matrix);
        }
      }
      workSparksMesh.instanceMatrix.needsUpdate = true;
      if (workSparksMesh.instanceColor) workSparksMesh.instanceColor.needsUpdate = true;
    }
  }

  function dispose() {
    if (group.parent) group.parent.remove(group);
    for (const g of ownedGeometries) g.dispose();
    for (const m of ownedMaterials) m.dispose();
    ownedGeometries.length = 0;
    ownedMaterials.length = 0;
  }

  // Initial sync so meshes have valid initial matrices on frame 0
  update(0, 0, { moodKey: currentMood, mergedCount: 0 });

  return {
    group,
    update,
    setMood,
    setMergedCount,
    dispose,
  };
}
