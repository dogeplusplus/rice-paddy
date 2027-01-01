/**
 * Rice Paddy — Unbounded Evolving Golden Harvest Monument
 *
 * Replaces the finite 12-bowl table with an unbounded architectural harvest plaza:
 *   1. Open Timber Harvest Granary Pavilion + carved stone plinth (1 merged vertex-colored DC)
 *   2. Stacked Golden Rice Sheaves (InstancedMesh, capacity 200, 1 DC, spring pop-in)
 *   3. Ascending Harvest Pagoda Shrine (0..7 stories every 5 harvests: 2 InstancedMesh DCs +
 *      rotating bronze lotus finial 1 DC + swinging bronze bell 1 DC)
 *   4. Diegetic Carved Wooden Harvest Tally Plaque (CanvasTexture redrawn ONLY on count change, 1 DC)
 *   5. Floating Golden River/Lotus Lanterns (2 InstancedMesh DCs, capacity 36, 1 per 3 harvests)
 *   6. Celebration Burst FX: golden chaff fountain + expanding resonance ring (0 DC idle, 2 DC burst)
 *
 * Total draw calls: 9 steady-state, 11 peak during burst (<= 12 budget), ZERO per-frame allocations.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const MAX_SHEAVES = 200;
const MAX_PAGODA_STORIES = 7;
const MAX_RIVER_LANTERNS = 36;
const CHAFF_COUNT = 48;

// ---------------------------------------------------------------------------
// Deterministic Helpers & Yield Ranks
// ---------------------------------------------------------------------------
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function defaultStreamCenterX(z) {
  return 5.8 + Math.sin(z * 0.21 + 0.40) * 2.45 + Math.cos(z * 0.11 - 0.30) * 0.85;
}

function resolveYieldRank(count) {
  if (count <= 0) return "Seedling";
  if (count < 5) return "First Yield";
  if (count < 15) return "Bountiful";
  if (count < 30) return "Golden Granary";
  if (count < 60) return "Imperial Harvest";
  return "Mythic Terraces";
}

function getMoodGlowFactor(moodKey) {
  if (moodKey === "moonlit") return 1.85;
  if (moodKey === "sunset") return 1.25;
  if (moodKey === "rain") return 1.15;
  return 0.48;
}

// ---------------------------------------------------------------------------
// Geometry Builders (baked vertex colors for minimal draw calls)
// ---------------------------------------------------------------------------
function bakeColoredGeo(rawGeo, hexColor, matrix = null) {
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
  g.dispose();
  return out;
}

function pushColoredBox(list, w, h, d, hex, x, y, z, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1)
  );
  list.push(bakeColoredGeo(new THREE.BoxGeometry(w, h, d), hex, m));
}

function pushColoredCyl(list, rt, rb, h, seg, hex, x, y, z, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1)
  );
  list.push(bakeColoredGeo(new THREE.CylinderGeometry(rt, rb, h, seg), hex, m));
}

function pushCurvedRoofParts(list, cx, cy, cz, w, d, height, slateDark, slateMid, trimGold) {
  // Broad eaves
  pushColoredBox(list, w + 0.56, 0.13, d + 0.56, slateDark, cx, cy, cz);
  // Upturned flying corner horns
  const hw = (w + 0.54) * 0.5;
  const hd = (d + 0.54) * 0.5;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      pushColoredBox(
        list,
        0.28,
        0.10,
        0.28,
        slateMid,
        cx + sx * hw,
        cy + 0.08,
        cz + sz * hd,
        -sz * 0.28,
        0,
        sx * 0.28
      );
    }
  }
  // Stepped pitched roof tiers
  pushColoredBox(list, w * 0.86, height * 0.48, d * 0.82, slateMid, cx, cy + height * 0.27, cz);
  pushColoredBox(list, w * 0.56, height * 0.42, d * 0.52, slateDark, cx, cy + height * 0.65, cz);
  // Ridge beam + golden end finials
  pushColoredBox(list, w * 0.66, 0.11, 0.16, slateMid, cx, cy + height * 0.90, cz);
  pushColoredBox(list, 0.12, 0.18, 0.18, trimGold, cx - w * 0.34, cy + height * 0.95, cz);
  pushColoredBox(list, 0.12, 0.18, 0.18, trimGold, cx + w * 0.34, cy + height * 0.95, cz);
}

/**
 * Builds the static Granary Pavilion + Overflow Racks + Tally Plaque Stand + Pagoda Stone Plinth
 * as ONE single merged vertex-colored BufferGeometry (1 draw call!).
 */
function buildStaticMonumentGeometry(pagodaLocalX, pagodaLocalY, pagodaLocalZ) {
  const parts = [];
  const STONE = 0x8b958d;
  const STONE_WARM = 0xaaa18e;
  const STONE_DARK = 0x67716a;
  const WOOD = 0x855f42;
  const WOOD_DARK = 0x543c2b;
  const RED_WOOD = 0x983d30;
  const SLATE = 0x2f3b40;
  const SLATE_HI = 0x46555c;
  const GOLD_TRIM = 0xc99c48;

  // --- 1. Open Timber Harvest Granary Pavilion centered at (-0.95, 0, 0.25) ---
  const gx = -0.95;
  const gz = 0.25;

  // Deep foundation plinth skirt so it never floats on terrain slopes
  pushColoredBox(parts, 3.65, 0.60, 2.38, STONE_DARK, gx, -0.18, gz);
  pushColoredBox(parts, 3.50, 0.18, 2.24, STONE_WARM, gx, 0.17, gz);
  // Front entry step
  pushColoredBox(parts, 1.35, 0.14, 0.42, STONE, gx, 0.08, gz + 1.24);

  // Raised slatted cedar timber grain deck
  pushColoredBox(parts, 3.24, 0.10, 1.98, WOOD_DARK, gx, 0.31, gz);
  for (let i = -3; i <= 3; i++) {
    pushColoredBox(parts, 3.16, 0.05, 0.21, WOOD, gx, 0.38, gz + i * 0.26);
  }

  // 4 Sturdy Timber Columns + Stone Column Bases + Vermilion Tie Beams
  for (const sx of [-1.42, 1.42]) {
    for (const sz of [-0.82, 0.82]) {
      pushColoredCyl(parts, 0.13, 0.16, 0.18, 6, STONE, gx + sx, 0.42, gz + sz);
      pushColoredCyl(parts, 0.095, 0.11, 1.88, 7, RED_WOOD, gx + sx, 1.38, gz + sz);
      // Decorative corner knee braces
      pushColoredBox(parts, 0.36, 0.08, 0.08, WOOD_DARK, gx + sx * 0.86, 2.08, gz + sz, 0, 0, sx > 0 ? 0.42 : -0.42);
    }
  }
  // Eave tie beams & side timber drying rails
  pushColoredBox(parts, 3.12, 0.14, 0.14, RED_WOOD, gx, 2.28, gz - 0.82);
  pushColoredBox(parts, 3.12, 0.14, 0.14, RED_WOOD, gx, 2.28, gz + 0.82);
  pushColoredBox(parts, 0.14, 0.14, 1.84, RED_WOOD, gx - 1.42, 2.28, gz);
  pushColoredBox(parts, 0.14, 0.14, 1.84, RED_WOOD, gx + 1.42, 2.28, gz);
  // Subtle low guard rail at back of granary so stacked sheaves look neatly cribbed
  pushColoredBox(parts, 2.86, 0.07, 0.07, WOOD, gx, 0.68, gz - 0.82);
  pushColoredBox(parts, 2.86, 0.07, 0.07, WOOD, gx, 1.02, gz - 0.82);

  // Curved Qinglü slate roof crowning the Granary Pavilion
  pushCurvedRoofParts(parts, gx, 2.38, gz, 3.35, 2.15, 0.82, SLATE, SLATE_HI, GOLD_TRIM);

  // --- 2. Flanking Timber Overflow Rack on West side of Granary ---
  const rx = gx - 2.32;
  const rz = gz - 0.15;
  pushColoredBox(parts, 1.15, 0.36, 1.72, STONE_DARK, rx, -0.08, rz);
  pushColoredBox(parts, 1.06, 0.10, 1.62, WOOD, rx, 0.15, rz);
  for (const sz of [-0.72, 0.72]) {
    pushColoredBox(parts, 0.08, 0.72, 0.08, WOOD_DARK, rx - 0.45, 0.52, rz + sz);
    pushColoredBox(parts, 0.08, 0.72, 0.08, WOOD_DARK, rx + 0.45, 0.52, rz + sz);
  }
  pushColoredBox(parts, 0.08, 0.06, 1.56, WOOD, rx - 0.45, 0.86, rz);
  pushColoredBox(parts, 0.08, 0.06, 1.56, WOOD, rx + 0.45, 0.86, rz);

  // --- 3. Carved Wooden Tally Plaque Easel Stand in front of Granary ---
  const px = gx + 0.05;
  const pz = gz + 1.56;
  pushColoredCyl(parts, 0.055, 0.065, 0.92, 6, WOOD_DARK, px - 0.52, 0.40, pz, -0.14, 0, 0);
  pushColoredCyl(parts, 0.055, 0.065, 0.92, 6, WOOD_DARK, px + 0.52, 0.40, pz, -0.14, 0, 0);
  pushColoredBox(parts, 1.38, 0.10, 0.18, SLATE, px, 1.05, pz - 0.06, -0.18, 0, 0);
  pushColoredBox(parts, 1.24, 0.07, 0.10, WOOD_DARK, px, 0.28, pz + 0.04);

  // --- 4. Ascending Harvest Pagoda Carved Octagonal Stone Plinth ---
  pushColoredCyl(parts, 1.26, 1.44, 0.58, 8, STONE_DARK, pagodaLocalX, pagodaLocalY - 0.15, pagodaLocalZ);
  pushColoredCyl(parts, 1.12, 1.22, 0.26, 8, STONE, pagodaLocalX, pagodaLocalY + 0.24, pagodaLocalZ);
  pushColoredCyl(parts, 0.96, 1.02, 0.14, 8, STONE_WARM, pagodaLocalX, pagodaLocalY + 0.42, pagodaLocalZ);
  // Subtle bronze lotus collar on plinth top
  pushColoredCyl(parts, 0.34, 0.40, 0.08, 8, GOLD_TRIM, pagodaLocalX, pagodaLocalY + 0.52, pagodaLocalZ);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Sculpted golden bound rice-sheaf bundle (cinched waist, stalk skirt, drooping golden grain plume, red sash).
 */
function buildRiceSheafGeometry() {
  const parts = [];
  // Stalk base flaring slightly
  pushColoredCyl(parts, 0.075, 0.145, 0.22, 7, 0xc9a04b, 0, 0.11, 0);
  // Crimson binding sash at cinched waist
  pushColoredCyl(parts, 0.086, 0.086, 0.065, 7, 0xb5392c, 0, 0.23, 0);
  // Upper golden wheat/rice ear crown swelling outward
  pushColoredCyl(parts, 0.155, 0.078, 0.20, 7, 0xebbd4a, 0, 0.35, 0);
  // Drooping ripe panicle cap
  pushColoredCyl(parts, 0.055, 0.165, 0.13, 7, 0xf6cf62, 0, 0.50, 0);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Single Pagoda Architectural Story (instanced 7 times for up to 7 stories in 1 draw call!).
 * Origin sits at the bottom center of the story; height = 0.96 units at scale = 1.0.
 */
function buildPagodaStoryGeometry() {
  const parts = [];
  const PLASTER = 0xf2ece0;
  const RED_WOOD = 0x9b372c;
  const WOOD_DARK = 0x563c2c;
  const SLATE = 0x2c383e;
  const SLATE_HI = 0x45565e;
  const GOLD_TRIM = 0xd4a446;

  // Timber balcony plinth
  pushColoredBox(parts, 1.48, 0.09, 1.48, WOOD_DARK, 0, 0.045, 0);
  // Balustrade rails
  for (const s of [-0.70, 0.70]) {
    pushColoredBox(parts, 1.44, 0.05, 0.05, RED_WOOD, 0, 0.22, s);
    pushColoredBox(parts, 0.05, 0.05, 1.44, RED_WOOD, s, 0.22, 0);
  }
  // Recessed warm plaster shrine walls
  pushColoredBox(parts, 1.08, 0.64, 1.08, PLASTER, 0, 0.40, 0);
  // 4 Vermilion corner columns
  for (const sx of [-0.56, 0.56]) {
    for (const sz of [-0.56, 0.56]) {
      pushColoredCyl(parts, 0.065, 0.072, 0.68, 6, RED_WOOD, sx, 0.42, sz);
    }
  }
  // Deep curved slate roof eaves + 4 upturned flying corner horns
  pushColoredBox(parts, 1.98, 0.10, 1.98, SLATE, 0, 0.76, 0);
  pushColoredBox(parts, 1.56, 0.15, 1.56, SLATE_HI, 0, 0.87, 0);
  pushColoredBox(parts, 1.18, 0.10, 1.18, SLATE, 0, 0.98, 0);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      pushColoredBox(parts, 0.28, 0.08, 0.28, SLATE_HI, sx * 0.96, 0.84, sz * 0.96, -sz * 0.30, 0, sx * 0.30);
      pushColoredBox(parts, 0.08, 0.08, 0.08, GOLD_TRIM, sx * 1.04, 0.91, sz * 1.04);
    }
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Glowing warm-gold window bay cluster (4 faces of a pagoda tier + seed lantern core).
 */
function buildPagodaWindowGeometry() {
  const parts = [];
  const GLOW = 0xffdf92;
  // 4 luminous window panes wrapping the 4 faces of a story
  pushColoredBox(parts, 0.42, 0.34, 0.06, GLOW, 0, 0.42, 0.55);
  pushColoredBox(parts, 0.42, 0.34, 0.06, GLOW, 0, 0.42, -0.55);
  pushColoredBox(parts, 0.06, 0.34, 0.42, GLOW, 0.55, 0.42, 0);
  pushColoredBox(parts, 0.06, 0.34, 0.42, GLOW, -0.55, 0.42, 0);
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Rotating Bronze Lotus Finial crowning the Pagoda.
 */
function buildLotusFinialGeometry() {
  const parts = [];
  const BRONZE = 0xb89242;
  const BRONZE_HI = 0xe6bf62;
  const BRONZE_DARK = 0x7a5e2a;

  // Pedestal spire
  pushColoredCyl(parts, 0.08, 0.22, 0.22, 8, BRONZE_DARK, 0, 0.11, 0);
  pushColoredCyl(parts, 0.04, 0.06, 0.72, 6, BRONZE, 0, 0.54, 0);
  // 6 Sculpted upturned bronze lotus petals
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    pushColoredBox(
      parts,
      0.12,
      0.24,
      0.05,
      BRONZE_HI,
      Math.cos(a) * 0.16,
      0.28,
      Math.sin(a) * 0.16,
      Math.sin(a) * 0.48,
      -a + Math.PI / 2,
      -Math.cos(a) * 0.48
    );
  }
  // Sacred triple rings + radiant pearl orb
  pushColoredCyl(parts, 0.14, 0.14, 0.04, 8, BRONZE_HI, 0, 0.52, 0);
  pushColoredCyl(parts, 0.10, 0.10, 0.04, 8, BRONZE_HI, 0, 0.64, 0);
  pushColoredCyl(parts, 0.07, 0.07, 0.04, 8, BRONZE_HI, 0, 0.76, 0);
  const orb = new THREE.OctahedronGeometry(0.11, 1);
  const m = new THREE.Matrix4().makeTranslation(0, 0.96, 0);
  parts.push(bakeColoredGeo(orb, BRONZE_HI, m));

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Swinging Pagoda Bronze Bell (pivot at top loop y = 0, hangs downward).
 */
function buildPagodaBellGeometry() {
  const parts = [];
  const BRONZE = 0xa8823c;
  const BRONZE_DARK = 0x6b5122;
  const CORD = 0x9c3528;

  // Hanging cord
  pushColoredCyl(parts, 0.015, 0.015, 0.22, 5, CORD, 0, -0.11, 0);
  // Bell crown + flared skirt + clapper
  pushColoredCyl(parts, 0.08, 0.12, 0.14, 8, BRONZE, 0, -0.28, 0);
  pushColoredCyl(parts, 0.12, 0.18, 0.16, 8, BRONZE_DARK, 0, -0.42, 0);
  pushColoredCyl(parts, 0.04, 0.04, 0.09, 6, 0xe4bd5a, 0, -0.52, 0);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Floating Lotus Lantern Base (jade lily pad + 8 blush/gold upturned lotus petals).
 */
function buildLotusBaseGeometry() {
  const parts = [];
  pushColoredCyl(parts, 0.30, 0.28, 0.03, 9, 0x3f7455, 0, 0.015, 0);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const petalCol = i % 2 === 0 ? 0xf6e6dc : 0xf4c8b8;
    pushColoredBox(
      parts,
      0.11,
      0.15,
      0.035,
      petalCol,
      Math.cos(a) * 0.16,
      0.08,
      Math.sin(a) * 0.16,
      Math.sin(a) * 0.52,
      -a + Math.PI / 2,
      -Math.cos(a) * 0.52
    );
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

// ---------------------------------------------------------------------------
// Diegetic Carved Wooden Harvest Tally Plaque Canvas Renderer
// ---------------------------------------------------------------------------
function drawHarvestPlaqueCanvas(canvas, count) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;

  // Warm cedar plank gradient
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, "#cfa26e");
  bg.addColorStop(0.5, "#be8c57");
  bg.addColorStop(1, "#a67644");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle horizontal wood grain streaks
  ctx.strokeStyle = "rgba(86, 52, 24, 0.14)";
  ctx.lineWidth = 2;
  for (let y = 14; y < h; y += 16) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(w * 0.33, y + ((y % 32) - 16) * 0.25, w * 0.66, y - ((y % 32) - 16) * 0.25, w, y);
    ctx.stroke();
  }

  // Carved bevel outer & inner frame
  ctx.strokeStyle = "#4c2f1a";
  ctx.lineWidth = 10;
  ctx.strokeRect(10, 10, w - 20, h - 20);
  ctx.strokeStyle = "#6e4628";
  ctx.lineWidth = 3;
  ctx.strokeRect(24, 24, w - 48, h - 48);

  // Decorative brass corner pins
  ctx.fillStyle = "#e3ba60";
  for (const [cx, cy] of [[34, 34], [w - 34, 34], [34, h - 34], [w - 34, h - 34]]) {
    ctx.beginPath();
    ctx.arc(cx, cy, 5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Vermilion scholar chop seal on right
  ctx.fillStyle = "#a83226";
  ctx.fillRect(w - 86, 48, 36, 36);
  ctx.strokeStyle = "#f2d6a2";
  ctx.lineWidth = 2;
  ctx.strokeRect(w - 82, 52, 28, 28);
  ctx.fillStyle = "#f5dfba";
  ctx.font = "700 20px Georgia, serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("丰", w - 68, 67);

  // Main carved ink tally text: HARVEST · <N>
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "rgba(255, 232, 188, 0.35)";
  ctx.font = "700 50px Newsreader, Georgia, serif";
  ctx.fillText(`HARVEST · ${count}`, w * 0.47, h * 0.38 + 2);
  ctx.fillStyle = "#2b1a0e";
  ctx.fillText(`HARVEST · ${count}`, w * 0.47, h * 0.38);

  // Divider rule
  ctx.strokeStyle = "rgba(56, 33, 16, 0.48)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(76, h * 0.58);
  ctx.lineTo(w - 76, h * 0.58);
  ctx.stroke();

  // Yield Rank line
  const rank = resolveYieldRank(count);
  ctx.fillStyle = "#4b2416";
  ctx.font = "600 32px Newsreader, Georgia, serif";
  ctx.fillText(rank, w * 0.5, h * 0.76);
}

// ---------------------------------------------------------------------------
// Precomputed 200 Sheaf Slots (Granary Pyramid + Overflow Racks + Plaza Stacks)
// ---------------------------------------------------------------------------
function buildSheafSlots(sampleLocalY) {
  const slots = [];
  const gx = -0.95;
  const gz = 0.25;
  const deckY = 0.41;

  // 1. Primary Granary Pavilion 4-Layer Terraced Pyramid (64 sheaves: 28 + 18 + 10 + 8)
  const layers = [
    { cols: 7, rows: 4, sx: 0.38, sz: 0.38, y: deckY },
    { cols: 6, rows: 3, sx: 0.39, sz: 0.40, y: deckY + 0.39 },
    { cols: 5, rows: 2, sx: 0.40, sz: 0.42, y: deckY + 0.78 },
    { cols: 4, rows: 2, sx: 0.38, sz: 0.36, y: deckY + 1.16 },
  ];
  for (const l of layers) {
    for (let r = 0; r < l.rows; r++) {
      for (let c = 0; c < l.cols; c++) {
        const idx = slots.length;
        const x = gx + (c - (l.cols - 1) * 0.5) * l.sx + (hash1(idx * 3.1) - 0.5) * 0.03;
        const z = gz + (r - (l.rows - 1) * 0.5) * l.sz + (hash1(idx * 7.3) - 0.5) * 0.03;
        slots.push({
          x,
          y: l.y,
          z,
          ry: (hash1(idx * 11.7) - 0.5) * 0.55,
          tiltX: (hash1(idx * 5.3) - 0.5) * 0.12,
          tiltZ: (hash1(idx * 9.1) - 0.5) * 0.12,
          scale: 0.94 + hash1(idx * 13.3) * 0.14,
        });
      }
    }
  }

  // 2. West Overflow Timber Rack (44 sheaves in 3 neat tiers: 20 + 14 + 10)
  const rx = gx - 2.32;
  const rz = gz - 0.15;
  const rackLayers = [
    { cols: 4, rows: 5, sx: 0.24, sz: 0.28, y: 0.20 },
    { cols: 3, rows: 5, sx: 0.26, sz: 0.27, y: 0.56, max: 14 },
    { cols: 2, rows: 5, sx: 0.26, sz: 0.26, y: 0.92 },
  ];
  for (const rl of rackLayers) {
    let added = 0;
    for (let r = 0; r < rl.rows; r++) {
      for (let c = 0; c < rl.cols; c++) {
        if (rl.max && added >= rl.max) break;
        const idx = slots.length;
        slots.push({
          x: rx + (c - (rl.cols - 1) * 0.5) * rl.sx,
          y: rl.y,
          z: rz + (r - (rl.rows - 1) * 0.5) * rl.sz,
          ry: (hash1(idx * 4.7) - 0.5) * 0.5,
          tiltX: (hash1(idx * 6.1) - 0.5) * 0.10,
          tiltZ: (hash1(idx * 8.3) - 0.5) * 0.10,
          scale: 0.90 + hash1(idx * 15.1) * 0.14,
        });
        added++;
      }
    }
  }

  // 3. Courtyard Clustered Field Harvest Stacks (remaining 92 sheaves across 4 neat terraced ricks)
  const stackCenters = [
    { cx: gx - 0.9, cz: gz - 1.75 },
    { cx: gx + 0.9, cz: gz - 1.85 },
    { cx: gx - 2.3, cz: gz + 1.45 },
    { cx: gx + 1.75, cz: gz + 1.35 },
  ];
  let stackCursor = 0;
  while (slots.length < MAX_SHEAVES) {
    const sc = stackCenters[stackCursor % stackCenters.length];
    const localIdx = Math.floor(stackCursor / stackCenters.length);
    // 3-layer circular harvest rick: 12 on ground, 7 on middle, 4 on top (23 per rick * 4 = 92)
    let layer = 0;
    let ringIdx = localIdx;
    let ringTotal = 12;
    let radius = 0.58;
    if (localIdx >= 19) {
      layer = 2;
      ringIdx = localIdx - 19;
      ringTotal = 4;
      radius = 0.18;
    } else if (localIdx >= 12) {
      layer = 1;
      ringIdx = localIdx - 12;
      ringTotal = 7;
      radius = 0.36;
    }
    const angle = (ringIdx / ringTotal) * Math.PI * 2 + layer * 0.45;
    const x = sc.cx + Math.cos(angle) * radius;
    const z = sc.cz + Math.sin(angle) * radius;
    const baseY = sampleLocalY(x, z);
    const idx = slots.length;
    slots.push({
      x,
      y: baseY + layer * 0.38,
      z,
      ry: angle + (hash1(idx * 2.9) - 0.5) * 0.4,
      tiltX: -Math.sin(angle) * 0.10,
      tiltZ: Math.cos(angle) * 0.10,
      scale: 0.92 + hash1(idx * 17.3) * 0.16,
    });
    stackCursor++;
  }

  return slots;
}

// ---------------------------------------------------------------------------
// Water Lantern Orbit / Drift Descriptors (from topology.landmarks)
// ---------------------------------------------------------------------------
function buildLanternPaths(topology) {
  const paths = [];
  const lm = topology?.landmarks || {};
  const koiZones = Array.isArray(lm.koiZones) ? lm.koiZones : [];
  const rawSampan = lm.sampanPath;
  const defaultWaterY = topology?.waterY ?? -0.18;

  let sampanFn = null;
  if (typeof rawSampan === "function") {
    sampanFn = rawSampan;
  } else if (Array.isArray(rawSampan) && rawSampan.length >= 2) {
    const out = { x: 6.0, z: 0.0, waterY: defaultWaterY };
    const n = rawSampan.length;
    sampanFn = (t) => {
      const u = (((t % 1) + 1) % 1) * n;
      const i0 = Math.floor(u) % n;
      const i1 = (i0 + 1) % n;
      const f = u - Math.floor(u);
      const a = rawSampan[i0];
      const b = rawSampan[i1];
      out.x = a.x + (b.x - a.x) * f;
      out.z = a.z + (b.z - a.z) * f;
      const ay = a.waterY ?? a.y ?? defaultWaterY;
      const by = b.waterY ?? b.y ?? defaultWaterY;
      out.waterY = ay + (by - ay) * f;
      return out;
    };
  }

  for (let i = 0; i < MAX_RIVER_LANTERNS; i++) {
    const u = i / MAX_RIVER_LANTERNS;
    if (sampanFn && (koiZones.length === 0 || i % 2 === 0)) {
      const pt = sampanFn((u + 0.13) % 1) || { x: 5.8, z: 0, waterY: defaultWaterY };
      paths.push({
        mode: "sampan",
        baseT: u,
        speed: 0.008 + hash1(i * 3.7) * 0.006,
        latOff: (hash1(i * 5.9) - 0.5) * 0.72,
        waterY: pt.waterY ?? pt.y ?? defaultWaterY,
        phase: i * 1.37,
      });
    } else if (koiZones.length > 0) {
      const zone = koiZones[i % koiZones.length];
      const cx = zone.x ?? zone.cx ?? zone.center?.x ?? 6.0;
      const cz = zone.z ?? zone.cz ?? zone.center?.z ?? 2.0;
      const rx = (zone.rx ?? zone.radius ?? 1.2) * (0.32 + hash1(i * 4.1) * 0.45);
      const rz = (zone.rz ?? zone.radius ?? 1.6) * (0.32 + hash1(i * 6.7) * 0.45);
      paths.push({
        mode: "zone",
        cx,
        cz,
        rx,
        rz,
        speed: (0.14 + hash1(i * 8.3) * 0.10) * (i % 2 === 0 ? 1 : -1),
        waterY: zone.waterY ?? defaultWaterY,
        phase: i * 1.91,
      });
    } else {
      const zMin = -11.0;
      const zMax = 13.0;
      paths.push({
        mode: "river",
        baseZ: zMin + u * (zMax - zMin),
        zMin,
        zMax,
        speed: 0.18 + hash1(i * 2.3) * 0.10,
        latOff: (hash1(i * 7.1) - 0.5) * 1.55,
        waterY: defaultWaterY,
        phase: i * 1.47,
      });
    }
  }
  return { paths, sampanPath: sampanFn };
}

// ---------------------------------------------------------------------------
// Public Factory: createHarvestMonument
// ---------------------------------------------------------------------------
export function createHarvestMonument({ scene, topology, materials, getMat, shadowRefresh } = {}) {
  const ownedGeometries = [];
  const ownedMaterials = [];
  const ownedTextures = [];

  const trackGeo = (g) => { ownedGeometries.push(g); return g; };
  const trackMat = (m) => { ownedMaterials.push(m); return m; };
  const trackTex = (t) => { ownedTextures.push(t); return t; };

  // Boundary normalization for terrain height sampling & landmark placement
  const sampleWorldY = (x, z) => {
    if (typeof topology?.sampleSmoothTerrainHeight === "function") return topology.sampleSmoothTerrainHeight(x, z);
    if (typeof topology?.sampleHeight === "function") return topology.sampleHeight(x, z);
    if (typeof topology?.getHeight === "function") return topology.getHeight(x, z);
    return null;
  };

  const lm = topology?.landmarks || {};
  const rawAnchor = lm.harvest || lm.harvestMonument || lm.harvestGranary || lm.harvestTable || topology?.harvestPos;
  const ax = rawAnchor?.x ?? -3.4;
  const az = rawAnchor?.z ?? -4.4;
  const ay = rawAnchor?.y ?? sampleWorldY(ax, az) ?? 4.10;
  const anchorPos = new THREE.Vector3(ax, ay, az);
  const anchorRotY = rawAnchor?.rotY ?? 0.24;

  // Pagoda sits right alongside the Granary Pavilion unless topology gives a dedicated pagoda site
  const rawPagoda = lm.harvestPagoda || lm.pagoda;
  let pagodaLocalX = 1.95;
  let pagodaLocalY = 0;
  let pagodaLocalZ = -0.55;
  if (rawPagoda && typeof rawPagoda.x === "number" && typeof rawPagoda.z === "number") {
    const dx = rawPagoda.x - ax;
    const dz = rawPagoda.z - az;
    const cosR = Math.cos(anchorRotY);
    const sinR = Math.sin(anchorRotY);
    pagodaLocalX = dx * cosR - dz * sinR;
    pagodaLocalZ = dx * sinR + dz * cosR;
    const py = rawPagoda.y ?? sampleWorldY(rawPagoda.x, rawPagoda.z);
    pagodaLocalY = py !== null ? py - ay : 0;
  } else {
    const cosR = Math.cos(anchorRotY);
    const sinR = Math.sin(anchorRotY);
    const wx = ax + pagodaLocalX * cosR + pagodaLocalZ * sinR;
    const wz = az - pagodaLocalX * sinR + pagodaLocalZ * cosR;
    const py = sampleWorldY(wx, wz);
    if (py !== null) pagodaLocalY = Math.max(-0.35, Math.min(0.45, py - ay));
  }

  const sampleLocalY = (lx, lz) => {
    const cosR = Math.cos(anchorRotY);
    const sinR = Math.sin(anchorRotY);
    const wx = ax + lx * cosR + lz * sinR;
    const wz = az - lx * sinR + lz * cosR;
    const wy = sampleWorldY(wx, wz);
    return wy !== null ? Math.max(-0.30, Math.min(0.30, wy - ay)) : 0;
  };

  // Resolve toon gradientMap so our owned materials harmonize with the active art direction
  const gradientMap = materials?.toonGradient || materials?.wood?.gradientMap || materials?.plaster?.gradientMap || null;

  const group = new THREE.Group();
  group.name = "harvest_monument";
  group.position.copy(anchorPos);
  group.rotation.y = anchorRotY;

  // --- DC #1: Static Granary Pavilion + Overflow Rack + Plaque Stand + Pagoda Plinth ---
  const staticGeo = trackGeo(buildStaticMonumentGeometry(pagodaLocalX, pagodaLocalY, pagodaLocalZ));
  const staticMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const staticMesh = new THREE.Mesh(staticGeo, staticMat);
  staticMesh.castShadow = true;
  staticMesh.receiveShadow = true;
  staticMesh.matrixAutoUpdate = false;
  staticMesh.updateMatrix();
  group.add(staticMesh);

  // --- DC #2: 200 Stacked Golden Rice Sheaves (InstancedMesh, 1 draw call!) ---
  const sheafGeo = trackGeo(buildRiceSheafGeometry());
  const sheafMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const sheafMesh = new THREE.InstancedMesh(sheafGeo, sheafMat, MAX_SHEAVES);
  sheafMesh.castShadow = true;
  sheafMesh.receiveShadow = true;
  sheafMesh.frustumCulled = false;
  const sheafSlots = buildSheafSlots(sampleLocalY);
  const sheafAnimAge = new Float32Array(MAX_SHEAVES); // 0 = settled, >0 = spring bounce elapsed
  const sheafCol = new THREE.Color();
  const initZeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < MAX_SHEAVES; i++) {
    sheafMesh.setMatrixAt(i, initZeroMat);
    // Warm golden wheat-to-amber variation per bundle
    const shade = 0.90 + hash1(i * 19.7) * 0.18;
    sheafCol.setRGB(Math.min(1, shade * 1.04), Math.min(1, shade * 0.98), Math.min(1, shade * 0.86));
    sheafMesh.setColorAt(i, sheafCol);
  }
  sheafMesh.instanceMatrix.needsUpdate = true;
  if (sheafMesh.instanceColor) sheafMesh.instanceColor.needsUpdate = true;
  group.add(sheafMesh);

  // --- DC #3: Ascending Harvest Pagoda Stories (7 stories, InstancedMesh, 1 DC!) ---
  const storyGeo = trackGeo(buildPagodaStoryGeometry());
  const storyMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const pagodaStoryMesh = new THREE.InstancedMesh(storyGeo, storyMat, MAX_PAGODA_STORIES);
  pagodaStoryMesh.castShadow = true;
  pagodaStoryMesh.receiveShadow = true;
  pagodaStoryMesh.frustumCulled = false;
  for (let i = 0; i < MAX_PAGODA_STORIES; i++) {
    pagodaStoryMesh.setMatrixAt(i, initZeroMat);
  }
  pagodaStoryMesh.instanceMatrix.needsUpdate = true;
  group.add(pagodaStoryMesh);

  // Precompute story heights & taper scales so finial & bell attach seamlessly
  const storySpecs = [];
  let cursorY = pagodaLocalY + 0.49;
  for (let s = 0; s < MAX_PAGODA_STORIES; s++) {
    const scXZ = 1.0 - s * 0.085;
    const scY = 1.0 - s * 0.045;
    storySpecs.push({ y: cursorY, scXZ, scY, topY: cursorY + 0.98 * scY });
    cursorY += 0.88 * scY;
  }
  const storyProgress = new Float32Array(MAX_PAGODA_STORIES);

  // --- DC #4: Glowing Seed Lantern (idx 0) + 7 Pagoda Window Glow Bays (idx 1..7) ---
  const winGeo = trackGeo(buildPagodaWindowGeometry());
  const winMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffe4a0,
    vertexColors: true,
    emissive: 0xe8a43c,
    emissiveIntensity: 0.55,
    gradientMap,
  }));
  const pagodaGlowMesh = new THREE.InstancedMesh(winGeo, winMat, MAX_PAGODA_STORIES + 1);
  pagodaGlowMesh.frustumCulled = false;
  for (let i = 0; i <= MAX_PAGODA_STORIES; i++) {
    pagodaGlowMesh.setMatrixAt(i, initZeroMat);
  }
  pagodaGlowMesh.instanceMatrix.needsUpdate = true;
  group.add(pagodaGlowMesh);

  // --- DC #5: Rotating Bronze Lotus Finial ---
  const finialGeo = trackGeo(buildLotusFinialGeometry());
  const finialMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    emissive: 0x705018,
    emissiveIntensity: 0.22,
    gradientMap,
  }));
  const finialMesh = new THREE.Mesh(finialGeo, finialMat);
  finialMesh.castShadow = true;
  finialMesh.position.set(pagodaLocalX, pagodaLocalY + 0.56, pagodaLocalZ);
  group.add(finialMesh);

  // --- DC #6: Swinging Pagoda Bronze Bell ---
  const bellGeo = trackGeo(buildPagodaBellGeometry());
  const bellMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const bellMesh = new THREE.Mesh(bellGeo, bellMat);
  bellMesh.position.set(pagodaLocalX + 0.62, pagodaLocalY + 1.15, pagodaLocalZ + 0.62);
  bellMesh.visible = false;
  group.add(bellMesh);

  // --- DC #7: Diegetic Carved Wooden Harvest Tally Plaque (CanvasTexture) ---
  let plaqueCanvas = null;
  let plaqueTex = null;
  if (typeof document !== "undefined") {
    plaqueCanvas = document.createElement("canvas");
    plaqueCanvas.width = 512;
    plaqueCanvas.height = 256;
    drawHarvestPlaqueCanvas(plaqueCanvas, 0);
    plaqueTex = trackTex(new THREE.CanvasTexture(plaqueCanvas));
    plaqueTex.colorSpace = THREE.SRGBColorSpace;
    plaqueTex.anisotropy = 4;
    plaqueTex.needsUpdate = true;
  }
  const plaqueGeo = trackGeo(new THREE.BoxGeometry(1.26, 0.63, 0.07));
  const plaqueMat = trackMat(new THREE.MeshToonMaterial({
    color: plaqueTex ? 0xffffff : 0xbe8c57,
    map: plaqueTex,
    emissive: 0x4a3118,
    emissiveIntensity: 0.12,
    gradientMap,
  }));
  const plaqueMesh = new THREE.Mesh(plaqueGeo, plaqueMat);
  plaqueMesh.position.set(-0.90, 0.66, 1.81);
  plaqueMesh.rotation.x = -0.20;
  plaqueMesh.castShadow = true;
  plaqueMesh.matrixAutoUpdate = false;
  plaqueMesh.updateMatrix();
  group.add(plaqueMesh);

  // --- DC #8 & #9: Floating Golden River/Lotus Lanterns (2 DCs, capacity 36, world space) ---
  const lanternsGroup = new THREE.Group();
  lanternsGroup.name = "harvest_river_lanterns";
  const { paths: lanternPaths, sampanPath } = buildLanternPaths(topology);

  const lotusBaseGeo = trackGeo(buildLotusBaseGeometry());
  const lotusBaseMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors: true,
    gradientMap,
  }));
  const lotusBaseMesh = new THREE.InstancedMesh(lotusBaseGeo, lotusBaseMat, MAX_RIVER_LANTERNS);
  lotusBaseMesh.frustumCulled = false;

  const lotusCoreGeo = trackGeo(new THREE.CylinderGeometry(0.11, 0.09, 0.22, 6));
  const lotusCoreMat = trackMat(new THREE.MeshToonMaterial({
    color: 0xffd27a,
    emissive: 0xf08c2e,
    emissiveIntensity: 0.85,
    gradientMap,
  }));
  const lotusCoreMesh = new THREE.InstancedMesh(lotusCoreGeo, lotusCoreMat, MAX_RIVER_LANTERNS);
  lotusCoreMesh.frustumCulled = false;

  for (let i = 0; i < MAX_RIVER_LANTERNS; i++) {
    lotusBaseMesh.setMatrixAt(i, initZeroMat);
    lotusCoreMesh.setMatrixAt(i, initZeroMat);
  }
  lotusBaseMesh.instanceMatrix.needsUpdate = true;
  lotusCoreMesh.instanceMatrix.needsUpdate = true;
  lotusBaseMesh.visible = false;
  lotusCoreMesh.visible = false;
  lanternsGroup.add(lotusBaseMesh);
  lanternsGroup.add(lotusCoreMesh);

  // --- DC #10 (burst only): Golden Chaff Fountain Particles (InstancedMesh, 48) ---
  const chaffGeo = trackGeo(new THREE.OctahedronGeometry(0.065, 0));
  const chaffMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffd86b,
    transparent: true,
    opacity: 0.92,
  }));
  const chaffMesh = new THREE.InstancedMesh(chaffGeo, chaffMat, CHAFF_COUNT);
  chaffMesh.frustumCulled = false;
  chaffMesh.visible = false;
  for (let i = 0; i < CHAFF_COUNT; i++) chaffMesh.setMatrixAt(i, initZeroMat);
  chaffMesh.instanceMatrix.needsUpdate = true;
  group.add(chaffMesh);

  const chaffPx = new Float32Array(CHAFF_COUNT);
  const chaffPy = new Float32Array(CHAFF_COUNT);
  const chaffPz = new Float32Array(CHAFF_COUNT);
  const chaffVx = new Float32Array(CHAFF_COUNT);
  const chaffVy = new Float32Array(CHAFF_COUNT);
  const chaffVz = new Float32Array(CHAFF_COUNT);
  const chaffSpin = new Float32Array(CHAFF_COUNT);

  // --- DC #11 (burst only): Expanding Golden Resonance Ring around Pagoda ---
  const ringGeo = trackGeo(new THREE.TorusGeometry(1.0, 0.065, 8, 36));
  ringGeo.rotateX(Math.PI / 2);
  const ringMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffd464,
    transparent: true,
    opacity: 0.0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  }));
  const resonanceRing = new THREE.Mesh(ringGeo, ringMat);
  resonanceRing.position.set(pagodaLocalX, pagodaLocalY + 0.35, pagodaLocalZ);
  resonanceRing.visible = false;
  group.add(resonanceRing);

  if (scene) {
    scene.add(group);
    scene.add(lanternsGroup);
  }

  // -------------------------------------------------------------------------
  // Runtime State & Zero-Allocation Scratch Temporaries
  // -------------------------------------------------------------------------
  const _dummy = new THREE.Object3D();
  const _zeroScale = new THREE.Vector3(0, 0, 0);
  const _tintCol = new THREE.Color(0xffffff);

  let harvestCount = 0;
  let lastDrawnPlaqueCount = 0;
  let visibleSheaves = 0;
  let targetStories = 0;
  let visibleLanterns = 0;
  let sheavesDirty = true;
  let pagodaDirty = true;

  let currentMood = "morning";
  let targetGlow = getMoodGlowFactor("morning");
  let currentGlow = targetGlow;

  // Bell pendulum & finial boost & burst timers
  let bellAngle = 0;
  let bellVel = 0;
  let finialSpinBoost = 0;
  let finialCurrentY = pagodaLocalY + 0.56;
  let burstAge = -1; // < 0 means inactive
  const BURST_DURATION = 2.6;

  function writeSheafMatrix(i, springFactor, hopY) {
    const sl = sheafSlots[i];
    const s = sl.scale * springFactor;
    _dummy.position.set(sl.x, sl.y + hopY, sl.z);
    _dummy.rotation.set(sl.tiltX, sl.ry, sl.tiltZ);
    _dummy.scale.set(s, s, s);
    _dummy.updateMatrix();
    sheafMesh.setMatrixAt(i, _dummy.matrix);
  }

  function triggerHarvestBurst() {
    burstAge = 0;
    bellVel += 5.4;
    finialSpinBoost = 4.2;

    // Pop newest placed sheaf (or capstone sheaves when > 200)
    if (visibleSheaves > 0) {
      const latest = Math.min(visibleSheaves - 1, MAX_SHEAVES - 1);
      sheafAnimAge[latest] = 0.001;
      sheavesDirty = true;
    }

    // Launch golden chaff fountain from granary + pagoda crest
    const topY = targetStories > 0
      ? storySpecs[targetStories - 1].topY + 0.35
      : 1.55;
    for (let i = 0; i < CHAFF_COUNT; i++) {
      const fromPagoda = i % 2 === 0;
      const ox = fromPagoda ? pagodaLocalX : -0.95;
      const oy = fromPagoda ? topY : 1.35;
      const oz = fromPagoda ? pagodaLocalZ : 0.25;
      const angle = (i / CHAFF_COUNT) * Math.PI * 2 + hash1(i * 13.7) * 0.5;
      const spd = 1.25 + hash1(i * 7.9) * 2.15;
      chaffPx[i] = ox + Math.cos(angle) * 0.28;
      chaffPy[i] = oy;
      chaffPz[i] = oz + Math.sin(angle) * 0.28;
      chaffVx[i] = Math.cos(angle) * spd;
      chaffVy[i] = 3.2 + hash1(i * 11.3) * 2.8;
      chaffVz[i] = Math.sin(angle) * spd;
      chaffSpin[i] = 3.5 + hash1(i * 5.1) * 5.0;
    }
    chaffMesh.visible = true;
    resonanceRing.visible = true;
  }

  function setHarvestCount(count, { celebrate = false } = {}) {
    const next = Math.max(0, Math.floor(Number(count) || 0));
    const prev = harvestCount;
    harvestCount = next;

    // Update CanvasTexture plaque ONLY when count changes
    if (plaqueCanvas && plaqueTex && next !== lastDrawnPlaqueCount) {
      drawHarvestPlaqueCanvas(plaqueCanvas, next);
      plaqueTex.needsUpdate = true;
      lastDrawnPlaqueCount = next;
    }

    const nextSheaves = Math.min(MAX_SHEAVES, next);
    const prevSheaves = visibleSheaves;
    visibleSheaves = nextSheaves;

    if (nextSheaves > prevSheaves) {
      // Animate newly added sheaves (cap burst wave to last 12 on big jumps so initial load stays crisp)
      const animStart = celebrate ? Math.max(prevSheaves, nextSheaves - 12) : nextSheaves;
      for (let i = prevSheaves; i < nextSheaves; i++) {
        if (i >= animStart) {
          sheafAnimAge[i] = 0.001;
        } else {
          sheafAnimAge[i] = 0;
          writeSheafMatrix(i, 1.0, 0);
        }
      }
      sheafMesh.instanceMatrix.needsUpdate = true;
      sheavesDirty = true;
    } else if (nextSheaves < prevSheaves) {
      _dummy.position.set(0, 0, 0);
      _dummy.rotation.set(0, 0, 0);
      _dummy.scale.copy(_zeroScale);
      _dummy.updateMatrix();
      for (let i = nextSheaves; i < prevSheaves; i++) {
        sheafAnimAge[i] = 0;
        sheafMesh.setMatrixAt(i, _dummy.matrix);
      }
      sheafMesh.instanceMatrix.needsUpdate = true;
    }

    const nextStories = Math.min(MAX_PAGODA_STORIES, Math.floor(next / 5));
    if (nextStories !== targetStories) {
      if (!celebrate && prev === 0) {
        for (let s = 0; s < nextStories; s++) storyProgress[s] = 1.0;
      }
      targetStories = nextStories;
      pagodaDirty = true;
    }

    const nextLanterns = Math.min(MAX_RIVER_LANTERNS, Math.floor(next / 3));
    if (nextLanterns !== visibleLanterns) {
      visibleLanterns = nextLanterns;
      const showL = visibleLanterns > 0;
      lotusBaseMesh.visible = showL;
      lotusCoreMesh.visible = showL;
      if (!showL) {
        _dummy.scale.copy(_zeroScale);
        _dummy.updateMatrix();
        for (let i = 0; i < MAX_RIVER_LANTERNS; i++) {
          lotusBaseMesh.setMatrixAt(i, _dummy.matrix);
          lotusCoreMesh.setMatrixAt(i, _dummy.matrix);
        }
        lotusBaseMesh.instanceMatrix.needsUpdate = true;
        lotusCoreMesh.instanceMatrix.needsUpdate = true;
      }
    }

    if (celebrate && next > prev) {
      triggerHarvestBurst();
    }
    if (next !== prev && typeof shadowRefresh === "function") {
      shadowRefresh();
    }
  }

  function setMood(moodKey, artStyle) {
    if (moodKey) {
      currentMood = moodKey;
      targetGlow = getMoodGlowFactor(moodKey);
    }
    if (artStyle) {
      const style = String(artStyle).toLowerCase();
      if (style.includes("ink") || style.includes("shuimo") || style.includes("sumi")) {
        _tintCol.setHex(0xe8ecee);
      } else if (style.includes("woodblock") || style.includes("ukiyo") || style.includes("warm")) {
        _tintCol.setHex(0xfff1dc);
      } else if (style.includes("jade") || style.includes("celadon")) {
        _tintCol.setHex(0xf0faf4);
      } else {
        _tintCol.setHex(0xffffff);
      }
      staticMat.color.copy(_tintCol);
      storyMat.color.copy(_tintCol);
    }
  }

  function update(elapsed, dt, moodKey) {
    const safeDt = Math.min(Math.max(dt || 0, 0), 0.05);
    if (moodKey && moodKey !== currentMood) {
      currentMood = moodKey;
      targetGlow = getMoodGlowFactor(moodKey);
    }

    // Smooth emissive atmosphere transitions (windows, lanterns, finial)
    const glowLerp = Math.min(1, safeDt * 3.0 || 0.05);
    currentGlow += (targetGlow - currentGlow) * glowLerp;
    winMat.emissiveIntensity = currentGlow * (0.94 + Math.sin(elapsed * 2.1) * 0.06);
    lotusCoreMat.emissiveIntensity = (0.45 + currentGlow * 0.95) * (0.92 + Math.sin(elapsed * 2.8) * 0.08);
    plaqueMat.emissiveIntensity = 0.08 + currentGlow * 0.14;

    // 1. Update Rice Sheaf spring pop-in animations (zero work once settled!)
    if (sheavesDirty) {
      let anyActive = false;
      for (let i = 0; i < visibleSheaves; i++) {
        const age = sheafAnimAge[i];
        if (age > 0) {
          const nextAge = age + safeDt;
          if (nextAge >= 0.72) {
            sheafAnimAge[i] = 0;
            writeSheafMatrix(i, 1.0, 0);
          } else {
            sheafAnimAge[i] = nextAge;
            // Damped harmonic spring overshoot -> 1.26 then settles to 1.0
            const spring = 1.0 - Math.exp(-7.5 * nextAge) * Math.cos(17.0 * nextAge);
            const hopY = Math.sin(Math.min(1, nextAge / 0.35) * Math.PI) * 0.22;
            writeSheafMatrix(i, Math.max(0.05, spring), hopY);
            anyActive = true;
          }
        }
      }
      sheafMesh.instanceMatrix.needsUpdate = true;
      sheavesDirty = anyActive;
    }

    // 2. Update Ascending Pagoda Stories & Glowing Seed Lantern / Window Bays
    let storyAnimating = pagodaDirty;
    for (let s = 0; s < MAX_PAGODA_STORIES; s++) {
      const want = s < targetStories ? 1.0 : 0.0;
      const diff = want - storyProgress[s];
      if (Math.abs(diff) > 0.002) {
        storyProgress[s] += diff * Math.min(1, (safeDt || 0.016) * 5.2);
        storyAnimating = true;
      } else if (storyProgress[s] !== want) {
        storyProgress[s] = want;
        storyAnimating = true;
      }
    }

    // Always animate Seed Lantern soft pulse at 0 harvests, or update pagoda matrices when animating
    const seedPulse = 0.92 + Math.sin(elapsed * 2.6) * 0.08;
    _dummy.position.set(pagodaLocalX, pagodaLocalY + 0.64, pagodaLocalZ);
    _dummy.rotation.set(0, elapsed * 0.35, 0);
    const seedScale = targetStories === 0 ? 0.56 * seedPulse : 0.32 * seedPulse;
    _dummy.scale.set(seedScale, seedScale * 1.15, seedScale);
    _dummy.updateMatrix();
    pagodaGlowMesh.setMatrixAt(0, _dummy.matrix);

    if (storyAnimating) {
      for (let s = 0; s < MAX_PAGODA_STORIES; s++) {
        const p = storyProgress[s];
        const sp = storySpecs[s];
        if (p <= 0.005) {
          _dummy.position.set(0, 0, 0);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.copy(_zeroScale);
          _dummy.updateMatrix();
          pagodaStoryMesh.setMatrixAt(s, _dummy.matrix);
          pagodaGlowMesh.setMatrixAt(s + 1, _dummy.matrix);
        } else {
          // Smooth architectural rise with subtle overshoot
          const eased = p < 1 ? (1 - Math.pow(1 - p, 3)) : 1;
          const sxz = sp.scXZ * (0.75 + 0.25 * eased);
          const sy = sp.scY * eased;
          _dummy.position.set(pagodaLocalX, sp.y - (1 - eased) * 0.35, pagodaLocalZ);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.set(sxz, sy, sxz);
          _dummy.updateMatrix();
          pagodaStoryMesh.setMatrixAt(s, _dummy.matrix);
          pagodaGlowMesh.setMatrixAt(s + 1, _dummy.matrix);
        }
      }
      pagodaStoryMesh.instanceMatrix.needsUpdate = true;
      pagodaDirty = false;
    }
    pagodaGlowMesh.instanceMatrix.needsUpdate = true;

    // 3. Rotating Bronze Lotus Finial + Swinging Bronze Bell
    const finialTargetY = targetStories > 0
      ? storySpecs[targetStories - 1].topY + 0.02
      : pagodaLocalY + 0.88;
    finialCurrentY += (finialTargetY - finialCurrentY) * Math.min(1, (safeDt || 0.016) * 5.0);
    finialSpinBoost *= Math.exp(-safeDt * 2.2);
    finialMesh.position.set(pagodaLocalX, finialCurrentY + Math.sin(elapsed * 1.8) * 0.015, pagodaLocalZ);
    finialMesh.rotation.y += (0.65 + finialSpinBoost) * safeDt;
    const fScale = targetStories > 0 ? Math.max(0.62, 1.0 - targetStories * 0.04) : 0.65;
    finialMesh.scale.set(fScale, fScale, fScale);

    // Bell attaches under highest unlocked story eave
    if (targetStories > 0) {
      const topSp = storySpecs[targetStories - 1];
      bellMesh.visible = true;
      bellMesh.position.set(
        pagodaLocalX + 0.72 * topSp.scXZ,
        topSp.y + 0.74 * topSp.scY,
        pagodaLocalZ + 0.72 * topSp.scXZ
      );
      // Damped harmonic pendulum + tiny ambient breeze
      const breezeAcc = Math.sin(elapsed * 1.7) * 0.25;
      bellVel += (-18.0 * bellAngle - 1.35 * bellVel + breezeAcc) * safeDt;
      bellAngle += bellVel * safeDt;
      bellMesh.rotation.z = bellAngle;
      bellMesh.rotation.x = bellAngle * 0.35;
    } else {
      bellMesh.visible = false;
    }

    // 4. Floating Golden River/Lotus Lanterns (world space, zero allocations!)
    if (visibleLanterns > 0) {
      for (let i = 0; i < MAX_RIVER_LANTERNS; i++) {
        if (i >= visibleLanterns) {
          _dummy.scale.copy(_zeroScale);
          _dummy.updateMatrix();
          lotusBaseMesh.setMatrixAt(i, _dummy.matrix);
          lotusCoreMesh.setMatrixAt(i, _dummy.matrix);
          continue;
        }
        const lp = lanternPaths[i];
        let lx = 6.0;
        let lz = 0.0;
        let wy = lp.waterY;

        if (lp.mode === "sampan" && sampanPath) {
          const t = (lp.baseT + elapsed * lp.speed) % 1;
          const pt = sampanPath(t);
          if (pt) {
            lx = pt.x + Math.sin(elapsed * 0.4 + lp.phase) * 0.32 + lp.latOff * 0.5;
            lz = pt.z + Math.cos(elapsed * 0.35 + lp.phase) * 0.32;
            wy = pt.waterY ?? pt.y ?? lp.waterY;
          }
        } else if (lp.mode === "zone") {
          const a = elapsed * lp.speed + lp.phase;
          lx = lp.cx + Math.cos(a) * lp.rx;
          lz = lp.cz + Math.sin(a) * lp.rz;
        } else {
          const span = lp.zMax - lp.zMin;
          const rawZ = ((lp.baseZ - lp.zMin + elapsed * lp.speed) % span + span) % span;
          lz = lp.zMin + rawZ;
          lx = defaultStreamCenterX(lz) + lp.latOff * 0.65 + Math.sin(elapsed * 0.5 + lp.phase) * 0.18;
        }

        const bobY = wy + 0.03 + Math.sin(elapsed * 1.65 + lp.phase) * 0.024;
        const yaw = elapsed * 0.25 + lp.phase;
        const tilt = Math.sin(elapsed * 1.4 + lp.phase) * 0.06;

        _dummy.position.set(lx, bobY, lz);
        _dummy.rotation.set(tilt, yaw, tilt * 0.7);
        _dummy.scale.set(1, 1, 1);
        _dummy.updateMatrix();
        lotusBaseMesh.setMatrixAt(i, _dummy.matrix);

        _dummy.position.set(lx, bobY + 0.13, lz);
        const flicker = 0.94 + Math.sin(elapsed * 4.2 + lp.phase) * 0.07;
        _dummy.scale.set(flicker, flicker, flicker);
        _dummy.updateMatrix();
        lotusCoreMesh.setMatrixAt(i, _dummy.matrix);
      }
      lotusBaseMesh.instanceMatrix.needsUpdate = true;
      lotusCoreMesh.instanceMatrix.needsUpdate = true;
    }

    // 5. Celebration Burst: Golden Chaff Fountain + Expanding Resonance Ring
    if (burstAge >= 0) {
      burstAge += safeDt;
      if (burstAge >= BURST_DURATION) {
        burstAge = -1;
        chaffMesh.visible = false;
        resonanceRing.visible = false;
      } else {
        const u = burstAge / BURST_DURATION;
        // Chaff particles with gravity & golden flutter
        for (let i = 0; i < CHAFF_COUNT; i++) {
          chaffVy[i] -= 7.2 * safeDt;
          chaffPx[i] += chaffVx[i] * safeDt;
          chaffPy[i] += chaffVy[i] * safeDt;
          chaffPz[i] += chaffVz[i] * safeDt;
          const sc = Math.max(0.01, (1 - u) * 1.25);
          _dummy.position.set(chaffPx[i], Math.max(0.08, chaffPy[i]), chaffPz[i]);
          _dummy.rotation.set(burstAge * chaffSpin[i], burstAge * chaffSpin[i] * 1.3, 0);
          _dummy.scale.set(sc, sc * 0.55, sc);
          _dummy.updateMatrix();
          chaffMesh.setMatrixAt(i, _dummy.matrix);
        }
        chaffMesh.instanceMatrix.needsUpdate = true;
        chaffMat.opacity = Math.max(0, 1 - u * u);

        // Expanding golden resonance ring around the Pagoda base
        const ringU = Math.min(1, burstAge / 1.45);
        const radius = 0.85 + ringU * 4.4;
        resonanceRing.scale.set(radius, 1.0, radius);
        resonanceRing.position.y = pagodaLocalY + 0.35 + ringU * 1.15;
        ringMat.opacity = (1 - ringU) * (1 - ringU) * 0.85;
      }
    }
  }

  function dispose() {
    if (group.parent) group.parent.remove(group);
    if (lanternsGroup.parent) lanternsGroup.parent.remove(lanternsGroup);
    for (const g of ownedGeometries) g.dispose();
    for (const m of ownedMaterials) m.dispose();
    for (const t of ownedTextures) t.dispose();
    ownedGeometries.length = 0;
    ownedMaterials.length = 0;
    ownedTextures.length = 0;
  }

  // Initial matrix sync at 0 harvests so Seed Lantern & Plinth render immediately
  update(0, 0, currentMood);

  return {
    group,
    anchorPos,
    setHarvestCount,
    triggerHarvestBurst,
    setMood,
    update,
    dispose,
  };
}
