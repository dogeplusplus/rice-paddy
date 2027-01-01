/**
 * Rice Paddy — Procedural 3D World Topologies (5 Distinct Archetypes)
 *
 * Procedurally generates 5 dramatically distinct rice paddy worlds so different
 * repositories inhabit genuinely different landscapes, water courses, terrace
 * layouts, bridges, distant skylines, and village plots:
 *
 *   1. longji_crescent      — Dragon's-Back Valley (Guilin/Longji sweeping terraces & jade gorge)
 *   2. crater_amphitheater  — Caldera Lotus Amphitheater (360° sunken caldera & central lotus lake)
 *   3. river_archipelago    — Emerald Delta Archipelago (broad turquoise delta & 3 terraced islands)
 *   4. canyon_viaduct       — Twin-Mesa Canyon Terraces (opposing terracotta mesas & high stone viaduct)
 *   5. coastal_atoll        — Moon-Bay Coastal Terraces (curved seaside terraces, turquoise lagoon & sea-stacks)
 *
 * Pure ES module using Three.js r170 (`import * as THREE from "three"`).
 */

import * as THREE from "three";

// ---------------------------------------------------------------------------
// Public Topology Catalog & Deterministic Repo Picker
// ---------------------------------------------------------------------------
export const TOPOLOGY_LIST = [
  {
    id: "longji_crescent",
    label: "Dragon's-Back Valley",
    subtitle: "Sweeping crescent terraces, jade river gorge & limestone bluffs",
  },
  {
    id: "crater_amphitheater",
    label: "Caldera Lotus Amphitheater",
    subtitle: "360° sunken volcanic terraces stepping down to a central lotus lake",
  },
  {
    id: "river_archipelago",
    label: "Emerald Delta Archipelago",
    subtitle: "Serpentine turquoise delta splitting around three terraced islands",
  },
  {
    id: "canyon_viaduct",
    label: "Twin-Mesa Canyon Terraces",
    subtitle: "Opposing terracotta mesas, hanging canyon paddies & stone viaduct",
  },
  {
    id: "coastal_atoll",
    label: "Moon-Bay Coastal Terraces",
    subtitle: "Half-moon headland, turquoise sea-lagoon, timber pier & sea-stacks",
  },
];

const TOPOLOGY_META_BY_ID = new Map(TOPOLOGY_LIST.map((t) => [t.id, t]));

// ---------------------------------------------------------------------------
// Deterministic Noise, Hashing & Math Helpers
// ---------------------------------------------------------------------------
function fnv1a32(str) {
  const s = String(str ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hash2(x, z) {
  const n = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function pickTopologyForRepo(repoName) {
  const key = String(repoName || "default").trim() || "default";
  const h = fnv1a32(key);
  const index = h % TOPOLOGY_LIST.length;
  const meta = TOPOLOGY_LIST[index];
  const seed2 = fnv1a32(`${key}::variation`);
  const repoSeed = (seed2 % 100000) / 100000;
  return {
    id: meta.id,
    label: meta.label,
    subtitle: meta.subtitle,
    index,
    hash: h,
    repoSeed,
  };
}

// ---------------------------------------------------------------------------
// Lightweight Self-Contained Static Geometry Merger (Zero Addon Dependency)
// ---------------------------------------------------------------------------
function normalizeGeoForMerge(srcGeo, worldMatrix, keepVertexColors) {
  const g = srcGeo.index ? srcGeo.toNonIndexed() : srcGeo.clone();
  g.applyMatrix4(worldMatrix);
  if (!g.attributes.normal) g.computeVertexNormals();
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", g.attributes.position);
  out.setAttribute("normal", g.attributes.normal);
  if (keepVertexColors && g.attributes.color) {
    out.setAttribute("color", g.attributes.color);
  }
  g.dispose();
  return out;
}

function concatGeometries(geos) {
  if (!geos.length) return null;
  let totalVerts = 0;
  let hasColor = true;
  for (const g of geos) {
    const pos = g.attributes.position;
    if (!pos) continue;
    totalVerts += pos.count;
    if (!g.attributes.color) hasColor = false;
  }
  if (!totalVerts) return null;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = hasColor ? new Float32Array(totalVerts * 3) : null;

  let offset = 0;
  for (const g of geos) {
    const pos = g.attributes.position;
    const norm = g.attributes.normal;
    if (!pos || !norm) continue;
    positions.set(pos.array, offset * 3);
    normals.set(norm.array, offset * 3);
    if (colors && g.attributes.color) {
      colors.set(g.attributes.color.array, offset * 3);
    }
    offset += pos.count;
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  if (colors) merged.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return merged;
}

function mergeGroupMeshes(root) {
  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const relMat = new THREE.Matrix4();
  const buckets = new Map();
  const toRemove = [];

  root.traverse((obj) => {
    if (!obj.isMesh || obj.isInstancedMesh) return;
    if (!obj.geometry || !obj.material || Array.isArray(obj.material)) return;
    const mat = obj.material;
    const hasVC = Boolean(mat.vertexColors && obj.geometry.attributes.color);
    const key = `${mat.uuid}|${hasVC ? 1 : 0}`;
    if (!buckets.has(key)) {
      buckets.set(key, { material: mat, hasVC, geos: [] });
    }
    relMat.multiplyMatrices(invRoot, obj.matrixWorld);
    buckets.get(key).geos.push(normalizeGeoForMerge(obj.geometry, relMat, hasVC));
    toRemove.push(obj);
  });

  for (const m of toRemove) {
    if (m.parent) m.parent.remove(m);
    if (m.geometry) m.geometry.dispose();
  }

  for (const b of buckets.values()) {
    const merged = concatGeometries(b.geos);
    for (const g of b.geos) g.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, b.material);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    root.add(mesh);
  }
  return root;
}

// ---------------------------------------------------------------------------
// Shared Geometric Helpers (Oriented Bridges, Rest Slots, Backdrop Peaks)
// ---------------------------------------------------------------------------
function pointToSegment(px, pz, x0, z0, x1, z1) {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const lenSq = dx * dx + dz * dz || 1e-6;
  const u = ((px - x0) * dx + (pz - z0) * dz) / lenSq;
  const len = Math.sqrt(lenSq);
  const perp = Math.abs((px - x0) * dz - (pz - z0) * dx) / len;
  return { u, perp, len };
}

function sampleBridges(x, z, bridges) {
  for (let i = 0; i < bridges.length; i++) {
    const b = bridges[i];
    const halfW = b.halfWidth ?? (b.style === "stone" ? 1.02 : 0.88);
    const { u, perp } = pointToSegment(x, z, b.x0, b.z0, b.x1, b.z1);
    if (u >= -0.02 && u <= 1.02 && perp <= halfW) {
      const uc = clamp(u, 0, 1);
      return {
        kind: "bridge",
        y: b.yBase + Math.sin(uc * Math.PI) * b.archH,
        waterY: b.waterY,
      };
    }
  }
  return null;
}

function buildRestSlots(restCourtyard) {
  const hx = restCourtyard.x;
  const hz = restCourtyard.z;
  const hy = restCourtyard.y;
  const fireX = hx + 0.30;
  const fireZ = hz + 0.80;
  return [
    { mode: "kang", x: hx - 1.60, z: hz - 1.65, y: hy + 0.57, yaw: 0.04 },
    { mode: "kang", x: hx, z: hz - 1.65, y: hy + 0.57, yaw: 0.0 },
    { mode: "kang", x: hx + 1.60, z: hz - 1.65, y: hy + 0.57, yaw: -0.04 },
    { mode: "hearth", x: hx - 1.20, z: hz + 0.65, faceX: fireX, faceZ: fireZ },
    { mode: "hearth", x: hx + 1.75, z: hz + 0.50, faceX: fireX, faceZ: fireZ },
    { mode: "hearth", x: hx + 1.35, z: hz + 1.95, faceX: fireX, faceZ: fireZ },
    { mode: "hearth", x: hx - 0.75, z: hz + 1.95, faceX: fireX, faceZ: fireZ },
    { mode: "hearth", x: hx + 0.30, z: hz + 2.20, faceX: fireX, faceZ: fireZ },
  ];
}

function makeClosedCurveSampan(pointAt, waterY) {
  const _p0 = { x: 0, z: 0 };
  const _p1 = { x: 0, z: 0 };
  const _out = { x: 0, y: waterY + 0.04, z: 0, yaw: 0 };
  return (t) => {
    const tt = ((t % 1) + 1) % 1;
    const r0 = pointAt(tt, _p0) || _p0;
    const x0 = r0.x;
    const z0 = r0.z;
    const r1 = pointAt((tt + 0.005) % 1, _p1) || _p1;
    _out.x = x0;
    _out.y = waterY + 0.04;
    _out.z = z0;
    _out.yaw = Math.atan2(r1.x - x0, r1.z - z0);
    return _out;
  };
}

// ---------------------------------------------------------------------------
// Distant Backdrop Geometry Generators (Karst, Caldera Rim, Canyon Mesas, Coastal)
// ---------------------------------------------------------------------------
function buildProfilePeakGeometry(baseRadius, height, profileFn, ribFn, seed, palette, rSegs = 22, hSegs = 14) {
  const positions = [];
  const fluteDepths = [];
  const tVals = [];
  const indices = [];

  const leanAngle = seed * Math.PI * 2;
  for (let iy = 0; iy <= hSegs; iy++) {
    const t = iy / hSegs;
    const prof = Math.max(0.025, profileFn(t, seed));
    const leanAmt = Math.sin(t * Math.PI * 0.85) * baseRadius * 0.14;
    const asymX = Math.cos(leanAngle) * leanAmt;
    const asymZ = Math.sin(leanAngle) * leanAmt;
    for (let ix = 0; ix <= rSegs; ix++) {
      const theta = (ix / rSegs) * Math.PI * 2;
      const flute = ribFn(theta, t, seed);
      const r = Math.max(0.04, baseRadius * prof * (1.0 + flute * (1.0 - t * 0.30)));
      positions.push(
        Math.cos(theta) * r + asymX,
        t * height,
        Math.sin(theta) * r + asymZ
      );
      fluteDepths.push(flute);
      tVals.push(t);
    }
  }
  const stride = rSegs + 1;
  for (let iy = 0; iy < hSegs; iy++) {
    for (let ix = 0; ix < rSegs; ix++) {
      const a = iy * stride + ix;
      indices.push(a, a + stride, a + 1, a + 1, a + stride, a + stride + 1);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const normAttr = geo.attributes.normal;
  const posAttr = geo.attributes.position;
  const colors = new Float32Array(posAttr.count * 3);
  const cFoliage = new THREE.Color(palette.foliage);
  const cCrown = new THREE.Color(palette.crown);
  const cCliff = new THREE.Color(palette.cliff);
  const cCrevice = new THREE.Color(palette.crevice);
  const cHaze = new THREE.Color(palette.haze);
  const col = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const ny = Math.abs(normAttr.getY(i));
    const t = tVals[i];
    const flute = fluteDepths[i];
    const cliffFactor = 1.0 - smoothstep(0.28, 0.68, ny);
    col.copy(cFoliage).lerp(cCrown, smoothstep(0.45, 0.95, t));
    if (cliffFactor > 0.02) col.lerp(cCliff, cliffFactor * 0.78);
    if (flute < -0.02) col.lerp(cCrevice, Math.min(0.50, -flute * 2.1) * (1.0 - t * 0.30));
    if (palette.strata) {
      const band = Math.sin(t * 24.0 + seed * 4.0) * 0.5 + 0.5;
      col.lerp(cCrevice, band * 0.18 * cliffFactor);
    }
    col.lerp(
      cHaze,
      (1.0 - smoothstep(0.0, 0.36, t)) * palette.baseHaze +
        smoothstep(0.72, 1.0, t) * palette.peakHaze
    );
    colors[i * 3] = col.r;
    colors[i * 3 + 1] = col.g;
    colors[i * 3 + 2] = col.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geo;
}

function karstProfile(style) {
  return (t, seed) => {
    if (style === 0) return Math.pow(Math.max(0.0001, 1 - Math.pow(t, 1.55)), 0.72) * (1.0 + 0.16 * Math.exp(-t * 4.2));
    if (style === 1) return Math.pow(Math.max(0.0001, 1 - Math.pow(t, 2.3)), 0.54) + 0.06 * Math.sin(t * Math.PI * 5.0 + seed * 3.1) * (1 - t * 0.45);
    if (style === 2) return Math.pow(Math.max(0.0001, 1 - Math.pow(t, 1.85)), 0.62) * (1.10 + 0.12 * Math.sin(t * Math.PI * 2.5));
    return Math.pow(Math.max(0.0001, 1 - t), 0.66) * (1.06 + 0.08 * Math.cos(t * Math.PI * 3.0));
  };
}

function karstRibs(theta, t, seed) {
  const rib1 = 1.0 - Math.abs(Math.sin(theta * 3.0 + seed * 6.28 + t * 0.3));
  const rib2 = 1.0 - Math.abs(Math.cos(theta * 5.0 - seed * 4.7 - t * 0.45));
  return rib1 * 0.22 + rib2 * 0.12 - 0.16 + Math.sin(theta * 2.0 + seed * 2.9) * 0.15;
}

function calderaRimProfile(style) {
  return (t, seed) => {
    // Broad steep volcanic shoulder tapering to jagged volcanic ridge crest
    const shoulder = 1.15 - 0.58 * Math.pow(t, 1.25);
    const crag = 0.08 * Math.sin(t * 14.0 + seed * 5.0) * (1 - t * 0.4);
    const cap = style % 2 === 0 ? Math.pow(Math.max(0.001, 1 - Math.pow(t, 3.2)), 0.42) : Math.pow(Math.max(0.001, 1 - Math.pow(t, 2.4)), 0.52);
    return Math.max(0.05, shoulder * cap + crag);
  };
}

function calderaRibs(theta, t, seed) {
  const r1 = Math.sin(theta * 4.0 + seed * 6.28) * 0.18;
  const r2 = Math.cos(theta * 7.0 - seed * 3.5 + t * 0.5) * 0.10;
  return r1 + r2 - 0.06;
}

function mesaProfile(style) {
  return (t) => {
    // Layered flat-topped canyon mesas & stepped sandstone buttes!
    if (t > 0.94) return Math.max(0.02, (1 - (t - 0.94) / 0.06) * (style % 2 === 0 ? 0.64 : 0.48));
    const step1 = smoothstep(0.28, 0.34, t) * 0.16;
    const step2 = smoothstep(0.60, 0.66, t) * 0.16;
    const talus = (1 - smoothstep(0.0, 0.25, t)) * 0.30;
    const base = style % 2 === 0 ? 0.94 : 0.78;
    return Math.max(0.08, base + talus - step1 - step2 - t * 0.08);
  };
}

function mesaRibs(theta, t, seed) {
  // Angular fractured canyon facets
  const f1 = Math.cos(theta * 4.0 + seed * 5.1) * 0.16;
  const f2 = Math.sin(theta * 6.0 - seed * 2.7) * 0.09;
  const notch = (1 - Math.abs(Math.sin(theta * 2.0 + seed * 3.3))) * 0.10;
  return (f1 + f2 + notch - 0.08) * (1 - t * 0.25);
}

function seaStackProfile(isStack) {
  return (t, seed) => {
    if (isStack) {
      // Dramatic sea-eroded undercut pillar widening slightly mid-way then rounding at crown
      const undercut = 0.74 + 0.16 * Math.sin(t * Math.PI);
      const top = Math.pow(Math.max(0.001, 1 - Math.pow(t, 3.6)), 0.48);
      return Math.max(0.04, undercut * top + 0.05 * Math.cos(t * 9.0 + seed * 4.0));
    }
    // Sweeping low coastal headland ridge
    return Math.max(0.04, Math.pow(Math.max(0.001, 1 - Math.pow(t, 1.7)), 0.62) * 1.25);
  };
}

function buildBackdropFromBands(bands, bandMats, getMat, seedFloat, { skipAngleRange = null, addPines = true } = {}) {
  const group = new THREE.Group();
  const pineSpots = [];
  const rotBias = (seedFloat - 0.5) * 0.28;

  bands.forEach((band, bIdx) => {
    const bg = new THREE.Group();
    const mat = bandMats[band.matKey];
    for (let i = 0; i < band.count; i++) {
      const seed = hash2(i + bIdx * 13 + seedFloat * 7.1, bIdx * 7 + 3);
      let angle = (i / band.count) * Math.PI * 2 + bIdx * 0.37 + rotBias + (seed - 0.5) * 0.16;
      angle = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);

      // Keep ocean horizon open on coastal_atoll SE sector (except occasional sea-stacks!)
      let isSeaStack = false;
      if (skipAngleRange && angle >= skipAngleRange[0] && angle <= skipAngleRange[1]) {
        if (band.allowStacksInGap && i % 3 === 0) {
          isSeaStack = true;
        } else {
          continue;
        }
      }

      const dist = band.distMin + hash2(i + bIdx * 7, 9 + seedFloat) * band.distSpread;
      const h = (isSeaStack ? band.hMin * 0.55 : band.hMin) + hash2(i, 3 + bIdx * 5) * (isSeaStack ? band.hSpread * 0.45 : band.hSpread);
      const rad = (isSeaStack ? band.rMin * 0.48 : band.rMin) + hash2(i, 7 + bIdx * 3) * (isSeaStack ? band.rSpread * 0.35 : band.rSpread);

      const profileFn = isSeaStack ? seaStackProfile(true) : band.profileFactory(i % 4);
      const geo = buildProfilePeakGeometry(rad, h, profileFn, band.ribFn, seed, band.palette);
      const peak = new THREE.Mesh(geo, mat);
      peak.position.set(Math.cos(angle) * dist, band.baseY ?? -4.4, Math.sin(angle) * dist);
      peak.rotation.y = seed * Math.PI * 2;
      bg.add(peak);

      if (!isSeaStack) {
        const subCount = i % 3 === 0 ? 2 : 1;
        for (let sc = 0; sc < subCount; sc++) {
          const subScale = sc === 0 ? 0.62 : 0.44;
          const subGeo = buildProfilePeakGeometry(
            rad * subScale,
            h * (0.56 - sc * 0.14),
            band.profileFactory((i + sc + 1) % 4),
            band.ribFn,
            seed + 0.37 + sc * 0.29,
            band.palette
          );
          const sub = new THREE.Mesh(subGeo, mat);
          const tang = angle + (sc === 0 ? 0.085 : -0.075);
          const sx = Math.cos(tang) * (dist - 1.4 + sc * 2.2);
          const sz = Math.sin(tang) * (dist - 1.4 + sc * 2.2);
          sub.position.set(sx, (band.baseY ?? -4.4) - 0.1, sz);
          sub.rotation.y = seed * 4.5 + sc * 1.8;
          bg.add(sub);

          if (addPines && band.pines && sc === 0) {
            for (let p = 0; p < 2; p++) {
              const pa = seed * 6.28 + p * 2.5;
              pineSpots.push({
                x: sx + Math.cos(pa) * rad * 0.26,
                y: (band.baseY ?? -4.4) + h * 0.44 + (p - 0.5) * 0.8,
                z: sz + Math.sin(pa) * rad * 0.26,
                sc: 0.85 + hash2(i + p, bIdx) * 0.4,
              });
            }
          }
        }
      }
    }
    mergeGroupMeshes(bg);
    group.add(bg);
  });

  if (addPines && pineSpots.length && getMat) {
    const dummy = new THREE.Object3D();
    const kPineMesh = new THREE.InstancedMesh(new THREE.ConeGeometry(0.65, 2.0, 5), getMat(0x2d4e43), pineSpots.length);
    pineSpots.forEach((ps, idx) => {
      dummy.position.set(ps.x, ps.y, ps.z);
      dummy.rotation.set(0, idx * 1.1, 0);
      dummy.scale.set(ps.sc, ps.sc * 1.1, ps.sc);
      dummy.updateMatrix();
      kPineMesh.setMatrixAt(idx, dummy.matrix);
    });
    kPineMesh.instanceMatrix.needsUpdate = true;
    kPineMesh.matrixAutoUpdate = false;
    kPineMesh.updateMatrix();
    group.add(kPineMesh);
  }
  return group;
}

// ---------------------------------------------------------------------------
// Archetype 1: longji_crescent — Dragon's-Back Valley
// ---------------------------------------------------------------------------
function makeLongjiCrescent(seedFloat) {
  const phase = (seedFloat - 0.5) * 0.24;

  function hillRadius(x, z) {
    const dx = (x + 7.2) * 0.86;
    const dz = (z + 5.8) * 1.06;
    const rotX = dx * 0.90 - dz * 0.43;
    const rotZ = dx * 0.43 + dz * 0.90;
    const a = Math.atan2(rotZ, rotX);
    return Math.hypot(rotX, rotZ) + Math.sin(a * 2.0 + 0.45 + phase * 0.3) * 1.65 + Math.cos(a * 3.0 - 0.50) * 0.85;
  }

  function streamCenterX(z) {
    return 5.8 + Math.sin(z * 0.21 + 0.40) * 2.45 + Math.cos(z * 0.11 - 0.3) * 0.85;
  }

  function streamHalfWidth(z) {
    // Gently widen the southern reach (z > 6) for graceful sampan & koi navigation
    return 1.65 + smoothstep(5.5, 9.0, z) * 0.72;
  }

  function cliffRadius(x, z) {
    const dx = x - 11.2;
    const dz = z + 7.4;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 3.0 + 0.75) * 0.48 + Math.cos(a * 2.0) * 0.36;
  }

  function eastTwinPeakDist(x, z) {
    const dx = (x - 17.8) * 0.85;
    const dz = (z + 11.4) * 1.0;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 3.0 + 1.2 + phase * 0.4) * 0.65;
  }

  function nwSpurDist(x, z) {
    const dx = (x + 15.6) * 0.85;
    const dz = (z + 12.6) * 0.95;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 3.0 - 0.4 - phase * 0.4) * 0.72;
  }

  function eastPocketRadius(x, z) {
    const dx = (x - 16.5) * 0.92;
    const dz = (z + 2.6) * 1.05;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 2.0 + 0.3) * 0.65;
  }

  const villagePlots = [
    { id: "hall_main", x: -8.0, z: -6.4, y: 4.10, zone: "ridge", facing: 0.42 },
    { id: "east_1", x: 16.8, z: 5.2, y: 0.90, zone: "east", facing: -1.48 },
    { id: "east_2", x: 22.8, z: 3.6, y: 1.65, zone: "east", facing: -1.55 },
    { id: "east_3", x: 16.4, z: 11.4, y: 0.85, zone: "east", facing: -1.35 },
    { id: "east_4", x: 22.6, z: 10.6, y: 1.60, zone: "east", facing: -1.58 },
    { id: "east_5", x: 17.8, z: 17.2, y: 1.10, zone: "east", facing: -1.10 },
    { id: "south_1", x: 11.4, z: 15.6, y: 0.72, zone: "south", facing: -2.25 },
    { id: "south_2", x: -2.2, z: 20.8, y: 0.55, zone: "south", facing: 3.05 },
    { id: "west_1", x: -19.8, z: 13.6, y: 1.35, zone: "west", facing: 1.95 },
    { id: "west_2", x: -25.4, z: 7.6, y: 1.85, zone: "west", facing: 1.55 },
  ];

  const bridges = [
    { x0: 2.2, z0: -5.2, x1: 7.8, z1: -5.2, yBase: 2.00, archH: 0.72, style: "stone", waterY: -0.18 },
    { x0: 4.2, z0: 4.4, x1: 10.8, z1: 4.4, yBase: 0.52, archH: 0.52, style: "timber", waterY: -0.18 },
  ];

  const restCourtyard = { x: -10.8, z: 15.6, y: 0.55 };

  const landmarks = {
    watchtower: { x: 11.2, z: -7.4, y: 3.60 },
    restCourtyard,
    wellSquare: { x: -3.6, z: 15.4, y: 0.48 },
    harvestMonument: { x: -3.2, z: -4.4, y: 4.10 },
    paifang: { x: 12.2, z: 4.4, y: 0.55, rotY: Math.PI / 2 },
    pagoda: { x: -5.2, z: -11.4, y: 4.25 },
    bridges,
    waterwheel: { x: 9.0, z: -0.2, y: 0.52, rotY: 0 },
    shishiOdoshi: { x: -7.2, z: 12.2, y: 0.55, rotY: 0.65 },
    sampanPath: makeClosedCurveSampan((t, out) => {
      const a = t * Math.PI * 2;
      const z = 13.6 + Math.sin(a) * 5.4;
      out.x = streamCenterX(z) + Math.cos(a) * 0.65;
      out.z = z;
      return out;
    }, -0.18),
    koiZones: [
      { cx: streamCenterX(10.5), cz: 10.5, rx: 1.0, rz: 2.2, waterY: -0.18 },
      { cx: streamCenterX(17.5), cz: 17.5, rx: 1.0, rz: 2.4, waterY: -0.18 },
      { cx: streamCenterX(-0.5), cz: -0.5, rx: 0.85, rz: 1.9, waterY: -0.18 },
    ],
    waterSluicePositions: [
      new THREE.Vector3(-1.8, 3.46, -1.6),
      new THREE.Vector3(0.4, 2.68, 0.8),
      new THREE.Vector3(2.2, 1.92, 3.1),
      new THREE.Vector3(3.8, 1.18, 5.4),
      new THREE.Vector3(6.2, -0.18, 6.8),
    ],
    cameraPresets: {
      all: { target: [0.8, 1.6, 1.8], pos: [28.5, 24.0, 31.5] },
      queued: { target: [-3.6, 0.9, 15.4], pos: [9.5, 11.8, 28.5] },
      in_progress: { target: [1.2, 2.0, 1.8], pos: [21.0, 18.2, 23.0] },
      awaiting_review: { target: [5.4, 2.5, -5.2], pos: [17.8, 13.5, 9.6] },
      awaiting_answer: { target: [5.4, 2.5, -5.2], pos: [17.8, 13.5, 9.6] },
      failed: { target: [9.8, 1.8, 3.6], pos: [22.0, 15.0, 19.5] },
      merged: { target: [-3.2, 4.4, -4.4], pos: [10.8, 14.5, 10.6] },
    },
    restSlots: buildRestSlots(restCourtyard),
    hobbySpots: [
      { key: "fishing", label: "Fishing", x: 3.4, z: 10.2, faceX: 6.4, faceZ: 10.2 },
      { key: "painting", label: "Painting", x: -1.6, z: -7.2, faceX: 3.5, faceZ: 0.2 },
      { key: "flute", label: "Bamboo Flute", x: -0.8, z: 11.4, faceX: 3.6, faceZ: 14.8 },
      { key: "gardening", label: "Gardening", x: -2.2, z: 5.4, faceX: 1.8, faceZ: 6.8 },
      { key: "tea", label: "Tea", x: -5.6, z: 14.0, faceX: -4.4, faceZ: 15.6 },
      { key: "taichi", label: "Tai Chi", x: 13.4, z: 2.6, faceX: 15.2, faceZ: 6.8 },
    ],
    robotWaypoints: {
      scout: [[-2.6, -6.2], [-1.0, -4.8], [-3.2, -1.8], [-5.4, -2.6]],
      implementer: [[-1.0, 2.2], [-3.8, 3.6], [-7.4, 2.4], [-2.6, 6.4]],
      verifier: [[2.6, 6.8], [3.6, 4.4], [11.6, 4.4], [-1.2, 9.2]],
      judge: [[11.2, -7.4], [10.4, -6.8], [5.0, -5.2], [1.8, -5.2]],
    },
  };

  function rawHeight(x, z) {
    const sx = streamCenterX(z);
    const sw = streamHalfWidth(z);
    const distStream = Math.abs(x - sx);
    const cr = cliffRadius(x, z);
    const hr = hillRadius(x, z);
    const islandDist = Math.hypot(x * 0.90, z * 0.92);

    let h;
    if (x > sx + 1.1) {
      const eastRise = smoothstep(10.5, 25.5, x) * 1.45 + smoothstep(-2.0, 14.0, z) * 0.35;
      let eh = 0.42 + eastRise;

      const epr = eastPocketRadius(x, z);
      if (epr < 5.6 && z > -5.5 && z < 1.2) {
        let ph = 1.95;
        ph = ph + (1.35 - ph) * smoothstep(2.0, 2.5, epr);
        ph = ph + (1.62 - ph) * smoothstep(3.3, 3.7, epr);
        ph = ph + (0.72 - ph) * smoothstep(3.9, 4.4, epr);
        const blend = 1 - smoothstep(4.4, 5.5, epr);
        eh = eh * (1 - blend) + ph * blend;
      }

      const tpd = eastTwinPeakDist(x, z);
      if (tpd < 7.2) {
        const peakH = (4.1 + seedFloat * 0.35) * Math.pow(Math.max(0, 1 - tpd / 7.2), 1.45);
        eh = Math.max(eh, 1.0 + peakH);
      }

      const bankDist = Math.hypot(x - 16.2, z - 3.0);
      const rimDrop = smoothstep(16.0, 21.5, bankDist);
      h = eh * (1 - rimDrop) + -2.85 * rimDrop;
    } else {
      let th = 4.10;
      th = th + (3.20 - th) * smoothstep(5.4, 6.0, hr);
      th = th + (3.58 - th) * smoothstep(7.7, 8.15, hr);
      th = th + (2.42 - th) * smoothstep(8.4, 8.95, hr);
      th = th + (2.80 - th) * smoothstep(10.5, 10.95, hr);
      th = th + (1.66 - th) * smoothstep(11.2, 11.75, hr);
      th = th + (2.04 - th) * smoothstep(13.2, 13.65, hr);
      th = th + (0.94 - th) * smoothstep(13.9, 14.45, hr);
      th = th + (1.30 - th) * smoothstep(15.8, 16.25, hr);
      const footRise = smoothstep(17.5, 25.5, hr) * 1.25 * smoothstep(8.0, -4.0, z);
      th = th + (0.45 + footRise - th) * smoothstep(16.5, 17.3, hr);

      const nwd = nwSpurDist(x, z);
      if (nwd < 8.4) {
        const spurH = (3.6 + seedFloat * 0.25) * Math.pow(Math.max(0, 1 - nwd / 8.4), 1.38);
        th = Math.max(th, 1.6 + spurH);
      }

      const outerDrop = smoothstep(28.0, 35.0, hr);
      h = th * (1 - outerDrop) + -2.85 * outerDrop;
    }

    if (cr < 5.4) {
      let cliffH = 0.45;
      cliffH = cliffH + (1.95 - cliffH) * (1 - smoothstep(4.0, 4.9, cr));
      cliffH = cliffH + (3.60 - cliffH) * (1 - smoothstep(2.6, 3.3, cr));
      const blend = 1 - smoothstep(4.4, 5.3, cr);
      h = Math.max(h, cliffH * blend + h * (1 - blend));
    }

    const ang = Math.atan2(z, x);
    const rimWave = Math.sin(ang * 5.0 + 0.7 + phase) * 1.5 + Math.cos(ang * 3.0) * 1.2;
    const globalRim = smoothstep(28.5 + rimWave, 37.5 + rimWave, islandDist);
    h = h * (1 - globalRim) + -3.05 * globalRim;

    const streamCut = (1 - smoothstep(sw - 0.35, sw + 0.90, distStream)) * (1 - globalRim);
    h = h * (1 - streamCut) + -0.82 * streamCut;
    return h;
  }

  function classify(x, z, y) {
    const cr = cliffRadius(x, z);
    if (cr < 3.1) return { kind: "cliff_top", y, waterY: null };
    if (cr < 4.5 || nwSpurDist(x, z) < 5.6 || eastTwinPeakDist(x, z) < 5.0) return { kind: "cliff_step", y, waterY: null };

    const sx = streamCenterX(z);
    const sw = streamHalfWidth(z);
    if (Math.abs(x - sx) < sw && Math.hypot(x, z) < 27.5) return { kind: "stream", y, waterY: -0.18 };

    if (x > sx + sw) {
      const epr = eastPocketRadius(x, z);
      if (z > -5.2 && z < 0.8) {
        if (epr >= 2.1 && epr < 3.4) return { kind: "paddy_e2", y, waterY: 1.56 };
        if (epr >= 3.8 && epr < 4.9) return { kind: "paddy_e1", y, waterY: 0.94 };
      }
      return y < -1.4 ? { kind: "void", y, waterY: null } : { kind: "meadow", y, waterY: null };
    }

    const hr = hillRadius(x, z);
    if (hr < 5.7) return { kind: "upper", y, waterY: null };
    if (hr < 8.4) return hr >= 7.75 ? { kind: "bund4", y, waterY: null } : { kind: "paddy4", y, waterY: 3.46 };
    if (hr < 11.2) return hr >= 10.55 ? { kind: "bund3", y, waterY: null } : { kind: "paddy3", y, waterY: 2.68 };
    if (hr < 13.9) return hr >= 13.25 ? { kind: "bund2", y, waterY: null } : { kind: "paddy2", y, waterY: 1.92 };
    if (hr < 16.5) return hr >= 15.85 ? { kind: "bund1", y, waterY: null } : { kind: "paddy1", y, waterY: 1.18 };
    return y < -1.4 ? { kind: "void", y, waterY: null } : { kind: "meadow", y, waterY: null };
  }

  function waterSample(cx, cz, terrH) {
    const sx = streamCenterX(cz);
    const sw = streamHalfWidth(cz);
    const dStream = Math.abs(cx - sx);
    const cr = cliffRadius(cx, cz);
    if (dStream < sw + 0.42 && cr > 3.8 && Math.hypot(cx, cz) < 27.2 && terrH < -0.06) {
      const dsx = Math.cos(cz * 0.21 + 0.40) * 2.45 * 0.21 - Math.sin(cz * 0.11 - 0.3) * 0.85 * 0.11;
      const fLen = Math.hypot(dsx, 1.0) || 1;
      return {
        y: -0.18,
        tier: 0,
        edge: clamp((sw + 0.42 - dStream) / 0.85, 0, 1),
        flowX: dsx / fLen,
        flowZ: 1.0 / fLen,
      };
    }

    if (cx > sx + 1.4 && cz > -5.4 && cz < 1.0) {
      const epr = eastPocketRadius(cx, cz);
      const eastTiers = [
        { tier: 2, y: 1.56, rMin: 2.0, rMax: 3.55 },
        { tier: 1, y: 0.94, rMin: 3.7, rMax: 4.95 },
      ];
      for (const ts of eastTiers) {
        if (epr >= ts.rMin && epr <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.85) {
          return { y: ts.y, tier: ts.tier, edge: clamp(Math.min(epr - ts.rMin, ts.rMax - epr) / 0.5, 0, 1), flowX: 0.15, flowZ: 0.35 };
        }
      }
      return null;
    }

    if (cx > sx + 0.5 || cr < 4.4) return null;
    const hr = hillRadius(cx, cz);
    const westTiers = [
      { tier: 4, y: 3.46, rMin: 5.55, rMax: 8.10 },
      { tier: 3, y: 2.68, rMin: 8.20, rMax: 10.85 },
      { tier: 2, y: 1.92, rMin: 10.95, rMax: 13.55 },
      { tier: 1, y: 1.18, rMin: 13.65, rMax: 16.15 },
    ];
    for (const ts of westTiers) {
      if (hr >= ts.rMin && hr <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.92) {
        const ang = Math.atan2(cz + 5.8, cx + 7.2);
        return {
          y: ts.y,
          tier: ts.tier,
          edge: clamp(Math.min(hr - ts.rMin, ts.rMax - hr) / 0.65, 0, 1),
          flowX: -Math.sin(ang) * 0.25,
          flowZ: Math.cos(ang) * 0.25,
        };
      }
    }
    return null;
  }

  const foliageSeeds = {
    pines: [
      { x: -14.6, z: -11.8, scale: 1.30, rotY: 0.5 },
      { x: -11.4, z: -7.8, scale: 1.12, rotY: 1.8 },
      { x: 16.6, z: -10.4, scale: 1.25, rotY: 2.2 },
      { x: 13.8, z: -8.8, scale: 1.02, rotY: 3.6 },
      { x: -18.2, z: 4.2, scale: 1.15, rotY: 1.2 },
      { x: 12.2, z: 19.8, scale: 1.05, rotY: 4.1 },
    ],
    plums: [
      { x: -1.8, z: -8.8, scale: 1.02, rotY: 0.3 },
      { x: 12.8, z: -3.2, scale: 0.95, rotY: 1.9 },
      { x: -16.8, z: 16.4, scale: 0.98, rotY: 2.7 },
    ],
    willows: [
      { x: 11.8, z: 8.6, scale: 1.02 },
      { x: 1.6, z: 11.4, scale: 0.96 },
      { x: 11.6, z: 0.6, scale: 0.92 },
      { x: 2.2, z: 16.4, scale: 0.90 },
    ],
    bamboos: [
      [-11.8, -9.8], [-12.2, -3.6], [-8.8, -12.4], [14.2, -9.2],
      [13.4, 7.8], [-16.8, 18.8], [11.8, -1.8], [1.8, 14.8],
      [-17.4, 9.8], [14.8, 20.6],
    ],
  };

  function buildBackdrop(bandMats, getMat) {
    const bands = [
      { count: 13, distMin: 48, distSpread: 10, hMin: 18, hSpread: 16, rMin: 5.5, rSpread: 3.0, matKey: "near", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x3b6355, crown: 0x527a6a, cliff: 0xb7c2ba, crevice: 0x2c4743, haze: 0xd4e2dc, baseHaze: 0.58, peakHaze: 0.14 }, pines: true },
      { count: 15, distMin: 68, distSpread: 14, hMin: 27, hSpread: 21, rMin: 7.2, rSpread: 3.8, matKey: "mid", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x56797c, crown: 0x6f9194, cliff: 0xaabcc0, crevice: 0x416068, haze: 0xd7e4e4, baseHaze: 0.66, peakHaze: 0.28 }, pines: false },
      { count: 16, distMin: 94, distSpread: 18, hMin: 36, hSpread: 24, rMin: 9.0, rSpread: 4.6, matKey: "far", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x7e9da8, crown: 0x95b2bc, cliff: 0xb8cdd4, crevice: 0x6a8996, haze: 0xdce8e6, baseHaze: 0.72, peakHaze: 0.45 }, pines: false },
    ];
    return buildBackdropFromBands(bands, bandMats, getMat, seedFloat);
  }

  return {
    id: "longji_crescent",
    villagePlots,
    landmarks,
    rawHeight,
    classify,
    waterSample,
    foliageSeeds,
    riceStep: 0.50,
    terrainPalette: {
      meadowDeep: 0x5b7f63,
      meadowSun: 0x749473,
      bundMoss: 0x63825d,
      earthOchre: 0x8a7054,
      earthClay: 0xa08868,
      paddyBed: 0x4e6958,
      streamBed: 0x466160,
      rockBase: 0x6c7f7e,
      rockHi: 0x95a5a0,
      pinePeak: 0x3f6554,
      beachSand: 0xcab892,
      mistFloor: 0xb4cbc5,
    },
    extraPads: [{ x: restCourtyard.x, z: restCourtyard.z - 0.4, y: restCourtyard.y, rIn: 5.2, rOut: 7.0 }],
    buildBackdrop,
  };
}

// ---------------------------------------------------------------------------
// Archetype 2: crater_amphitheater — Caldera Lotus Amphitheater
// ---------------------------------------------------------------------------
function makeCraterAmphitheater(seedFloat) {
  const phase = (seedFloat - 0.5) * 0.45;

  function calderaR(x, z) {
    const a = Math.atan2(z, x);
    return Math.hypot(x, z) + Math.sin(a * 3.0 + 0.4 + phase) * 0.38 + Math.cos(a * 5.0 - 0.7) * 0.18;
  }

  function northPeakDist(x, z) {
    const dx = (x + 2.5) * 0.85;
    const dz = (z + 25.5) * 1.15;
    return Math.hypot(dx, dz);
  }

  const villagePlots = [
    { id: "hall_main", x: 23.0, z: 2.0, y: 3.45, zone: "east", facing: -1.62 },
    { id: "rim_e1", x: 22.4, z: -5.0, y: 3.55, zone: "east", facing: -1.35 },
    { id: "rim_e2", x: 21.0, z: -11.8, y: 3.75, zone: "east", facing: -1.05 },
    { id: "rim_se1", x: 22.6, z: 9.5, y: 3.40, zone: "east", facing: -1.95 },
    { id: "rim_s1", x: 9.8, z: 21.8, y: 3.35, zone: "south", facing: -2.70 },
    { id: "rim_s2", x: 2.6, z: 23.6, y: 3.35, zone: "south", facing: -3.02 },
    { id: "rim_w1", x: -22.2, z: 11.8, y: 3.45, zone: "west", facing: 2.08 },
    { id: "rim_w2", x: -23.8, z: 4.8, y: 3.55, zone: "west", facing: 1.78 },
    { id: "rim_w3", x: -23.2, z: -3.2, y: 3.70, zone: "west", facing: 1.44 },
    { id: "rim_nw1", x: -20.4, z: -12.6, y: 4.10, zone: "west", facing: 1.02 },
  ];

  // Two radial bridges connecting the Central Lotus Harvest Island (r < 3.2) to East & South terrace landings
  const bridges = [
    { x0: 2.75, z0: 0.62, x1: 6.85, z1: 1.54, yBase: 0.68, archH: 0.50, style: "stone", waterY: 0.05 },
    { x0: -0.90, z0: 2.70, x1: -2.15, z1: 6.55, yBase: 0.68, archH: 0.44, style: "timber", waterY: 0.05 },
  ];

  const restCourtyard = { x: -13.5, z: 18.8, y: 3.35 };

  const landmarks = {
    watchtower: { x: -2.5, z: -22.8, y: 4.85 },
    restCourtyard,
    wellSquare: { x: -4.2, z: 22.8, y: 3.35 },
    harvestMonument: { x: 0.0, z: 0.0, y: 0.68 },
    paifang: { x: 16.5, z: 15.8, y: 3.35, rotY: -0.78 },
    pagoda: { x: 11.8, z: -20.2, y: 4.65 },
    bridges,
    waterwheel: { x: 6.8, z: -2.2, y: 0.58, rotY: 0.35 },
    shishiOdoshi: { x: -10.0, z: 22.2, y: 3.35, rotY: 0.55 },
    // Smooth closed crescent-ring loop inside the wide open NW/N/NE mirror-lake (never crosses bridge decks!)
    sampanPath: makeClosedCurveSampan((t, out) => {
      const a = t * Math.PI * 2;
      // Sweep theta smoothly back & forth across [2.32, 5.88] rad while alternating radius between 4.25 and 5.35
      const theta = 4.10 + Math.sin(a) * 1.62;
      const rad = 4.80 + Math.cos(a) * 0.52;
      out.x = Math.cos(theta) * rad;
      out.z = Math.sin(theta) * rad;
      return out;
    }, 0.05),
    koiZones: [
      { cx: -4.8, cz: -0.4, rx: 1.0, rz: 1.6, waterY: 0.05 },
      { cx: 0.4, cz: -4.8, rx: 1.6, rz: 1.0, waterY: 0.05 },
      { cx: 3.8, cz: -3.2, rx: 1.1, rz: 1.1, waterY: 0.05 },
    ],
    waterSluicePositions: [
      new THREE.Vector3(0.0, 3.00, -17.8),
      new THREE.Vector3(0.0, 2.24, -14.6),
      new THREE.Vector3(0.0, 1.48, -11.4),
      new THREE.Vector3(0.0, 0.74, -8.2),
      new THREE.Vector3(0.0, 0.05, -5.8),
    ],
    cameraPresets: {
      all: { target: [0.0, 1.8, 1.5], pos: [28.0, 26.5, 31.0] },
      queued: { target: [-4.2, 3.6, 22.8], pos: [6.0, 14.2, 34.5] },
      in_progress: { target: [0.0, 1.6, 0.0], pos: [19.5, 19.5, 22.0] },
      awaiting_review: { target: [-2.5, 4.8, -22.8], pos: [12.0, 16.0, -5.0] },
      awaiting_answer: { target: [-2.5, 4.8, -22.8], pos: [12.0, 16.0, -5.0] },
      failed: { target: [16.5, 3.6, 15.8], pos: [28.0, 16.5, 26.5] },
      merged: { target: [0.0, 1.1, 0.0], pos: [10.8, 11.2, 11.4] },
    },
    restSlots: buildRestSlots(restCourtyard),
    hobbySpots: [
      { key: "fishing", label: "Fishing", x: -2.4, z: -1.6, faceX: -4.8, faceZ: -3.2 },
      { key: "painting", label: "Painting", x: 18.2, z: -16.2, faceX: 0.0, faceZ: 0.0 },
      { key: "flute", label: "Bamboo Flute", x: -16.2, z: -16.5, faceX: 0.0, faceZ: 0.0 },
      { key: "gardening", label: "Gardening", x: 13.6, z: 18.2, faceX: 10.0, faceZ: 12.0 },
      { key: "tea", label: "Tea", x: -8.0, z: 21.6, faceX: -4.2, faceZ: 22.8 },
      { key: "taichi", label: "Tai Chi", x: 2.0, z: -1.8, faceX: 0.0, faceZ: 0.0 },
    ],
    robotWaypoints: {
      scout: [[19.5, 11.2], [14.2, 18.4], [5.8, 22.2], [-2.0, 22.5]],
      implementer: [[9.8, 0.2], [0.2, 9.8], [-9.8, 0.2], [0.2, -9.8]],
      verifier: [[13.1, 0.2], [0.2, 13.1], [-13.1, 0.2], [0.2, -13.1]],
      judge: [[-2.5, -22.8], [4.5, -21.8], [11.8, -20.2], [-9.5, -21.0]],
    },
  };

  function rawHeight(x, z) {
    const cr = calderaR(x, z);
    const ang = Math.atan2(z, x);
    const islandDist = Math.hypot(x * 0.94, z * 0.94);

    // Central Lotus Island (0..3.2) -> Mirror Lake (3.2..6.4) -> 4 concentric amphitheater steps -> Rim
    let h = 0.68;
    // Drop into mirror lake
    h = h + (-0.62 - h) * smoothstep(2.95, 3.55, cr);
    // Rise from lake into Paddy 1 (bed 0.48) -> Bund 1 (0.96)
    h = h + (0.48 - h) * smoothstep(6.25, 6.85, cr);
    h = h + (0.96 - h) * smoothstep(9.40, 9.75, cr);
    // Paddy 2 (bed 1.22) -> Bund 2 (1.70)
    h = h + (1.22 - h) * smoothstep(9.95, 10.35, cr);
    h = h + (1.70 - h) * smoothstep(12.70, 13.05, cr);
    // Paddy 3 (bed 1.98) -> Bund 3 (2.46)
    h = h + (1.98 - h) * smoothstep(13.25, 13.65, cr);
    h = h + (2.46 - h) * smoothstep(16.00, 16.35, cr);
    // Paddy 4 (bed 2.74) -> Bund 4 (3.22)
    h = h + (2.74 - h) * smoothstep(16.55, 16.95, cr);
    h = h + (3.22 - h) * smoothstep(19.15, 19.55, cr);

    // Outer Caldera Rim: sunlit terraced plateau (3.35-3.65) in S/E/W, towering volcanic basalt cliffs in N
    const northFactor = smoothstep(4.0, -22.0, z);
    const rimCrest = 3.35 + northFactor * 1.45 + Math.sin(ang * 4.0 + phase) * 0.18;
    h = h + (rimCrest - h) * smoothstep(19.8, 21.4, cr);

    // Dramatic northern caldera volcanic peak behind Watchtower
    const npd = northPeakDist(x, z);
    if (npd < 9.0) {
      const peakH = (0.55 + seedFloat * 0.15) * Math.pow(Math.max(0, 1 - npd / 9.0), 1.45);
      h = Math.max(h, rimCrest + peakH);
    }

    // Steep outer volcanic slope dropping smoothly to valley floor
    const rimWave = Math.sin(ang * 6.0 + 0.5) * 1.1 + Math.cos(ang * 3.0) * 0.9;
    const outerDrop = smoothstep(28.5 + rimWave, 36.8 + rimWave, islandDist);
    h = h * (1 - outerDrop) + -3.05 * outerDrop;
    return h;
  }

  function classify(x, z, y) {
    const cr = calderaR(x, z);
    if (cr < 3.15) return { kind: "upper", y, waterY: null };
    if (cr < 6.45) return { kind: "lagoon", y, waterY: 0.05 };
    if (cr < 9.95) return cr >= 9.38 ? { kind: "bund1", y, waterY: null } : { kind: "paddy1", y, waterY: 0.74 };
    if (cr < 13.25) return cr >= 12.68 ? { kind: "bund2", y, waterY: null } : { kind: "paddy2", y, waterY: 1.48 };
    if (cr < 16.55) return cr >= 15.98 ? { kind: "bund3", y, waterY: null } : { kind: "paddy3", y, waterY: 2.24 };
    if (cr < 19.85) return cr >= 19.12 ? { kind: "bund4", y, waterY: null } : { kind: "paddy4", y, waterY: 3.00 };
    if (y < -1.4) return { kind: "void", y, waterY: null };
    if (y > 4.45 || northPeakDist(x, z) < 6.5) return { kind: "cliff_top", y, waterY: null };
    if (cr > 27.2) return { kind: "cliff_step", y, waterY: null };
    return { kind: "meadow", y, waterY: null };
  }

  function waterSample(cx, cz, terrH) {
    const cr = calderaR(cx, cz);
    const len = Math.hypot(cx, cz) || 1;
    const rx = cx / len;
    const rz = cz / len;
    if (cr >= 2.95 && cr <= 6.65 && terrH < 0.14) {
      return {
        y: 0.05,
        tier: 0,
        edge: clamp(Math.min(cr - 2.95, 6.65 - cr) / 0.85, 0, 1),
        flowX: rx * 0.45,
        flowZ: rz * 0.45,
      };
    }
    const tiers = [
      { tier: 1, y: 0.74, rMin: 6.55, rMax: 9.52 },
      { tier: 2, y: 1.48, rMin: 10.05, rMax: 12.82 },
      { tier: 3, y: 2.24, rMin: 13.35, rMax: 16.12 },
      { tier: 4, y: 3.00, rMin: 16.65, rMax: 19.28 },
    ];
    for (const ts of tiers) {
      if (cr >= ts.rMin && cr <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.75) {
        return {
          y: ts.y,
          tier: ts.tier,
          edge: clamp(Math.min(cr - ts.rMin, ts.rMax - cr) / 0.55, 0, 1),
          flowX: -rx * 0.35,
          flowZ: -rz * 0.35,
        };
      }
    }
    return null;
  }

  const foliageSeeds = {
    pines: [
      { x: -12.5, z: -20.5, scale: 1.32, rotY: 0.8 },
      { x: 4.5, z: -23.8, scale: 1.24, rotY: 2.1 },
      { x: 18.8, z: -18.0, scale: 1.18, rotY: 3.5 },
      { x: -24.5, z: -8.5, scale: 1.15, rotY: 1.2 },
      { x: 26.8, z: 5.5, scale: 1.10, rotY: 4.4 },
      { x: -19.5, z: 18.5, scale: 1.08, rotY: 5.1 },
    ],
    plums: [
      { x: 1.8, z: 2.0, scale: 0.88, rotY: 0.4 },
      { x: -8.8, z: -22.2, scale: 1.02, rotY: 1.7 },
      { x: 19.8, z: 14.5, scale: 0.96, rotY: 2.9 },
    ],
    willows: [
      { x: 6.2, z: 23.8, scale: 0.98 },
      { x: -21.2, z: 16.8, scale: 0.95 },
      { x: 18.8, z: 19.6, scale: 0.94 },
      { x: -16.5, z: -18.2, scale: 0.92 },
    ],
    bamboos: [
      [-17.2, -17.8], [6.5, -22.5], [25.5, -2.0], [25.2, 13.8],
      [6.2, 24.8], [-19.8, 16.5], [-26.2, 0.5], [16.5, -19.5],
      [-11.8, -21.8], [18.5, 20.2],
    ],
  };

  function buildBackdrop(bandMats, getMat) {
    const bands = [
      { count: 16, distMin: 46, distSpread: 9, hMin: 22, hSpread: 18, rMin: 6.2, rSpread: 3.2, matKey: "near", profileFactory: calderaRimProfile, ribFn: calderaRibs, palette: { foliage: 0x3b584d, crown: 0x546e63, cliff: 0x6b7078, crevice: 0x262c34, haze: 0xcfdad8, baseHaze: 0.54, peakHaze: 0.16 }, pines: true },
      { count: 18, distMin: 68, distSpread: 13, hMin: 30, hSpread: 22, rMin: 8.0, rSpread: 4.0, matKey: "mid", profileFactory: calderaRimProfile, ribFn: calderaRibs, palette: { foliage: 0x4b626b, crown: 0x687d87, cliff: 0x859099, crevice: 0x34414c, haze: 0xd5dfe3, baseHaze: 0.64, peakHaze: 0.30 }, pines: false },
      { count: 16, distMin: 95, distSpread: 16, hMin: 38, hSpread: 24, rMin: 9.8, rSpread: 4.6, matKey: "far", profileFactory: calderaRimProfile, ribFn: calderaRibs, palette: { foliage: 0x6e8494, crown: 0x8ea2b0, cliff: 0xa4b4c0, crevice: 0x536675, haze: 0xdce6ea, baseHaze: 0.72, peakHaze: 0.46 }, pines: false },
    ];
    return buildBackdropFromBands(bands, bandMats, getMat, seedFloat);
  }

  return {
    id: "crater_amphitheater",
    villagePlots,
    landmarks,
    rawHeight,
    classify,
    waterSample,
    foliageSeeds,
    riceStep: 0.80,
    terrainPalette: {
      meadowDeep: 0x4f7556,
      meadowSun: 0x699067,
      bundMoss: 0x587854,
      earthOchre: 0x6e5c4e,
      earthClay: 0x826f5e,
      paddyBed: 0x445e50,
      streamBed: 0x354d52,
      rockBase: 0x535a62,
      rockHi: 0x778088,
      pinePeak: 0x365548,
      beachSand: 0xb0a186,
      mistFloor: 0xb4c7c7,
    },
    extraPads: [
      { x: restCourtyard.x, z: restCourtyard.z - 0.4, y: restCourtyard.y, rIn: 5.0, rOut: 6.8 },
      { x: 0.0, z: 0.0, y: 0.68, rIn: 2.3, rOut: 3.1 },
    ],
    buildBackdrop,
  };
}

// ---------------------------------------------------------------------------
// Archetype 3: river_archipelago — Emerald Delta Archipelago
// ---------------------------------------------------------------------------
function makeRiverArchipelago(seedFloat) {
  const phase = (seedFloat - 0.5) * 0.35;

  // 3 distinct stepped islands separated by broad navigable turquoise river channels
  function westIsleDist(x, z) {
    const dx = (x + 12.6) * 0.92;
    const dz = (z + 1.4) * 0.78;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 2.0 + 0.5 + phase * 0.3) * 0.95 + Math.cos(a * 3.0 - 0.4) * 0.45;
  }

  function westTerraceDist(x, z) {
    const dx = (x + 13.4) * 0.94;
    const dz = (z + 4.4) * 0.90;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 2.0 + 0.3) * 0.65;
  }

  function neIsleDist(x, z) {
    const dx = (x - 13.0) * 0.94;
    const dz = (z + 11.4) * 1.02;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 3.0 + 0.8 + phase * 0.4) * 0.65;
  }

  function neBluffDist(x, z) {
    const dx = x - 13.2;
    const dz = z + 14.2;
    return Math.hypot(dx, dz);
  }

  function nePocketDist(x, z) {
    const dx = (x - 12.4) * 0.95;
    const dz = (z + 8.6) * 1.05;
    return Math.hypot(dx, dz);
  }

  function seIsleDist(x, z) {
    const dx = (x - 13.2) * 0.88;
    const dz = (z - 12.0) * 0.94;
    const a = Math.atan2(dz, dx);
    return Math.hypot(dx, dz) + Math.sin(a * 3.0 - 0.5 - phase * 0.3) * 0.72;
  }

  function sePocketDist(x, z) {
    const dx = (x - 9.4) * 1.05;
    const dz = (z - 15.0) * 0.95;
    return Math.hypot(dx, dz);
  }

  const villagePlots = [
    { id: "hall_main", x: -15.2, z: -4.8, y: 3.25, zone: "west", facing: 0.45 },
    { id: "west_1", x: -20.8, z: 1.6, y: 1.25, zone: "west", facing: 1.35 },
    { id: "west_2", x: -20.4, z: 8.2, y: 1.05, zone: "west", facing: 1.55 },
    { id: "ne_1", x: 18.2, z: -9.6, y: 1.45, zone: "east", facing: -1.70 },
    { id: "ne_2", x: 8.2, z: -12.6, y: 1.55, zone: "east", facing: 1.15 },
    { id: "se_1", x: 14.8, z: 6.6, y: 0.95, zone: "east", facing: -1.85 },
    { id: "se_2", x: 19.8, z: 8.2, y: 1.45, zone: "east", facing: -1.72 },
    { id: "se_3", x: 14.8, z: 12.4, y: 1.05, zone: "east", facing: -1.62 },
    { id: "se_4", x: 20.4, z: 14.6, y: 1.55, zone: "east", facing: -1.45 },
    { id: "se_5", x: 14.4, z: 18.6, y: 0.85, zone: "south", facing: -2.25 },
  ];

  // Two arched bridges linking West Main Isle to NE Watchtower Isle & SE Hamlet Isle
  const bridges = [
    { x0: -1.2, z0: -6.8, x1: 5.4, z1: -9.6, yBase: 0.72, archH: 0.72, style: "stone", waterY: -0.15 },
    { x0: -1.6, z0: 6.4, x1: 4.8, z1: 8.8, yBase: 0.62, archH: 0.56, style: "timber", waterY: -0.15 },
  ];

  const restCourtyard = { x: -12.4, z: 13.4, y: 0.62 };

  const landmarks = {
    watchtower: { x: 13.2, z: -14.2, y: 3.75 },
    restCourtyard,
    wellSquare: { x: 8.6, z: 10.2, y: 0.62 },
    harvestMonument: { x: -9.8, z: -2.8, y: 3.25 },
    paifang: { x: 6.4, z: 5.2, y: 0.62, rotY: 0.52 },
    pagoda: { x: -16.8, z: -11.4, y: 3.45 },
    bridges,
    waterwheel: { x: 6.2, z: -5.4, y: 0.55, rotY: -0.55 },
    shishiOdoshi: { x: -8.6, z: 11.4, y: 0.62, rotY: 0.80 },
    // Wide turquoise central confluence & eastern delta channel loop (zero bridge crossing, 100% open water!)
    sampanPath: makeClosedCurveSampan((t, out) => {
      const a = t * Math.PI * 2;
      out.x = 11.2 + Math.cos(a) * 7.6;
      out.z = -0.25 + Math.sin(a) * 0.90;
      return out;
    }, -0.15),
    koiZones: [
      { cx: 1.5, cz: -0.4, rx: 1.8, rz: 2.2, waterY: -0.15 },
      { cx: 12.5, cz: -0.5, rx: 2.4, rz: 1.2, waterY: -0.15 },
      { cx: 0.4, cz: 15.8, rx: 1.6, rz: 2.2, waterY: -0.15 },
    ],
    waterSluicePositions: [
      new THREE.Vector3(-8.2, 2.52, -1.6),
      new THREE.Vector3(-6.2, 1.76, -0.2),
      new THREE.Vector3(-4.0, 1.02, 1.2),
      new THREE.Vector3(-1.4, -0.15, 2.2),
      new THREE.Vector3(9.8, 0.96, -5.8),
    ],
    cameraPresets: {
      all: { target: [1.5, 1.4, 1.0], pos: [30.0, 25.0, 32.0] },
      queued: { target: [8.6, 0.9, 10.2], pos: [20.0, 12.8, 24.5] },
      in_progress: { target: [-5.5, 1.8, -1.0], pos: [14.5, 18.5, 20.5] },
      awaiting_review: { target: [13.2, 3.8, -14.2], pos: [24.5, 15.0, 3.5] },
      awaiting_answer: { target: [13.2, 3.8, -14.2], pos: [24.5, 15.0, 3.5] },
      failed: { target: [6.4, 1.2, 5.2], pos: [18.5, 13.5, 20.5] },
      merged: { target: [-9.8, 3.6, -2.8], pos: [5.2, 13.8, 12.2] },
    },
    restSlots: buildRestSlots(restCourtyard),
    hobbySpots: [
      { key: "fishing", label: "Fishing", x: -2.6, z: 3.4, faceX: 1.5, faceZ: 1.5 },
      { key: "painting", label: "Painting", x: -13.2, z: -9.8, faceX: 0.0, faceZ: -4.0 },
      { key: "flute", label: "Bamboo Flute", x: 10.8, z: -4.6, faceX: 12.0, faceZ: 0.0 },
      { key: "gardening", label: "Gardening", x: -7.8, z: 4.8, faceX: -4.5, faceZ: 2.5 },
      { key: "tea", label: "Tea", x: 6.2, z: 12.6, faceX: 8.6, faceZ: 10.2 },
      { key: "taichi", label: "Tai Chi", x: 16.5, z: -14.2, faceX: 12.0, faceZ: -8.0 },
    ],
    robotWaypoints: {
      scout: [[-12.2, -5.2], [-10.2, -6.5], [-5.5, -5.8], [-1.8, -6.4]],
      implementer: [[-7.2, -1.2], [-8.8, 2.2], [-5.2, 4.4], [-3.2, 1.6]],
      verifier: [[5.5, 7.6], [8.6, 10.2], [11.6, 7.2], [11.5, 13.5]],
      judge: [[13.2, -14.2], [9.8, -12.4], [5.4, -9.6], [2.1, -8.2]],
    },
  };

  function rawHeight(x, z) {
    const islandDist = Math.hypot(x * 0.92, z * 0.92);
    const wd = westIsleDist(x, z);
    const ned = neIsleDist(x, z);
    const sed = seIsleDist(x, z);

    // Base turquoise delta channel bed
    let h = -0.86;

    // 1. West Main Terrace Isle (3 lush stepping paddy tiers + upper ridge + southern cove)
    if (wd < 14.8) {
      const td = westTerraceDist(x, z);
      let wh = 3.25;
      wh = wh + (2.28 - wh) * smoothstep(4.8, 5.4, td);
      wh = wh + (2.68 - wh) * smoothstep(7.1, 7.5, td);
      wh = wh + (1.52 - wh) * smoothstep(7.7, 8.2, td);
      wh = wh + (1.92 - wh) * smoothstep(9.9, 10.3, td);
      wh = wh + (0.78 - wh) * smoothstep(10.5, 11.0, td);
      wh = wh + (1.18 - wh) * smoothstep(12.6, 13.0, td);
      wh = wh + (0.62 - wh) * smoothstep(13.2, 14.0, td);
      const mask = 1 - smoothstep(11.6, 14.4, wd);
      h = Math.max(h, -0.86 * (1 - mask) + wh * mask);
    }

    // 2. North-East Watchtower Isle (bluff crest + 2-tier mini rice terrace pocket)
    if (ned < 10.8) {
      let nh = 1.28 + smoothstep(-6.0, -15.5, z) * 0.72;
      const npd = nePocketDist(x, z);
      if (npd < 4.8 && z > -11.5) {
        let ph = 1.80;
        ph = ph + (1.38 - ph) * smoothstep(1.3, 1.8, npd);
        ph = ph + (1.68 - ph) * smoothstep(2.6, 2.95, npd);
        ph = ph + (0.74 - ph) * smoothstep(3.1, 3.55, npd);
        const pb = 1 - smoothstep(3.9, 4.7, npd);
        nh = nh * (1 - pb) + ph * pb;
      }
      const bd = neBluffDist(x, z);
      if (bd < 4.8) {
        const bh = 3.75 * (1 - smoothstep(2.2, 4.6, bd));
        nh = Math.max(nh, bh);
      }
      const mask = 1 - smoothstep(8.2, 10.4, ned);
      h = Math.max(h, -0.86 * (1 - mask) + nh * mask);
    }

    // 3. South-East Hamlet Isle (stepped village foothill + waterfront terrace pocket)
    if (sed < 11.4) {
      let sh = 0.65 + smoothstep(6.0, 19.5, x) * 0.92;
      const spd = sePocketDist(x, z);
      if (spd < 4.4 && x < 12.6) {
        const ph = 0.66;
        const pb = 1 - smoothstep(2.4, 4.1, spd);
        sh = sh * (1 - pb) + ph * pb;
      }
      const mask = 1 - smoothstep(8.8, 11.0, sed);
      h = Math.max(h, -0.86 * (1 - mask) + sh * mask);
    }

    // Outer world feathering into valley mist
    const ang = Math.atan2(z, x);
    const rimWave = Math.sin(ang * 5.0 + 0.6) * 1.4;
    const globalRim = smoothstep(28.5 + rimWave, 37.2 + rimWave, islandDist);
    h = h * (1 - globalRim) + -3.05 * globalRim;
    return h;
  }

  function classify(x, z, y) {
    if (y < -1.4) return { kind: "void", y, waterY: null };
    const wd = westIsleDist(x, z);
    const ned = neIsleDist(x, z);
    const sed = seIsleDist(x, z);

    // Open delta river channels between the 3 islands
    const onWest = wd < 12.8;
    const onNE = ned < 9.1;
    const onSE = sed < 9.7;
    if (!onWest && !onNE && !onSE) {
      return Math.hypot(x, z) < 28.5 ? { kind: "stream", y, waterY: -0.15 } : { kind: "void", y, waterY: null };
    }

    if (onNE) {
      const bd = neBluffDist(x, z);
      if (bd < 2.8) return { kind: "cliff_top", y, waterY: null };
      if (bd < 4.0) return { kind: "cliff_step", y, waterY: null };
      const npd = nePocketDist(x, z);
      if (z > -11.5 && npd >= 1.5 && npd < 2.7) return { kind: "paddy_e2", y, waterY: 1.62 };
      if (z > -11.5 && npd >= 3.05 && npd < 4.2) return { kind: "paddy_e1", y, waterY: 0.96 };
      return { kind: "meadow", y, waterY: null };
    }

    if (onSE) {
      const spd = sePocketDist(x, z);
      if (x < 12.2 && spd < 3.1 && y < 0.95) return { kind: "paddy_e1", y, waterY: 0.88 };
      return { kind: "meadow", y, waterY: null };
    }

    // West Main Terrace Isle (east-facing cascading terraces, dry wooded western hamlet ridge!)
    const td = westTerraceDist(x, z);
    if (td < 5.1) return { kind: "upper", y, waterY: null };
    if (x > -17.2) {
      if (td < 7.7) return td >= 7.1 ? { kind: "bund3", y, waterY: null } : { kind: "paddy3", y, waterY: 2.52 };
      if (td < 10.5) return td >= 9.9 ? { kind: "bund2", y, waterY: null } : { kind: "paddy2", y, waterY: 1.76 };
      if (td < 13.2 && z < 8.5) return td >= 12.6 ? { kind: "bund1", y, waterY: null } : { kind: "paddy1", y, waterY: 1.02 };
    }
    return { kind: "meadow", y, waterY: null };
  }

  function waterSample(cx, cz, terrH) {
    const wd = westIsleDist(cx, cz);
    const ned = neIsleDist(cx, cz);
    const sed = seIsleDist(cx, cz);
    const dist = Math.hypot(cx, cz);

    // Broad serpentine delta channels (feather outer rim smoothly into valley mist!)
    const minBank = Math.min(wd - 12.0, ned - 8.5, sed - 9.1);
    if (minBank > -0.35 && dist < 29.0 && terrH < -0.02) {
      // Flow glides from NW -> central confluence -> SE/East
      const fx = 0.65 + Math.sin(cz * 0.16) * 0.25;
      const fz = 0.55 + Math.cos(cx * 0.14) * 0.25;
      const fl = Math.hypot(fx, fz) || 1;
      const bankEdge = clamp((minBank + 0.35) / 1.35, 0, 1);
      const outerEdge = clamp((29.0 - dist) / 4.2, 0, 1);
      return {
        y: -0.15,
        tier: 0,
        edge: Math.min(bankEdge, outerEdge),
        flowX: fx / fl,
        flowZ: fz / fl,
      };
    }

    // West Isle paddy tiers
    if (wd < 12.6 && cx > -17.2) {
      const td = westTerraceDist(cx, cz);
      const wTiers = [
        { tier: 3, y: 2.52, rMin: 5.05, rMax: 7.30 },
        { tier: 2, y: 1.76, rMin: 7.80, rMax: 10.10 },
        { tier: 1, y: 1.02, rMin: 10.60, rMax: 12.75 },
      ];
      for (const ts of wTiers) {
        if (ts.tier === 1 && cz >= 8.5) continue;
        if (td >= ts.rMin && td <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.85) {
          return { y: ts.y, tier: ts.tier, edge: clamp(Math.min(td - ts.rMin, ts.rMax - td) / 0.55, 0, 1), flowX: 0.25, flowZ: 0.20 };
        }
      }
    }

    // NE Isle paddy pocket
    if (ned < 9.0 && cz > -11.5) {
      const npd = nePocketDist(cx, cz);
      if (npd >= 1.4 && npd <= 2.8 && terrH < 1.70 && terrH > 0.90) {
        return { y: 1.62, tier: 2, edge: clamp(Math.min(npd - 1.4, 2.8 - npd) / 0.45, 0, 1), flowX: -0.15, flowZ: 0.25 };
      }
      if (npd >= 3.0 && npd <= 4.3 && terrH < 1.04 && terrH > 0.20) {
        return { y: 0.96, tier: 1, edge: clamp(Math.min(npd - 3.0, 4.3 - npd) / 0.45, 0, 1), flowX: -0.15, flowZ: 0.25 };
      }
    }

    // SE Isle waterfront paddy pocket
    if (sed < 9.6 && cx < 12.3) {
      const spd = sePocketDist(cx, cz);
      if (spd < 3.2 && terrH < 0.95 && terrH > 0.15) {
        return { y: 0.88, tier: 1, edge: clamp((3.2 - spd) / 0.8, 0, 1), flowX: -0.25, flowZ: 0.15 };
      }
    }
    return null;
  }

  const foliageSeeds = {
    pines: [
      { x: -19.8, z: -9.5, scale: 1.24, rotY: 0.6 },
      { x: 16.8, z: -15.6, scale: 1.28, rotY: 2.1 },
      { x: 10.6, z: -17.2, scale: 1.12, rotY: 3.4 },
      { x: -23.4, z: -3.2, scale: 1.16, rotY: 1.5 },
      { x: 22.8, z: 11.2, scale: 1.10, rotY: 4.0 },
      { x: -17.4, z: 15.2, scale: 1.08, rotY: 5.2 },
      { x: -12.6, z: -12.2, scale: 1.15, rotY: 2.8 },
      { x: 17.8, z: 19.2, scale: 1.06, rotY: 0.9 },
    ],
    plums: [
      { x: -11.4, z: -9.6, scale: 1.00, rotY: 0.4 },
      { x: 15.2, z: -6.2, scale: 0.95, rotY: 2.0 },
      { x: 10.6, z: 5.8, scale: 0.96, rotY: 3.1 },
    ],
    willows: [
      { x: -3.8, z: 8.6, scale: 1.04 },
      { x: 5.4, z: 12.6, scale: 0.98 },
      { x: 8.4, z: -4.2, scale: 0.96 },
      { x: -2.4, z: -2.2, scale: 0.94 },
    ],
    bamboos: [
      [-19.8, -13.2], [-22.4, 5.2], [-18.2, 11.4], [18.4, -13.2],
      [19.8, -5.6], [17.8, 4.6], [18.2, 18.2], [8.8, 19.2],
      [-7.2, -13.8], [11.2, 16.4],
    ],
  };

  function buildBackdrop(bandMats, getMat) {
    // Graceful misty river-delta Guilin karst peaks rising from wide valley mist
    const bands = [
      { count: 12, distMin: 52, distSpread: 11, hMin: 15, hSpread: 14, rMin: 5.8, rSpread: 3.2, matKey: "near", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x386659, crown: 0x50806e, cliff: 0xaec2bc, crevice: 0x264844, haze: 0xd0e4e2, baseHaze: 0.64, peakHaze: 0.15 }, pines: true },
      { count: 14, distMin: 74, distSpread: 14, hMin: 23, hSpread: 18, rMin: 7.4, rSpread: 3.8, matKey: "mid", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x4f7b80, crown: 0x69959a, cliff: 0xa5bfc4, crevice: 0x3b6068, haze: 0xd4e6e8, baseHaze: 0.70, peakHaze: 0.28 }, pines: false },
      { count: 16, distMin: 98, distSpread: 18, hMin: 32, hSpread: 22, rMin: 9.2, rSpread: 4.5, matKey: "far", profileFactory: karstProfile, ribFn: karstRibs, palette: { foliage: 0x769ca8, crown: 0x90b4c0, cliff: 0xb4ced6, crevice: 0x608694, haze: 0xdaeae8, baseHaze: 0.76, peakHaze: 0.44 }, pines: false },
    ];
    return buildBackdropFromBands(bands, bandMats, getMat, seedFloat);
  }

  return {
    id: "river_archipelago",
    villagePlots,
    landmarks,
    rawHeight,
    classify,
    waterSample,
    foliageSeeds,
    riceStep: 0.42,
    terrainPalette: {
      meadowDeep: 0x528263,
      meadowSun: 0x6e9a74,
      bundMoss: 0x5c855e,
      earthOchre: 0x867258,
      earthClay: 0x9c886c,
      paddyBed: 0x476b5a,
      streamBed: 0x386168,
      rockBase: 0x647e7e,
      rockHi: 0x8ea6a4,
      pinePeak: 0x386452,
      beachSand: 0xc2b695,
      mistFloor: 0xafd0cc,
    },
    extraPads: [{ x: restCourtyard.x, z: restCourtyard.z - 0.4, y: restCourtyard.y, rIn: 5.0, rOut: 6.8 }],
    buildBackdrop,
  };
}

// ---------------------------------------------------------------------------
// Archetype 4: canyon_viaduct — Twin-Mesa Canyon Terraces
// ---------------------------------------------------------------------------
function makeCanyonViaduct(seedFloat) {
  const phase = (seedFloat - 0.5) * 0.30;

  function canyonCenterX(z) {
    return Math.sin(z * 0.13 + 0.25 + phase * 0.4) * 1.9;
  }

  function nwBluffDist(x, z) {
    return Math.hypot((x + 21.5) * 0.9, (z + 15.5) * 1.0);
  }

  function neSpireDist(x, z) {
    return Math.hypot((x - 17.5) * 1.0, (z + 10.5) * 1.0);
  }

  const villagePlots = [
    { id: "hall_main", x: -21.2, z: 4.6, y: 3.85, zone: "west", facing: 1.50 },
    { id: "west_1", x: -18.6, z: 11.2, y: 3.75, zone: "west", facing: 1.65 },
    { id: "west_2", x: -24.6, z: 11.0, y: 3.95, zone: "west", facing: 1.58 },
    { id: "west_3", x: -25.4, z: -1.8, y: 4.05, zone: "west", facing: 1.52 },
    { id: "west_4", x: -24.4, z: -8.2, y: 4.25, zone: "west", facing: 1.38 },
    { id: "west_5", x: -18.4, z: 17.6, y: 3.60, zone: "south", facing: 2.05 },
    { id: "east_1", x: 22.8, z: -5.8, y: 3.75, zone: "east", facing: -1.48 },
    { id: "east_2", x: 22.8, z: 1.0, y: 3.65, zone: "east", facing: -1.56 },
    { id: "east_3", x: 23.6, z: 7.6, y: 3.60, zone: "east", facing: -1.68 },
    { id: "east_4", x: 18.2, z: -3.8, y: 3.55, zone: "east", facing: -1.55 },
  ];

  // 1. Grand High Arched Stone Viaduct Bridge spanning the deep misty river canyon!
  // 2. Lower Timber Footbridge crossing the southern canyon floor!
  const bridges = [
    { x0: -9.6, z0: -2.0, x1: 9.8, z1: -2.0, yBase: 2.38, archH: 1.08, style: "stone", waterY: -0.45, halfWidth: 1.15 },
    { x0: -1.6, z0: 11.8, x1: 5.4, z1: 11.8, yBase: 0.48, archH: 0.48, style: "timber", waterY: -0.45 },
  ];

  const restCourtyard = { x: 17.2, z: 12.6, y: 3.45 };

  const landmarks = {
    watchtower: { x: 17.5, z: -10.5, y: 4.90 },
    restCourtyard,
    wellSquare: { x: 16.5, z: 3.2, y: 3.55 },
    harvestMonument: { x: -19.2, z: -2.0, y: 3.85 },
    paifang: { x: 13.0, z: -2.0, y: 3.55, rotY: Math.PI / 2 },
    pagoda: { x: -18.8, z: -12.2, y: 4.65 },
    bridges,
    waterwheel: { x: 4.6, z: 4.8, y: 0.48, rotY: 0.10 },
    shishiOdoshi: { x: 13.6, z: 9.2, y: 3.45, rotY: -0.70 },
    // Smooth closed river loop gliding down the misty central canyon strictly between both bridges!
    sampanPath: makeClosedCurveSampan((t, out) => {
      const a = t * Math.PI * 2;
      const z = 5.0 + Math.sin(a) * 4.7;
      out.x = canyonCenterX(z) + Math.cos(a) * 0.88;
      out.z = z;
      return out;
    }, -0.45),
    koiZones: [
      { cx: canyonCenterX(-9.0), cz: -9.0, rx: 1.2, rz: 2.6, waterY: -0.45 },
      { cx: canyonCenterX(4.8), cz: 4.8, rx: 1.2, rz: 2.5, waterY: -0.45 },
      { cx: canyonCenterX(17.5), cz: 17.5, rx: 1.1, rz: 2.2, waterY: -0.45 },
    ],
    waterSluicePositions: [
      new THREE.Vector3(-12.5, 3.28, 3.5),
      new THREE.Vector3(-9.5, 2.40, 3.5),
      new THREE.Vector3(-6.5, 1.48, 3.5),
      new THREE.Vector3(-3.5, 0.58, 3.5),
      new THREE.Vector3(6.5, 0.82, -5.5),
    ],
    cameraPresets: {
      all: { target: [0.0, 2.2, 1.0], pos: [28.0, 25.5, 32.0] },
      queued: { target: [16.5, 3.8, 3.2], pos: [28.0, 15.0, 16.5] },
      in_progress: { target: [0.0, 2.4, -2.0], pos: [19.0, 18.5, 22.5] },
      awaiting_review: { target: [17.5, 5.0, -10.5], pos: [28.5, 16.5, 6.0] },
      awaiting_answer: { target: [17.5, 5.0, -10.5], pos: [28.5, 16.5, 6.0] },
      failed: { target: [11.8, 3.5, -2.0], pos: [23.5, 15.2, 12.5] },
      merged: { target: [-19.2, 4.2, -2.0], pos: [-4.0, 14.5, 12.5] },
    },
    restSlots: buildRestSlots(restCourtyard),
    hobbySpots: [
      { key: "fishing", label: "Fishing", x: -2.6, z: 14.6, faceX: 1.5, faceZ: 14.6 },
      { key: "painting", label: "Painting", x: -16.2, z: -7.2, faceX: 0.0, faceZ: -2.0 },
      { key: "flute", label: "Bamboo Flute", x: 13.8, z: -7.8, faceX: 0.0, faceZ: -2.0 },
      { key: "gardening", label: "Gardening", x: -15.8, z: 6.2, faceX: -10.0, faceZ: 6.2 },
      { key: "tea", label: "Tea", x: 13.6, z: 4.8, faceX: 16.5, faceZ: 3.2 },
      { key: "taichi", label: "Tai Chi", x: -16.4, z: 1.4, faceX: 0.0, faceZ: -2.0 },
    ],
    robotWaypoints: {
      scout: [[-17.2, -4.5], [-16.2, -1.8], [-11.0, -2.0], [0.0, -2.0]],
      implementer: [[-12.2, 2.5], [-9.2, 6.2], [-6.2, 3.2], [-12.2, 8.2]],
      verifier: [[13.2, -1.8], [14.5, 3.2], [13.8, 7.8], [10.4, 2.8]],
      judge: [[17.5, -10.5], [15.0, -6.2], [11.8, -2.0], [0.0, -2.0]],
    },
  };

  function rawHeight(x, z) {
    const cx = canyonCenterX(z);
    const dx = x - cx;
    const adx = Math.abs(dx);
    const islandDist = Math.hypot(x * 0.90, z * 0.94);
    const shelfFade = (1 - smoothstep(13.5, 16.5, Math.abs(z + 0.5)));

    let h = -1.15; // Deep misty river gorge bed

    if (dx < 0) {
      // West Canyon Wall: 4 dramatic hanging paddy shelves stepping up to the West Mesa (y = 3.85)
      const w = -dx;
      let wh = -1.15;
      wh = wh + (0.32 - wh) * smoothstep(2.75, 3.35, w);
      wh = wh + (0.82 - wh) * smoothstep(5.90, 6.25, w);
      wh = wh + (1.22 - wh) * smoothstep(6.45, 6.85, w);
      wh = wh + (1.72 - wh) * smoothstep(9.20, 9.55, w);
      wh = wh + (2.14 - wh) * smoothstep(9.75, 10.15, w);
      wh = wh + (2.64 - wh) * smoothstep(12.50, 12.85, w);
      wh = wh + (3.02 - wh) * smoothstep(13.05, 13.45, w);
      wh = wh + (3.52 - wh) * smoothstep(15.50, 15.85, w);
      wh = wh + (3.85 - wh) * smoothstep(16.10, 17.00, w);

      // Outside the shelf corridor (far N / far S), smoothly morph into steep canyon rim walls
      const wallOnly = -1.15 + 4.95 * smoothstep(3.0, 10.5, w);
      h = wh * shelfFade + wallOnly * (1 - shelfFade);

      const nwb = nwBluffDist(x, z);
      if (nwb < 7.5) {
        h = Math.max(h, 3.85 + (1.35 + seedFloat * 0.35) * Math.pow(Math.max(0, 1 - nwb / 7.5), 1.4));
      }
    } else {
      // East Canyon Wall: 2 lower hanging paddy shelves + steep terracotta cliff up to East Mesa (y = 3.55)
      const e = dx;
      let eh = -1.15;
      eh = eh + (0.55 - eh) * smoothstep(2.75, 3.45, e);
      eh = eh + (1.06 - eh) * smoothstep(6.30, 6.65, e);
      eh = eh + (1.58 - eh) * smoothstep(6.85, 7.25, e);
      eh = eh + (2.10 - eh) * smoothstep(9.90, 10.25, e);
      eh = eh + (3.55 - eh) * smoothstep(10.50, 12.20, e);

      const wallOnly = -1.15 + 4.65 * smoothstep(3.0, 9.8, e);
      h = eh * shelfFade + wallOnly * (1 - shelfFade);

      const nes = neSpireDist(x, z);
      if (nes < 5.6) {
        h = Math.max(h, 3.55 + (1.40 + seedFloat * 0.3) * Math.pow(Math.max(0, 1 - nes / 5.6), 1.35));
      }
    }

    // Smooth island rim drop-off while keeping river channel carved cleanly
    const ang = Math.atan2(z, x);
    const rimWave = Math.sin(ang * 4.0 + 0.5) * 1.4 + Math.cos(ang * 3.0) * 1.0;
    const globalRim = smoothstep(29.0 + rimWave, 37.5 + rimWave, islandDist);
    h = h * (1 - globalRim) + -3.05 * globalRim;

    // Reinforce central river cut so canyon floor stays navigable
    const riverCut = (1 - smoothstep(2.45, 3.10, adx)) * (1 - globalRim);
    h = h * (1 - riverCut) + -1.15 * riverCut;
    return h;
  }

  function classify(x, z, y) {
    if (y < -1.55) return { kind: "void", y, waterY: null };
    const cx = canyonCenterX(z);
    const dx = x - cx;
    const adx = Math.abs(dx);
    if (adx < 2.85 && Math.abs(z) < 27.5) return { kind: "stream", y, waterY: -0.45 };

    const inShelfZ = z > -14.5 && z < 13.5;
    if (dx < 0) {
      const w = -dx;
      if (inShelfZ) {
        if (w >= 3.25 && w < 6.45) return w >= 5.90 ? { kind: "bund1", y, waterY: null } : { kind: "paddy1", y, waterY: 0.58 };
        if (w >= 6.45 && w < 9.75) return w >= 9.20 ? { kind: "bund2", y, waterY: null } : { kind: "paddy2", y, waterY: 1.48 };
        if (w >= 9.75 && w < 13.05) return w >= 12.50 ? { kind: "bund3", y, waterY: null } : { kind: "paddy3", y, waterY: 2.40 };
        if (w >= 13.05 && w < 16.05) return w >= 15.50 ? { kind: "bund4", y, waterY: null } : { kind: "paddy4", y, waterY: 3.28 };
      }
      if (nwBluffDist(x, z) < 4.5 || y > 4.45) return { kind: "cliff_top", y, waterY: null };
      if (!inShelfZ && w < 11.0) return { kind: "cliff_step", y, waterY: null };
      return { kind: "upper", y, waterY: null };
    }

    const e = dx;
    if (inShelfZ) {
      if (e >= 3.35 && e < 6.85) return e >= 6.30 ? { kind: "bund1", y, waterY: null } : { kind: "paddy_e1", y, waterY: 0.82 };
      if (e >= 6.85 && e < 10.45) return e >= 9.90 ? { kind: "bund2", y, waterY: null } : { kind: "paddy_e2", y, waterY: 1.85 };
      if (e >= 10.45 && e < 12.4) return { kind: "cliff_step", y, waterY: null };
    }
    if (neSpireDist(x, z) < 3.4 || y > 4.45) return { kind: "cliff_top", y, waterY: null };
    if (!inShelfZ && e < 10.5) return { kind: "cliff_step", y, waterY: null };
    return { kind: "meadow", y, waterY: null };
  }

  function waterSample(cx, cz, terrH) {
    const canX = canyonCenterX(cz);
    const dx = cx - canX;
    const adx = Math.abs(dx);
    if (adx < 3.25 && Math.abs(cz) < 27.5 && terrH < -0.32) {
      const dcx = Math.cos(cz * 0.13 + 0.25 + phase * 0.4) * 1.9 * 0.13;
      const fl = Math.hypot(dcx, 1.0) || 1;
      return {
        y: -0.45,
        tier: 0,
        edge: clamp((3.25 - adx) / 0.95, 0, 1),
        flowX: dcx / fl,
        flowZ: 1.0 / fl,
      };
    }

    if (cz <= -14.5 || cz >= 13.5) return null;
    if (dx < 0) {
      const w = -dx;
      const wTiers = [
        { tier: 1, y: 0.58, rMin: 3.30, rMax: 6.00 },
        { tier: 2, y: 1.48, rMin: 6.50, rMax: 9.30 },
        { tier: 3, y: 2.40, rMin: 9.80, rMax: 12.60 },
        { tier: 4, y: 3.28, rMin: 13.10, rMax: 15.60 },
      ];
      for (const ts of wTiers) {
        if (w >= ts.rMin && w <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.85) {
          return { y: ts.y, tier: ts.tier, edge: clamp(Math.min(w - ts.rMin, ts.rMax - w) / 0.55, 0, 1), flowX: 0.12, flowZ: 0.30 };
        }
      }
      return null;
    }

    const e = dx;
    const eTiers = [
      { tier: 1, y: 0.82, rMin: 3.40, rMax: 6.40 },
      { tier: 2, y: 1.85, rMin: 6.90, rMax: 10.00 },
    ];
    for (const ts of eTiers) {
      if (e >= ts.rMin && e <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.85) {
        return { y: ts.y, tier: ts.tier, edge: clamp(Math.min(e - ts.rMin, ts.rMax - e) / 0.55, 0, 1), flowX: -0.12, flowZ: 0.30 };
      }
    }
    return null;
  }

  const foliageSeeds = {
    pines: [
      { x: -23.5, z: -14.8, scale: 1.32, rotY: 0.7 },
      { x: -16.8, z: -16.2, scale: 1.18, rotY: 2.0 },
      { x: 22.4, z: -12.8, scale: 1.25, rotY: 3.1 },
      { x: 14.5, z: -15.4, scale: 1.14, rotY: 1.4 },
      { x: -26.8, z: 4.5, scale: 1.16, rotY: 4.2 },
      { x: 24.5, z: 14.5, scale: 1.12, rotY: 5.0 },
    ],
    plums: [
      { x: -16.4, z: 2.2, scale: 0.98, rotY: 0.5 },
      { x: 14.4, z: 6.8, scale: 0.94, rotY: 1.8 },
      { x: -15.2, z: 14.6, scale: 0.96, rotY: 2.9 },
    ],
    willows: [
      { x: 6.2, z: 15.2, scale: 0.95 },
      { x: -3.2, z: 16.5, scale: 0.92 },
      { x: 6.4, z: -16.4, scale: 0.90 },
    ],
    bamboos: [
      [-15.2, -13.2], [-25.2, -12.4], [-25.8, 15.6], [-14.2, 18.8],
      [21.4, -10.2], [26.2, -2.2], [25.4, 12.6], [13.2, 17.8],
      [19.6, 19.2], [-15.8, -5.2],
    ],
  };

  function buildBackdrop(bandMats, getMat) {
    // Monumental layered sandstone/terracotta flat-topped canyon mesas!
    const bands = [
      { count: 12, distMin: 48, distSpread: 10, hMin: 20, hSpread: 15, rMin: 7.4, rSpread: 3.4, matKey: "near", profileFactory: mesaProfile, ribFn: mesaRibs, palette: { foliage: 0x617a54, crown: 0x7b9166, cliff: 0xb57654, crevice: 0x6e4332, haze: 0xe2d9cc, baseHaze: 0.50, peakHaze: 0.14, strata: true }, pines: true },
      { count: 14, distMin: 70, distSpread: 14, hMin: 28, hSpread: 19, rMin: 9.2, rSpread: 4.0, matKey: "mid", profileFactory: mesaProfile, ribFn: mesaRibs, palette: { foliage: 0x7a8572, crown: 0x919b88, cliff: 0xc29276, crevice: 0x825b4b, haze: 0xe5ded4, baseHaze: 0.62, peakHaze: 0.28, strata: true }, pines: false },
      { count: 14, distMin: 96, distSpread: 18, hMin: 36, hSpread: 22, rMin: 11.0, rSpread: 4.8, matKey: "far", profileFactory: mesaProfile, ribFn: mesaRibs, palette: { foliage: 0x9ba29b, crown: 0xb2b8b2, cliff: 0xcab0a0, crevice: 0x9c8276, haze: 0xeae5dc, baseHaze: 0.72, peakHaze: 0.46, strata: true }, pines: false },
    ];
    return buildBackdropFromBands(bands, bandMats, getMat, seedFloat);
  }

  return {
    id: "canyon_viaduct",
    villagePlots,
    landmarks,
    rawHeight,
    classify,
    waterSample,
    foliageSeeds,
    riceStep: 0.50,
    terrainPalette: {
      meadowDeep: 0x6a8659,
      meadowSun: 0x889e6a,
      bundMoss: 0x768859,
      earthOchre: 0xa66a48,
      earthClay: 0xc48760,
      paddyBed: 0x566c55,
      streamBed: 0x3b636b,
      rockBase: 0x9c674d,
      rockHi: 0xc79274,
      pinePeak: 0x4b6a4d,
      beachSand: 0xd0b086,
      mistFloor: 0xd4cbc0,
    },
    extraPads: [
      { x: restCourtyard.x, z: restCourtyard.z - 0.4, y: restCourtyard.y, rIn: 5.0, rOut: 6.8 },
      { x: -9.8, z: -2.0, y: 2.38, rIn: 1.1, rOut: 2.0 },
      { x: 9.8, z: -2.0, y: 2.38, rIn: 1.1, rOut: 2.0 },
    ],
    buildBackdrop,
  };
}

// ---------------------------------------------------------------------------
// Archetype 5: coastal_atoll — Moon-Bay Coastal Terraces
// ---------------------------------------------------------------------------
function makeCoastalAtoll(seedFloat) {
  const phase = (seedFloat - 0.5) * 0.35;

  const bayCX = 6.8;
  const bayCZ = 6.8;

  function bayInfo(x, z) {
    const dx = x - bayCX;
    const dz = z - bayCZ;
    const ang = Math.atan2(dz, dx); // SE ocean mouth is around +0.78 rad ([-0.12, 1.66])
    const r = Math.hypot(dx * 0.94, dz * 0.94) + Math.sin(ang * 3.0 + 0.6 + phase * 0.3) * 0.65;
    // Smooth angular mask: 1 inside SE ocean opening, 0 on the curving headland arc
    const mouthA = smoothstep(-0.22, 0.16, ang) * (1 - smoothstep(1.38, 1.76, ang));
    return { r, ang, mouth: mouthA };
  }

  // 3 dramatic offshore karst sea-stacks rising straight from the turquoise lagoon!
  const seaStacks = [
    { x: 14.5, z: 13.8, r: 2.9, h: 3.7 },
    { x: 21.8, z: 5.2, r: 2.6, h: 3.1 },
    { x: 5.4, z: 20.6, r: 2.5, h: 2.8 },
  ];

  function seaStackHeight(x, z) {
    let best = -99;
    for (let i = 0; i < seaStacks.length; i++) {
      const st = seaStacks[i];
      const d = Math.hypot(x - st.x, z - st.z);
      if (d < st.r + 1.2) {
        const a = Math.atan2(z - st.z, x - st.x);
        const effD = d + Math.sin(a * 3.0 + i * 2.1) * 0.32;
        const sh = -0.95 + (st.h + 0.95) * (1 - smoothstep(st.r * 0.45, st.r + 0.85, effD));
        if (sh > best) best = sh;
      }
    }
    return best;
  }

  function nearSeaStack(x, z) {
    for (let i = 0; i < seaStacks.length; i++) {
      const st = seaStacks[i];
      if (Math.hypot(x - st.x, z - st.z) < st.r + 0.25) return true;
    }
    return false;
  }

  const villagePlots = [
    { id: "hall_main", x: -14.8, z: -10.8, y: 3.85, zone: "ridge", facing: 0.78 },
    { id: "crest_1", x: -20.6, z: -7.8, y: 3.95, zone: "west", facing: 1.02 },
    { id: "crest_2", x: -22.2, z: -1.2, y: 3.70, zone: "west", facing: 1.35 },
    { id: "crest_3", x: -20.6, z: 5.2, y: 2.85, zone: "west", facing: 1.48 },
    { id: "crest_4", x: -5.2, z: -18.2, y: 3.95, zone: "ridge", facing: 0.42 },
    { id: "crest_5", x: 1.6, z: -19.4, y: 3.90, zone: "ridge", facing: 0.18 },
    { id: "cape_1", x: 9.2, z: -17.2, y: 3.45, zone: "east", facing: -0.15 },
    { id: "cape_2", x: 17.4, z: -6.4, y: 2.35, zone: "east", facing: -0.95 },
    { id: "pen_1", x: -20.8, z: 12.6, y: 1.95, zone: "west", facing: 1.78 },
    { id: "pen_2", x: -10.8, z: 22.0, y: 1.15, zone: "south", facing: 2.45 },
  ];

  // 1. Jutting Wooden Pier extending from curved beach out into the sunlit turquoise sea-lagoon!
  // 2. Coastal Stone Arch Bridge gracefully spanning the shallow SW cove beach clear of offshore sea-stacks!
  const bridges = [
    { x0: -2.8, z0: 2.6, x1: 2.4, z1: 5.4, yBase: 0.42, archH: 0.12, style: "timber", waterY: -0.20 },
    { x0: -6.2, z0: 11.4, x1: -1.6, z1: 14.2, yBase: 0.62, archH: 0.42, style: "stone", waterY: -0.20 },
  ];

  const restCourtyard = { x: -13.2, z: 14.8, y: 1.35 };

  const landmarks = {
    watchtower: { x: 14.6, z: -12.8, y: 3.95 },
    restCourtyard,
    wellSquare: { x: -4.8, z: 16.4, y: 0.72 },
    harvestMonument: { x: -10.8, z: -14.2, y: 3.85 },
    paifang: { x: -6.8, z: 5.6, y: 0.62, rotY: 0.52 },
    pagoda: { x: -16.8, z: -16.6, y: 4.45 },
    bridges,
    waterwheel: { x: -0.4, z: -3.6, y: 0.55, rotY: 0.45 },
    shishiOdoshi: { x: -9.2, z: 11.4, y: 1.05, rotY: 0.72 },
    // Grand sunlit lagoon sailing oval (completely clear of pier, beach & sea-stacks!)
    sampanPath: makeClosedCurveSampan((t, out) => {
      const a = t * Math.PI * 2;
      out.x = 8.6 + Math.cos(a) * 3.8;
      out.z = 6.2 + Math.sin(a) * 2.9;
      return out;
    }, -0.20),
    koiZones: [
      { cx: 5.8, cz: 3.2, rx: 1.8, rz: 1.6, waterY: -0.20 },
      { cx: 11.2, cz: 2.2, rx: 2.0, rz: 1.6, waterY: -0.20 },
      { cx: 4.2, cz: 11.0, rx: 1.8, rz: 1.6, waterY: -0.20 },
    ],
    waterSluicePositions: [
      new THREE.Vector3(-8.4, 3.24, -8.4),
      new THREE.Vector3(-6.6, 2.48, -6.6),
      new THREE.Vector3(-4.8, 1.72, -4.8),
      new THREE.Vector3(-2.8, 0.96, -2.8),
      new THREE.Vector3(0.4, -0.20, 0.4),
    ],
    cameraPresets: {
      all: { target: [0.5, 1.5, 1.5], pos: [30.5, 23.5, 31.5] },
      queued: { target: [-4.8, 1.1, 16.4], pos: [9.5, 11.5, 28.5] },
      in_progress: { target: [-2.5, 2.0, -2.5], pos: [20.5, 18.0, 22.0] },
      awaiting_review: { target: [14.6, 4.2, -12.8], pos: [26.0, 15.0, 4.5] },
      awaiting_answer: { target: [14.6, 4.2, -12.8], pos: [26.0, 15.0, 4.5] },
      failed: { target: [-5.2, 1.2, 4.8], pos: [12.0, 12.5, 18.5] },
      merged: { target: [-10.8, 4.2, -14.2], pos: [4.5, 14.5, 2.5] },
    },
    restSlots: buildRestSlots(restCourtyard),
    hobbySpots: [
      { key: "fishing", label: "Fishing", x: 1.8, z: 5.1, faceX: 6.5, faceZ: 7.0 },
      { key: "painting", label: "Painting", x: -7.2, z: -13.8, faceX: 6.0, faceZ: 6.0 },
      { key: "flute", label: "Bamboo Flute", x: 12.2, z: -10.8, faceX: 8.0, faceZ: 6.0 },
      { key: "gardening", label: "Gardening", x: -8.6, z: -1.8, faceX: -4.0, faceZ: 1.0 },
      { key: "tea", label: "Tea", x: -7.8, z: 16.2, faceX: -4.8, faceZ: 16.4 },
      { key: "taichi", label: "Tai Chi", x: -5.6, z: 10.6, faceX: 6.5, faceZ: 6.5 },
    ],
    robotWaypoints: {
      scout: [[-10.2, -12.2], [-6.8, -14.2], [-1.5, -15.4], [4.5, -14.2]],
      implementer: [[-5.6, -5.2], [-8.8, -1.8], [-2.0, -7.8], [-6.5, 2.2]],
      verifier: [[-6.8, 5.6], [-5.2, 11.8], [-4.8, 16.4], [-1.2, 3.5]],
      judge: [[14.6, -12.8], [12.2, -10.8], [15.4, -8.5], [10.4, -14.2]],
    },
  };

  function rawHeight(x, z) {
    const { r, mouth } = bayInfo(x, z);
    const islandDist = Math.hypot(x * 0.92, z * 0.92);

    // Sweeping crescent coastal terraces stepping UP from golden sandy lagoon beach to N/NW cliff crest
    let h = -0.95; // Lagoon bed
    // Rise gently onto curving golden sandy beach (r = 11.0..13.5)
    h = h + (0.48 - h) * smoothstep(10.6, 12.8, r);
    // Paddy 1 (bed 0.72) -> Bund 1 (1.20)
    h = h + (0.72 - h) * smoothstep(13.4, 14.0, r);
    h = h + (1.20 - h) * smoothstep(15.85, 16.20, r);
    // Paddy 2 (bed 1.48) -> Bund 2 (1.96)
    h = h + (1.48 - h) * smoothstep(16.40, 16.80, r);
    h = h + (1.96 - h) * smoothstep(18.75, 19.10, r);
    // Paddy 3 (bed 2.24) -> Bund 3 (2.72)
    h = h + (2.24 - h) * smoothstep(19.30, 19.70, r);
    h = h + (2.72 - h) * smoothstep(21.65, 22.00, r);
    // Paddy 4 (bed 3.00) -> Bund 4 (3.48)
    h = h + (3.00 - h) * smoothstep(22.20, 22.60, r);
    h = h + (3.48 - h) * smoothstep(24.35, 24.75, r);
    // High Northern/Western Headland Crest
    const crestH = 3.85 + smoothstep(0.0, -18.0, z) * 0.65 + smoothstep(0.0, -18.0, x) * 0.35;
    h = h + (crestH - h) * smoothstep(25.0, 26.4, r);

    // Lower SW Peninsula & NE Cape gently toward the sea arms
    const swArm = smoothstep(5.0, 18.0, z) * smoothstep(4.0, -16.0, x);
    h = h * (1 - swArm * 0.55) + 1.35 * (swArm * 0.55);

    // Open SE Sea-Lagoon mouth (carves cleanly to turquoise sea bed!)
    h = h * (1 - mouth) + -0.95 * mouth;

    // Offshore Karst Sea-Stacks rising straight out of the turquoise lagoon!
    const sh = seaStackHeight(x, z);
    if (sh > h) h = sh;

    // Outer world feathering into horizon sea/mist
    const wAng = Math.atan2(z, x);
    const rimWave = Math.sin(wAng * 5.0 + 0.4) * 1.3;
    const globalRim = smoothstep(29.0 + rimWave, 37.5 + rimWave, islandDist);
    h = h * (1 - globalRim) + -3.05 * globalRim;
    return h;
  }

  function classify(x, z, y) {
    if (y < -1.45) return { kind: "void", y, waterY: null };
    if (nearSeaStack(x, z) && y > 0.25) {
      return y > 2.2 ? { kind: "cliff_top", y, waterY: null } : { kind: "cliff_step", y, waterY: null };
    }
    const { r, mouth } = bayInfo(x, z);
    if (mouth > 0.55 || r < 11.45) {
      return Math.hypot(x, z) < 29.0 ? { kind: "lagoon", y, waterY: -0.20 } : { kind: "void", y, waterY: null };
    }
    if (r < 13.55 && y < 0.72) return { kind: "beach", y, waterY: null };

    // Only place coastal paddies on the main curved headland amphitheater (away from SW rest arm & NE cape tip)
    const inTerraceArc = z < 8.8 && x < 7.0;
    if (inTerraceArc) {
      if (r >= 13.55 && r < 16.40) return r >= 15.85 ? { kind: "bund1", y, waterY: null } : { kind: "paddy1", y, waterY: 0.96 };
      if (r >= 16.40 && r < 19.30) return r >= 18.75 ? { kind: "bund2", y, waterY: null } : { kind: "paddy2", y, waterY: 1.72 };
      if (r >= 19.30 && r < 22.20) return r >= 21.65 ? { kind: "bund3", y, waterY: null } : { kind: "paddy3", y, waterY: 2.48 };
      if (r >= 22.20 && r < 24.90) return r >= 24.35 ? { kind: "bund4", y, waterY: null } : { kind: "paddy4", y, waterY: 3.24 };
    }
    if (y > 4.25) return { kind: "cliff_top", y, waterY: null };
    if (r >= 24.9) return { kind: "upper", y, waterY: null };
    return { kind: "meadow", y, waterY: null };
  }

  function waterSample(cx, cz, terrH) {
    const { r, mouth } = bayInfo(cx, cz);
    const dist = Math.hypot(cx, cz);

    // Sunlit turquoise sea-lagoon & SE sea opening
    if ((r < 12.2 || mouth > 0.45) && dist < 29.0 && terrH < -0.10) {
      const dx = cx - bayCX;
      const dz = cz - bayCZ;
      const d = Math.hypot(dx, dz) || 1;
      const edgeDist = mouth > 0.45 ? 1.0 : clamp((12.2 - r) / 1.4, 0, 1);
      return {
        y: -0.20,
        tier: 0,
        edge: edgeDist,
        // Gentle coastal tide swell radiating toward the open SE sea
        flowX: 0.55 + (dx / d) * 0.25,
        flowZ: 0.55 + (dz / d) * 0.25,
      };
    }

    if (cz >= 8.8 || cx >= 7.0) return null;
    const tiers = [
      { tier: 1, y: 0.96, rMin: 13.60, rMax: 15.95 },
      { tier: 2, y: 1.72, rMin: 16.45, rMax: 18.85 },
      { tier: 3, y: 2.48, rMin: 19.35, rMax: 21.75 },
      { tier: 4, y: 3.24, rMin: 22.25, rMax: 24.45 },
    ];
    for (const ts of tiers) {
      if (r >= ts.rMin && r <= ts.rMax && terrH < ts.y + 0.08 && terrH > ts.y - 0.85) {
        return { y: ts.y, tier: ts.tier, edge: clamp(Math.min(r - ts.rMin, ts.rMax - r) / 0.55, 0, 1), flowX: 0.22, flowZ: 0.22 };
      }
    }
    return null;
  }

  const foliageSeeds = {
    pines: [
      { x: -23.4, z: -13.6, scale: 1.28, rotY: 0.5 },
      { x: -11.4, z: -21.2, scale: 1.22, rotY: 1.9 },
      { x: 18.8, z: -13.2, scale: 1.24, rotY: 2.7 },
      { x: 14.5, z: 13.8, scale: 0.85, rotY: 1.1 }, // Dramatic pine clinging to offshore sea-stack!
      { x: -25.2, z: 8.6, scale: 1.12, rotY: 3.8 },
      { x: -16.8, z: 21.8, scale: 1.06, rotY: 4.5 },
    ],
    plums: [
      { x: -10.8, z: -16.2, scale: 0.98, rotY: 0.4 },
      { x: 12.6, z: -16.4, scale: 0.94, rotY: 2.1 },
      { x: -18.6, z: 17.8, scale: 0.96, rotY: 3.2 },
    ],
    willows: [
      { x: -3.2, z: 11.4, scale: 0.96 },
      { x: -6.8, z: 9.2, scale: 0.94 },
      { x: 11.4, z: -5.4, scale: 0.92 },
    ],
    bamboos: [
      [-18.8, -14.2], [-24.6, -4.8], [-24.4, 2.2], [-1.8, -22.2],
      [5.4, -21.8], [13.2, -18.4], [21.2, -9.2], [-23.8, 15.8],
      [-15.2, 23.8], [-6.8, 22.8],
    ],
  };

  function buildBackdrop(bandMats, getMat) {
    // Open sunlit SE ocean horizon (angle 0.05..1.52) with distant karst sea-stacks & curving misty headlands!
    const bands = [
      { count: 14, distMin: 50, distSpread: 11, hMin: 16, hSpread: 13, rMin: 6.4, rSpread: 3.2, matKey: "near", profileFactory: () => seaStackProfile(false), ribFn: karstRibs, allowStacksInGap: true, palette: { foliage: 0x437464, crown: 0x5c8c78, cliff: 0xc2cbc2, crevice: 0x325750, haze: 0xd4ebe8, baseHaze: 0.56, peakHaze: 0.14 }, pines: true },
      { count: 16, distMin: 72, distSpread: 14, hMin: 24, hSpread: 17, rMin: 8.2, rSpread: 4.0, matKey: "mid", profileFactory: () => seaStackProfile(false), ribFn: karstRibs, allowStacksInGap: true, palette: { foliage: 0x59868c, crown: 0x749fa4, cliff: 0xb2cacd, crevice: 0x446d74, haze: 0xd8ecee, baseHaze: 0.66, peakHaze: 0.28 }, pines: false },
      { count: 16, distMin: 98, distSpread: 18, hMin: 30, hSpread: 20, rMin: 10.2, rSpread: 4.6, matKey: "far", profileFactory: () => seaStackProfile(false), ribFn: karstRibs, allowStacksInGap: false, palette: { foliage: 0x7da5b2, crown: 0x97bcc8, cliff: 0xbed4dc, crevice: 0x678e9c, haze: 0xdfeff0, baseHaze: 0.76, peakHaze: 0.46 }, pines: false },
    ];
    return buildBackdropFromBands(bands, bandMats, getMat, seedFloat, { skipAngleRange: [0.02, 1.56] });
  }

  return {
    id: "coastal_atoll",
    villagePlots,
    landmarks,
    rawHeight,
    classify,
    waterSample,
    foliageSeeds,
    riceStep: 0.44,
    terrainPalette: {
      meadowDeep: 0x548560,
      meadowSun: 0x74a373,
      bundMoss: 0x5d8b5f,
      earthOchre: 0x9e8864,
      earthClay: 0xb9a27b,
      paddyBed: 0x4b705c,
      streamBed: 0x3b7880,
      rockBase: 0x899b96,
      rockHi: 0xb9c6be,
      pinePeak: 0x3a6852,
      beachSand: 0xdcc89c,
      mistFloor: 0xb8d9da,
    },
    extraPads: [{ x: restCourtyard.x, z: restCourtyard.z - 0.4, y: restCourtyard.y, rIn: 5.0, rOut: 6.8 }],
    buildBackdrop,
  };
}

const ARCHETYPE_BUILDERS = {
  longji_crescent: makeLongjiCrescent,
  crater_amphitheater: makeCraterAmphitheater,
  river_archipelago: makeRiverArchipelago,
  canyon_viaduct: makeCanyonViaduct,
  coastal_atoll: makeCoastalAtoll,
};

// ---------------------------------------------------------------------------
// Unified TopologySpec Factory (Level Pads, Geometry Builders, Collision Filter)
// ---------------------------------------------------------------------------
function buildTopologySpec(arch, meta, seedInfo) {
  const { villagePlots, landmarks, rawHeight, classify, waterSample, foliageSeeds, terrainPalette } = arch;

  // Assemble all level foundation pads so ZERO buildings or landmarks ever clip or float!
  const levelPads = [
    ...villagePlots.map((p) => ({ x: p.x, z: p.z, y: p.y, rIn: 2.35, rOut: 3.95 })),
    { x: landmarks.watchtower.x, z: landmarks.watchtower.z, y: landmarks.watchtower.y, rIn: 2.3, rOut: 3.8 },
    { x: landmarks.wellSquare.x, z: landmarks.wellSquare.z, y: landmarks.wellSquare.y, rIn: 2.6, rOut: 4.1 },
    { x: landmarks.harvestMonument.x, z: landmarks.harvestMonument.z, y: landmarks.harvestMonument.y, rIn: 2.0, rOut: 3.3 },
    { x: landmarks.paifang.x, z: landmarks.paifang.z, y: landmarks.paifang.y, rIn: 2.0, rOut: 3.5 },
    { x: landmarks.pagoda.x, z: landmarks.pagoda.z, y: landmarks.pagoda.y, rIn: 1.9, rOut: 3.3 },
    ...(arch.extraPads || []),
  ];

  function sampleSmoothTerrainHeight(x, z) {
    let h = rawHeight(x, z);
    for (let i = 0; i < levelPads.length; i++) {
      const pad = levelPads[i];
      const d = Math.hypot(x - pad.x, z - pad.z);
      if (d < pad.rOut) {
        const w = 1 - smoothstep(pad.rIn, pad.rOut, d);
        h = h * (1 - w) + pad.y * w;
      }
    }
    return h;
  }

  function sampleTerrain(x, z) {
    const br = sampleBridges(x, z, landmarks.bridges);
    if (br) return br;
    const y = sampleSmoothTerrainHeight(x, z);
    return classify(x, z, y);
  }

  function getWalkY(x, z) {
    const s = sampleTerrain(x, z);
    if (s.kind === "bridge") return s.y;
    if (s.kind.startsWith("paddy")) return Math.max(s.y, (s.waterY ?? s.y) - 0.14);
    if (s.kind === "stream" || s.kind === "lagoon") return s.waterY ?? s.y;
    return s.y;
  }

  function buildTerrainGeometry(paletteOverride = null) {
    const pal = paletteOverride ? { ...terrainPalette, ...paletteOverride } : terrainPalette;
    const radialSegs = 74;
    const angularSegs = 104;
    const maxRadius = 40.0;
    const positions = [0, sampleSmoothTerrainHeight(0, 0), 0];
    const indices = [];

    for (let ir = 1; ir <= radialSegs; ir++) {
      const u = ir / radialSegs;
      const rad = maxRadius * Math.pow(u, 1.05);
      for (let ia = 0; ia < angularSegs; ia++) {
        const theta = (ia / angularSegs) * Math.PI * 2;
        const x = Math.cos(theta) * rad;
        const z = Math.sin(theta) * rad;
        positions.push(x, sampleSmoothTerrainHeight(x, z), z);
      }
    }

    for (let ia = 0; ia < angularSegs; ia++) indices.push(0, 1 + ((ia + 1) % angularSegs), 1 + ia);
    for (let ir = 1; ir < radialSegs; ir++) {
      const r0 = 1 + (ir - 1) * angularSegs;
      const r1 = 1 + ir * angularSegs;
      for (let ia = 0; ia < angularSegs; ia++) {
        const next = (ia + 1) % angularSegs;
        indices.push(r0 + ia, r0 + next, r1 + ia, r0 + next, r1 + next, r1 + ia);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const posAttr = geo.attributes.position;
    const normAttr = geo.attributes.normal;
    const colors = new Float32Array(posAttr.count * 3);
    const slopes = new Float32Array(posAttr.count);

    const cMeadowDeep = new THREE.Color(pal.meadowDeep);
    const cMeadowSun = new THREE.Color(pal.meadowSun);
    const cBundMoss = new THREE.Color(pal.bundMoss);
    const cEarthOchre = new THREE.Color(pal.earthOchre);
    const cEarthClay = new THREE.Color(pal.earthClay);
    const cPaddyBed = new THREE.Color(pal.paddyBed);
    const cStreamBed = new THREE.Color(pal.streamBed);
    const cRockBase = new THREE.Color(pal.rockBase);
    const cRockHi = new THREE.Color(pal.rockHi);
    const cPinePeak = new THREE.Color(pal.pinePeak);
    const cBeachSand = new THREE.Color(pal.beachSand);
    const cMistFloor = new THREE.Color(pal.mistFloor);
    const tmpColor = new THREE.Color();
    const earthTmp = new THREE.Color();

    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      const vz = posAttr.getZ(i);
      const ny = normAttr.getY(i);
      const s = sampleTerrain(vx, vz);
      const organic = 0.5 + 0.34 * Math.sin(vx * 0.36 + vz * 0.32) + 0.16 * Math.cos(vx * 0.80 - vz * 0.76);
      const slope = 1 - clamp(ny, 0, 1);
      slopes[i] = slope;

      if (s.kind === "cliff_top" || s.kind === "cliff_step" || vy > 4.6) {
        tmpColor.copy(cRockBase).lerp(cRockHi, organic);
        if (ny > 0.78) tmpColor.lerp(vy > 4.8 ? cPinePeak : cMeadowDeep, smoothstep(0.78, 0.94, ny) * 0.72);
      } else if (s.kind === "stream" || s.kind === "lagoon" || s.kind === "bridge") {
        tmpColor.copy(cStreamBed).lerp(cRockBase, organic * 0.32);
      } else if (s.kind === "beach") {
        tmpColor.copy(cBeachSand).lerp(cEarthClay, slope * 0.65 + (1 - organic) * 0.18);
      } else if (s.kind.startsWith("paddy")) {
        tmpColor.copy(cPaddyBed).lerp(cEarthOchre, slope * 1.25);
      } else {
        const isBund = s.kind.startsWith("bund");
        tmpColor.copy(isBund ? cBundMoss : cMeadowDeep).lerp(cMeadowSun, organic * (isBund ? 0.45 : 0.72));
        if (slope > 0.08) {
          earthTmp.copy(cEarthOchre).lerp(cEarthClay, organic);
          tmpColor.lerp(earthTmp, smoothstep(0.08, 0.35, slope) * 0.88);
        }
      }
      if (vy < -0.75) tmpColor.lerp(cMistFloor, smoothstep(-0.75, -3.0, vy) * 0.88);

      colors[i * 3] = tmpColor.r;
      colors[i * 3 + 1] = tmpColor.g;
      colors[i * 3 + 2] = tmpColor.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("aSlope", new THREE.BufferAttribute(slopes, 1));
    return geo;
  }

  function buildWaterGeometry() {
    const positions = [];
    const tiers = [];
    const edges = [];
    const flowDirs = [];
    const step = 0.46;

    function cornerEdge(qx, qz, targetTier, fallbackEdge) {
      const th = sampleSmoothTerrainHeight(qx, qz);
      const cws = waterSample(qx, qz, th);
      if (!cws || cws.tier !== targetTier) return 0.0;
      return cws.edge ?? fallbackEdge;
    }

    function pushQuad(x0, z0, x1, z1, y, tier, e00, e01, e11, e10, fx, fz) {
      positions.push(x0, y, z0, x0, y, z1, x1, y, z1, x0, y, z0, x1, y, z1, x1, y, z0);
      edges.push(e00, e01, e11, e00, e11, e10);
      for (let k = 0; k < 6; k++) {
        tiers.push(tier);
        flowDirs.push(fx, fz);
      }
    }

    for (let x = -29; x < 29; x += step) {
      const cx = x + step * 0.5;
      for (let z = -29; z < 29; z += step) {
        const cz = z + step * 0.5;
        const terrH = sampleSmoothTerrainHeight(cx, cz);
        const ws = waterSample(cx, cz, terrH);
        if (!ws) continue;
        // Prevent elevated paddy quads from overhanging steep outer slopes/canyon drops!
        if (ws.tier > 0) {
          const x1 = x + step;
          const z1 = z + step;
          if (
            sampleSmoothTerrainHeight(x, z) < ws.y - 1.05 ||
            sampleSmoothTerrainHeight(x1, z) < ws.y - 1.05 ||
            sampleSmoothTerrainHeight(x, z1) < ws.y - 1.05 ||
            sampleSmoothTerrainHeight(x1, z1) < ws.y - 1.05
          ) {
            continue;
          }
        }
        const x1 = x + step;
        const z1 = z + step;
        const e00 = cornerEdge(x, z, ws.tier, ws.edge);
        const e01 = cornerEdge(x, z1, ws.tier, ws.edge);
        const e11 = cornerEdge(x1, z1, ws.tier, ws.edge);
        const e10 = cornerEdge(x1, z, ws.tier, ws.edge);
        pushQuad(x, z, x1, z1, ws.y, ws.tier, e00, e01, e11, e10, ws.flowX, ws.flowZ);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("aTier", new THREE.Float32BufferAttribute(tiers, 1));
    geo.setAttribute("aEdge", new THREE.Float32BufferAttribute(edges, 1));
    geo.setAttribute("aFlowDir", new THREE.Float32BufferAttribute(flowDirs, 2));
    geo.computeVertexNormals();
    return geo;
  }

  function isClearOfStructures(x, z, { plotClear = 3.5, restClear = 5.6, landmarkClear = 2.9, bridgeClear = 1.9 } = {}) {
    for (let i = 0; i < villagePlots.length; i++) {
      if (Math.hypot(x - villagePlots[i].x, z - villagePlots[i].z) < plotClear) return false;
    }
    if (Math.hypot(x - landmarks.restCourtyard.x, z - landmarks.restCourtyard.z) < restClear) return false;
    const lmList = [
      landmarks.watchtower,
      landmarks.wellSquare,
      landmarks.harvestMonument,
      landmarks.paifang,
      landmarks.pagoda,
      landmarks.waterwheel,
      landmarks.shishiOdoshi,
    ];
    for (let i = 0; i < lmList.length; i++) {
      const lm = lmList[i];
      if (lm && Math.hypot(x - lm.x, z - lm.z) < landmarkClear) return false;
    }
    for (let i = 0; i < landmarks.bridges.length; i++) {
      const b = landmarks.bridges[i];
      const { u, perp } = pointToSegment(x, z, b.x0, b.z0, b.x1, b.z1);
      if (u >= -0.10 && u <= 1.10 && perp < bridgeClear) return false;
    }
    return true;
  }

  function generateRiceStalks() {
    const riceStalks = [];
    const step = arch.riceStep || 0.64;
    const jitter = step * 0.48;
    for (let gx = -24; gx <= 24; gx += step) {
      for (let gz = -24; gz <= 24; gz += step) {
        const x = gx + (hash2(gx + seedInfo.repoSeed, gz) - 0.5) * jitter;
        const z = gz + (hash2(gz, gx + seedInfo.repoSeed) - 0.5) * jitter;
        const s = sampleTerrain(x, z);
        if (!s.kind.startsWith("paddy") || s.waterY === null) continue;
        if (s.y > s.waterY + 0.02) continue;
        if (hash2(x * 1.9, z * 2.1) < 0.12) continue;
        if (!isClearOfStructures(x, z, { plotClear: 2.6, restClear: 4.8, landmarkClear: 2.2, bridgeClear: 1.5 })) continue;
        riceStalks.push({
          x,
          y: s.waterY - 0.06,
          z,
          h: 0.46 + hash2(x + 3, z - 2) * 0.28,
          phase: x * 0.38 + z * 0.32,
          goldenThreshold: Math.floor(hash2(x * 2.1, z * 1.7) * 6) + 1,
        });
      }
    }
    return riceStalks;
  }

  function generateReedSpots() {
    const reedSpots = [];
    for (let ix = -25; ix <= 25; ix++) {
      for (let iz = -25; iz <= 25; iz++) {
        const s = sampleTerrain(ix, iz);
        if (s.kind === "void" || s.kind === "stream" || s.kind === "lagoon" || s.kind === "bridge") continue;
        const n = hash2(ix + seedInfo.repoSeed * 3.1, iz);
        let eligible = s.kind.startsWith("bund") && n > 0.56;
        if (!eligible && (s.kind === "meadow" || s.kind === "beach") && n > 0.52) {
          // Check if adjacent to open water
          const adj = [
            sampleTerrain(ix + 1.6, iz),
            sampleTerrain(ix - 1.6, iz),
            sampleTerrain(ix, iz + 1.6),
            sampleTerrain(ix, iz - 1.6),
          ];
          if (adj.some((a) => a.kind === "stream" || a.kind === "lagoon")) eligible = true;
        }
        if (!eligible) continue;
        const rx = ix + (n - 0.5) * 0.38;
        const rz = iz + (hash2(iz, ix) - 0.5) * 0.38;
        if (!isClearOfStructures(rx, rz, { plotClear: 2.8, restClear: 5.2, landmarkClear: 2.4, bridgeClear: 1.8 })) continue;
        const rs = sampleTerrain(rx, rz);
        if (rs.kind === "stream" || rs.kind === "lagoon" || rs.kind === "void" || rs.kind === "bridge") continue;
        reedSpots.push({ x: rx, y: rs.y - 0.02, z: rz, h: 0.36 + n * 0.28, seed: n });
      }
    }
    return reedSpots;
  }

  function isValidTreeSpot(x, z, { allowCliff = true, allowNearWater = false } = {}) {
    if (Math.hypot(x, z) > 29.5) return false;
    if (!isClearOfStructures(x, z, { plotClear: 3.4, restClear: 5.8, landmarkClear: 2.8, bridgeClear: 2.1 })) return false;
    const s = sampleTerrain(x, z);
    if (s.waterY !== null) return false;
    if (s.kind === "stream" || s.kind === "lagoon" || s.kind === "void" || s.kind === "bridge" || s.kind.startsWith("paddy")) return false;
    if (!allowCliff && s.kind === "cliff_top") return false;
    return s.y >= (allowNearWater ? 0.16 : 0.22);
  }

  function generateFoliageLayout() {
    const jitterAmt = 0.35;
    const jitter = (x, z, idx) => ({
      x: x + (hash2(idx + seedInfo.repoSeed * 5, z) - 0.5) * jitterAmt,
      z: z + (hash2(x, idx + seedInfo.repoSeed * 7) - 0.5) * jitterAmt,
    });

    const pines = [];
    foliageSeeds.pines.forEach((p, idx) => {
      const j = jitter(p.x, p.z, idx + 11);
      const tx = isValidTreeSpot(j.x, j.z, { allowCliff: true }) ? j.x : p.x;
      const tz = isValidTreeSpot(j.x, j.z, { allowCliff: true }) ? j.z : p.z;
      if (isValidTreeSpot(tx, tz, { allowCliff: true })) {
        pines.push({ x: tx, z: tz, scale: p.scale, rotY: p.rotY + seedInfo.repoSeed * 0.5 });
      }
    });

    const plums = [];
    foliageSeeds.plums.forEach((p, idx) => {
      const j = jitter(p.x, p.z, idx + 31);
      const tx = isValidTreeSpot(j.x, j.z) ? j.x : p.x;
      const tz = isValidTreeSpot(j.x, j.z) ? j.z : p.z;
      if (isValidTreeSpot(tx, tz)) {
        plums.push({ x: tx, z: tz, scale: p.scale, rotY: p.rotY + seedInfo.repoSeed * 0.4 });
      }
    });

    const willows = [];
    foliageSeeds.willows.forEach((w, idx) => {
      const j = jitter(w.x, w.z, idx + 51);
      const tx = isValidTreeSpot(j.x, j.z, { allowNearWater: true }) ? j.x : w.x;
      const tz = isValidTreeSpot(j.x, j.z, { allowNearWater: true }) ? j.z : w.z;
      if (isValidTreeSpot(tx, tz, { allowNearWater: true })) {
        willows.push({ x: tx, z: tz, scale: w.scale });
      }
    });

    const bamboos = [];
    foliageSeeds.bamboos.forEach(([bx, bz], idx) => {
      const j = jitter(bx, bz, idx + 71);
      const tx = isValidTreeSpot(j.x, j.z) ? j.x : bx;
      const tz = isValidTreeSpot(j.x, j.z) ? j.z : bz;
      if (isValidTreeSpot(tx, tz)) {
        bamboos.push([tx, tz]);
      }
    });

    return { pines, plums, willows, bamboos };
  }

  return {
    id: meta.id,
    label: meta.label,
    subtitle: meta.subtitle,
    seed: seedInfo.repoSeed,
    villagePlots,
    landmarks,
    sampleSmoothTerrainHeight,
    sampleTerrain,
    getWalkY,
    buildTerrainGeometry,
    buildWaterGeometry,
    generateRiceStalks,
    generateReedSpots,
    generateFoliageLayout,
    buildDistantBackdrop: arch.buildBackdrop,
  };
}

// ---------------------------------------------------------------------------
// Public Entry Point: createTopology(topologyIdOrRepoName, { forceId })
// ---------------------------------------------------------------------------
export function createTopology(topologyIdOrRepoName = "default", { forceId = null } = {}) {
  const picked = pickTopologyForRepo(topologyIdOrRepoName);
  let resolvedId = picked.id;
  if (forceId && TOPOLOGY_META_BY_ID.has(forceId)) {
    resolvedId = forceId;
  } else if (typeof topologyIdOrRepoName === "string" && TOPOLOGY_META_BY_ID.has(topologyIdOrRepoName)) {
    resolvedId = topologyIdOrRepoName;
  }

  const meta = TOPOLOGY_META_BY_ID.get(resolvedId) || TOPOLOGY_LIST[0];
  const builder = ARCHETYPE_BUILDERS[meta.id] || makeLongjiCrescent;
  const arch = builder(picked.repoSeed);
  return buildTopologySpec(arch, meta, picked);
}
