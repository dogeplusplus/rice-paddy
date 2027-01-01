/**
 * Rice Paddy — High-Performance 60fps Multi-Topology & Multi-Style 3D Engine
 *
 * Modular 3D world architecture:
 * - 5 Procedural World Topologies (`paddy_topologies.js`): Dragon's-Back Valley,
 *   Caldera Lotus Amphitheater, Emerald Delta Archipelago, Twin-Mesa Canyon Terraces,
 *   and Moon-Bay Coastal Terraces — deterministically selected per repository with live override.
 * - 3 Zero-Recompile Art Directions (`paddy_art_directions.js`): Sunlit Painterly,
 *   Ukiyo-e Ink & Gold, and Kyoto Ceramic Diorama, paired with an adaptive 60fps DPR governor.
 * - Unbounded Evolving Golden Harvest Monument (`paddy_harvest.js`): Timber Granary Pavilion,
 *   up to 200 stacked golden sheaves, ascending 7-story Harvest Pagoda, carved tally plaque,
 *   floating river lanterns, and celebration bursts.
 * - Living Ambient Interactions (`paddy_ambient.js`): Schooling koi, soaring cranes,
 *   dragonflies, petals/fireflies, waterwheel, shishi-odoshi fountain, drifting sampan,
 *   chimney smoke, and reactive work sparks/flute notes.
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { TOPOLOGY_LIST, pickTopologyForRepo, createTopology } from "/static/paddy_topologies.js";
import { ART_DIRECTIONS, createArtDirectionEngine, createAdaptivePerfController } from "/static/paddy_art_directions.js";
import { createHarvestMonument } from "/static/paddy_harvest.js";
import { createAmbientLife } from "/static/paddy_ambient.js";

// ---------------------------------------------------------------------------
// Deterministic Noise & Math Helpers
// ---------------------------------------------------------------------------
function hash2(x, z) {
  const n = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function lerpAngle(a, b, t) {
  const diff = ((b - a + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
  return a + diff * t;
}

// ---------------------------------------------------------------------------
// Active Procedural Topology & Exported Terrain Helpers
// ---------------------------------------------------------------------------
let activeTopology = createTopology("rice-paddy");

export function hillRadius(x, z) {
  const dx = (x + 7.2) * 0.86;
  const dz = (z + 5.8) * 1.06;
  const rotX = dx * 0.90 - dz * 0.43;
  const rotZ = dx * 0.43 + dz * 0.90;
  const a = Math.atan2(rotZ, rotX);
  return Math.hypot(rotX, rotZ) + Math.sin(a * 2.0 + 0.45) * 1.65 + Math.cos(a * 3.0 - 0.50) * 0.85;
}

export function streamCenterX(z) {
  return 5.8 + Math.sin(z * 0.21 + 0.40) * 2.45 + Math.cos(z * 0.11 - 0.3) * 0.85;
}

export function cliffRadius(x, z) {
  const dx = x - 11.2;
  const dz = z + 7.4;
  const a = Math.atan2(dz, dx);
  return Math.hypot(dx, dz) + Math.sin(a * 3.0 + 0.75) * 0.48 + Math.cos(a * 2.0) * 0.36;
}

export function sampleSmoothTerrainHeight(x, z) {
  return activeTopology.sampleSmoothTerrainHeight(x, z);
}

export function sampleTerrain(x, z) {
  return activeTopology.sampleTerrain(x, z);
}

function getWalkY(x, z) {
  return activeTopology.getWalkY(x, z);
}

const MAX_VILLAGE_BUILDINGS = 9;

// ---------------------------------------------------------------------------
// Static Geometry Batching Helper (Slashes ~1,200 Draw Calls → <70)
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

function mergeStaticGroup(root, disposeOriginals = true) {
  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const relMat = new THREE.Matrix4();
  const buckets = new Map();
  const toRemove = [];

  root.traverse((obj) => {
    if (!obj.isMesh || obj.isInstancedMesh) return;
    if (obj.userData?.dynamic || obj.userData?.pickable) return;
    if (!obj.geometry || !obj.material || Array.isArray(obj.material)) return;
    let p = obj.parent;
    while (p && p !== root) {
      if (p.userData?.dynamic) return;
      p = p.parent;
    }
    const mat = obj.material;
    const hasVC = Boolean(mat.vertexColors && obj.geometry.attributes.color);
    const key = `${mat.uuid}|${obj.castShadow ? 1 : 0}|${obj.receiveShadow ? 1 : 0}|${hasVC ? 1 : 0}`;
    if (!buckets.has(key)) {
      buckets.set(key, { material: mat, castShadow: obj.castShadow, receiveShadow: obj.receiveShadow, hasVC, geos: [] });
    }
    relMat.multiplyMatrices(invRoot, obj.matrixWorld);
    buckets.get(key).geos.push(normalizeGeoForMerge(obj.geometry, relMat, hasVC));
    toRemove.push(obj);
  });

  if (!buckets.size) return root;
  for (const m of toRemove) {
    if (m.parent) m.parent.remove(m);
    if (disposeOriginals && m.geometry && !m.geometry.userData?.shared) m.geometry.dispose();
  }
  for (const b of buckets.values()) {
    if (!b.geos.length) continue;
    const merged = mergeGeometries(b.geos, false);
    for (const g of b.geos) g.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, b.material);
    mesh.castShadow = b.castShadow;
    mesh.receiveShadow = b.receiveShadow;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    root.add(mesh);
  }
  return root;
}

function freezeStatic(obj) {
  obj.traverse((child) => {
    if (child.userData?.dynamic) return;
    child.matrixAutoUpdate = false;
    child.updateMatrix();
  });
}

// ---------------------------------------------------------------------------
// Nighttime Rest Slot Index Mapping
// ---------------------------------------------------------------------------
const ROBOT_REST_SLOT_INDEX = {
  scout: 0, implementer: 3, verifier: 4, judge: 1,
  implementer2: 2, implementer3: 5, implementer4: 6, implementer5: 7, implementer6: 5, judge2: 2,
};

// ---------------------------------------------------------------------------
// Main 3D Initializer
// ---------------------------------------------------------------------------
export function initPaddy3D({
  canvas,
  wrap,
  world,
  onSelectUnit,
  onSelectBuilding,
  onSelectEmpty,
  onFrameProject,
}) {
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const dprRaw = window.devicePixelRatio || 1;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: dprRaw < 2,
    powerPreference: "default",
  });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;

  // Adaptive 60fps DPR Governor (clamps DPR cleanly between 1.0 and 1.5 with hysteresis)
  const perfGov = createAdaptivePerfController({ renderer, maxDpr: 1.5, minDpr: 1.0 });

  function createRadialTex(stops) {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext("2d");
    const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    for (const [pos, col] of stops) grad.addColorStop(pos, col);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    return tex;
  }

  const contactShadowTex = createRadialTex([[0, "rgba(26,42,40,0.36)"], [0.55, "rgba(32,50,46,0.16)"], [1, "rgba(32,50,46,0)"]]);
  const buildingAoTex = createRadialTex([[0, "rgba(26,42,40,0.24)"], [0.55, "rgba(32,50,46,0.10)"], [1, "rgba(32,50,46,0)"]]);
  const lanternGlowTex = createRadialTex([[0, "rgba(255,204,116,0.82)"], [0.42, "rgba(244,162,72,0.34)"], [1, "rgba(244,162,72,0)"]]);

  const _boxGeoCache = new Map();
  function getBoxGeo(w, h, d) {
    const rw = Math.round(w * 1000) / 1000, rh = Math.round(h * 1000) / 1000, rd = Math.round(d * 1000) / 1000;
    const key = `${rw}x${rh}x${rd}`;
    let geo = _boxGeoCache.get(key);
    if (!geo) {
      geo = new THREE.BoxGeometry(rw, rh, rd);
      geo.userData.shared = true;
      _boxGeoCache.set(key, geo);
    }
    return geo;
  }

  // -------------------------------------------------------------------------
  // Scene, Lights, Multi-Style Art Direction Engine & Camera
  // -------------------------------------------------------------------------
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xdcece2, 0.0074);

  const hemiLight = new THREE.HemisphereLight(0xa6daf4, 0x4f6e49, 1.12);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff2cc, 2.04);
  sunLight.position.set(22, 32, -20);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 96;
  const sc = 36;
  sunLight.shadow.camera.left = -sc;
  sunLight.shadow.camera.right = sc;
  sunLight.shadow.camera.top = sc;
  sunLight.shadow.camera.bottom = -sc;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.035;
  scene.add(sunLight);

  const fillLight = new THREE.DirectionalLight(0xffecd0, 0.34);
  fillLight.position.set(-28, 18, 24);
  scene.add(fillLight);

  const hearthFireLight = new THREE.PointLight(0xff9e42, 0.0, 15.0, 1.55);
  hearthFireLight.position.set(-10.5, 1.55, 16.4);
  scene.add(hearthFireLight);

  // Multi-Style Art Direction Engine (Sunlit Painterly, Ukiyo-e Ink & Gold, Kyoto Ceramic Diorama)
  const artEngine = createArtDirectionEngine({ renderer, scene, sunLight, hemiLight, fillLight });
  const skyDome = artEngine.createSkyDome();
  freezeStatic(skyDome.mesh);
  scene.add(skyDome.mesh);

  const terrainMat = artEngine.createTerrainMaterial();
  const sharedToonGradient = terrainMat.gradientMap;

  const waterHandle = artEngine.createWaterMaterial(activeTopology.landmarks.waterSluicePositions);
  const waterMat = waterHandle.material;
  const waterUniforms = waterHandle.uniforms;

  const riceWindUniform = { value: 0 };
  const riceMat = artEngine.createRiceMaterial(riceWindUniform);

  function getMat(color, opts = {}) {
    return artEngine.createStylizedMaterial(color, opts);
  }

  // Stylized Mineral Palette (automatically inherits active Art Direction shaders!)
  const plasterMat = getMat(0xf0ebe0);
  const plasterWarmMat = getMat(0xe5dfd1);
  const slateMat = getMat(0x2f3a3f);
  const slateHiMat = getMat(0x455359);
  const woodMat = getMat(0x7c5a40);
  const woodDarkMat = getMat(0x523b2b);
  const redWoodMat = getMat(0x8e3b30);
  const stoneMat = getMat(0x86928b);
  const stoneWarmMat = getMat(0xa89f8d);
  const bambooMat = getMat(0x5d8858);
  const bambooDarkMat = getMat(0x426641);
  const pineBarkMat = getMat(0x544134);
  const pineDeepMat = getMat(0x345748, { isFoliage: true });
  const pineMidMat = getMat(0x496f5b, { isFoliage: true });
  const plumIvoryMat = getMat(0xeee6da, { isFoliage: true });
  const plumBlushMat = getMat(0xe2ceca, { isFoliage: true });
  const bronzeMat = getMat(0x9a7d4a);
  const strawRoofMat = getMat(0xb89d72);
  const fabricIndigoMat = getMat(0x38576e);
  const clayJarMat = getMat(0x966044);
  const lotusPadMat = getMat(0x4a7c5d, { isFoliage: true });
  const lotusPetalMat = getMat(0xf2e8e4);
  const testLanternMat = getMat(0x7ad4a2, { emissive: 0x3b9e6b, emissiveIntensity: 0.78 });

  const sharedMats = {
    toonGradient: sharedToonGradient,
    wood: woodMat,
    woodDark: woodDarkMat,
    plaster: plasterMat,
    slate: slateMat,
    stone: stoneMat,
    redWood: redWoodMat,
    bronze: bronzeMat,
  };

  const windowGlowMats = [];
  const lanternGlowDecals = [];

  const sharedWinMat = new THREE.MeshToonMaterial({ color: 0xf7e4b4, gradientMap: sharedToonGradient, emissive: 0xe8b45c, emissiveIntensity: 0.45 });
  const palaceLanternCoreMat = new THREE.MeshToonMaterial({ color: 0xf8b96a, gradientMap: sharedToonGradient, emissive: 0xe87b2e, emissiveIntensity: 0.72 });
  const stoneLanternCoreMat = new THREE.MeshToonMaterial({ color: 0xf9e5b2, gradientMap: sharedToonGradient, emissive: 0xe6a84c, emissiveIntensity: 0.62 });
  const harnessBannerMat = new THREE.MeshToonMaterial({ color: 0xc43c2c, gradientMap: sharedToonGradient, side: THREE.DoubleSide });
  const harnessTrimMat = new THREE.MeshToonMaterial({ color: 0xe2b44f, gradientMap: sharedToonGradient });
  const karstBandMats = {
    near: new THREE.MeshToonMaterial({ color: 0xffffff, vertexColors: true, gradientMap: sharedToonGradient }),
    mid: new THREE.MeshToonMaterial({ color: 0xffffff, vertexColors: true, gradientMap: sharedToonGradient }),
    far: new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true }),
  };
  const harnessBanners = [];
  windowGlowMats.push(sharedWinMat, palaceLanternCoreMat, stoneLanternCoreMat);

  function addGroundAoDisc(parent, x, y, z, radiusX, radiusZ = radiusX, ownedByTopo = false) {
    const mat = new THREE.MeshBasicMaterial({ map: buildingAoTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1 });
    if (ownedByTopo) mat.userData.ownedByTopo = true;
    const ao = new THREE.Mesh(new THREE.PlaneGeometry(radiusX * 2, radiusZ * 2), mat);
    ao.rotation.x = -Math.PI / 2;
    ao.position.set(x, y + 0.03, z);
    ao.userData.dynamic = true;
    ao.matrixAutoUpdate = false;
    ao.updateMatrix();
    parent.add(ao);
  }

  function addLanternLightPool(parent, x, y, z, radius = 2.6) {
    const mat = new THREE.MeshBasicMaterial({
      map: lanternGlowTex,
      transparent: true,
      opacity: 0.16,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    mat.userData.ownedByTopo = true;
    const disc = new THREE.Mesh(new THREE.PlaneGeometry(radius * 2, radius * 2), mat);
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(x, y + 0.05, z);
    disc.userData.dynamic = true;
    disc.matrixAutoUpdate = false;
    disc.updateMatrix();
    parent.add(disc);
    lanternGlowDecals.push(mat);
  }

  // Dynamic Topology-Derived State
  let topologyOverride = null;
  let activeVillagePlots = activeTopology.villagePlots;
  let activeStageCameras = activeTopology.landmarks.cameraPresets;
  let activeRestSlots = activeTopology.landmarks.restSlots;
  let activeHobbySpots = activeTopology.landmarks.hobbySpots;
  let activeRobotWaypoints = activeTopology.landmarks.robotWaypoints;
  let watchtowerPos = activeTopology.landmarks.watchtower;
  let watchtowerDeckY = activeTopology.sampleSmoothTerrainHeight(watchtowerPos.x, watchtowerPos.z) + 1.77;
  const harvestAnchorPos = new THREE.Vector3(
    activeTopology.landmarks.harvestMonument.x,
    activeTopology.landmarks.harvestMonument.y,
    activeTopology.landmarks.harvestMonument.z
  );
  const reviewBridgeMid = new THREE.Vector3(5.0, 2.72, -5.2);
  const reviewBridgeApproach = new THREE.Vector3(1.2, 2.0, -4.8);

  const DEFAULT_CAM_POS = new THREE.Vector3(...activeStageCameras.all.pos);
  const DEFAULT_CAM_TARGET = new THREE.Vector3(...activeStageCameras.all.target);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.5, 420);
  camera.position.copy(DEFAULT_CAM_POS);

  const controls = new OrbitControls(camera, canvas);
  controls.target.copy(DEFAULT_CAM_TARGET);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.enablePan = true;
  controls.panSpeed = 1.15;
  controls.screenSpacePanning = false;
  controls.minPolarAngle = Math.PI * 0.15;
  controls.maxPolarAngle = Math.PI * 0.44;
  controls.minDistance = 9.5;
  controls.maxDistance = 84.0;
  controls.update();

  let viewW = 1280;
  let viewH = 800;
  let insetLeftTarget = 0;
  let insetRightTarget = 0;
  let insetLeftCur = 0;
  let insetRightCur = 0;

  function applyViewOffset() {
    const netShift = (insetRightCur - insetLeftCur) * 0.42;
    if (Math.abs(netShift) < 0.5) camera.clearViewOffset();
    else camera.setViewOffset(viewW, viewH, netShift, 0, viewW, viewH);
  }

  function resizeRenderer() {
    const r = wrap.getBoundingClientRect();
    viewW = Math.max(1, Math.floor(r.width));
    viewH = Math.max(1, Math.floor(r.height));
    camera.aspect = viewW / viewH;
    applyViewOffset();
    camera.updateProjectionMatrix();
    renderer.setSize(viewW, viewH, false);
  }
  resizeRenderer();
  window.addEventListener("resize", resizeRenderer);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(resizeRenderer).observe(wrap);

  world.setViewportInset = ({ left = 0, right = 0 } = {}) => {
    insetLeftTarget = left;
    insetRightTarget = right;
  };

  // WASD / Arrow keyboard panning + Q / E camera orbit rotation
  // (e.preventDefault() in capture phase prevents macOS WKWebView NSBeep on key hold!)
  const NAV_KEYS = new Set(["w", "a", "s", "d", "q", "e", "arrowup", "arrowdown", "arrowleft", "arrowright"]);
  const panKeys = new Set();
  window.addEventListener("keydown", (e) => {
    const tag = (document.activeElement?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (NAV_KEYS.has(k)) {
      e.preventDefault();
      panKeys.add(k);
    }
  }, { capture: true });
  window.addEventListener("keyup", (e) => {
    const k = e.key.toLowerCase();
    if (NAV_KEYS.has(k)) panKeys.delete(k);
  });
  window.addEventListener("blur", () => panKeys.clear());

  const _panFwd = new THREE.Vector3();
  const _panRight = new THREE.Vector3();
  const _panDelta = new THREE.Vector3();
  const _rotOffset = new THREE.Vector3();
  let camTargetGoal = null;
  let camPosGoal = null;

  function applyKeyboardPan(dt) {
    if (!panKeys.size) return;
    const f = (panKeys.has("w") || panKeys.has("arrowup") ? 1 : 0) - (panKeys.has("s") || panKeys.has("arrowdown") ? 1 : 0);
    const r = (panKeys.has("d") || panKeys.has("arrowright") ? 1 : 0) - (panKeys.has("a") || panKeys.has("arrowleft") ? 1 : 0);
    const rot = (panKeys.has("q") ? 1 : 0) - (panKeys.has("e") ? 1 : 0);
    if (!f && !r && !rot) return;
    camTargetGoal = null;
    camPosGoal = null;

    if (rot) {
      const rotSpeed = 1.45 * dt;
      _rotOffset.copy(camera.position).sub(controls.target);
      _rotOffset.applyAxisAngle(camera.up, rot * rotSpeed);
      camera.position.copy(controls.target).add(_rotOffset);
    }

    if (f || r) {
      camera.getWorldDirection(_panFwd);
      _panFwd.y = 0;
      if (_panFwd.lengthSq() > 1e-6) _panFwd.normalize();
      _panRight.crossVectors(_panFwd, camera.up).normalize();
      const speed = Math.max(10, camera.position.distanceTo(controls.target) * 0.55) * dt;
      _panDelta.set(0, 0, 0).addScaledVector(_panFwd, f * speed).addScaledVector(_panRight, r * speed);
      controls.target.add(_panDelta);
      camera.position.add(_panDelta);
    }
  }

  world.resetCamera = () => {
    camTargetGoal = DEFAULT_CAM_TARGET.clone();
    camPosGoal = DEFAULT_CAM_POS.clone();
  };
  world.focusStage = (stageKey) => {
    const preset = activeStageCameras[stageKey] || activeStageCameras.all;
    camTargetGoal = new THREE.Vector3(...preset.target);
    camPosGoal = new THREE.Vector3(...preset.pos);
  };

  // -------------------------------------------------------------------------
  // Persistent Outer Mist Sea & Drifting Mist Ribbons
  // -------------------------------------------------------------------------
  const dummy = new THREE.Object3D();
  const tmpColor = new THREE.Color();

  const valleyMistUniforms = {
    uInnerColor: { value: new THREE.Color(0x88bcae) },
    uOuterColor: { value: new THREE.Color(0xdcece2) },
  };
  const valleySea = new THREE.Mesh(
    new THREE.CircleGeometry(195, 48),
    new THREE.ShaderMaterial({
      uniforms: valleyMistUniforms,
      depthWrite: true,
      vertexShader: `varying vec2 vWorldXZ; void main() { vec4 wp = modelMatrix * vec4(position, 1.0); vWorldXZ = wp.xz; gl_Position = projectionMatrix * viewMatrix * wp; }`,
      fragmentShader: `uniform vec3 uInnerColor; uniform vec3 uOuterColor; varying vec2 vWorldXZ; void main() { float f = smoothstep(26.0, 128.0, length(vWorldXZ)); gl_FragColor = vec4(mix(uInnerColor, uOuterColor, f), 1.0); }`,
    })
  );
  valleySea.rotation.x = -Math.PI / 2;
  valleySea.position.y = -3.02;
  freezeStatic(valleySea);
  scene.add(valleySea);

  const mistRibbonUniforms = { uTime: { value: 0 }, uColor: { value: new THREE.Color(0xecf7f2) }, uOpacity: { value: 0.34 } };
  const mistRibbonMat = new THREE.ShaderMaterial({
    uniforms: mistRibbonUniforms, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform float uTime; uniform vec3 uColor; uniform float uOpacity; varying vec2 vUv; void main() { vec2 c = (vUv - 0.5) * 2.0; float radial = 1.0 - smoothstep(0.14, 1.0, dot(c, c)); float wisp = sin(vUv.x * 7.0 + uTime * 0.2) * 0.5 + 0.5; gl_FragColor = vec4(uColor, radial * (0.55 + 0.45 * wisp) * uOpacity); }`,
  });
  const mistClouds = [];
  const mistPlaneGeo = new THREE.PlaneGeometry(1, 1);
  for (let i = 0; i < 10; i++) {
    const mesh = new THREE.Mesh(mistPlaneGeo, mistRibbonMat);
    mesh.scale.set(32 + (i % 3) * 8, 7.2 + (i % 2) * 2.2, 1);
    mesh.renderOrder = 2;
    scene.add(mesh);
    mistClouds.push({ mesh, angle: (i / 10) * Math.PI * 2 + (i % 3) * 0.14, dist: 46 + (i % 3) * 18, y: 2.2 + (i % 3) * 2.8, speed: 0.0045 + (i % 3) * 0.002, bobAmp: 0.4 });
  }

  // -------------------------------------------------------------------------
  // Topology-Owned Dynamic World Root & Modular Subsystems
  // -------------------------------------------------------------------------
  const topoRootGroup = new THREE.Group();
  topoRootGroup.name = "topology_world_root";
  scene.add(topoRootGroup);

  let terrainMesh = null;
  let waterMesh = null;
  let stalkMesh = null;
  let riceStalks = [];
  let reedMesh = null;
  let wfDropMesh = null;
  let wfDrops = [];
  let defaultPavilionGroup = null;
  let milestonePagodaGroup = null;
  let milestoneLotusGroup = null;
  let karstGroup = null;
  let harvestMonument = null;
  let ambientLife = null;

  const colFreshRice = new THREE.Color(0x5a9561);
  const colLushRice = new THREE.Color(0x7ca96c);
  const colGoldenRice = new THREE.Color(0xd2ad5e);
  const colRipeGold = new THREE.Color(0xe1bf6c);
  const colImperialGold = new THREE.Color(0xf0cb68);

  function buildRiceTuftGeometry() {
    const pos = [], col = [];
    const blades = [
      { ang: 0.0, lean: 0.21, h: 1.0 },
      { ang: 1.57, lean: 0.23, h: 0.92 },
      { ang: 3.14, lean: 0.20, h: 0.88 },
      { ang: 4.71, lean: 0.24, h: 0.95 },
    ];
    for (const b of blades) {
      const ca = Math.cos(b.ang), sa = Math.sin(b.ang);
      const px = -sa * 0.046, pz = ca * 0.046;
      const mx = ca * b.lean * 0.48, mz = sa * b.lean * 0.48, my = b.h * 0.56;
      const tx = ca * b.lean, tz = sa * b.lean, ty = b.h;
      const pv = (x, y, z, sh) => { pos.push(x, y, z); col.push(sh, sh, sh); };
      pv(-px, 0, -pz, 0.68); pv(px, 0, pz, 0.68); pv(mx + px * 0.6, my, mz + pz * 0.6, 0.92);
      pv(-px, 0, -pz, 0.68); pv(mx + px * 0.6, my, mz + pz * 0.6, 0.92); pv(mx - px * 0.6, my, mz - pz * 0.6, 0.92);
      pv(mx - px * 0.6, my, mz - pz * 0.6, 0.92); pv(mx + px * 0.6, my, mz + pz * 0.6, 0.92); pv(tx, ty, tz, 1.08);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    geo.userData.shared = true;
    return geo;
  }
  const sharedRiceTuftGeo = buildRiceTuftGeometry();

  function updateRiceColors() {
    if (!stalkMesh || !riceStalks.length) return;
    const merged = world.mergedCount || 0;
    const imperialBoost = Math.min(1, Math.max(0, (merged - 12) / 36));
    riceStalks.forEach((st, i) => {
      const isGolden = merged >= st.goldenThreshold;
      tmpColor.copy(isGolden ? colGoldenRice : colFreshRice).lerp(
        isGolden ? colRipeGold : colLushRice,
        (i % 5) / 5
      );
      if (isGolden && imperialBoost > 0.01) tmpColor.lerp(colImperialGold, imperialBoost * 0.45);
      stalkMesh.setColorAt(i, tmpColor);
    });
    if (stalkMesh.instanceColor) stalkMesh.instanceColor.needsUpdate = true;
  }

  function addCurvedRoof(parent, w, d, baseY, height, isGrand = false) {
    const eave = new THREE.Mesh(new THREE.BoxGeometry(w + 0.56, 0.14, d + 0.56), slateMat);
    eave.position.y = baseY;
    eave.castShadow = true;
    eave.receiveShadow = true;
    parent.add(eave);
    const hw = (w + 0.56) * 0.5, hd = (d + 0.56) * 0.5;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const horn = new THREE.Mesh(new THREE.BoxGeometry(isGrand ? 0.34 : 0.24, 0.12, isGrand ? 0.34 : 0.24), slateHiMat);
        horn.position.set(sx * hw, baseY + (isGrand ? 0.11 : 0.07), sz * hd);
        horn.rotation.z = sx * 0.28;
        horn.rotation.x = -sz * 0.28;
        parent.add(horn);
      }
    }
    const mid = new THREE.Mesh(new THREE.BoxGeometry(w * 0.86, height * 0.48, d * 0.82), slateHiMat);
    mid.position.y = baseY + height * 0.27;
    mid.castShadow = true;
    parent.add(mid);
    const top = new THREE.Mesh(new THREE.BoxGeometry(w * 0.58, height * 0.44, d * 0.52), slateMat);
    top.position.y = baseY + height * 0.66;
    top.castShadow = true;
    parent.add(top);
    const ridge = new THREE.Mesh(new THREE.BoxGeometry(w * 0.68, 0.11, 0.18), slateHiMat);
    ridge.position.y = baseY + height * 0.92;
    parent.add(ridge);
  }

  function disposeTopoRoot() {
    if (harvestMonument) {
      harvestMonument.dispose();
      harvestMonument = null;
    }
    if (ambientLife) {
      ambientLife.dispose();
      ambientLife = null;
    }
    while (topoRootGroup.children.length) {
      const child = topoRootGroup.children[0];
      topoRootGroup.remove(child);
      child.traverse((obj) => {
        if (obj.geometry && !obj.geometry.userData?.shared) {
          obj.geometry.dispose();
        }
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (m && m.userData?.ownedByTopo) m.dispose();
          }
        }
      });
    }
    lanternGlowDecals.length = 0;
    harnessBanners.length = 0;
    terrainMesh = null;
    waterMesh = null;
    stalkMesh = null;
    riceStalks = [];
    reedMesh = null;
    wfDropMesh = null;
    wfDrops = [];
    defaultPavilionGroup = null;
    milestonePagodaGroup = null;
    milestoneLotusGroup = null;
    karstGroup = null;
  }

  // -------------------------------------------------------------------------
  // 8. PROCEDURAL CODEBASE VILLAGE (Seated on Level Pads — ZERO Clipping!)
  // -------------------------------------------------------------------------
  const villageGroup = new THREE.Group();
  scene.add(villageGroup);
  const buildingPickables = [];
  const villageBuildings = {};
  const stickyPlotById = new Map();
  const groupedModulesById = new Map();
  const redirectBuildingId = new Map();
  world.groupedModulesById = groupedModulesById;
  world.redirectBuildingId = redirectBuildingId;

  const cobbleGeo = new THREE.CylinderGeometry(0.25, 0.29, 0.05, 6);
  cobbleGeo.userData.shared = true;

  function resolveVisualStyle(b, isMainHall) {
    if (isMainHall || b.archetype === "hall") return "ancestral_hall";
    const idLow = (b.id || "").toLowerCase(), distLow = (b.district || "").toLowerCase(), arch = (b.archetype || "").toLowerCase();
    if (arch === "study" || /config|util|policy|docs|types|viewmodel|settings/.test(idLow)) return "scholars_study";
    if (/router|controller|statemachine|orchestrat|dispatch/.test(idLow)) return "drum_tower";
    if (distLow.includes("ui") || /view|ui|shell|panel|canvas|component|dashboard/.test(idLow)) return "waterside_pavilion";
    if (distLow.includes("server") || /server|storage|data|db|store|cache|styles/.test(idLow)) return "rural_granary";
    if (distLow.includes("core") || arch === "guildhouse" || /service|engine|translator|client|budget|analytics/.test(idLow)) return "huizhou_house";
    return arch === "workshop" ? "waterside_pavilion" : "rural_granary";
  }

  function curateVillageBuildings(buildings, maxCount = MAX_VILLAGE_BUILDINGS) {
    groupedModulesById.clear();
    redirectBuildingId.clear();
    if (buildings.length <= maxCount) return buildings;
    const picked = [], pickedIds = new Set();
    const tryPick = (b) => {
      if (!b || pickedIds.has(b.id) || picked.length >= maxCount) return false;
      pickedIds.add(b.id); picked.push(b); return true;
    };
    const halls = buildings.filter((b) => b.archetype === "hall").sort((a, b) => (b.loc || 0) - (a.loc || 0) || a.id.localeCompare(b.id));
    if (halls.length) tryPick(halls[0]);
    const byDistrict = new Map();
    for (const b of buildings) {
      const d = b.district || "root";
      if (!byDistrict.has(d)) byDistrict.set(d, []);
      byDistrict.get(d).push(b);
    }
    for (const list of byDistrict.values()) {
      list.sort((a, b) => (b.loc || 0) - (a.loc || 0) || a.id.localeCompare(b.id));
      tryPick(list[0]);
    }
    const sortedAll = [...buildings].sort((a, b) => (b.loc || 0) - (a.loc || 0) || a.id.localeCompare(b.id));
    for (const st of ["waterside_pavilion", "drum_tower", "huizhou_house", "rural_granary", "scholars_study"]) {
      if (picked.length >= maxCount) break;
      if (picked.some((p) => resolveVisualStyle(p, p.archetype === "hall") === st)) continue;
      const cand = sortedAll.find((b) => !pickedIds.has(b.id) && resolveVisualStyle(b, false) === st);
      if (cand) tryPick(cand);
    }
    for (const b of sortedAll) { if (picked.length >= maxCount) break; tryPick(b); }
    for (const b of buildings) {
      if (pickedIds.has(b.id)) continue;
      const target = picked.find((p) => p.district === b.district && p.archetype !== "hall") || picked.find((p) => p.district === b.district) || picked[0];
      if (target) {
        if (!groupedModulesById.has(target.id)) groupedModulesById.set(target.id, []);
        groupedModulesById.get(target.id).push(b);
        redirectBuildingId.set(b.id, target.id);
      }
    }
    return picked;
  }

  function assignVillagePlots(buildings) {
    const usedPlots = new Set(), assigned = new Map(), plotById = new Map(activeVillagePlots.map((p) => [p.id, p]));
    for (const b of buildings) {
      const prev = stickyPlotById.get(b.id);
      if (prev && plotById.has(prev) && !usedPlots.has(prev)) { usedPlots.add(prev); assigned.set(b.id, plotById.get(prev)); }
    }
    const halls = buildings.filter((b) => b.archetype === "hall").sort((a, b) => (a.seed - b.seed) || a.id.localeCompare(b.id));
    if (halls.length && !usedPlots.has("hall_main") && !assigned.has(halls[0].id)) {
      const p = plotById.get("hall_main");
      usedPlots.add(p.id); assigned.set(halls[0].id, p); stickyPlotById.set(halls[0].id, p.id);
    }
    const remaining = buildings.filter((b) => !assigned.has(b.id)).sort((a, b) => a.district.localeCompare(b.district) || (a.seed - b.seed) || a.id.localeCompare(b.id));
    const plotsByZone = { ridge: [], east: [], south: [], west: [] };
    for (const p of activeVillagePlots) if (p.id !== "hall_main") { if (!plotsByZone[p.zone]) plotsByZone[p.zone] = []; plotsByZone[p.zone].push(p); }
    for (const b of remaining) {
      const style = resolveVisualStyle(b, b.archetype === "hall");
      const zOrder = style === "scholars_study" ? ["west", "south", "east", "ridge"] : ["east", "south", "west", "ridge"];
      const distHash = hashStr(b.district || "root");
      let chosen = null;
      for (const z of zOrder) {
        const list = plotsByZone[z];
        if (!list.length) continue;
        const startIdx = (distHash + (b.seed % list.length)) % list.length;
        for (let k = 0; k < list.length; k++) {
          const cand = list[(startIdx + k) % list.length];
          if (!usedPlots.has(cand.id)) { chosen = cand; break; }
        }
        if (chosen) break;
      }
      if (!chosen && !usedPlots.has("hall_main")) chosen = plotById.get("hall_main");
      if (chosen) { usedPlots.add(chosen.id); assigned.set(b.id, chosen); stickyPlotById.set(b.id, chosen.id); }
    }
    return assigned;
  }

  function buildVillageBuilding(b, plot, isMainHall) {
    const root = new THREE.Group();
    const baseY = sampleSmoothTerrainHeight(plot.x, plot.z);
    root.position.set(plot.x, baseY, plot.z);
    root.rotation.y = plot.facing;

    const style = resolveVisualStyle(b, isMainHall);
    const scale = isMainHall ? 1.12 : 1.0;
    const archGroup = new THREE.Group();
    archGroup.scale.setScalar(scale);
    root.add(archGroup);

    let topY = 3.2, hitW = 2.9, hitH = 3.2, hitD = 2.5;
    if (style === "ancestral_hall") {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.44, 3.0), stoneMat); plinth.position.y = 0.22; plinth.castShadow = true; plinth.receiveShadow = true; archGroup.add(plinth);
      const body1 = new THREE.Mesh(new THREE.BoxGeometry(3.3, 1.55, 2.5), plasterMat); body1.position.y = 1.20; body1.castShadow = true; archGroup.add(body1);
      for (const cx of [-1.58, -0.64, 0.64, 1.58]) { const col = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.58, 0.14), redWoodMat); col.position.set(cx, 1.20, 1.28); archGroup.add(col); }
      const win1Frame = new THREE.Mesh(new THREE.BoxGeometry(1.02, 0.72, 0.04), woodDarkMat); win1Frame.position.set(0, 1.26, 1.265); archGroup.add(win1Frame);
      const win1 = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.60, 0.03), sharedWinMat); win1.position.set(0, 1.26, 1.282); archGroup.add(win1);
      addCurvedRoof(archGroup, 3.6, 2.8, 2.04, 0.55, true);
      const body2 = new THREE.Mesh(new THREE.BoxGeometry(2.3, 1.05, 1.75), plasterWarmMat); body2.position.y = 2.88; body2.castShadow = true; archGroup.add(body2);
      const win2 = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.48, 0.08), sharedWinMat); win2.position.set(0, 2.94, 0.90); archGroup.add(win2);
      addCurvedRoof(archGroup, 2.55, 2.0, 3.46, 0.72, true);
      // Warm palace porch lanterns flanking the main hall entrance
      for (const lx of [-1.15, 1.15]) {
        const lOrb = new THREE.Mesh(new THREE.SphereGeometry(0.15, 8, 6), palaceLanternCoreMat);
        lOrb.scale.set(1, 1.25, 1); lOrb.position.set(lx, 1.82, 1.44); archGroup.add(lOrb);
      }
      topY = 4.60 * scale; hitW = 4.2; hitH = 4.5; hitD = 3.2;
    } else if (style === "huizhou_house") {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(2.85, 0.34, 2.35), stoneMat); plinth.position.y = 0.17; plinth.castShadow = true; archGroup.add(plinth);
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.55, 2.25, 2.05), plasterMat); body.position.y = 1.44; body.castShadow = true; archGroup.add(body);
      for (const sx of [-1.29, 1.29]) {
        for (let step = 0; step < 3; step++) {
          const wWall = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.45 + step * 0.24, 2.24 - step * 0.60), plasterMat); wWall.position.set(sx, 2.56 + step * 0.22, 0); archGroup.add(wWall);
          const cap = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.09, 2.32 - step * 0.60), slateMat); cap.position.set(sx, 2.81 + step * 0.34, 0); archGroup.add(cap);
        }
      }
      const roof = new THREE.Mesh(new THREE.BoxGeometry(2.50, 0.22, 2.15), slateMat); roof.position.y = 2.68; roof.castShadow = true; archGroup.add(roof);
      const door = new THREE.Mesh(new THREE.BoxGeometry(0.62, 1.05, 0.08), woodDarkMat); door.position.set(0, 0.84, 1.04); archGroup.add(door);
      for (const wx of [-0.72, 0.72]) {
        for (const wy of [0.97, 1.87]) {
          const frame = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.44, 0.07), woodDarkMat); frame.position.set(wx, wy, 1.04); archGroup.add(frame);
          const pane = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.34, 0.08), sharedWinMat); pane.position.set(wx, wy, 1.05); archGroup.add(pane);
        }
      }
      const porchLantern = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), palaceLanternCoreMat);
      porchLantern.scale.set(1, 1.25, 1); porchLantern.position.set(0.55, 1.48, 1.15); archGroup.add(porchLantern);
      topY = 3.70; hitW = 3.0; hitH = 3.5; hitD = 2.5;
    } else if (style === "drum_tower") {
      const base = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.44, 2.4), stoneMat); base.position.y = 0.22; base.castShadow = true; archGroup.add(base);
      const b1 = new THREE.Mesh(new THREE.BoxGeometry(2.0, 1.55, 2.0), woodMat); b1.position.y = 1.20; b1.castShadow = true; archGroup.add(b1);
      addCurvedRoof(archGroup, 2.35, 2.35, 2.04, 0.48, false);
      const b2 = new THREE.Mesh(new THREE.BoxGeometry(1.48, 1.25, 1.48), plasterWarmMat); b2.position.y = 2.88; b2.castShadow = true; archGroup.add(b2);
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.56, 0.08), sharedWinMat); win.position.set(0, 2.94, 0.76); archGroup.add(win);
      addCurvedRoof(archGroup, 1.85, 1.85, 3.56, 0.76, false);
      topY = 4.50; hitW = 2.6; hitH = 4.4; hitD = 2.6;
    } else if (style === "waterside_pavilion") {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(2.7, 0.36, 2.7), stoneMat); plinth.position.y = 0.18; plinth.castShadow = true; archGroup.add(plinth);
      for (const cx of [-1.05, 1.05]) {
        for (const cz of [-1.05, 1.05]) {
          const col = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.10, 1.72, 7), redWoodMat); col.position.set(cx, 1.22, cz); col.castShadow = true; archGroup.add(col);
        }
      }
      const rail = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.28, 2.2), woodMat); rail.position.y = 0.58; archGroup.add(rail);
      const innerScreen = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.25, 0.14), sharedWinMat); innerScreen.position.set(0, 1.17, -0.35); archGroup.add(innerScreen);
      addCurvedRoof(archGroup, 2.75, 2.75, 2.12, 0.85, false);
      const pavLantern = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 6), palaceLanternCoreMat);
      pavLantern.scale.set(1, 1.25, 1); pavLantern.position.set(0, 1.92, 1.15); archGroup.add(pavLantern);
      topY = 3.20;
    } else if (style === "scholars_study") {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(2.65, 0.30, 2.15), stoneMat); plinth.position.y = 0.15; plinth.castShadow = true; archGroup.add(plinth);
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.35, 1.52, 1.82), plasterWarmMat); body.position.y = 1.06; body.castShadow = true; archGroup.add(body);
      const win = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.64, 0.08), sharedWinMat); win.position.set(0, 1.14, 0.92); archGroup.add(win);
      addCurvedRoof(archGroup, 2.65, 2.15, 1.88, 0.70, false);
      topY = 2.90;
    } else {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(2.5, 0.32, 2.1), stoneMat); plinth.position.y = 0.16; plinth.castShadow = true; archGroup.add(plinth);
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.48, 1.8), plasterMat); body.position.y = 1.06; body.castShadow = true; archGroup.add(body);
      const door = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.96, 0.08), woodDarkMat); door.position.set(0, 0.80, 0.92); archGroup.add(door);
      addCurvedRoof(archGroup, 2.55, 2.15, 1.84, 0.66, false);
      topY = 2.85;
    }

    // Jade garden lantern for tested modules
    if (b.has_tests) {
      const lx = 1.55, lz = 1.18;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.44, 0.15), stoneMat); post.position.set(lx, 0.22, lz); archGroup.add(post);
      const core = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.22, 0.17), testLanternMat); core.position.set(lx, 0.54, lz); archGroup.add(core);
      const cap = new THREE.Mesh(new THREE.ConeGeometry(0.20, 0.14, 4), slateMat); cap.rotation.y = Math.PI / 4; cap.position.set(lx, 0.72, lz); archGroup.add(cap);
    }

    mergeStaticGroup(archGroup);
    freezeStatic(archGroup);
    addGroundAoDisc(root, 0, 0, 0, hitW * 0.64, hitD * 0.64);

    const selRing = new THREE.Mesh(
      new THREE.RingGeometry(1.75, 2.02, 28),
      new THREE.MeshBasicMaterial({ color: 0x2f8f63, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false })
    );
    selRing.rotation.x = -Math.PI / 2; selRing.position.y = 0.06; selRing.visible = false; selRing.userData.dynamic = true;
    root.add(selRing);

    const beaconOrb = new THREE.Mesh(new THREE.OctahedronGeometry(0.24, 0), new THREE.MeshBasicMaterial({ color: 0xb93c2e }));
    beaconOrb.position.set(0, topY + 0.58, 0); beaconOrb.visible = false; beaconOrb.userData.dynamic = true;
    root.add(beaconOrb);

    const hitMesh = new THREE.Mesh(new THREE.BoxGeometry(hitW, hitH, hitD), new THREE.MeshBasicMaterial({ visible: false }));
    hitMesh.position.y = hitH * 0.5; hitMesh.userData.buildingId = b.id; hitMesh.userData.pickable = true;
    root.add(hitMesh);
    buildingPickables.push(hitMesh);

    villageGroup.add(root);
    return {
      data: b, plot, root, selRing, beaconOrb, y: baseY, topY,
      doorWorld: new THREE.Vector3(plot.x + Math.sin(plot.facing) * 2.15, baseY, plot.z + Math.cos(plot.facing) * 2.15),
    };
  }

  function buildCobblestoneRoads(placedMap, roads) {
    const spots = [];
    const placedList = Object.values(placedMap);
    for (const r of roads) {
      const a = placedMap[r.from], b = placedMap[r.to];
      if (!a || !b) continue;
      const dx = b.plot.x - a.plot.x, dz = b.plot.z - a.plot.z, dist = Math.hypot(dx, dz);
      if (dist > 15.0) continue;
      const rc = activeTopology.landmarks.restCourtyard;
      const count = Math.min(26, Math.max(4, Math.floor(dist * 1.35)));
      for (let i = 2; i < count - 1; i++) {
        const u = i / count;
        const x = a.plot.x + dx * u + (hash2(i, dist) - 0.5) * 0.20;
        const z = a.plot.z + dz * u + (hash2(dist, i) - 0.5) * 0.20;
        const s = sampleTerrain(x, z);
        if (s.kind === "stream" || s.kind === "lagoon" || s.kind === "bridge" || s.kind === "void" || s.kind.startsWith("paddy") || s.kind.startsWith("bund")) continue;
        if (rc && Math.hypot(x - rc.x, z - rc.z) < 5.0) continue;
        if (placedList.some((p) => Math.hypot(x - p.plot.x, z - p.plot.z) < 2.4)) continue;
        spots.push({ x, y: sampleSmoothTerrainHeight(x, z) + 0.03, z, rot: hash2(x, z) * 6.28, sc: 0.78 + hash2(z, x) * 0.35 });
      }
    }
    if (!spots.length) return;
    const roadMesh = new THREE.InstancedMesh(cobbleGeo, stoneWarmMat, spots.length);
    roadMesh.receiveShadow = true;
    spots.forEach((sp, idx) => {
      dummy.position.set(sp.x, sp.y, sp.z); dummy.rotation.set(0, sp.rot, 0); dummy.scale.set(sp.sc, 1, sp.sc); dummy.updateMatrix();
      roadMesh.setMatrixAt(idx, dummy.matrix);
    });
    roadMesh.instanceMatrix.needsUpdate = true;
    freezeStatic(roadMesh);
    villageGroup.add(roadMesh);
  }

  function clearVillageGroup() {
    while (villageGroup.children.length) {
      const c = villageGroup.children[0];
      villageGroup.remove(c);
      c.traverse((o) => {
        if (o.geometry && !o.geometry.userData?.shared) o.geometry.dispose();
        if (o.material && o.userData?.dynamic) o.material.dispose();
      });
    }
    buildingPickables.length = 0;
    for (const k of Object.keys(villageBuildings)) delete villageBuildings[k];
  }

  function rebuildVillage(vData) {
    clearVillageGroup();
    const rawBuildings = vData && Array.isArray(vData.buildings) ? vData.buildings : [];
    const rawRoads = vData && Array.isArray(vData.roads) ? vData.roads : [];
    const buildings = curateVillageBuildings(rawBuildings, MAX_VILLAGE_BUILDINGS);

    const roads = [], seenRoadKeys = new Set();
    for (const r of rawRoads) {
      const from = redirectBuildingId.get(r.from) || r.from;
      const to = redirectBuildingId.get(r.to) || r.to;
      if (from === to) continue;
      const key = from < to ? `${from}|${to}` : `${to}|${from}`;
      if (seenRoadKeys.has(key)) continue;
      seenRoadKeys.add(key);
      roads.push({ from, to });
    }
    const activeIds = new Set(buildings.map((b) => b.id));
    for (const id of Array.from(stickyPlotById.keys())) if (!activeIds.has(id)) stickyPlotById.delete(id);

    if (!buildings.length) {
      if (defaultPavilionGroup) defaultPavilionGroup.visible = true;
      renderer.shadowMap.needsUpdate = true;
      return;
    }

    const plotAssignments = assignVillagePlots(buildings);
    let mainHallOccupied = false;
    for (const b of buildings) {
      const plot = plotAssignments.get(b.id);
      if (!plot) continue;
      const isMainHall = plot.id === "hall_main";
      if (isMainHall) mainHallOccupied = true;
      villageBuildings[b.id] = buildVillageBuilding(b, plot, isMainHall);
    }
    if (defaultPavilionGroup) defaultPavilionGroup.visible = !mainHallOccupied;
    buildCobblestoneRoads(villageBuildings, roads);
    syncSpatialLinks();
    renderer.shadowMap.needsUpdate = true;
  }

  world.onVillageChanged = rebuildVillage;

  // -------------------------------------------------------------------------
  // 9. SEED & REVIEW SACKS + LIVE HARVEST MONUMENT COUNTS & MILESTONES
  // -------------------------------------------------------------------------
  const sackGeo = new THREE.SphereGeometry(0.30, 10, 8);
  sackGeo.scale(1.06, 0.92, 0.96);
  sackGeo.translate(0, 0.27, 0);
  sackGeo.userData.shared = true;
  const seedSackMesh = new THREE.InstancedMesh(sackGeo, getMat(0xc4ac87), 8);
  const reviewSackMesh = new THREE.InstancedMesh(sackGeo, getMat(0xdcb464), 8);

  [seedSackMesh, reviewSackMesh].forEach((m) => {
    m.frustumCulled = false;
    m.count = 0;
    m.castShadow = true;
    scene.add(m);
  });

  function repositionSacksForTopology(topo) {
    const ws = topo.landmarks.wellSquare;
    const b0 = topo.landmarks.bridges?.[0];
    const bDx = b0 ? b0.x1 - b0.x0 : 1;
    const bDz = b0 ? b0.z1 - b0.z0 : 0;
    const bLen = Math.hypot(bDx, bDz) || 1;
    const ux = bDx / bLen;
    const uz = bDz / bLen;
    const px = -uz;
    const pz = ux;

    for (let i = 0; i < 8; i++) {
      const row = Math.floor(i / 4), col = i % 4, stack = i >= 6 ? 1 : 0;
      const sx = ws.x + 0.55 + (stack ? (i - 6 + 0.5) * 0.68 : col * 0.68);
      const sz = ws.z - 0.85 + (stack ? 0.34 : row * 0.64);
      dummy.position.set(sx, topo.sampleSmoothTerrainHeight(sx, sz) + stack * 0.48, sz);
      dummy.rotation.set(0, i * 1.1, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      seedSackMesh.setMatrixAt(i, dummy.matrix);

      const baseRx = b0 ? b0.x0 - ux * 1.65 : 0.2;
      const baseRz = b0 ? b0.z0 - uz * 1.65 : -6.0;
      const rx = baseRx + ux * (col - 1.5) * 0.62 + px * (row - 0.5) * 0.64;
      const rz = baseRz + uz * (col - 1.5) * 0.62 + pz * (row - 0.5) * 0.64;
      dummy.position.set(rx, topo.sampleSmoothTerrainHeight(rx, rz), rz);
      dummy.rotation.set(0, i * 0.85, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      reviewSackMesh.setMatrixAt(i, dummy.matrix);
    }
    seedSackMesh.instanceMatrix.needsUpdate = true;
    reviewSackMesh.instanceMatrix.needsUpdate = true;
  }

  let prevMergedCount = world.mergedCount || 0;
  let suppressNextHarvestCelebration = true;
  world.resetForRepoSwitch = () => {
    activeInteraction = null;
    hasInitialSync = false;
    suppressNextHarvestCelebration = true;
    prevMergedCount = 0;
  };
  world.onCountsChanged = ({ silent = false } = {}) => {
    const totalMerged = world.mergedCount || 0;
    const didGrow = !silent && !suppressNextHarvestCelebration && totalMerged > prevMergedCount;
    suppressNextHarvestCelebration = false;
    prevMergedCount = totalMerged;
    updateRiceColors();
    harvestMonument?.setHarvestCount(totalMerged, { celebrate: didGrow });
    ambientLife?.setMergedCount(totalMerged);
    reviewSackMesh.count = Math.min(8, world.reviewCount || 0);
    seedSackMesh.count = Math.min(8, world.queuedCount || 0);
    renderer.shadowMap.needsUpdate = true;
  };
  world.onMilestonesChanged = () => {
    const c = world.baselineTestCount || 0;
    if (milestonePagodaGroup) milestonePagodaGroup.visible = c >= 25;
    if (milestoneLotusGroup) milestoneLotusGroup.visible = c >= 50;
  };

  // -------------------------------------------------------------------------
  // 10. CERAMIC BLOB BOTS (Porcelain Glaze + Douli Hats + Contact Shadows + Separation)
  // -------------------------------------------------------------------------
  const robotDefs = {
    scout: {
      baseRole: "scout", workerSlot: 0, label: "Scout-Bot", activeLabel: "Scouting",
      bodyColor: 0xedf5f7, accentColor: 0x2d647d, eyeColor: 0x1a2624, hat: false, scout: true,
      waypoints: [[-2.6, -6.2], [-1.0, -4.8], [-3.2, -1.8], [-5.4, -2.6], [-2.2, -8.2]],
      start: [-2.6, -6.2],
    },
    implementer: {
      baseRole: "implementer", workerSlot: 1, label: "Plant-Bot", activeLabel: "Building",
      bodyColor: 0xfaf5eb, accentColor: 0xb07c3c, eyeColor: 0x1c2522, hat: true,
      waypoints: [[-1.0, 2.2], [-3.8, 3.6], [-7.4, 2.4], [-2.6, 6.4], [1.2, 5.0]],
      start: [-1.0, 2.2],
    },
    verifier: {
      baseRole: "verifier", workerSlot: 0, label: "Inspect-Bot", activeLabel: "Verifying",
      bodyColor: 0xedf6f1, accentColor: 0x1f6e4b, eyeColor: 0x182720, hat: false, inspector: true,
      waypoints: [[2.6, 6.8], [3.6, 4.4], [6.4, 4.4], [9.4, 4.4], [2.2, 8.8], [-1.2, 9.2]],
      start: [3.2, 6.2],
    },
    judge: {
      baseRole: "judge", workerSlot: 1, label: "Owl-Judge", activeLabel: "Reviewing",
      bodyColor: 0x6f6054, accentColor: 0x5c4f8a, eyeColor: 0x171822, hat: false, owl: true,
      waypoints: [[11.2, -7.4], [10.4, -6.8], [8.2, -5.2], [5.0, -5.2], [1.8, -5.2], [5.0, -5.2], [11.2, -7.4]],
      start: [11.2, -7.4],
    },
  };

  const scaledRobotDefs = {
    implementer2: { baseRole: "implementer", workerSlot: 2, label: "Plant-Bot #2", activeLabel: "Building #2", bodyColor: 0xf8f0e6, accentColor: 0xa6643a, eyeColor: 0x1c2522, hat: true, waypoints: [[-7.4, 2.4], [-9.2, -0.4], [-2.6, 6.4], [-3.8, 3.6]], start: [-7.4, 2.4] },
    implementer3: { baseRole: "implementer", workerSlot: 3, label: "Plant-Bot #3", activeLabel: "Building #3", bodyColor: 0xf6f3e4, accentColor: 0x857536, eyeColor: 0x1c2522, hat: true, waypoints: [[1.2, 5.0], [1.6, 0.8], [-1.0, 2.2], [-2.6, 6.4]], start: [1.2, 5.0] },
    implementer4: { baseRole: "implementer", workerSlot: 4, label: "Plant-Bot #4", activeLabel: "Building #4", bodyColor: 0xf8eee8, accentColor: 0x995840, eyeColor: 0x1c2522, hat: true, waypoints: [[-9.2, -0.4], [-3.8, 3.6], [-7.4, 2.4], [1.6, 0.8]], start: [-9.2, -0.4] },
    implementer5: { baseRole: "implementer", workerSlot: 5, label: "Plant-Bot #5", activeLabel: "Building #5", bodyColor: 0xf2f4e8, accentColor: 0x628047, eyeColor: 0x1c2522, hat: true, waypoints: [[-2.6, 6.4], [-7.4, 2.4], [-1.0, 2.2], [1.2, 5.0]], start: [-2.6, 6.4] },
    implementer6: { baseRole: "implementer", workerSlot: 6, label: "Plant-Bot #6", activeLabel: "Building #6", bodyColor: 0xf7eee8, accentColor: 0x9c6e49, eyeColor: 0x1c2522, hat: true, waypoints: [[1.6, 0.8], [-1.0, 2.2], [-9.2, -0.4], [1.2, 5.0]], start: [1.6, 0.8] },
    judge2: { baseRole: "judge", workerSlot: 2, label: "Owl-Judge #2", activeLabel: "Reviewing #2", bodyColor: 0x635b6b, accentColor: 0x6c5899, eyeColor: 0x171822, hat: false, owl: true, waypoints: [[10.4, -6.8], [11.8, -6.9], [11.0, -8.1]], start: [10.4, -6.8] },
  };

  const blobProfile = [
    new THREE.Vector2(0.0, 0.04), new THREE.Vector2(0.24, 0.05), new THREE.Vector2(0.41, 0.18),
    new THREE.Vector2(0.49, 0.40), new THREE.Vector2(0.49, 0.66), new THREE.Vector2(0.45, 0.92),
    new THREE.Vector2(0.38, 1.15), new THREE.Vector2(0.25, 1.32), new THREE.Vector2(0.11, 1.40), new THREE.Vector2(0.0, 1.42),
  ];
  const sharedBlobGeo = new THREE.LatheGeometry(blobProfile, 20);
  const sharedDotEyeGeo = new THREE.SphereGeometry(0.052, 10, 8);
  const sharedStubFootGeo = new THREE.SphereGeometry(0.12, 8, 6);
  const sharedStubHandGeo = new THREE.SphereGeometry(0.09, 8, 6);
  const sharedHatConeGeo = new THREE.ConeGeometry(0.75, 0.34, 18);
  const sharedHatBrimGeo = new THREE.TorusGeometry(0.74, 0.034, 6, 20);
  const sharedSashGeo = new THREE.TorusGeometry(0.475, 0.04, 6, 20);
  const sharedContactGeo = new THREE.PlaneGeometry(1.42, 1.42);
  const sharedStrawMat = getMat(0xddc282);
  const sharedStrawRibMat = getMat(0xb08646);
  const sharedContactMat = new THREE.MeshBasicMaterial({ map: contactShadowTex, transparent: true, depthWrite: false });
  [sharedBlobGeo, sharedDotEyeGeo, sharedStubFootGeo, sharedStubHandGeo, sharedHatConeGeo, sharedHatBrimGeo, sharedSashGeo, sharedContactGeo].forEach((g) => { g.userData.shared = true; });

  const robots = {};
  const pickables = [];

  // -------------------------------------------------------------------------
  // 10a. MODEL & HARNESS CLAN CRESTS (门派徽章 — Per-Agent 3D Medallions!)
  //      Gemini · Claude · GPT · DeepSeek · Qwen · oMLX · Muse · Llama · Mistral · Pi
  // -------------------------------------------------------------------------
  const CLAN_DEFS = {
    gemini:   { label: "Gemini",   primary: 0x468ef2, secondary: 0xeaf6ff, sash: 0x3b6fa8 },
    claude:   { label: "Claude",   primary: 0xd97757, secondary: 0xf7cf7c, sash: 0xb86240 },
    gpt:      { label: "GPT",      primary: 0x10a37f, secondary: 0xe6f8f2, sash: 0x247d64 },
    deepseek: { label: "DeepSeek", primary: 0x2962c8, secondary: 0xbbe8fa, sash: 0x2c5694 },
    qwen:     { label: "Qwen",     primary: 0x7254e8, secondary: 0xe2d4ff, sash: 0x5c4a9c },
    omlx:     { label: "oMLX",     primary: 0x7a8b98, secondary: 0x56e0a8, sash: 0x4c626e },
    muse:     { label: "Muse",     primary: 0xd64b75, secondary: 0xf8da88, sash: 0x9e3e5c },
    llama:    { label: "Llama",    primary: 0x2078e8, secondary: 0xdaf0ff, sash: 0x2f649e },
    mistral:  { label: "Mistral",  primary: 0xe88324, secondary: 0xf6c44e, sash: 0xb56826 },
    pi:       { label: "Pi",       primary: 0xc43c2c, secondary: 0xe6ba58, sash: 0x8e3b30 },
  };

  function detectModelClan(harness, model) {
    const m = String(model || "").toLowerCase();
    const h = String(harness || "").toLowerCase();
    if (/omlx|mlx|apple-silicon/.test(m) || /omlx/.test(h)) return "omlx";
    if (/deepseek|r1\b/.test(m)) return "deepseek";
    if (/qwen|tongyi/.test(m)) return "qwen";
    if (/muse/.test(m)) return "muse";
    if (/claude|sonnet|opus|haiku|anthropic/.test(m)) return "claude";
    if (/gpt|openai|\bo[134](-|$)|codex/.test(m)) return "gpt";
    if (/gemini|neon|carbon|helium|hydrogen/.test(m)) return "gemini";
    if (/llama|meta/.test(m)) return "llama";
    if (/mistral|codestral|devstral/.test(m)) return "mistral";
    if (h === "agy") return "gemini";
    if (h === "claude") return "claude";
    if (h === "codex") return "gpt";
    if (h === "opencode") return "qwen";
    return "pi";
  }

  function buildClanCrestMesh(clanKey) {
    const c = CLAN_DEFS[clanKey] || CLAN_DEFS.pi;
    const g = new THREE.Group();
    const pMat = getMat(c.primary);
    const sMat = new THREE.MeshBasicMaterial({ color: c.secondary });

    // Handcrafted antique-bronze medallion backing disc
    const back = new THREE.Mesh(new THREE.CylinderGeometry(0.145, 0.155, 0.026, 14), bronzeMat);
    back.rotation.x = Math.PI / 2;
    g.add(back);

    if (clanKey === "gemini") {
      // 4-Point Celestial Diamond Star
      const vBar = new THREE.Mesh(new THREE.OctahedronGeometry(0.125, 0), pMat);
      vBar.scale.set(0.36, 1.05, 0.24); vBar.position.z = 0.022;
      const hBar = new THREE.Mesh(new THREE.OctahedronGeometry(0.125, 0), pMat);
      hBar.scale.set(1.05, 0.36, 0.24); hBar.position.z = 0.022;
      const core = new THREE.Mesh(new THREE.SphereGeometry(0.036, 8, 6), sMat);
      core.position.z = 0.036;
      g.add(vBar, hBar, core);
    } else if (clanKey === "claude") {
      // 6-Ray Warm Terracotta Sunburst Rosette
      for (let i = 0; i < 3; i++) {
        const ray = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.21, 0.024), pMat);
        ray.rotation.z = (i * Math.PI) / 3;
        ray.position.z = 0.022;
        g.add(ray);
      }
      const sun = new THREE.Mesh(new THREE.SphereGeometry(0.044, 8, 6), sMat);
      sun.position.z = 0.032;
      g.add(sun);
    } else if (clanKey === "gpt") {
      // Interlocking Jade Hex-Blossom Knot
      const outerHex = new THREE.Mesh(new THREE.TorusGeometry(0.088, 0.024, 6, 6), pMat);
      outerHex.position.z = 0.022;
      const innerHex = new THREE.Mesh(new THREE.TorusGeometry(0.046, 0.015, 5, 6), sMat);
      innerHex.rotation.z = Math.PI / 6;
      innerHex.position.z = 0.030;
      g.add(outerHex, innerHex);
    } else if (clanKey === "deepseek") {
      // Deep-Sea Cobalt Wave Arc + Sea-Foam Pearl
      const wave = new THREE.Mesh(new THREE.TorusGeometry(0.086, 0.026, 6, 12, Math.PI * 1.3), pMat);
      wave.rotation.z = -0.35;
      wave.position.z = 0.024;
      const pearl = new THREE.Mesh(new THREE.SphereGeometry(0.040, 8, 6), sMat);
      pearl.position.set(0.03, 0.02, 0.034);
      g.add(wave, pearl);
    } else if (clanKey === "qwen") {
      // Royal-Violet Faceted Crystal + Halo Ring
      const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.082, 0), pMat);
      gem.scale.set(0.95, 1.05, 0.45);
      gem.position.z = 0.028;
      const halo = new THREE.Mesh(new THREE.TorusGeometry(0.105, 0.015, 6, 16), sMat);
      halo.position.z = 0.022;
      g.add(gem, halo);
    } else if (clanKey === "omlx") {
      // Silver-Slate Octagon Anvil Seal + Local Jade Core
      const oct = new THREE.Mesh(new THREE.CylinderGeometry(0.108, 0.108, 0.024, 8), pMat);
      oct.rotation.x = Math.PI / 2;
      oct.position.z = 0.018;
      const spark = new THREE.Mesh(new THREE.OctahedronGeometry(0.052, 0), sMat);
      spark.scale.set(1.0, 1.0, 0.45);
      spark.position.z = 0.034;
      g.add(oct, spark);
    } else if (clanKey === "muse") {
      // Twin Rose-Cinnabar Lyre Crescents + Golden Chime Bead
      for (const s of [-1, 1]) {
        const arc = new THREE.Mesh(new THREE.TorusGeometry(0.070, 0.020, 6, 12, Math.PI), pMat);
        arc.rotation.z = s > 0 ? -Math.PI / 2 : Math.PI / 2;
        arc.position.set(s * 0.026, 0, 0.024);
        g.add(arc);
      }
      const bead = new THREE.Mesh(new THREE.SphereGeometry(0.036, 8, 6), sMat);
      bead.position.set(0, 0.01, 0.036);
      g.add(bead);
    } else if (clanKey === "llama") {
      // Azure Twin Infinity Rings
      for (const sx of [-0.046, 0.046]) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(0.052, 0.019, 6, 14), pMat);
        ring.position.set(sx, 0, 0.024);
        g.add(ring);
      }
    } else if (clanKey === "mistral") {
      // 3-Tier Amber Wind Bars
      for (const [by, bw, mat] of [[0.055, 0.14, pMat], [0.0, 0.18, sMat], [-0.055, 0.12, pMat]]) {
        const bar = new THREE.Mesh(new THREE.BoxGeometry(bw, 0.032, 0.024), mat);
        bar.position.set(0, by, 0.024);
        g.add(bar);
      }
    } else {
      // Classic Imperial Square Chop-Seal
      const sq = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.14, 0.024), pMat);
      sq.position.z = 0.020;
      const inner = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, 0.028), sMat);
      inner.position.z = 0.024;
      g.add(sq, inner);
    }
    return g;
  }

  let latestModelsMap = {};
  let latestHarnessesMap = {};

  function applyClanToRobot(r, clanKey) {
    if (!r || r.clanKey === clanKey) return;
    r.clanKey = clanKey;
    if (r.clanCrestSlot) {
      while (r.clanCrestSlot.children.length) r.clanCrestSlot.remove(r.clanCrestSlot.children[0]);
      r.clanCrestSlot.add(buildClanCrestMesh(clanKey));
    }
    if (r.clanAccentMat) {
      const c = CLAN_DEFS[clanKey] || CLAN_DEFS.pi;
      // Blend subtly with the bot's base accent so sibling workers keep distinct tones while wearing their clan hue!
      r.clanAccentMat.color.setHex(r.def.accentColor).lerp(tmpColor.setHex(c.sash), 0.58);
    }
  }

  function applyAllAgentClans() {
    for (const r of Object.values(robots)) {
      const lookupRole = r.id === "judge2"
        ? "judge2"
        : (r.baseRole === "verifier" ? "implementer" : r.baseRole);
      const h = latestHarnessesMap[lookupRole] || latestHarnessesMap.implementer || latestHarnessesMap.scout || "pi";
      const m = latestModelsMap[lookupRole] || latestModelsMap.implementer || "";
      applyClanToRobot(r, detectModelClan(h, m));
    }
  }

  world.setAgentClans = (modelsMap = {}, harnessesMap = {}) => {
    latestModelsMap = modelsMap || {};
    latestHarnessesMap = harnessesMap || {};
    applyAllAgentClans();
  };

  // -------------------------------------------------------------------------
  // 10b. CHILL IDLE HOBBIES FOR PLANT-BOTS (Daytime Idle Activities!)
  //      Fishing · Ink Painting · Bamboo Flute · Gardening · Gongfu Tea · Tai Chi
  // -------------------------------------------------------------------------
  // Plant-Bot chill hobbies dynamically track activeHobbySpots (topology.landmarks.hobbySpots)

  function buildPlantBotHobbyProps(parentBodyGroup) {
    const props = {};

    // 1. Bamboo Fishing Rod + Silvery Line + Floating Red/White Bobber
    const fishGroup = new THREE.Group();
    fishGroup.position.set(0.32, 0.66, 0.24);
    const rodPivot = new THREE.Group();
    const rodShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.034, 1.90, 6), bambooMat);
    rodShaft.rotation.x = Math.PI * 0.36;
    rodShaft.position.set(0, 0.38, 0.82);
    rodPivot.add(rodShaft);
    const fishLine = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 1.40, 4), getMat(0xe8f3f1));
    fishLine.position.set(0, 0.08, 1.66);
    rodPivot.add(fishLine);
    const bobberGroup = new THREE.Group();
    bobberGroup.position.set(0, -0.58, 1.66);
    const bobTop = new THREE.Mesh(new THREE.SphereGeometry(0.088, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.55), getMat(0xc93b2b));
    const bobBot = new THREE.Mesh(new THREE.SphereGeometry(0.088, 8, 6, 0, Math.PI * 2, Math.PI * 0.45, Math.PI * 0.55), getMat(0xfaf6ec));
    bobberGroup.add(bobTop, bobBot);
    rodPivot.add(bobberGroup);
    fishGroup.add(rodPivot);
    fishGroup.visible = false;
    parentBodyGroup.add(fishGroup);
    props.fishing = { group: fishGroup, rodPivot, bobberGroup };

    // 2. Gongfu Celadon Teacup + Rising Steam Puff
    const teaGroup = new THREE.Group();
    teaGroup.position.set(0.0, 0.66, 0.48);
    const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.08, 0.145, 12), getMat(0x88b9aa));
    const teaFill = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.10, 0.02, 10), getMat(0x3a6b48));
    teaFill.position.y = 0.064;
    const saucer = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.145, 0.028, 12), woodDarkMat);
    saucer.position.y = -0.078;
    const teaSteam = new THREE.Mesh(new THREE.SphereGeometry(0.06, 6, 5), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.58, depthWrite: false }));
    teaSteam.position.set(0, 0.20, 0);
    teaGroup.add(cup, teaFill, saucer, teaSteam);
    teaGroup.visible = false;
    parentBodyGroup.add(teaGroup);
    props.tea = { group: teaGroup, cupPivot: teaGroup, steam: teaSteam };

    // 3. Ink-Wash Scroll Painting (Mini Wooden Easel + Shanshui Scroll + Bamboo Ink Brush)
    const paintGroup = new THREE.Group();
    const easel = new THREE.Group();
    easel.position.set(0.0, 0.72, 0.86);
    easel.rotation.x = -0.22;
    const scrollSheet = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.50, 0.030), getMat(0xfbf6e8));
    easel.add(scrollSheet);
    for (const sy of [-0.26, 0.26]) {
      const roller = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.68, 7), woodDarkMat);
      roller.rotation.z = Math.PI / 2;
      roller.position.y = sy;
      easel.add(roller);
    }
    // Paint the jade mountain & crimson sun on BOTH sides of the scroll so it reads cleanly from any camera orbit!
    const mtnMat = getMat(0x2f7d5c);
    const sunMat = getMat(0xc43c2c);
    for (const sz of [-0.022, 0.022]) {
      const mtnPaint = new THREE.Mesh(new THREE.ConeGeometry(0.19, 0.23, 3), mtnMat);
      mtnPaint.position.set(-0.04, -0.05, sz);
      mtnPaint.scale.set(1.2, 1.0, 0.14);
      const sunPaint = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), sunMat);
      sunPaint.position.set(0.15, 0.12, sz);
      sunPaint.scale.set(1, 1, 0.18);
      easel.add(mtnPaint, sunPaint);
    }
    for (const lx of [-0.21, 0.21]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.028, 0.84, 5), woodMat);
      leg.position.set(lx, -0.26, 0.05);
      leg.rotation.x = 0.24;
      easel.add(leg);
    }
    paintGroup.add(easel);

    const brushPivot = new THREE.Group();
    brushPivot.position.set(0.28, 0.68, 0.36);
    const brushShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.024, 0.44, 6), bambooMat);
    brushShaft.rotation.x = Math.PI * 0.42;
    brushShaft.position.z = 0.17;
    const brushTip = new THREE.Mesh(new THREE.ConeGeometry(0.030, 0.095, 6), getMat(0x1b2421));
    brushTip.rotation.x = Math.PI * 0.42;
    brushTip.position.set(0, -0.05, 0.39);
    brushPivot.add(brushShaft, brushTip);
    paintGroup.add(brushPivot);
    paintGroup.visible = false;
    parentBodyGroup.add(paintGroup);
    props.painting = { group: paintGroup, brushPivot };

    // 4. Jade Bamboo Flute (Dizi) + Cinnabar Tassel + 2 Floating Musical Motes
    const fluteGroup = new THREE.Group();
    fluteGroup.position.set(0.0, 0.90, 0.45);
    const fluteBody = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.82, 8), bambooMat);
    fluteBody.rotation.z = Math.PI / 2;
    fluteBody.position.x = 0.17;
    const tassel = new THREE.Mesh(new THREE.ConeGeometry(0.042, 0.16, 6), getMat(0xb8362a));
    tassel.position.set(0.54, -0.10, 0);
    const noteMat = new THREE.MeshBasicMaterial({ color: 0xf0c254, transparent: true, opacity: 0.92 });
    const noteA = new THREE.Mesh(new THREE.OctahedronGeometry(0.068, 0), noteMat);
    const noteB = new THREE.Mesh(new THREE.OctahedronGeometry(0.056, 0), noteMat);
    fluteGroup.add(fluteBody, tassel, noteA, noteB);
    fluteGroup.visible = false;
    parentBodyGroup.add(fluteGroup);
    props.flute = { group: fluteGroup, noteA, noteB };

    // 5. Rustic Bamboo Watering Ladle + 3 Glistening Water Drops
    const gardenGroup = new THREE.Group();
    gardenGroup.position.set(0.24, 0.66, 0.28);
    const ladlePivot = new THREE.Group();
    const ladleHandle = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.022, 0.68, 6), bambooMat);
    ladleHandle.rotation.x = Math.PI * 0.44;
    ladleHandle.position.set(0, 0.02, 0.29);
    const ladleCup = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.095, 0.15, 10), woodMat);
    ladleCup.position.set(0, -0.02, 0.62);
    ladlePivot.add(ladleHandle, ladleCup);
    const drops = [];
    const dropMat = new THREE.MeshBasicMaterial({ color: 0x9ce2ea, transparent: true, opacity: 0.88 });
    for (let i = 0; i < 3; i++) {
      const dr = new THREE.Mesh(new THREE.SphereGeometry(0.044, 6, 5), dropMat);
      ladlePivot.add(dr);
      drops.push(dr);
    }
    gardenGroup.add(ladlePivot);
    gardenGroup.visible = false;
    parentBodyGroup.add(gardenGroup);
    props.gardening = { group: gardenGroup, ladlePivot, drops };

    // 6. Tai Chi Pale-Jade Chi Wisps orbiting outstretched sweeping hands
    const taiGroup = new THREE.Group();
    const chiMat = new THREE.MeshBasicMaterial({ color: 0x7adbb4, transparent: true, opacity: 0.82 });
    const chiL = new THREE.Mesh(new THREE.SphereGeometry(0.088, 8, 6), chiMat);
    const chiR = new THREE.Mesh(new THREE.SphereGeometry(0.088, 8, 6), chiMat);
    taiGroup.add(chiL, chiR);
    taiGroup.visible = false;
    parentBodyGroup.add(taiGroup);
    props.taichi = { group: taiGroup, chiL, chiR };

    return props;
  }

  function pickNextHobbyIdx(robot) {
    const taken = new Set();
    for (const other of Object.values(robots)) {
      if (other !== robot && other.baseRole === "implementer" && other.hobbyIdx >= 0) {
        taken.add(other.hobbyIdx);
      }
    }
    const candidates = [];
    for (let i = 0; i < activeHobbySpots.length; i++) {
      if (!taken.has(i) && i !== robot.hobbyIdx) candidates.push(i);
    }
    if (!candidates.length) {
      for (let i = 0; i < activeHobbySpots.length; i++) {
        if (i !== robot.hobbyIdx) candidates.push(i);
      }
    }
    return candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : 0;
  }

  let previewHobbyLock = null; // { idx, workerSlot }
  world.setPlantBotHobby = (hobbyKey, workerSlot = 1) => {
    const idx = activeHobbySpots.findIndex((h) => h.key === hobbyKey);
    if (idx < 0) { previewHobbyLock = null; return; }
    previewHobbyLock = { idx, workerSlot };
    const key = workerSlot === 1 ? "implementer" : `implementer${workerSlot}`;
    const r = robots[key];
    if (r) {
      // Ensure no sibling Plant-Bot occupies the same station!
      for (const other of Object.values(robots)) {
        if (other !== r && other.baseRole === "implementer" && other.hobbyIdx === idx) {
          other.hobbyIdx = (idx + 1) % activeHobbySpots.length;
          const ost = activeHobbySpots[other.hobbyIdx];
          other.root.position.set(ost.x, getWalkY(ost.x, ost.z), ost.z);
          other.yaw = Math.atan2(ost.faceX - ost.x, ost.faceZ - ost.z);
          other.root.rotation.y = other.yaw;
        }
      }
      const st = activeHobbySpots[idx];
      r.hobbyIdx = idx;
      r.hobbyTimer = 60;
      r.root.position.set(st.x, getWalkY(st.x, st.z), st.z);
      r.yaw = Math.atan2(st.faceX - st.x, st.faceZ - st.z);
      r.root.rotation.y = r.yaw;
      r.state = "acting";
    }
  };

  function buildCuteRobot(id, def) {
    const root = new THREE.Group(), bodyGroup = new THREE.Group();
    root.add(bodyGroup);
    const bodyMat = getMat(def.bodyColor), eyeMat = getMat(def.eyeColor || 0x1c2621);
    // Dedicated per-bot accent material so each agent can subtly adopt its Model/Harness Clan hue!
    const accMat = new THREE.MeshToonMaterial({ color: def.accentColor, gradientMap: sharedToonGradient });
    const headGroup = new THREE.Group();
    const clanCrestSlot = new THREE.Group();
    const eyes = [];
    let hat = null;
    let armL, armR, footL, footR;

    if (def.owl) {
      // Sculpted Ceramic Owl-Judge: plump feathered torso, creamy speckled belly,
      // swivel-capable owl head with twin facial discs, swept ear tufts, golden owl eyes,
      // hooked ochre beak, folded teardrop wings, tail fan, and 3-toed perched talons!
      const owlCreamMat = getMat(0xf8f3e6);
      const owlDarkMat = getMat(0x473d36);
      const owlFleckMat = getMat(0x94806e);
      const owlBeakMat = getMat(0xdc9328);
      const owlIrisMat = new THREE.MeshBasicMaterial({ color: 0xf0ad34 });
      const owlGlintMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

      const torso = new THREE.Mesh(sharedBlobGeo, bodyMat);
      torso.position.y = 0.06;
      torso.scale.set(1.06, 0.72, 1.02);
      bodyGroup.add(torso);

      // Smooth, proud creamy porcelain breast apron (cleanly clears torso with zero polygon poking!)
      const belly = new THREE.Mesh(new THREE.SphereGeometry(0.42, 18, 14), owlCreamMat);
      belly.scale.set(0.76, 0.80, 0.58);
      belly.position.set(0, 0.49, 0.305);
      bodyGroup.add(belly);

      const fleckGeo = new THREE.SphereGeometry(0.042, 8, 6);
      fleckGeo.scale(1.25, 0.52, 0.45);
      for (const [fx, fy, fz] of [
        [-0.12, 0.62, 0.515], [0.12, 0.62, 0.515],
        [0, 0.52, 0.545], [-0.13, 0.42, 0.515], [0.13, 0.42, 0.515],
      ]) {
        const fleck = new THREE.Mesh(fleckGeo, owlFleckMat);
        fleck.position.set(fx, fy, fz);
        bodyGroup.add(fleck);
      }

      // Indigo-violet Judge's neck scarf + small bronze seal medallion
      const neckSash = new THREE.Mesh(new THREE.TorusGeometry(0.39, 0.048, 7, 20), accMat);
      neckSash.rotation.x = Math.PI / 2;
      neckSash.position.y = 0.88;
      bodyGroup.add(neckSash);
      const medal = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.036, 12), bronzeMat);
      medal.rotation.x = Math.PI / 2;
      medal.position.set(0, 0.80, 0.445);
      bodyGroup.add(medal);

      // Sculpted folded teardrop wings (pivoted at shoulders so they gently flare/flutter!)
      const wingGeo = new THREE.SphereGeometry(0.31, 12, 10);
      wingGeo.scale(0.40, 1.38, 0.88);
      wingGeo.translate(0, -0.22, -0.02);
      const wingTipGeo = new THREE.SphereGeometry(0.24, 10, 8);
      wingTipGeo.scale(0.36, 1.15, 0.72);
      wingTipGeo.translate(0, -0.34, -0.08);

      armL = new THREE.Group();
      armL.position.set(-0.46, 0.80, -0.02);
      armL.rotation.set(0.14, -0.10, 0.16);
      armL.add(new THREE.Mesh(wingGeo, owlDarkMat));
      armL.add(new THREE.Mesh(wingTipGeo, bodyMat));
      bodyGroup.add(armL);

      armR = new THREE.Group();
      armR.position.set(0.46, 0.80, -0.02);
      armR.rotation.set(0.14, 0.10, -0.16);
      armR.add(new THREE.Mesh(wingGeo, owlDarkMat));
      armR.add(new THREE.Mesh(wingTipGeo, bodyMat));
      bodyGroup.add(armR);

      // Tapered 3-feather tail fan at the lower back
      const tailGroup = new THREE.Group();
      tailGroup.position.set(0, 0.28, -0.40);
      tailGroup.rotation.x = -0.62;
      for (const [tx, rotZ, sc] of [[-0.11, 0.22, 0.90], [0, 0, 1.0], [0.11, -0.22, 0.90]]) {
        const feather = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.34 * sc, 0.05), owlDarkMat);
        feather.position.set(tx, -0.12, 0);
        feather.rotation.z = rotZ;
        tailGroup.add(feather);
      }
      bodyGroup.add(tailGroup);

      // Swivel-capable wide rounded Owl Head
      headGroup.position.y = 1.12;
      bodyGroup.add(headGroup);

      const owlHead = new THREE.Mesh(new THREE.SphereGeometry(0.42, 18, 14), bodyMat);
      owlHead.scale.set(1.10, 0.88, 0.96);
      headGroup.add(owlHead);

      // Twin creamy heart-shaped facial discs + dark ink-umber rims + big golden eyes!
      for (const s of [-1, 1]) {
        const disc = new THREE.Mesh(new THREE.SphereGeometry(0.215, 14, 10), owlCreamMat);
        disc.scale.set(1.0, 1.04, 0.32);
        disc.position.set(s * 0.165, -0.01, 0.335);
        disc.rotation.y = s * 0.24;
        headGroup.add(disc);

        const discRim = new THREE.Mesh(new THREE.TorusGeometry(0.212, 0.024, 6, 18), owlDarkMat);
        discRim.position.set(s * 0.168, -0.01, 0.372);
        discRim.rotation.y = s * 0.24;
        headGroup.add(discRim);

        // Iconic ivory V-brow feather stripe sweeping into each ear tuft
        const brow = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.055, 0.055), owlCreamMat);
        brow.position.set(s * 0.135, 0.165, 0.365);
        brow.rotation.set(0.08, s * 0.24, s * 0.44);
        headGroup.add(brow);

        // Prominent sculpted feathered ear tufts (plumicorns!)
        const tuftOuter = new THREE.Mesh(new THREE.ConeGeometry(0.118, 0.34, 8), owlDarkMat);
        tuftOuter.scale.set(0.92, 1.0, 0.68);
        tuftOuter.position.set(s * 0.29, 0.32, 0.06);
        tuftOuter.rotation.set(-0.18, s * 0.14, -s * 0.52);
        headGroup.add(tuftOuter);

        const tuftInner = new THREE.Mesh(new THREE.ConeGeometry(0.072, 0.23, 7), owlCreamMat);
        tuftInner.scale.set(0.86, 1.0, 0.60);
        tuftInner.position.set(s * 0.25, 0.28, 0.13);
        tuftInner.rotation.set(-0.12, s * 0.18, -s * 0.46);
        headGroup.add(tuftInner);

        // Big expressive Amber-Gold Owl Eye (grouped so blinking squashes the whole eye!)
        const eyeGroup = new THREE.Group();
        eyeGroup.position.set(s * 0.168, 0.00, 0.398);
        eyeGroup.rotation.y = s * 0.24;

        const iris = new THREE.Mesh(new THREE.CylinderGeometry(0.118, 0.118, 0.036, 16), owlIrisMat);
        iris.rotation.x = Math.PI / 2;
        iris.scale.set(1.0, 0.90, 1.0);
        eyeGroup.add(iris);

        const pupil = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.072, 0.044, 14), eyeMat);
        pupil.rotation.x = Math.PI / 2;
        pupil.scale.set(1.0, 0.90, 1.0);
        pupil.position.z = 0.008;
        eyeGroup.add(pupil);

        const glint = new THREE.Mesh(new THREE.SphereGeometry(0.024, 6, 5), owlGlintMat);
        glint.position.set(0.032, 0.032, 0.028);
        eyeGroup.add(glint);

        headGroup.add(eyeGroup);
        eyes.push(eyeGroup);
      }

      // Prominent hooked golden-ochre diamond owl beak right between the facial discs
      const beak = new THREE.Mesh(new THREE.ConeGeometry(0.104, 0.25, 4), owlBeakMat);
      beak.rotation.x = Math.PI * 0.60;
      beak.rotation.y = Math.PI / 4;
      beak.position.set(0, -0.078, 0.455);
      headGroup.add(beak);

      // Perched 3-toed golden-ochre ceramic talons
      const makeTalonFoot = (side) => {
        const fg = new THREE.Group();
        fg.position.set(side * 0.18, 0.07, 0.06);
        for (const [tx, tz, ry] of [[-0.065, 0.06, 0.38], [0, 0.09, 0], [0.065, 0.06, -0.38]]) {
          const toe = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.034, 0.15, 6), owlBeakMat);
          toe.rotation.x = Math.PI / 2;
          toe.rotation.z = ry;
          toe.position.set(tx, 0, tz);
          fg.add(toe);
        }
        return fg;
      };
      footL = makeTalonFoot(-1);
      footR = makeTalonFoot(1);
      root.add(footL);
      root.add(footR);
    } else if (def.inspector) {
      // Truly Unique Silhouette for Inspect-Bot:
      // Song-Dynasty Porcelain & Antique-Brass Optical Automaton!
      // Octagonal celadon ceramic torso with glowing emerald reticle core, malachite cloak tabard,
      // domed cylindrical brass-and-celadon optical turret head with iconic asymmetric twin brass lenses
      // (giant aqua-emerald magnifying eye + secondary amber calibration lens), spinning brass compass finial,
      // brass-jointed arms (left: bamboo tally board with emerald checks, right: oversized bronze magnifying glass),
      // surveyor scroll-case backpack, and sturdy bronze-capped boots!
      const celadonMat = getMat(0xdbf0e6);
      const deepJadeMat = getMat(0x1b5e41);
      const brassDarkMat = getMat(0x6e542a);
      const aquaGlowMat = new THREE.MeshBasicMaterial({ color: 0x56e0b8 });
      const amberLensMat = new THREE.MeshBasicMaterial({ color: 0xf2b84b });
      const lensGlassMat = new THREE.MeshBasicMaterial({ color: 0x8ef0dc, transparent: true, opacity: 0.56 });
      const checkGreenMat = new THREE.MeshBasicMaterial({ color: 0x22a366 });
      const glintMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

      // 1. Chamfered Octagonal Celadon Porcelain Torso (distinct from round blob bots!)
      const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.37, 0.45, 0.76, 8), celadonMat);
      torso.position.y = 0.52;
      bodyGroup.add(torso);

      // Antique-bronze waist & shoulder collars
      const waistCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.455, 0.465, 0.11, 8), bronzeMat);
      waistCollar.position.y = 0.24;
      bodyGroup.add(waistCollar);
      const shoulderCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.40, 0.41, 0.10, 8), bronzeMat);
      shoulderCollar.position.y = 0.89;
      bodyGroup.add(shoulderCollar);

      // Malachite-jade scholar's side & back tabard cloak
      const tabardBack = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.49, 0.56, 8, 1, true, Math.PI * 0.58, Math.PI * 0.84), deepJadeMat);
      tabardBack.position.y = 0.46;
      bodyGroup.add(tabardBack);

      // Recessed glowing Emerald Inspection Core on the chest with crossed brass reticle bars
      const coreFrame = new THREE.Mesh(new THREE.TorusGeometry(0.155, 0.030, 8, 16), bronzeMat);
      coreFrame.position.set(0, 0.56, 0.39);
      const coreGlass = new THREE.Mesh(new THREE.CircleGeometry(0.14, 14), aquaGlowMat);
      coreGlass.position.set(0, 0.56, 0.392);
      const retH = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.022, 0.02), brassDarkMat);
      retH.position.set(0, 0.56, 0.405);
      const retV = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.24, 0.02), brassDarkMat);
      retV.position.set(0, 0.56, 0.405);
      bodyGroup.add(coreFrame, coreGlass, retH, retV);

      // Surveyor's lacquered scroll-case backpack
      const pack = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.44, 0.22), woodMat);
      pack.position.set(0, 0.58, -0.44);
      const scrollTube = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.54, 8), deepJadeMat);
      scrollTube.rotation.z = Math.PI / 2;
      scrollTube.position.set(0, 0.82, -0.44);
      bodyGroup.add(pack, scrollTube);

      // 2. Domed Cylindrical Antique-Brass & Celadon Optical Turret Head
      headGroup.position.y = 1.18;
      bodyGroup.add(headGroup);

      const headDrum = new THREE.Mesh(new THREE.CylinderGeometry(0.39, 0.40, 0.44, 16), celadonMat);
      headDrum.position.y = 0.04;
      const headDome = new THREE.Mesh(new THREE.SphereGeometry(0.39, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5), deepJadeMat);
      headDome.scale.set(1.0, 0.62, 1.0);
      headDome.position.y = 0.24;
      const headBrim = new THREE.Mesh(new THREE.TorusGeometry(0.41, 0.042, 7, 20), bronzeMat);
      headBrim.rotation.x = Math.PI / 2;
      headBrim.position.y = 0.25;
      headGroup.add(headDrum, headDome, headBrim);

      // Iconic Asymmetric Twin Brass Optical Lenses (instantly readable at ANY zoom!)
      // Main Right Eye: Oversized protruding bronze magnifying lens turret
      const bigLensGroup = new THREE.Group();
      bigLensGroup.position.set(0.11, 0.03, 0.36);
      bigLensGroup.rotation.y = 0.14;
      const bigBarrel = new THREE.Mesh(new THREE.CylinderGeometry(0.195, 0.205, 0.14, 18), bronzeMat);
      bigBarrel.rotation.x = Math.PI / 2;
      const bigRim = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.028, 8, 20), brassDarkMat);
      bigRim.position.z = 0.072;
      const bigGlass = new THREE.Mesh(new THREE.CircleGeometry(0.175, 18), aquaGlowMat);
      bigGlass.position.z = 0.074;
      const bigPupil = new THREE.Mesh(new THREE.CircleGeometry(0.085, 14), eyeMat);
      bigPupil.position.z = 0.078;
      const bigGlint = new THREE.Mesh(new THREE.SphereGeometry(0.032, 6, 5), glintMat);
      bigGlint.position.set(0.055, 0.055, 0.086);
      bigLensGroup.add(bigBarrel, bigRim, bigGlass, bigPupil, bigGlint);
      headGroup.add(bigLensGroup);
      eyes.push(bigLensGroup);

      // Secondary Left Eye: Smaller precision amber-brass calibration lens
      const smallLensGroup = new THREE.Group();
      smallLensGroup.position.set(-0.19, 0.07, 0.35);
      smallLensGroup.rotation.y = -0.24;
      const smBarrel = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.115, 0.10, 14), bronzeMat);
      smBarrel.rotation.x = Math.PI / 2;
      const smGlass = new THREE.Mesh(new THREE.CircleGeometry(0.088, 14), amberLensMat);
      smGlass.position.z = 0.054;
      const smPupil = new THREE.Mesh(new THREE.CircleGeometry(0.042, 10), eyeMat);
      smPupil.position.z = 0.058;
      smallLensGroup.add(smBarrel, smGlass, smPupil);
      headGroup.add(smallLensGroup);
      eyes.push(smallLensGroup);

      // Spinning Antique-Bronze Compass-Needle Finial on top of the optical dome
      const finialStem = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.042, 0.16, 8), bronzeMat);
      finialStem.position.y = 0.50;
      headGroup.add(finialStem);
      const compassFinial = new THREE.Group();
      compassFinial.position.y = 0.59;
      const needleN = new THREE.Mesh(new THREE.ConeGeometry(0.048, 0.24, 4), getMat(0xc43c2c));
      needleN.rotation.x = Math.PI / 2;
      needleN.position.z = 0.12;
      const needleS = new THREE.Mesh(new THREE.ConeGeometry(0.044, 0.20, 4), bronzeMat);
      needleS.rotation.x = -Math.PI / 2;
      needleS.position.z = -0.10;
      const finialRing = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.018, 6, 16), bronzeMat);
      finialRing.rotation.x = Math.PI / 2;
      compassFinial.add(needleN, needleS, finialRing);
      headGroup.add(compassFinial);
      headGroup.userData.compassFinial = compassFinial;

      // 3. Articulated Brass-Jointed Artisan Arms
      armL = new THREE.Group();
      armL.position.set(-0.48, 0.72, 0.06);
      armL.add(new THREE.Mesh(new THREE.SphereGeometry(0.095, 8, 6), bronzeMat));
      const foreL = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 0.24, 7), celadonMat);
      foreL.rotation.x = Math.PI * 0.35;
      foreL.position.set(0, -0.04, 0.11);
      armL.add(foreL);
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.32, 0.032), getMat(0xf8f3e4));
      board.position.set(-0.04, 0.02, 0.24);
      board.rotation.set(-0.22, 0.36, 0.08);
      const check1 = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.034, 0.038), checkGreenMat);
      check1.position.set(-0.04, 0.08, 0.245);
      check1.rotation.set(-0.22, 0.36, 0.08);
      const check2 = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.034, 0.038), checkGreenMat);
      check2.position.set(-0.04, 0.00, 0.245);
      check2.rotation.set(-0.22, 0.36, 0.08);
      armL.add(board, check1, check2);
      bodyGroup.add(armL);

      armR = new THREE.Group();
      armR.position.set(0.48, 0.72, 0.06);
      armR.add(new THREE.Mesh(new THREE.SphereGeometry(0.095, 8, 6), bronzeMat));
      const foreR = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 0.24, 7), celadonMat);
      foreR.rotation.x = Math.PI * 0.35;
      foreR.position.set(0, -0.04, 0.11);
      armR.add(foreR);
      const magGroup = new THREE.Group();
      magGroup.position.set(0.06, 0.06, 0.22);
      magGroup.rotation.set(0.22, -0.22, -0.16);
      const magHandle = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.032, 0.28, 6), woodDarkMat);
      magHandle.position.y = 0.06;
      const magRim = new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.032, 8, 18), bronzeMat);
      magRim.position.y = 0.34;
      const magGlass = new THREE.Mesh(new THREE.CircleGeometry(0.165, 16), lensGlassMat);
      magGlass.position.y = 0.34;
      magGroup.add(magHandle, magRim, magGlass);
      armR.add(magGroup);
      bodyGroup.add(armR);

      // 4. Sturdy Bronze-Capped Ceramic Boots
      footL = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.16, 0.30), deepJadeMat);
      footL.position.set(-0.20, 0.08, 0.05);
      footR = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.16, 0.30), deepJadeMat);
      footR.position.set(0.20, 0.08, 0.05);
      root.add(footL, footR);
    } else if (def.scout) {
      // Slightly Distinct "Wayfarer Cartographer" Look for Scout-Bot:
      // Keeps the charming porcelain Blob-Bot family silhouette while adding a draped
      // indigo traveler's capelet, a Song-dynasty deep-indigo lacquered sun-hat with
      // twin silk tail ribbons & bronze crown knob, a diagonal bamboo map-scroll on its back,
      // and a miniature antique-bronze spyglass in its right hand!
      const capeMat = getMat(0x2d5e78);
      const hatIndigoMat = getMat(0x254257);
      const ribbonMat = getMat(0x63a8b8);
      const scrollPaperMat = getMat(0xf5ecd8);
      const waxSealMat = getMat(0xb8382c);

      const blobMesh = new THREE.Mesh(sharedBlobGeo, bodyMat);
      blobMesh.position.y = 0.06;
      blobMesh.scale.set(0.95, 1.03, 0.95);
      bodyGroup.add(blobMesh);

      const sash = new THREE.Mesh(sharedSashGeo, accMat);
      sash.rotation.x = Math.PI / 2;
      sash.scale.set(0.96, 0.96, 1.0);
      sash.position.y = 0.56;
      bodyGroup.add(sash);

      // Draped indigo traveler's shoulder capelet (gives Scout a distinct flared shoulder line!)
      const cape = new THREE.Mesh(new THREE.ConeGeometry(0.56, 0.38, 16, 1, true), capeMat);
      cape.position.y = 0.86;
      const capeCollar = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.042, 6, 16), bronzeMat);
      capeCollar.rotation.x = Math.PI / 2;
      capeCollar.position.y = 1.02;
      bodyGroup.add(cape, capeCollar);

      // Diagonal rolled parchment map scroll strapped across the back with crimson wax tie
      const mapScroll = new THREE.Group();
      mapScroll.position.set(0.0, 0.72, -0.44);
      mapScroll.rotation.z = 0.58;
      const scrollCyl = new THREE.Mesh(new THREE.CylinderGeometry(0.088, 0.088, 0.72, 10), scrollPaperMat);
      const rodTop = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.84, 8), woodDarkMat);
      const tieBand = new THREE.Mesh(new THREE.TorusGeometry(0.092, 0.022, 6, 12), waxSealMat);
      tieBand.rotation.x = Math.PI / 2;
      mapScroll.add(scrollCyl, rodTop, tieBand);
      bodyGroup.add(mapScroll);

      headGroup.position.y = 1.09;
      bodyGroup.add(headGroup);

      for (const ex of [-0.13, 0.13]) {
        const eye = new THREE.Mesh(sharedDotEyeGeo, eyeMat);
        eye.position.set(ex, 0.02, 0.395);
        eye.scale.set(1.0, 1.12, 0.65);
        headGroup.add(eye);
        eyes.push(eye);
      }

      // Wayfarer's Wide-Brimmed Indigo Lacquered Hat + Bronze Crown Knob + Twin Back Ribbons
      hat = new THREE.Group();
      hat.position.set(0, 0.34, -0.02);
      hat.rotation.x = -0.08;
      const brimDisc = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.82, 0.06, 20), hatIndigoMat);
      const brimEdge = new THREE.Mesh(new THREE.TorusGeometry(0.79, 0.028, 6, 22), bronzeMat);
      brimEdge.rotation.x = Math.PI / 2;
      const hatDome = new THREE.Mesh(new THREE.SphereGeometry(0.36, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.55), hatIndigoMat);
      hatDome.scale.set(1.0, 0.82, 1.0);
      hatDome.position.y = 0.02;
      const hatBand = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.036, 6, 18), ribbonMat);
      hatBand.rotation.x = Math.PI / 2;
      hatBand.position.y = 0.06;
      const crownKnob = new THREE.Mesh(new THREE.SphereGeometry(0.065, 8, 6), bronzeMat);
      crownKnob.position.y = 0.33;
      hat.add(brimDisc, brimEdge, hatDome, hatBand, crownKnob);
      // Twin fluttering silk ribbons streaming down the back of the hat
      for (const [rx, rz] of [[-0.12, 0.14], [0.12, -0.14]]) {
        const rib = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.44, 0.018), ribbonMat);
        rib.position.set(rx, -0.22, -0.34);
        rib.rotation.set(0.28, 0, rz);
        hat.add(rib);
      }
      headGroup.add(hat);

      // Left hand holds a miniature folded pocket map; right hand holds an antique-bronze spyglass!
      armL = new THREE.Group();
      armL.position.set(-0.45, 0.64, 0.08);
      armL.add(new THREE.Mesh(sharedStubHandGeo, bodyMat));
      const miniMap = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.22, 0.028), scrollPaperMat);
      miniMap.position.set(-0.02, 0.02, 0.12);
      miniMap.rotation.set(-0.25, 0.32, 0.1);
      armL.add(miniMap);
      bodyGroup.add(armL);

      armR = new THREE.Group();
      armR.position.set(0.45, 0.64, 0.08);
      armR.add(new THREE.Mesh(sharedStubHandGeo, bodyMat));
      const spyglass = new THREE.Group();
      spyglass.position.set(0.04, 0.05, 0.14);
      spyglass.rotation.set(0.18, -0.15, 0);
      const sgTube = new THREE.Mesh(new THREE.CylinderGeometry(0.046, 0.068, 0.34, 10), bronzeMat);
      sgTube.rotation.x = Math.PI / 2;
      sgTube.position.z = 0.12;
      const sgLens = new THREE.Mesh(new THREE.CircleGeometry(0.058, 10), new THREE.MeshBasicMaterial({ color: 0x9ce2ea }));
      sgLens.position.z = 0.295;
      spyglass.add(sgTube, sgLens);
      armR.add(spyglass);
      bodyGroup.add(armR);

      footL = new THREE.Mesh(sharedStubFootGeo, accMat); footL.scale.set(0.95, 0.65, 1.2); footL.position.set(-0.18, 0.08, 0.04); root.add(footL);
      footR = new THREE.Mesh(sharedStubFootGeo, accMat); footR.scale.set(0.95, 0.65, 1.2); footR.position.set(0.18, 0.08, 0.04); root.add(footR);
    } else {
      const blobMesh = new THREE.Mesh(sharedBlobGeo, bodyMat); blobMesh.position.y = 0.06; bodyGroup.add(blobMesh);
      const sash = new THREE.Mesh(sharedSashGeo, accMat); sash.rotation.x = Math.PI / 2; sash.position.y = 0.56; bodyGroup.add(sash);
      headGroup.position.y = 1.06; bodyGroup.add(headGroup);

      for (const ex of [-0.135, 0.135]) {
        const eye = new THREE.Mesh(sharedDotEyeGeo, eyeMat); eye.position.set(ex, 0.02, 0.415); eye.scale.set(1.0, 1.12, 0.65); headGroup.add(eye); eyes.push(eye);
      }

      if (def.hat) {
        hat = new THREE.Group(); hat.position.set(0, 0.36, -0.01); hat.rotation.x = -0.06;
        const cone = new THREE.Mesh(sharedHatConeGeo, sharedStrawMat); cone.position.y = 0.17; hat.add(cone);
        const brim = new THREE.Mesh(sharedHatBrimGeo, sharedStrawRibMat); brim.rotation.x = Math.PI / 2; brim.position.y = 0.01; hat.add(brim);
        headGroup.add(hat);
      }

      armL = new THREE.Mesh(sharedStubHandGeo, bodyMat); armL.position.set(-0.46, 0.64, 0.08); bodyGroup.add(armL);
      armR = new THREE.Mesh(sharedStubHandGeo, bodyMat); armR.position.set(0.46, 0.64, 0.08); bodyGroup.add(armR);
      footL = new THREE.Mesh(sharedStubFootGeo, accMat); footL.scale.set(0.95, 0.65, 1.2); footL.position.set(-0.18, 0.08, 0.04); root.add(footL);
      footR = new THREE.Mesh(sharedStubFootGeo, accMat); footR.scale.set(0.95, 0.65, 1.2); footR.position.set(0.18, 0.08, 0.04); root.add(footR);
    }

    // Mount the 3D Model/Harness Clan Crest medallion cleanly proud of each character's geometry (zero clipping!)
    if (def.owl) {
      clanCrestSlot.position.set(0, 0.80, 0.495);
      clanCrestSlot.scale.setScalar(0.88);
      bodyGroup.add(clanCrestSlot);
    } else if (def.inspector) {
      clanCrestSlot.position.set(0, 0.32, 0.435);
      clanCrestSlot.rotation.x = -0.22;
      clanCrestSlot.scale.setScalar(0.76);
      headGroup.add(clanCrestSlot);
    } else if (def.scout && hat) {
      // Mounted proudly on the front of Scout's rounded indigo dome above the brim
      clanCrestSlot.position.set(0, 0.17, 0.39);
      clanCrestSlot.rotation.x = -0.42;
      clanCrestSlot.scale.setScalar(0.86);
      hat.add(clanCrestSlot);
    } else if (hat) {
      // Mounted flush and proud along the conical slope of the Plant-Bot's straw Douli hat!
      clanCrestSlot.position.set(0, 0.21, 0.39);
      clanCrestSlot.rotation.x = -1.06;
      clanCrestSlot.scale.setScalar(0.88);
      hat.add(clanCrestSlot);
    } else {
      clanCrestSlot.position.set(0, 0.36, 0.43);
      clanCrestSlot.scale.setScalar(0.85);
      headGroup.add(clanCrestSlot);
    }

    let lanternOrb = null;
    if (def.baseRole === "judge") {
      lanternOrb = new THREE.Group();
      const lOrb = new THREE.Mesh(new THREE.SphereGeometry(0.12, 10, 8), new THREE.MeshBasicMaterial({ color: 0xf7d882 }));
      lOrb.scale.set(1, 1.2, 1);
      lanternOrb.add(lOrb);
      const lCap = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.10, 0.06, 8), bronzeMat);
      lCap.position.y = 0.14;
      lanternOrb.add(lCap);
      lanternOrb.position.set(0.68, 1.48, 0.24);
      root.add(lanternOrb);
    }

    const hobbyProps = def.baseRole === "implementer" ? buildPlantBotHobbyProps(bodyGroup) : null;
    let initHobbyIdx = -1;
    if (def.baseRole === "implementer") {
      const used = new Set(Object.values(robots).filter((o) => o.baseRole === "implementer").map((o) => o.hobbyIdx));
      const pref = ((def.workerSlot || 1) - 1) % activeHobbySpots.length;
      initHobbyIdx = used.has(pref)
        ? (activeHobbySpots.findIndex((_, i) => !used.has(i)) >= 0 ? activeHobbySpots.findIndex((_, i) => !used.has(i)) : pref)
        : pref;
    }

    const shadowDisc = new THREE.Mesh(sharedContactGeo, sharedContactMat); shadowDisc.rotation.x = -Math.PI / 2; shadowDisc.position.y = 0.04; root.add(shadowDisc);
    const selRing = new THREE.Mesh(new THREE.RingGeometry(0.54, 0.68, 24), new THREE.MeshBasicMaterial({ color: 0x3b9e6b, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false }));
    selRing.rotation.x = -Math.PI / 2; selRing.position.y = 0.055; root.add(selRing);

    const hitMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.85, 2.2, 8), new THREE.MeshBasicMaterial({ visible: false }));
    hitMesh.position.y = 1.05; hitMesh.userData.unitKey = id; hitMesh.userData.unitRole = def.baseRole; hitMesh.userData.workerSlot = def.workerSlot || 1;
    root.add(hitMesh); pickables.push(hitMesh);

    const startX = def.baseRole === "implementer" && initHobbyIdx >= 0 ? activeHobbySpots[initHobbyIdx].x : def.start[0];
    const startZ = def.baseRole === "implementer" && initHobbyIdx >= 0 ? activeHobbySpots[initHobbyIdx].z : def.start[1];
    const startY = def.baseRole === "judge" ? watchtowerDeckY : getWalkY(startX, startZ);
    root.position.set(startX, startY, startZ);
    scene.add(root);

    return {
      id, baseRole: def.baseRole, workerSlot: def.workerSlot || 1, def, root, bodyGroup, headGroup, hat, armL, armR, footL, footR, eyes, selRing, lanternOrb, hitMesh, hobbyProps,
      clanCrestSlot, clanAccentMat: accMat, clanKey: "",
      wpIdx: 0, state: "acting", timer: 1.5 + Math.random() * 2.0, blinkTimer: 2.2 + Math.random() * 3.0, walkCycle: 0, yaw: 0,
      assignedBuildingId: null, assignedTaskId: null, isBusy: false,
      hobbyIdx: initHobbyIdx, hobbyTimer: 14 + (def.workerSlot || 1) * 2.8, activeHobbyKey: null,
    };
  }

  for (const [id, def] of Object.entries(robotDefs)) robots[id] = buildCuteRobot(id, def);
  applyAllAgentClans();

  function removeScaledRobot(id) {
    const r = robots[id];
    if (!r) return;
    scene.remove(r.root);
    const pIdx = pickables.indexOf(r.hitMesh);
    if (pIdx >= 0) pickables.splice(pIdx, 1);
    delete robots[id];
  }

  world.onScaleChanged = (workers, reviewers) => {
    const w = Math.max(1, Math.min(6, Number(workers) || 1));
    const rev = Math.max(1, Math.min(2, Number(reviewers) || 1));
    if (robots.implementer) { robots.implementer.def.label = w > 1 ? "Plant-Bot #1" : "Plant-Bot"; robots.implementer.def.activeLabel = w > 1 ? "Building #1" : "Building"; }
    if (robots.judge) { robots.judge.def.label = rev > 1 ? "Owl-Judge #1" : "Owl-Judge"; robots.judge.def.activeLabel = rev > 1 ? "Reviewing #1" : "Reviewing"; }
    const rw = activeRobotWaypoints || {};
    const bindScaled = (key) => {
      const def = scaledRobotDefs[key];
      const roleWps = rw[def.baseRole];
      if (Array.isArray(roleWps) && roleWps.length) {
        const shift = (def.workerSlot || 1) - 1;
        def.waypoints = roleWps.map((_, i) => roleWps[(i + shift) % roleWps.length]);
        def.start = def.waypoints[0];
      }
      return buildCuteRobot(key, def);
    };
    for (let idx = 2; idx <= 6; idx++) {
      const key = `implementer${idx}`;
      if (idx <= w) { if (!robots[key]) robots[key] = bindScaled(key); }
      else removeScaledRobot(key);
    }
    if (rev >= 2) { if (!robots.judge2) robots.judge2 = bindScaled("judge2"); }
    else removeScaledRobot("judge2");
    applyAllAgentClans();
    syncSpatialLinks();
  };

  // -------------------------------------------------------------------------
  // 11. DIEGETIC 3D TETHERS, CONFLICT ARCS & LANDMARK-BOUND TASK ANCHORS
  // -------------------------------------------------------------------------
  const tetherGroup = new THREE.Group();
  scene.add(tetherGroup);
  let activeTethers = [];
  let currentTasks = [];
  let currentActiveWorkers = [];
  let hoveredTaskId = null;
  let hoveredBuildingId = null;
  const taskToBuildingMap = new Map();

  function matchFileToBuilding(filePath) {
    if (!filePath) return null;
    const norm = String(filePath).replace(/^\.?\//, "");
    if (villageBuildings[norm]) return norm;
    if (redirectBuildingId.has(norm)) return redirectBuildingId.get(norm);
    const base = norm.split("/").pop().toLowerCase();
    for (const [bId, vb] of Object.entries(villageBuildings)) {
      if (bId.toLowerCase().endsWith(base) || (vb.data.name || "").toLowerCase() === base || (vb.data.file || "").toLowerCase() === base) return bId;
    }
    for (const [landId, leaves] of groupedModulesById.entries()) {
      if (leaves.some((lf) => (lf.id || "").toLowerCase().endsWith(base) || (lf.file || "").toLowerCase() === base)) return landId;
    }
    return null;
  }

  function resolveTaskBuilding(task) {
    if (!task) return null;
    const candidates = [...(Array.isArray(task.files_changed) ? task.files_changed : []), ...(Array.isArray(task.scope_files) ? task.scope_files : [])];
    for (const f of candidates) { const m = matchFileToBuilding(f); if (m) return m; }
    const titleLow = String(task.title || "").toLowerCase();
    for (const [bId, vb] of Object.entries(villageBuildings)) {
      const fileLow = (vb.data.file || "").toLowerCase();
      const nameLow = (vb.data.name || "").toLowerCase();
      if ((fileLow.length >= 4 && titleLow.includes(fileLow)) || (nameLow.length >= 4 && titleLow.includes(nameLow))) return bId;
    }
    for (const [landId, leaves] of groupedModulesById.entries()) {
      if (leaves.some((lf) => (lf.file || "").length >= 4 && titleLow.includes((lf.file || "").toLowerCase()))) return landId;
    }
    return null;
  }

  function rebuildTetherMeshes() {
    while (tetherGroup.children.length) {
      const c = tetherGroup.children[0];
      tetherGroup.remove(c); c.geometry.dispose(); c.material.dispose();
    }
    activeTethers = [];
    const makeArcLine = (colorHex, opacity) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(25 * 3), 3));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity }));
      line.frustumCulled = false;
      tetherGroup.add(line);
      return line;
    };
    for (const r of Object.values(robots)) {
      if (r.baseRole === "implementer" && r.isBusy && r.assignedBuildingId && villageBuildings[r.assignedBuildingId]) {
        const vb = villageBuildings[r.assignedBuildingId];
        activeTethers.push({ line: makeArcLine(0x2f8f63, 0.72), fromRobot: r, toPos: new THREE.Vector3(vb.plot.x, vb.y + vb.topY * 0.65, vb.plot.z), isConflict: false });
      }
    }
    const activeSlots = currentActiveWorkers.filter((w) => w.active);
    for (let i = 0; i < activeSlots.length; i++) {
      for (let j = i + 1; j < activeSlots.length; j++) {
        const setA = new Set([...(activeSlots[i].scope_files || []), ...(activeSlots[i].files_changed || [])]);
        if (![...(activeSlots[j].scope_files || []), ...(activeSlots[j].files_changed || [])].some((f) => setA.has(f))) continue;
        const rA = robots[activeSlots[i].slot === 1 ? "implementer" : `implementer${activeSlots[i].slot}`];
        const rB = robots[activeSlots[j].slot === 1 ? "implementer" : `implementer${activeSlots[j].slot}`];
        if (rA && rB) activeTethers.push({ line: makeArcLine(0xc27b20, 0.92), fromRobot: rA, toRobot: rB, isConflict: true });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 11b. INTER-AGENT INTERACTION CHOREOGRAPHY & ZERO-ALLOCATION 3D PROPS
  //      (Scout↔Plant handoff scrolls, Inspect↔Plant jade checks, Owl↔Plant
  //       code-review diff pages, Revision scrolls, Harvest celebration & greets)
  // -------------------------------------------------------------------------
  const ixGroup = new THREE.Group();
  scene.add(ixGroup);

  const makeIxArc = (colorHex) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(25 * 3), 3));
    const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.78 });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.visible = false;
    ixGroup.add(line);
    return line;
  };
  const ixArcPrimary = makeIxArc(0x2f8f63);
  const ixArcSecondary = makeIxArc(0x7458a8);

  // Flowing 3D luminous mineral-bead arc (1 draw call — reads crisply in bright daylight unlike 1px WebGL lines!)
  const IX_ARC_BEADS = 14;
  const ixArcBeadMat = new THREE.MeshBasicMaterial({ color: 0x7c5ca8, transparent: true, opacity: 0.90 });
  const ixArcBeadMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(0.068, 7, 6), ixArcBeadMat, IX_ARC_BEADS);
  ixArcBeadMesh.frustumCulled = false;
  ixArcBeadMesh.visible = false;
  ixGroup.add(ixArcBeadMesh);

  // Blueprint / Revision Scroll Prop (ivory parchment roll + lacquer rollers + gold ribbon)
  const ixScrollProp = new THREE.Group();
  {
    const paperRoll = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.58, 12), getMat(0xfaf3e0));
    paperRoll.rotation.z = Math.PI / 2;
    ixScrollProp.add(paperRoll);
    const scrollRollerMat = getMat(0xa63226);
    for (const sx of [-0.31, 0.31]) {
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 0.09, 8), scrollRollerMat);
      cap.rotation.z = Math.PI / 2;
      cap.position.x = sx;
      ixScrollProp.add(cap);
    }
    const ribbon = new THREE.Mesh(new THREE.TorusGeometry(0.118, 0.024, 6, 14), bronzeMat);
    ribbon.rotation.y = Math.PI / 2;
    ixScrollProp.add(ribbon);
    const waxSeal = new THREE.Mesh(new THREE.SphereGeometry(0.056, 8, 6), scrollRollerMat);
    waxSeal.position.set(0, 0.115, 0.025);
    ixScrollProp.add(waxSeal);
    ixScrollProp.visible = false;
    ixGroup.add(ixScrollProp);
  }

  // 3 Fluttering Rice-Paper Code Diff Pages (Plant-Bot → Owl-Judge during review!)
  const ixDiffPages = [];
  {
    const pageGeo = new THREE.BoxGeometry(0.30, 0.38, 0.018);
    const pageMat = getMat(0xfdf9ee);
    const inkLineGeo = new THREE.BoxGeometry(0.20, 0.024, 0.022);
    const inkLineMat = getMat(0x2d3a36);
    const addLineMat = getMat(0x2a7d52);
    for (let i = 0; i < 3; i++) {
      const pg = new THREE.Group();
      pg.add(new THREE.Mesh(pageGeo, pageMat));
      for (let ln = 0; ln < 4; ln++) {
        const bar = new THREE.Mesh(inkLineGeo, ln === 1 ? addLineMat : inkLineMat);
        bar.position.set(-0.015 + (ln % 2) * 0.02, 0.10 - ln * 0.068, 0.002);
        bar.scale.x = ln === 3 ? 0.65 : 1.0;
        pg.add(bar);
      }
      pg.visible = false;
      ixGroup.add(pg);
      ixDiffPages.push(pg);
    }
  }

  // 4 Malachite-Jade Verification Beads + Spinning Inspection Lens Ring (Plant-Bot ↔ Inspect-Bot)
  const ixVerifyBeads = [];
  {
    const beadGeo = new THREE.OctahedronGeometry(0.095, 0);
    const beadMat = new THREE.MeshBasicMaterial({ color: 0x2fb377 });
    for (let i = 0; i < 4; i++) {
      const m = new THREE.Mesh(beadGeo, beadMat);
      m.visible = false;
      ixGroup.add(m);
      ixVerifyBeads.push(m);
    }
  }
  const ixLensRing = new THREE.Group();
  {
    const outer = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.040, 8, 24), new THREE.MeshBasicMaterial({ color: 0x1f8e5d, transparent: true, opacity: 0.92 }));
    const inner = new THREE.Mesh(new THREE.TorusGeometry(0.28, 0.028, 7, 20), new THREE.MeshBasicMaterial({ color: 0xd99b2a, transparent: true, opacity: 0.94 }));
    inner.rotation.y = Math.PI / 3;
    ixLensRing.add(outer, inner);
    ixLensRing.visible = false;
    ixGroup.add(ixLensRing);
  }

  // Pooled Golden Chaff / Sparkle Motes (Harvest Fanfare + Handoff + Idle Greetings)
  const IX_SPARKLE_COUNT = 12;
  const ixSparkleMat = new THREE.MeshBasicMaterial({ color: 0xf5cf6b, transparent: true, opacity: 0.90 });
  const ixSparkleMesh = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.08, 0), ixSparkleMat, IX_SPARKLE_COUNT);
  ixSparkleMesh.frustumCulled = false;
  ixSparkleMesh.visible = false;
  ixGroup.add(ixSparkleMesh);

  // Expanding Ground Harmony Ripple Ring (Harvest & Handoff Arrival)
  const ixRippleMat = new THREE.MeshBasicMaterial({ color: 0xdca53e, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
  const ixRippleRing = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.62, 28), ixRippleMat);
  ixRippleRing.rotation.x = -Math.PI / 2;
  ixRippleRing.visible = false;
  ixGroup.add(ixRippleRing);

  // Time-Adaptive Kongming Sky Lanterns (Harvest Fanfare — Cinnabar in Day, Glowing Amber in Dusk/Night!)
  const SKY_LANTERN_COUNT = 12;
  const skyLanternSeeds = Array.from({ length: SKY_LANTERN_COUNT }, (_, i) => ({
    x: 0,
    z: 0,
    baseY: 2.0,
    delay: (i / SKY_LANTERN_COUNT) * 3.0,
    speed: 2.1 + hash2(i, 3.3) * 1.15,
    swayAmp: 0.55 + hash2(i, 9.2) * 0.55,
    phase: hash2(i, 19.4) * Math.PI * 2,
    scale: 0.85 + hash2(i, 5.5) * 0.35,
  }));

  function refreshSkyLanternSeeds(topo) {
    const pf = topo.landmarks.paifang;
    const origins = [
      [pf.x, pf.z],
      [harvestAnchorPos.x, harvestAnchorPos.z],
      [reviewBridgeMid.x, reviewBridgeMid.z],
    ];
    for (let i = 0; i < SKY_LANTERN_COUNT; i++) {
      const [ox, oz] = origins[i % origins.length];
      const ls = skyLanternSeeds[i];
      ls.x = ox + (hash2(i, 7.1) - 0.5) * 4.4;
      ls.z = oz + (hash2(i, 13.7) - 0.5) * 4.4;
      ls.baseY = topo.sampleSmoothTerrainHeight(ox, oz) + 1.6;
    }
  }

  const skyLanternBodyMat = new THREE.MeshBasicMaterial({ color: 0xc83c2c, transparent: true, opacity: 0.94 });
  const skyLanternCoreMat = new THREE.MeshBasicMaterial({ color: 0xfff1ba, transparent: true, opacity: 0.96 });
  const skyLanternEmberMat = new THREE.MeshBasicMaterial({ color: 0xf7c552, transparent: true, opacity: 0.85 });
  const skyLanternBodyMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.30, 0.19, 0.56, 8), skyLanternBodyMat, SKY_LANTERN_COUNT);
  const skyLanternCoreMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(0.15, 8, 6), skyLanternCoreMat, SKY_LANTERN_COUNT);
  const skyLanternEmberMesh = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.055, 0), skyLanternEmberMat, SKY_LANTERN_COUNT * 2);
  [skyLanternBodyMesh, skyLanternCoreMesh, skyLanternEmberMesh].forEach((m) => {
    m.frustumCulled = false;
    m.visible = false;
    ixGroup.add(m);
  });

  // Interaction State & Trigger API
  let activeInteraction = null; // { kind, fromId, toId, startTime, duration }
  let prevWorkerTasks = new Map(); // workerId -> taskId
  let hasInitialSync = false;
  const greetCooldowns = new Map(); // "idA|idB" -> elapsed sec
  const ixPosA = new THREE.Vector3();
  const ixPosB = new THREE.Vector3();
  const ixMid = new THREE.Vector3();

  function pickPrimaryImplementer(taskId = null) {
    if (taskId) {
      const matched = Object.values(robots).find((r) => r.baseRole === "implementer" && r.assignedTaskId === taskId);
      if (matched) return matched.id;
    }
    const busy = Object.values(robots).find((r) => r.baseRole === "implementer" && r.isBusy);
    return busy ? busy.id : "implementer";
  }

  function triggerInteraction(kind, opts = {}) {
    const nowSec = clock.elapsedTime;
    const implId = opts.implId || pickPrimaryImplementer(opts.taskId || null);
    if (kind === "handoff") {
      activeInteraction = { kind: "handoff", fromId: "scout", toId: implId, startTime: nowSec, duration: opts.duration || 6.5 };
    } else if (kind === "verify") {
      activeInteraction = { kind: "verify", fromId: implId, toId: "verifier", startTime: nowSec, duration: opts.duration || 6.0 };
    } else if (kind === "review") {
      activeInteraction = { kind: "review", fromId: implId, toId: "judge", startTime: nowSec, duration: opts.duration || 7.5 };
    } else if (kind === "revise") {
      const reviewerId = opts.fromId || (world.activePhase === "verifier" ? "verifier" : "judge");
      activeInteraction = { kind: "revise", fromId: reviewerId, toId: implId, startTime: nowSec, duration: opts.duration || 5.5 };
    } else if (kind === "harvest") {
      activeInteraction = { kind: "harvest", fromId: implId, toId: null, startTime: nowSec, duration: opts.duration || 9.0 };
      harvestMonument?.triggerHarvestBurst();
    } else if (kind === "greet" && opts.fromId && opts.toId) {
      activeInteraction = { kind: "greet", fromId: opts.fromId, toId: opts.toId, startTime: nowSec, duration: 2.3 };
    } else if (!kind) {
      activeInteraction = null;
    }
  }
  world.triggerInteraction = triggerInteraction;
  world.getActiveInteraction = () => activeInteraction;

  function updateIxArcPositions(line, p0, p1, arcH, colorHex, opacity, flowTime = 0, showBeads = true) {
    const arr = line.geometry.attributes.position.array;
    for (let i = 0; i <= 24; i++) {
      const u = i / 24;
      arr[i * 3] = p0.x + (p1.x - p0.x) * u;
      arr[i * 3 + 1] = p0.y + (p1.y - p0.y) * u + Math.sin(u * Math.PI) * arcH;
      arr[i * 3 + 2] = p0.z + (p1.z - p0.z) * u;
    }
    line.geometry.attributes.position.needsUpdate = true;
    line.material.color.setHex(colorHex);
    line.material.opacity = opacity;
    line.visible = true;

    if (showBeads) {
      ixArcBeadMat.color.setHex(colorHex);
      ixArcBeadMesh.visible = true;
      for (let i = 0; i < IX_ARC_BEADS; i++) {
        const u = ((i / IX_ARC_BEADS) + flowTime * 0.38) % 1;
        dummy.position.set(
          p0.x + (p1.x - p0.x) * u,
          p0.y + (p1.y - p0.y) * u + Math.sin(u * Math.PI) * arcH,
          p0.z + (p1.z - p0.z) * u
        );
        const sc = 0.55 + Math.sin(u * Math.PI) * 0.75;
        dummy.scale.setScalar(sc);
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        ixArcBeadMesh.setMatrixAt(i, dummy.matrix);
      }
      ixArcBeadMesh.instanceMatrix.needsUpdate = true;
    }
  }

  function syncSpatialLinks() {
    taskToBuildingMap.clear();
    const failedBuildings = new Set(), reviewBuildings = new Set(), activeBuildings = new Set();
    for (const t of currentTasks) {
      if (t.status === "cancelled" || t.status === "merged") continue;
      const bId = resolveTaskBuilding(t);
      if (bId) {
        taskToBuildingMap.set(t.id, bId);
        if (t.status === "failed") failedBuildings.add(bId);
        else if (t.status === "awaiting_review" || t.status === "awaiting_answer") reviewBuildings.add(bId);
        else if (t.status === "in_progress") activeBuildings.add(bId);
      }
    }
    let newlyStartedWorkerId = null;
    for (const r of Object.values(robots)) {
      if (r.baseRole !== "implementer") continue;
      const slotInfo = currentActiveWorkers.find((w) => w.slot === r.workerSlot);
      if (slotInfo && slotInfo.active) {
        const prevTid = prevWorkerTasks.get(r.id) || null;
        if (hasInitialSync && slotInfo.task_id && slotInfo.task_id !== prevTid) {
          newlyStartedWorkerId = r.id;
        }
        prevWorkerTasks.set(r.id, slotInfo.task_id);
        r.isBusy = true; r.assignedTaskId = slotInfo.task_id;
        r.assignedBuildingId = taskToBuildingMap.get(slotInfo.task_id) || matchFileToBuilding((slotInfo.files_changed || [])[0] || (slotInfo.scope_files || [])[0]);
      } else {
        prevWorkerTasks.delete(r.id);
        r.isBusy = false; r.assignedTaskId = null; r.assignedBuildingId = null;
      }
    }
    hasInitialSync = true;
    if (newlyStartedWorkerId) {
      triggerInteraction("handoff", { implId: newlyStartedWorkerId });
    }
    for (const [bId, vb] of Object.entries(villageBuildings)) {
      if (failedBuildings.has(bId)) { vb.beaconOrb.visible = true; vb.beaconOrb.material.color.setHex(0xb8382c); }
      else if (reviewBuildings.has(bId)) { vb.beaconOrb.visible = true; vb.beaconOrb.material.color.setHex(0xc48624); }
      else if (activeBuildings.has(bId)) { vb.beaconOrb.visible = true; vb.beaconOrb.material.color.setHex(0x2d8a60); }
      else vb.beaconOrb.visible = false;
    }
    rebuildTetherMeshes();
  }

  world.syncTasksAndWorkers = (tasks, activeWorkers) => {
    currentTasks = Array.isArray(tasks) ? tasks : [];
    currentActiveWorkers = Array.isArray(activeWorkers) ? activeWorkers : [];
    syncSpatialLinks();
  };
  world.setHoveredTask = (taskId) => { hoveredTaskId = taskId || null; hoveredBuildingId = taskId ? taskToBuildingMap.get(taskId) || null : null; };
  world.setHoveredBuilding = (bId) => { hoveredBuildingId = bId || null; };
  world.getTaskBuildingId = (taskId) => taskToBuildingMap.get(taskId) || null;
  world.focusBuilding = (buildingId) => {
    const resolvedId = villageBuildings[buildingId] ? buildingId : redirectBuildingId.get(buildingId);
    const vb = villageBuildings[resolvedId];
    if (!vb) return;
    const target = new THREE.Vector3(vb.plot.x, vb.y + 1.4, vb.plot.z);
    const curOffset = camera.position.clone().sub(controls.target);
    const dist = Math.max(14, Math.min(24, curOffset.length()));
    if (curOffset.lengthSq() < 0.01) curOffset.set(14, 12, 16);
    curOffset.normalize().multiplyScalar(dist);
    camTargetGoal = target; camPosGoal = target.clone().add(curOffset);
  };
  world.focusTask = (task) => {
    if (!task) return;
    const bId = taskToBuildingMap.get(task.id) || resolveTaskBuilding(task);
    if (bId && villageBuildings[bId]) { world.focusBuilding(bId); return; }
    world.focusStage(task.status || "all");
  };
  world.focusUnit = (unitKey) => {
    const r = robots[unitKey];
    if (!r) return;
    const target = r.root.position.clone().add(new THREE.Vector3(0, 1.1, 0));
    const curOffset = camera.position.clone().sub(controls.target);
    const dist = Math.max(12, Math.min(20, curOffset.length()));
    curOffset.normalize().multiplyScalar(dist);
    camTargetGoal = target; camPosGoal = target.clone().add(curOffset);
  };

  // -------------------------------------------------------------------------
  // 12. POOLED RAIN & RAYCASTING + TOPOLOGY WORLD BUILDER
  // -------------------------------------------------------------------------
  const rainCount = 120;
  const rainData = Array.from({ length: rainCount }, (_, i) => ({ x: (hash2(i, 11) - 0.5) * 34, y: hash2(i, 13) * 18, z: (hash2(i, 17) - 0.5) * 34, speed: 13 + hash2(i, 19) * 4 }));
  const rainMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.025, 0.50, 0.025), new THREE.MeshBasicMaterial({ color: 0xc2dce4, transparent: true, opacity: 0.42 }), rainCount);
  rainMesh.visible = false; rainMesh.frustumCulled = false; scene.add(rainMesh);

  const raycaster = new THREE.Raycaster(), pointer = new THREE.Vector2();
  let downX = 0, downY = 0;
  function raycastTarget(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const unitHits = raycaster.intersectObjects(pickables, false);
    if (unitHits.length) { const ud = unitHits[0].object.userData; return { kind: "unit", key: ud.unitKey, role: ud.unitRole, slot: ud.workerSlot }; }
    const bldHits = raycaster.intersectObjects(buildingPickables, false);
    if (bldHits.length) return { kind: "building", id: bldHits[0].object.userData.buildingId };
    return null;
  }
  canvas.addEventListener("pointerdown", (e) => { downX = e.clientX; downY = e.clientY; });
  canvas.addEventListener("pointermove", (e) => {
    const hit = raycastTarget(e.clientX, e.clientY);
    wrap.classList.toggle("hover-unit", Boolean(hit));
    if (hit && hit.kind === "building") hoveredBuildingId = hit.id;
    else if (!hoveredTaskId) hoveredBuildingId = null;
  });
  canvas.addEventListener("pointerup", (e) => {
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
    const hit = raycastTarget(e.clientX, e.clientY);
    if (hit && hit.kind === "unit") onSelectUnit?.(hit.role, hit.slot, hit.key);
    else if (hit && hit.kind === "building") onSelectBuilding?.(hit.id);
    else onSelectEmpty?.();
  });

  // -------------------------------------------------------------------------
  // 12b. REBUILD WORLD FOR TOPOLOGY (Zero GPU Leaks, All 5 Procedural Worlds!)
  // -------------------------------------------------------------------------
  function buildTopologyBridge(parent, topo, b, stoneLanternSpots) {
    const dx = b.x1 - b.x0;
    const dz = b.z1 - b.z0;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len;
    const uz = dz / len;
    const px = -uz;
    const pz = ux;
    const rotY = Math.atan2(-dz, dx);

    const bg = new THREE.Group();
    bg.position.set(b.x0, 0, b.z0);
    bg.rotation.y = rotY;
    const halfW = b.halfWidth ?? (b.style === "stone" ? 1.02 : 0.88);
    const deckW = halfW * 1.88;
    const steps = Math.max(12, Math.min(36, Math.round(len * 2.6)));
    const stepLen = len / steps + 0.04;

    if (b.style === "stone") {
      const railOff = deckW * 0.47;
      const postStride = Math.max(3, Math.round(steps / 4));
      for (let i = 0; i < steps; i++) {
        const u = (i + 0.5) / steps;
        const lx = u * len;
        const y = b.yBase + Math.sin(u * Math.PI) * b.archH;
        const slab = new THREE.Mesh(new THREE.BoxGeometry(stepLen, 0.16, deckW), stoneWarmMat);
        slab.position.set(lx, y, 0);
        slab.castShadow = true;
        slab.receiveShadow = true;
        bg.add(slab);
        for (const sz of [-railOff, railOff]) {
          const parapet = new THREE.Mesh(new THREE.BoxGeometry(stepLen, 0.42, 0.14), stoneMat);
          parapet.position.set(lx, y + 0.26, sz);
          bg.add(parapet);
        }
        if (i === 0 || i === steps - 1 || i % postStride === 0) {
          for (const sz of [-railOff, railOff]) {
            const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.66, 0.18), stoneMat);
            post.position.set(lx, y + 0.37, sz);
            bg.add(post);
            if (i === 0 || i === steps - 1) {
              stoneLanternSpots.push({
                x: b.x0 + ux * lx + px * sz,
                y: y + 0.68,
                z: b.z0 + uz * lx + pz * sz,
              });
            } else {
              const cap = new THREE.Mesh(new THREE.SphereGeometry(0.11, 7, 5), stoneWarmMat);
              cap.position.set(lx, y + 0.74, sz);
              bg.add(cap);
            }
          }
        }
      }
      const abutH = Math.max(2.6, b.yBase - b.waterY + 1.2);
      for (const ax of [-0.14, len + 0.14]) {
        const abut = new THREE.Mesh(new THREE.BoxGeometry(0.74, abutH, deckW + 0.16), stoneMat);
        abut.position.set(ax, b.yBase - abutH * 0.5 + 0.08, 0);
        bg.add(abut);
      }
      if (len > 10.0) {
        for (const pu of [0.28, 0.50, 0.72]) {
          const plx = pu * len;
          const deckY = b.yBase + Math.sin(pu * Math.PI) * b.archH;
          const pierH = Math.max(2.2, deckY - (b.waterY - 0.9));
          const pier = new THREE.Mesh(new THREE.BoxGeometry(0.95, pierH, deckW * 0.88), stoneMat);
          pier.position.set(plx, deckY - pierH * 0.5 - 0.06, 0);
          pier.castShadow = true;
          bg.add(pier);
        }
      }
      const midY = b.yBase + b.archH;
      addLanternLightPool(topoRootGroup, (b.x0 + b.x1) * 0.5, midY + 0.05, (b.z0 + b.z1) * 0.5, 3.0);
    } else {
      const railOff = deckW * 0.46;
      for (let i = 0; i < steps; i++) {
        const u = (i + 0.5) / steps;
        const lx = u * len;
        const y = b.yBase + Math.sin(u * Math.PI) * b.archH;
        const plank = new THREE.Mesh(new THREE.BoxGeometry(stepLen * 0.92, 0.10, deckW), woodMat);
        plank.position.set(lx, y, 0);
        plank.castShadow = true;
        plank.receiveShadow = true;
        bg.add(plank);
        if (i % 3 === 0 || i === steps - 1) {
          for (const sz of [-railOff, railOff]) {
            const post = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.58, 0.10), woodDarkMat);
            post.position.set(lx, y + 0.30, sz);
            bg.add(post);
          }
        }
      }
      for (const side of [-1.1, 1.1]) {
        const slx = b.x1 + ux * 0.35 + px * side;
        const slz = b.z1 + uz * 0.35 + pz * side;
        const sly = topo.sampleSmoothTerrainHeight(slx, slz);
        if (sly >= b.waterY + 0.25) {
          stoneLanternSpots.push({ x: slx, y: sly, z: slz });
        }
      }
    }
    parent.add(bg);
  }

  function rebuildWorldForTopology(topo) {
    disposeTopoRoot();
    activeTopology = topo;

    // Ensure alias anchors exist for ambientLife (hearth smoke & dragonflies)
    const rc = topo.landmarks.restCourtyard;
    if (rc && !topo.landmarks.hearth) {
      topo.landmarks.hearth = { x: rc.x + 0.30, y: rc.y, z: rc.z + 0.80 };
    }
    if (topo.landmarks.harvestMonument && !topo.landmarks.harvest) {
      topo.landmarks.harvest = topo.landmarks.harvestMonument;
    }

    // Update dynamic topology-derived state
    activeVillagePlots = topo.villagePlots;
    activeStageCameras = topo.landmarks.cameraPresets;
    activeRestSlots = topo.landmarks.restSlots;
    activeHobbySpots = topo.landmarks.hobbySpots;
    activeRobotWaypoints = topo.landmarks.robotWaypoints;
    DEFAULT_CAM_POS.set(...activeStageCameras.all.pos);
    DEFAULT_CAM_TARGET.set(...activeStageCameras.all.target);

    watchtowerPos = topo.landmarks.watchtower;
    watchtowerDeckY = topo.sampleSmoothTerrainHeight(watchtowerPos.x, watchtowerPos.z) + 1.77;

    const b0 = topo.landmarks.bridges?.[0];
    if (b0) {
      const bdx = b0.x1 - b0.x0;
      const bdz = b0.z1 - b0.z0;
      const bLen = Math.hypot(bdx, bdz) || 1;
      reviewBridgeMid.set((b0.x0 + b0.x1) * 0.5, b0.yBase + b0.archH, (b0.z0 + b0.z1) * 0.5);
      reviewBridgeApproach.set(b0.x0 - (bdx / bLen) * 1.2, topo.sampleSmoothTerrainHeight(b0.x0, b0.z0), b0.z0 - (bdz / bLen) * 1.2);
    }

    if (rc) {
      const rcY = topo.sampleSmoothTerrainHeight(rc.x, rc.z);
      hearthFireLight.position.set(rc.x + 0.30, rcY + 1.0, rc.z + 0.80);
    }

    // Sync water shader sluice uniforms in place (zero allocations!)
    const sluices = topo.landmarks.waterSluicePositions || [];
    for (let i = 0; i < 5; i++) {
      const dst = waterUniforms.uSluicePos.value[i];
      const srcVec = sluices[i];
      if (dst && srcVec) dst.set(srcVec.x, srcVec.y, srcVec.z);
      else if (dst) dst.set(9999, -999, 9999);
    }

    // 1. Terrain Mesh
    terrainMesh = new THREE.Mesh(topo.buildTerrainGeometry(), terrainMat);
    terrainMesh.receiveShadow = true;
    terrainMesh.castShadow = true;
    freezeStatic(terrainMesh);
    topoRootGroup.add(terrainMesh);

    // 2. Water Mesh
    waterMesh = new THREE.Mesh(topo.buildWaterGeometry(), waterMat);
    freezeStatic(waterMesh);
    topoRootGroup.add(waterMesh);

    // 3. Instanced Rice Stalks & Bank Reeds
    riceStalks = topo.generateRiceStalks();
    stalkMesh = new THREE.InstancedMesh(sharedRiceTuftGeo, riceMat, Math.max(1, riceStalks.length));
    stalkMesh.receiveShadow = true;
    riceStalks.forEach((st, i) => {
      dummy.position.set(st.x, st.y, st.z);
      dummy.rotation.set(0, st.phase, 0);
      dummy.scale.set(1.04, st.h, 1.04);
      dummy.updateMatrix();
      stalkMesh.setMatrixAt(i, dummy.matrix);
    });
    stalkMesh.instanceMatrix.needsUpdate = true;
    freezeStatic(stalkMesh);
    topoRootGroup.add(stalkMesh);
    updateRiceColors();

    const reedSpots = topo.generateReedSpots();
    if (reedSpots.length) {
      reedMesh = new THREE.InstancedMesh(getBoxGeo(0.06, 1.0, 0.06), getMat(0xffffff), reedSpots.length * 2);
      const rcA = new THREE.Color(0x4b7854), rcB = new THREE.Color(0x6e9866);
      let ri = 0;
      for (const r of reedSpots) {
        for (let k = 0; k < 2; k++) {
          dummy.position.set(r.x + (k - 0.5) * 0.13, r.y + r.h * 0.5, r.z + (k - 0.5) * 0.10);
          dummy.rotation.set((r.seed - 0.5) * 0.22, r.seed * 6.28 + k, (k - 0.5) * 0.20);
          dummy.scale.set(1, r.h * (k === 0 ? 1 : 0.78), 1);
          dummy.updateMatrix();
          reedMesh.setMatrixAt(ri, dummy.matrix);
          tmpColor.copy(rcA).lerp(rcB, (r.seed + k * 0.3) % 1);
          reedMesh.setColorAt(ri, tmpColor);
          ri++;
        }
      }
      reedMesh.instanceMatrix.needsUpdate = true;
      if (reedMesh.instanceColor) reedMesh.instanceColor.needsUpdate = true;
      freezeStatic(reedMesh);
      topoRootGroup.add(reedMesh);
    }

    // 4. Static Landmarks (Bridges, Watchtower, Paifang, Rest Courtyard, Well, Bamboo Sluices, Lanterns)
    const staticEnvGroup = new THREE.Group();
    const hangingLanternSpots = [];
    const stoneLanternSpots = [];

    // 4a. Bamboo Irrigation Sluices derived from topo.landmarks.waterSluicePositions
    wfDrops = [];
    for (let i = 0; i < sluices.length; i++) {
      const sp = sluices[i];
      const nextSp = sluices[Math.min(i + 1, sluices.length - 1)];
      const prevSp = sluices[Math.max(i - 1, 0)];
      let dirX = nextSp.x - prevSp.x;
      let dirZ = nextSp.z - prevSp.z;
      const dLen = Math.hypot(dirX, dirZ);
      if (dLen > 0.1) { dirX /= dLen; dirZ /= dLen; }
      else { dirX = 0.65; dirZ = 0.76; }
      const angle = Math.atan2(dirX, dirZ);
      const sx = sp.x - dirX * 0.85;
      const sz = sp.z - dirZ * 0.85;
      const yTop = Math.max(sp.y + 0.58, topo.sampleSmoothTerrainHeight(sx, sz) + 0.18);
      const yBot = sp.y;

      const g = new THREE.Group();
      const trough = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 1.25, 7), bambooMat);
      trough.rotation.x = Math.PI / 2 + 0.18;
      trough.position.set(0, 0, 0.2);
      g.add(trough);
      for (const s of [-0.20, 0.20]) {
        const stilt = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.95, 5), bambooDarkMat);
        stilt.position.set(s, -0.38, 0.32);
        stilt.rotation.z = s * 0.75;
        g.add(stilt);
      }
      g.position.set(sx, yTop, sz);
      g.rotation.y = angle;
      staticEnvGroup.add(g);

      const spoutX = sx + Math.sin(angle) * 0.82;
      const spoutZ = sz + Math.cos(angle) * 0.82;
      for (let k = 0; k < 8; k++) {
        wfDrops.push({
          sx: spoutX, sz: spoutZ,
          dx: Math.sin(angle) * 0.58, dz: Math.cos(angle) * 0.58,
          yTop: yTop - 0.10, yBot,
          phase: k / 8,
          jitter: (hash2(k, sx) - 0.5) * 0.12,
        });
      }
    }
    if (wfDrops.length) {
      const dropMat = new THREE.MeshBasicMaterial({ color: 0xd8f3ee, transparent: true, opacity: 0.84 });
      dropMat.userData.ownedByTopo = true;
      wfDropMesh = new THREE.InstancedMesh(getBoxGeo(0.13, 0.18, 0.13), dropMat, wfDrops.length);
      wfDropMesh.frustumCulled = false;
      topoRootGroup.add(wfDropMesh);
    }

    // 4b. Fallback Ridge Pavilion at main village hall plot (hidden when hall_main occupied)
    defaultPavilionGroup = new THREE.Group();
    const hallPlot = activeVillagePlots.find((p) => p.id === "hall_main") || activeVillagePlots[0];
    if (hallPlot) {
      const py = topo.sampleSmoothTerrainHeight(hallPlot.x, hallPlot.z);
      defaultPavilionGroup.position.set(hallPlot.x, py, hallPlot.z);
      defaultPavilionGroup.rotation.y = hallPlot.facing || 0;
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(4.1, 0.42, 3.4), stoneMat);
      plinth.position.y = 0.21; plinth.castShadow = true; plinth.receiveShadow = true;
      defaultPavilionGroup.add(plinth);
      const body = new THREE.Mesh(new THREE.BoxGeometry(3.5, 1.85, 2.7), plasterMat);
      body.position.y = 1.34; body.castShadow = true;
      defaultPavilionGroup.add(body);
      for (const cx of [-1.72, 1.72]) {
        for (const cz of [-1.32, 1.32]) {
          const col = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.9, 0.18), redWoodMat);
          col.position.set(cx, 1.36, cz);
          defaultPavilionGroup.add(col);
        }
      }
      const win = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.68, 0.08), sharedWinMat);
      win.position.set(0, 1.38, 1.36);
      defaultPavilionGroup.add(win);
      addCurvedRoof(defaultPavilionGroup, 3.8, 3.0, 2.34, 0.92, true);
      addGroundAoDisc(defaultPavilionGroup, 0, 0, 0, 2.7, 2.3, true);
      mergeStaticGroup(defaultPavilionGroup);
      freezeStatic(defaultPavilionGroup);
      topoRootGroup.add(defaultPavilionGroup);
    }

    // 4c. Oriented Bridges (bridges[0..1])
    for (const b of (topo.landmarks.bridges || [])) {
      buildTopologyBridge(staticEnvGroup, topo, b, stoneLanternSpots);
    }

    // 4d. Owl-Judge Cliff Watchtower + Hanging Palace Lanterns + Harness Banners
    {
      const wx = watchtowerPos.x, wz = watchtowerPos.z, wy = topo.sampleSmoothTerrainHeight(wx, wz);
      const wt = new THREE.Group();
      wt.position.set(wx, wy, wz);
      const base = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.42, 2.35), stoneMat);
      base.position.y = 0.21; base.castShadow = true; base.receiveShadow = true; wt.add(base);
      for (const sx of [-0.90, 0.90]) {
        for (const sz of [-0.90, 0.90]) {
          const col = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.72, 0.16), redWoodMat);
          col.position.set(sx, 1.26, sz); col.castShadow = true; wt.add(col);
        }
      }
      const deck = new THREE.Mesh(new THREE.BoxGeometry(2.55, 0.14, 2.55), woodMat);
      deck.position.y = 1.70; deck.receiveShadow = true; wt.add(deck);
      for (const sx of [-0.84, 0.84]) {
        for (const sz of [-0.84, 0.84]) {
          const p2 = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.94, 0.14), woodDarkMat);
          p2.position.set(sx, 2.72, sz); wt.add(p2);
        }
      }
      addCurvedRoof(wt, 2.50, 2.50, 3.70, 0.78, false);
      staticEnvGroup.add(wt);
      addGroundAoDisc(topoRootGroup, wx, wy, wz, 1.9, 1.9, true);
      addLanternLightPool(topoRootGroup, wx, wy + 1.72, wz, 2.6);
      hangingLanternSpots.push({ x: wx - 1.15, y: wy + 3.46, z: wz + 1.15 });
      hangingLanternSpots.push({ x: wx + 1.15, y: wy + 3.46, z: wz + 1.15 });
    }

    // Helper for diegetic swaying Harness Silk Banners
    const addHarnessBanner = (bx, by, bz, rotY = 0, scale = 1.0) => {
      const bg = new THREE.Group();
      bg.position.set(bx, by, bz);
      bg.rotation.y = rotY;
      bg.scale.setScalar(scale);
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.50, 6), harnessTrimMat);
      rod.rotation.z = Math.PI / 2; bg.add(rod);
      const cloth = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.96, 0.028), harnessBannerMat);
      cloth.position.y = -0.50; bg.add(cloth);
      const hem = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.09, 0.036), harnessTrimMat);
      hem.position.y = -0.96; bg.add(hem);
      const emblem = new THREE.Mesh(new THREE.OctahedronGeometry(0.085, 0), harnessTrimMat);
      emblem.scale.set(1.0, 1.0, 0.35); emblem.position.set(0, -0.44, 0.024); bg.add(emblem);
      bg.userData.dynamic = true;
      topoRootGroup.add(bg);
      harnessBanners.push(bg);
    };

    // 4e. Grand Village Paifang Entrance Gate + Banners & Silk Lanterns
    {
      const pf = topo.landmarks.paifang;
      const px = pf.x, pz = pf.z, py = topo.sampleSmoothTerrainHeight(px, pz);
      const rotY = pf.rotY ?? Math.PI / 2;
      const pg = new THREE.Group();
      pg.position.set(px, py, pz);
      pg.rotation.y = rotY;
      for (const cx of [-1.75, -0.75, 0.75, 1.75]) {
        const tall = Math.abs(cx) < 1.0 ? 2.65 : 2.15;
        const plinth = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.34, 0.32), stoneMat);
        plinth.position.set(cx, 0.17, 0); pg.add(plinth);
        const col = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.11, tall, 7), redWoodMat);
        col.position.set(cx, 0.34 + tall * 0.5, 0); col.castShadow = true; pg.add(col);
      }
      const lintel = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.18, 0.22), woodDarkMat);
      lintel.position.y = 2.25; pg.add(lintel);
      const plaque = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.38, 0.12), slateMat);
      plaque.position.set(0, 2.55, 0.04); pg.add(plaque);
      addCurvedRoof(pg, 1.85, 0.72, 2.98, 0.44, false);
      addCurvedRoof(pg, 1.15, 0.60, 2.46, 0.34, false);
      staticEnvGroup.add(pg);
      addGroundAoDisc(topoRootGroup, px, py, pz, 1.8, 1.8, true);
      addLanternLightPool(topoRootGroup, px, py, pz, 3.0);

      const cosR = Math.cos(rotY), sinR = Math.sin(rotY);
      for (const off of [-1.25, 1.25]) {
        hangingLanternSpots.push({ x: px + off * cosR, y: py + 2.12, z: pz - off * sinR });
      }
      for (const off of [-1.85, 1.85]) {
        addHarnessBanner(px + off * cosR, py + 2.08, pz - off * sinR, rotY, 1.0);
      }
      const wyTop = topo.sampleSmoothTerrainHeight(watchtowerPos.x, watchtowerPos.z);
      addHarnessBanner(watchtowerPos.x - 1.05, wyTop + 3.45, watchtowerPos.z + 0.95, 0.4, 0.72);
      addHarnessBanner(watchtowerPos.x + 1.05, wyTop + 3.45, watchtowerPos.z + 0.95, -0.4, 0.72);
    }

    // 4f. Unified Courtyard Rest Inn (Siheyuan 客栈小院)
    if (rc) {
      const hx = rc.x, hz = rc.z, hy = topo.sampleSmoothTerrainHeight(hx, hz);
      const hg = new THREE.Group();
      hg.position.set(hx, hy, hz);
      const addCourtyardWall = (x0, z0, x1, z1, h = 1.18) => {
        const len = Math.hypot(x1 - x0, z1 - z0);
        const wg = new THREE.Group();
        wg.position.set((x0 + x1) * 0.5, 0, (z0 + z1) * 0.5);
        wg.rotation.y = Math.atan2(x1 - x0, z1 - z0);
        const plinth = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.30, len + 0.16), stoneMat);
        plinth.position.y = 0.15; wg.add(plinth);
        const body = new THREE.Mesh(new THREE.BoxGeometry(0.22, h, len + 0.08), plasterMat);
        body.position.y = 0.30 + h * 0.5; body.castShadow = true; body.receiveShadow = true; wg.add(body);
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.12, len + 0.22), slateMat);
        cap.position.y = 0.30 + h + 0.06; wg.add(cap);
        hg.add(wg);
      };

      const courtyardFloor = new THREE.Mesh(new THREE.BoxGeometry(6.85, 0.12, 6.55), stoneWarmMat);
      courtyardFloor.position.set(0.0, 0.06, -0.45); courtyardFloor.receiveShadow = true; hg.add(courtyardFloor);
      const kangBase = new THREE.Mesh(new THREE.BoxGeometry(5.20, 0.56, 3.25), stoneMat);
      kangBase.position.set(0.0, 0.28, -2.20); kangBase.castShadow = true; kangBase.receiveShadow = true; hg.add(kangBase);
      const stepBoard = new THREE.Mesh(new THREE.BoxGeometry(4.80, 0.20, 0.42), woodMat);
      stepBoard.position.set(0.0, 0.10, -0.42); hg.add(stepBoard);

      for (const mx of [-1.60, 0.0, 1.60]) {
        const matMesh = new THREE.Mesh(new THREE.BoxGeometry(1.34, 0.08, 2.25), strawRoofMat);
        matMesh.position.set(mx, 0.60, -2.02); hg.add(matMesh);
        const blanket = new THREE.Mesh(new THREE.BoxGeometry(1.22, 0.06, 1.05), fabricIndigoMat);
        blanket.position.set(mx, 0.65, -1.52); hg.add(blanket);
        const pillow = new THREE.Mesh(new THREE.BoxGeometry(0.70, 0.16, 0.30), fabricIndigoMat);
        pillow.position.set(mx, 0.70, -2.95); hg.add(pillow);
      }

      for (const cx of [-2.45, 0.0, 2.45]) {
        for (const cz of [-3.74, -0.68]) {
          if (cx === 0.0 && cz > -1.0) continue;
          const col = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.15, 0.16), redWoodMat);
          col.position.set(cx, 1.60, cz); col.castShadow = true; hg.add(col);
        }
      }
      const backWall = new THREE.Mesh(new THREE.BoxGeometry(5.15, 2.05, 0.18), plasterWarmMat);
      backWall.position.set(0.0, 1.56, -3.85); backWall.castShadow = true; hg.add(backWall);
      for (const sx of [-2.54, 2.54]) {
        const sideWall = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.32, 2.50), plasterWarmMat);
        sideWall.position.set(sx, 1.20, -2.56); hg.add(sideWall);
      }
      addCurvedRoof(hg, 5.45, 3.45, 2.68, 0.80, false);

      addCourtyardWall(-3.35, -2.20, -2.55, -2.20, 1.18);
      addCourtyardWall(2.55, -2.20, 3.35, -2.20, 1.18);
      addCourtyardWall(-3.35, -2.20, -3.35, 2.75, 1.18);
      addCourtyardWall(-3.35, 2.75, -1.25, 2.75, 1.02);
      addCourtyardWall(1.25, 2.75, 3.35, 2.75, 1.02);
      for (const gx of [-1.25, 1.25]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.38, 1.62, 0.38), stoneMat);
        post.position.set(gx, 0.81, 2.75); post.castShadow = true; hg.add(post);
        const cap = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.22, 4), slateMat);
        cap.rotation.y = Math.PI / 4; cap.position.set(gx, 1.72, 2.75); hg.add(cap);
      }
      addCourtyardWall(3.35, -2.20, 3.35, -0.55, 1.18);
      addCourtyardWall(3.35, 2.05, 3.35, 2.75, 1.18);

      const moonGate = new THREE.Group();
      moonGate.position.set(3.35, 0.0, 0.75);
      moonGate.rotation.y = Math.PI / 2;
      for (const sx of [-1.02, 1.02]) {
        const side = new THREE.Mesh(new THREE.BoxGeometry(0.76, 1.98, 0.28), plasterMat);
        side.position.set(sx, 0.99, 0); side.castShadow = true; moonGate.add(side);
      }
      const mgLintel = new THREE.Mesh(new THREE.BoxGeometry(2.80, 0.34, 0.30), plasterMat);
      mgLintel.position.y = 1.94; moonGate.add(mgLintel);
      const mgRing = new THREE.Mesh(new THREE.TorusGeometry(0.76, 0.10, 8, 22), stoneMat);
      mgRing.position.y = 1.04; moonGate.add(mgRing);
      const mgRoof = new THREE.Mesh(new THREE.BoxGeometry(3.05, 0.16, 0.56), slateMat);
      mgRoof.position.y = 2.18; moonGate.add(mgRoof);
      hg.add(moonGate);

      const fireRing = new THREE.Mesh(new THREE.TorusGeometry(0.48, 0.10, 7, 14), stoneMat);
      fireRing.rotation.x = Math.PI / 2; fireRing.position.set(0.30, 0.16, 0.80); hg.add(fireRing);
      for (const rotY of [0.4, -0.55, 1.35]) {
        const log = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.07, 0.74, 6), woodDarkMat);
        log.rotation.z = Math.PI / 2; log.rotation.y = rotY; log.position.set(0.30, 0.18, 0.80); hg.add(log);
      }
      const embers = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.34, 6), palaceLanternCoreMat);
      embers.position.set(0.30, 0.33, 0.80); hg.add(embers);

      const stove = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.74, 1.30), stoneMat);
      stove.position.set(-2.55, 0.42, 0.85); stove.castShadow = true; hg.add(stove);
      const wok = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.24, 0.18, 10), slateMat);
      wok.position.set(-2.55, 0.84, 0.85); hg.add(wok);
      const steamer = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 0.32, 10), strawRoofMat);
      steamer.position.set(-2.55, 1.06, 0.85); hg.add(steamer);

      staticEnvGroup.add(hg);
      addGroundAoDisc(topoRootGroup, hx, hy, hz - 0.6, 4.2, 3.8, true);
      addLanternLightPool(topoRootGroup, hx + 0.30, hy + 0.14, hz + 0.80, 4.0);
      hangingLanternSpots.push({ x: hx - 2.45, y: hy + 2.42, z: hz - 0.68 });
      hangingLanternSpots.push({ x: hx + 2.45, y: hy + 2.42, z: hz - 0.68 });
    }

    // 4g. Village Well & Grain Yard
    {
      const ws = topo.landmarks.wellSquare;
      const wx = ws.x - 0.6, wz = ws.z, wy = topo.sampleSmoothTerrainHeight(wx, wz);
      const wg = new THREE.Group();
      wg.position.set(wx, wy, wz);
      const curb = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.60, 0.52, 10), stoneMat);
      curb.position.y = 0.26; curb.castShadow = true; wg.add(curb);
      for (const sx of [-0.52, 0.52]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.10, 1.35, 0.10), woodDarkMat);
        post.position.set(sx, 0.85, 0); wg.add(post);
      }
      addCurvedRoof(wg, 1.25, 0.92, 1.56, 0.34, false);
      for (const [jx, jz, sc] of [[1.15, 0.45, 1.0], [1.60, 0.20, 0.82], [1.40, -0.25, 0.9]]) {
        const jar = new THREE.Mesh(new THREE.CylinderGeometry(0.14 * sc, 0.18 * sc, 0.42 * sc, 8), clayJarMat);
        jar.position.set(jx, 0.21 * sc, jz); wg.add(jar);
      }
      staticEnvGroup.add(wg);
      const lx = ws.x + 1.8, lz = ws.z + 0.2;
      stoneLanternSpots.push({ x: lx, y: topo.sampleSmoothTerrainHeight(lx, lz), z: lz });
    }

    mergeStaticGroup(staticEnvGroup);
    freezeStatic(staticEnvGroup);
    topoRootGroup.add(staticEnvGroup);

    // 4h. Instanced Traditional Chinese Lanterns (Silk Palace Denglong + Stone Shidenglong)
    if (hangingLanternSpots.length) {
      const capGeo = new THREE.CylinderGeometry(0.14, 0.14, 0.44, 8);
      const coreGeo = new THREE.SphereGeometry(0.18, 10, 8);
      coreGeo.scale(1.0, 1.28, 1.0);
      const frameMesh = new THREE.InstancedMesh(capGeo, redWoodMat, hangingLanternSpots.length);
      const coreMesh = new THREE.InstancedMesh(coreGeo, palaceLanternCoreMat, hangingLanternSpots.length);
      hangingLanternSpots.forEach((sp, i) => {
        dummy.position.set(sp.x, sp.y - 0.16, sp.z);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        frameMesh.setMatrixAt(i, dummy.matrix);
        coreMesh.setMatrixAt(i, dummy.matrix);
      });
      frameMesh.instanceMatrix.needsUpdate = true;
      coreMesh.instanceMatrix.needsUpdate = true;
      frameMesh.frustumCulled = false;
      coreMesh.frustumCulled = false;
      freezeStatic(frameMesh);
      freezeStatic(coreMesh);
      topoRootGroup.add(frameMesh);
      topoRootGroup.add(coreMesh);
    }

    if (stoneLanternSpots.length) {
      const postGeo = new THREE.CylinderGeometry(0.09, 0.13, 0.58, 6);
      postGeo.translate(0, 0.29, 0);
      const roofGeo = new THREE.ConeGeometry(0.24, 0.18, 4);
      roofGeo.rotateY(Math.PI / 4);
      roofGeo.translate(0, 0.84, 0);
      const coreGeo = new THREE.BoxGeometry(0.18, 0.24, 0.18);
      coreGeo.translate(0, 0.64, 0);

      const stPostMesh = new THREE.InstancedMesh(postGeo, stoneMat, stoneLanternSpots.length);
      const stRoofMesh = new THREE.InstancedMesh(roofGeo, slateMat, stoneLanternSpots.length);
      const stCoreMesh = new THREE.InstancedMesh(coreGeo, stoneLanternCoreMat, stoneLanternSpots.length);
      stoneLanternSpots.forEach((sp, i) => {
        dummy.position.set(sp.x, sp.y, sp.z);
        dummy.rotation.set(0, i * 0.7, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        stPostMesh.setMatrixAt(i, dummy.matrix);
        stRoofMesh.setMatrixAt(i, dummy.matrix);
        stCoreMesh.setMatrixAt(i, dummy.matrix);
        addLanternLightPool(topoRootGroup, sp.x, sp.y, sp.z, 1.85);
      });
      [stPostMesh, stRoofMesh, stCoreMesh].forEach((m) => {
        m.instanceMatrix.needsUpdate = true;
        m.frustumCulled = false;
        freezeStatic(m);
        topoRootGroup.add(m);
      });
    }

    // 4i. Milestone Ceremonial Jade Lantern Ring around Pagoda Pad (r=1.82 clears Harvest Pagoda plinth!)
    milestonePagodaGroup = new THREE.Group();
    if (topo.landmarks.pagoda) {
      const pgPos = topo.landmarks.pagoda;
      const py = topo.sampleSmoothTerrainHeight(pgPos.x, pgPos.z);
      milestonePagodaGroup.position.set(pgPos.x, py, pgPos.z);
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
        const px = Math.cos(a) * 1.82, pz = Math.sin(a) * 1.82;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.76, 0.18), stoneMat);
        post.position.set(px, 0.38, pz); milestonePagodaGroup.add(post);
        const orb = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.24, 0.20), testLanternMat);
        orb.position.set(px, 0.88, pz); milestonePagodaGroup.add(orb);
        const cap = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.16, 4), slateMat);
        cap.rotation.y = Math.PI / 4; cap.position.set(px, 1.08, pz); milestonePagodaGroup.add(cap);
      }
      mergeStaticGroup(milestonePagodaGroup);
      freezeStatic(milestonePagodaGroup);
      milestonePagodaGroup.visible = (world.baselineTestCount || 0) >= 25;
      topoRootGroup.add(milestonePagodaGroup);
    }

    milestoneLotusGroup = new THREE.Group();
    {
      const zones = topo.landmarks.koiZones || [];
      for (let i = 0; i < zones.length; i++) {
        const z = zones[i];
        const wy = (z.waterY ?? -0.18) + 0.04;
        for (let k = 0; k < 2; k++) {
          const ang = i * 2.1 + k * 2.6;
          const lx = (z.cx ?? z.x ?? 0) + Math.cos(ang) * (z.rx ?? 0.9) * 0.45;
          const lz = (z.cz ?? z.z ?? 0) + Math.sin(ang) * (z.rz ?? 0.9) * 0.45;
          const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.04, 10), lotusPadMat);
          pad.position.set(lx, wy, lz); milestoneLotusGroup.add(pad);
          const fl = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.16, 6), lotusPetalMat);
          fl.position.set(lx, wy + 0.09, lz); milestoneLotusGroup.add(fl);
        }
      }
      mergeStaticGroup(milestoneLotusGroup);
      freezeStatic(milestoneLotusGroup);
      milestoneLotusGroup.visible = (world.baselineTestCount || 0) >= 50;
      topoRootGroup.add(milestoneLotusGroup);
    }

    // 5. Botanical Foliage (Pines, Plums, Willows, Calligraphic Bamboo) from topo.generateFoliageLayout()
    const foliageLayout = topo.generateFoliageLayout();
    const foliageGroup = new THREE.Group();

    for (const p of (foliageLayout.pines || [])) {
      const py = topo.sampleSmoothTerrainHeight(p.x, p.z);
      const g = new THREE.Group();
      g.position.set(p.x, py, p.z); g.rotation.y = p.rotY || 0; g.scale.setScalar(p.scale || 1.0);
      const lower = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.18, 1.45, 7), pineBarkMat);
      lower.position.set(0, 0.70, 0); lower.rotation.z = 0.18; lower.castShadow = true; g.add(lower);
      const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.11, 1.35, 6), pineBarkMat);
      upper.position.set(-0.22, 1.92, 0.08); upper.rotation.z = -0.22; g.add(upper);
      const branch = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.065, 1.15, 5), pineBarkMat);
      branch.position.set(0.38, 1.78, -0.05); branch.rotation.z = -1.18; g.add(branch);
      for (const pd of [
        { x: 0.05, y: 2.55, z: 0.04, r: 1.02, h: 0.28, mat: pineDeepMat },
        { x: 0.82, y: 2.02, z: -0.08, r: 0.82, h: 0.24, mat: pineMidMat },
        { x: -0.62, y: 2.25, z: 0.25, r: 0.74, h: 0.22, mat: pineMidMat },
        { x: 0.14, y: 2.86, z: -0.06, r: 0.64, h: 0.20, mat: pineMidMat },
      ]) {
        const disc = new THREE.Mesh(new THREE.CylinderGeometry(pd.r * 0.74, pd.r, pd.h, 9), pd.mat);
        disc.position.set(pd.x, pd.y, pd.z); disc.castShadow = true; g.add(disc);
      }
      foliageGroup.add(g);
    }

    for (const pl of (foliageLayout.plums || [])) {
      const ty = topo.sampleSmoothTerrainHeight(pl.x, pl.z);
      const g = new THREE.Group();
      g.position.set(pl.x, ty, pl.z); g.rotation.y = pl.rotY || 0; g.scale.setScalar(pl.scale || 1.0);
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.12, 1.45, 6), pineBarkMat);
      trunk.position.y = 0.70; trunk.rotation.z = 0.16; trunk.castShadow = true; g.add(trunk);
      const b1 = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.065, 0.95, 5), pineBarkMat);
      b1.position.set(0.32, 1.38, 0.06); b1.rotation.z = -0.85; g.add(b1);
      for (const [cx, cy, cz, r, h, mat] of [
        [0.02, 1.75, 0.0, 0.66, 0.28, plumIvoryMat],
        [0.62, 1.56, 0.14, 0.50, 0.24, plumBlushMat],
        [-0.44, 1.54, -0.18, 0.48, 0.24, plumIvoryMat],
        [0.12, 2.02, -0.08, 0.42, 0.20, plumIvoryMat],
      ]) {
        const puff = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.72, r, h, 8), mat);
        puff.position.set(cx, cy, cz); g.add(puff);
      }
      foliageGroup.add(g);
    }

    for (const wl of (foliageLayout.willows || [])) {
      const wy = topo.sampleSmoothTerrainHeight(wl.x, wl.z);
      const g = new THREE.Group();
      g.position.set(wl.x, wy, wl.z); g.scale.setScalar(wl.scale || 1.0);
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.17, 1.85, 7), pineBarkMat);
      trunk.position.y = 0.92; trunk.rotation.z = 0.12; trunk.castShadow = true; g.add(trunk);
      const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 1.10, 0.50, 9), pineMidMat);
      crown.position.set(-0.12, 2.02, 0); g.add(crown);
      for (let k = 0; k < 7; k++) {
        const a = (k / 7) * Math.PI * 2;
        const strand = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.015, 1.22, 4), bambooMat);
        strand.position.set(-0.12 + Math.cos(a) * 0.78, 1.34, Math.sin(a) * 0.78); g.add(strand);
      }
      foliageGroup.add(g);
    }

    mergeStaticGroup(foliageGroup);
    freezeStatic(foliageGroup);
    topoRootGroup.add(foliageGroup);

    const bambooPositions = foliageLayout.bamboos || [];
    const bamPoles = [], bamLeaves = [];
    bambooPositions.forEach(([bx, bz], idx) => {
      const by = topo.sampleSmoothTerrainHeight(bx, bz);
      const count = 4 + (idx % 3);
      for (let k = 0; k < count; k++) {
        const ox = (hash2(idx * 3 + k, 1.7) - 0.5) * 1.1;
        const oz = (hash2(idx * 3 + k, 4.3) - 0.5) * 1.1;
        const h = 2.4 + hash2(idx, k) * 1.85;
        bamPoles.push({ x: bx + ox, y: by, z: bz + oz, h, lx: (hash2(k, idx) - 0.5) * 0.12, lz: (hash2(idx, k + 5) - 0.5) * 0.12, tint: hash2(idx + k, 9) });
        for (let l = 0; l < 2; l++) {
          bamLeaves.push({ x: bx + ox + (l - 0.5) * 0.24, y: by + h - 0.30 + l * 0.24, z: bz + oz + (l % 2 - 0.5) * 0.20, rotY: l * 1.4 + idx, tint: hash2(k, l + idx) });
        }
      }
    });
    if (bamPoles.length) {
      const bamPoleGeo = new THREE.CylinderGeometry(0.048, 0.068, 1.0, 5);
      bamPoleGeo.translate(0, 0.5, 0);
      const bamPoleMesh = new THREE.InstancedMesh(bamPoleGeo, getMat(0xffffff), bamPoles.length);
      const bpA = new THREE.Color(0x4b744d), bpB = new THREE.Color(0x699363);
      bamPoles.forEach((p, i) => {
        dummy.position.set(p.x, p.y, p.z); dummy.rotation.set(p.lx, 0, p.lz); dummy.scale.set(1, p.h, 1); dummy.updateMatrix();
        bamPoleMesh.setMatrixAt(i, dummy.matrix);
        bamPoleMesh.setColorAt(i, tmpColor.copy(bpA).lerp(bpB, p.tint));
      });
      bamPoleMesh.instanceMatrix.needsUpdate = true;
      if (bamPoleMesh.instanceColor) bamPoleMesh.instanceColor.needsUpdate = true;
      freezeStatic(bamPoleMesh);
      topoRootGroup.add(bamPoleMesh);
    }
    if (bamLeaves.length) {
      const bamLeafMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.28, 0.42, 0.12, 6), getMat(0xffffff), bamLeaves.length);
      const blA = new THREE.Color(0x437455), blB = new THREE.Color(0x61916a);
      bamLeaves.forEach((lf, i) => {
        dummy.position.set(lf.x, lf.y, lf.z); dummy.rotation.set(0.12, lf.rotY, 0.08); dummy.scale.set(1, 1, 0.72); dummy.updateMatrix();
        bamLeafMesh.setMatrixAt(i, dummy.matrix);
        bamLeafMesh.setColorAt(i, tmpColor.copy(blA).lerp(blB, lf.tint));
      });
      bamLeafMesh.instanceMatrix.needsUpdate = true;
      if (bamLeafMesh.instanceColor) bamLeafMesh.instanceColor.needsUpdate = true;
      freezeStatic(bamLeafMesh);
      topoRootGroup.add(bamLeafMesh);
    }

    // 6. Distant Topology Backdrop (Karst / Caldera Rim / Canyon Mesas / Sea-Stacks)
    karstGroup = topo.buildDistantBackdrop(karstBandMats, getMat);
    freezeStatic(karstGroup);
    topoRootGroup.add(karstGroup);

    // 7. Unbounded Evolving Golden Harvest Monument
    harvestMonument = createHarvestMonument({
      scene,
      topology: topo,
      materials: sharedMats,
      getMat,
      shadowRefresh: () => { renderer.shadowMap.needsUpdate = true; },
    });
    harvestAnchorPos.copy(harvestMonument.anchorPos);

    // 8. Living Ambient Interactions (Koi, Cranes, Dragonflies, Petals/Fireflies, Waterwheel, Shishi-Odoshi, Sampan, Smoke, Sparks)
    ambientLife = createAmbientLife({
      scene,
      topology: topo,
      materials: sharedMats,
      getMat,
    });

    // 9. Reposition Seed/Review Sacks & Harvest Sky Lanterns
    repositionSacksForTopology(topo);
    refreshSkyLanternSeeds(topo);

    // 10. Re-seat Codebase Village Buildings onto new Topology Plots
    stickyPlotById.clear();
    if (world.villageData) {
      rebuildVillage(world.villageData);
    } else if (defaultPavilionGroup) {
      defaultPavilionGroup.visible = true;
    }

    // 11. Relocate all Robots onto the new Topology's Waypoints & Hobby Spots
    const rw = activeRobotWaypoints || {};
    for (const r of Object.values(robots)) {
      const roleWps = rw[r.baseRole];
      if (Array.isArray(roleWps) && roleWps.length) {
        const shift = (r.workerSlot || 1) - 1;
        r.def.waypoints = roleWps.map((_, idx) => roleWps[(idx + shift) % roleWps.length]);
        r.def.start = r.def.waypoints[0];
      }
      r.wpIdx = 0;
      let sx = r.def.start[0];
      let sz = r.def.start[1];
      if (r.baseRole === "implementer" && activeHobbySpots.length) {
        r.hobbyIdx = ((r.workerSlot || 1) - 1) % activeHobbySpots.length;
        sx = activeHobbySpots[r.hobbyIdx].x;
        sz = activeHobbySpots[r.hobbyIdx].z;
      }
      const sy = r.baseRole === "judge" ? watchtowerDeckY : topo.getWalkY(sx, sz);
      r.root.position.set(sx, sy, sz);
    }

    // 12. Sync Harvest Count, Mood & Art Style
    const curStyle = artEngine.getActiveStyle();
    const totalMerged = world.mergedCount || 0;
    prevMergedCount = totalMerged;
    harvestMonument.setHarvestCount(totalMerged, { celebrate: false });
    harvestMonument.setMood(lastMoodKey, curStyle);
    ambientLife.setMergedCount(totalMerged);
    ambientLife.setMood(lastMoodKey, curStyle);
    world.onMilestonesChanged();
    renderer.shadowMap.needsUpdate = true;
  }

  // -------------------------------------------------------------------------
  // 13. PERF CONTROLS, ART DIRECTIONS & TOPOLOGY OVERRIDES
  // -------------------------------------------------------------------------
  let ecoMode = false, motionPaused = prefersReducedMotion, parityTick = 0, lastMoodKey = "morning";
  let needsOneStaticFrame = true;
  let prevFrameNowMs = 0;

  world.setEcoMode = (v) => { ecoMode = Boolean(v); };
  world.setMotionPaused = (v) => { motionPaused = Boolean(v); };
  world.isMotionPaused = () => motionPaused;
  world.getPerfStats = () => ({
    ...perfGov.getStats(),
    eco: ecoMode,
    style: artEngine.getActiveStyle(),
    topology: activeTopology.id,
    topologyLabel: activeTopology.label,
  });

  function syncAuxiliaryAtmosphere(atmo, lerpFactor) {
    if (!atmo) return;
    const snap = lerpFactor >= 0.999;
    if (snap) {
      valleyMistUniforms.uInnerColor.value.copy(atmo.valleyInner);
      valleyMistUniforms.uOuterColor.value.copy(atmo.valleyOuter);
      karstBandMats.near.color.copy(atmo.karstNear);
      karstBandMats.mid.color.copy(atmo.karstMid);
      karstBandMats.far.color.copy(atmo.karstFar);
      mistRibbonUniforms.uColor.value.copy(atmo.mistCol);
      mistRibbonUniforms.uOpacity.value = atmo.mistOp;
      for (const wm of windowGlowMats) wm.emissiveIntensity = atmo.winEmissive;
      for (const dm of lanternGlowDecals) dm.opacity = atmo.decalOp;
      hearthFireLight.intensity = atmo.hearthGlow;
    } else {
      valleyMistUniforms.uInnerColor.value.lerp(atmo.valleyInner, lerpFactor);
      valleyMistUniforms.uOuterColor.value.lerp(atmo.valleyOuter, lerpFactor);
      karstBandMats.near.color.lerp(atmo.karstNear, lerpFactor);
      karstBandMats.mid.color.lerp(atmo.karstMid, lerpFactor);
      karstBandMats.far.color.lerp(atmo.karstFar, lerpFactor);
      mistRibbonUniforms.uColor.value.lerp(atmo.mistCol, lerpFactor);
      mistRibbonUniforms.uOpacity.value += (atmo.mistOp - mistRibbonUniforms.uOpacity.value) * lerpFactor;
      for (const wm of windowGlowMats) wm.emissiveIntensity += (atmo.winEmissive - wm.emissiveIntensity) * lerpFactor;
      for (const dm of lanternGlowDecals) dm.opacity += (atmo.decalOp - dm.opacity) * lerpFactor;
    }
  }

  world.setArtStyle = (styleId) => {
    const found = ART_DIRECTIONS.find((d) => d.id === styleId);
    if (!found) return artEngine.getActiveStyle();
    const atmo = artEngine.applyStyle(found.id, { moodKey: lastMoodKey, biome: activeBiome, immediate: true });
    syncAuxiliaryAtmosphere(atmo, 1.0);
    harvestMonument?.setMood(lastMoodKey, found.id);
    ambientLife?.setMood(lastMoodKey, found.id);
    try { localStorage.setItem("rice_paddy_art_style", found.id); } catch (_) {}
    needsOneStaticFrame = true;
    return found.id;
  };
  world.getArtStyle = () => artEngine.getActiveStyle();
  world.getArtDirections = () => ART_DIRECTIONS;

  world.setTopologyOverride = (topoIdOrNull) => {
    if (!topoIdOrNull || topoIdOrNull === "auto") {
      topologyOverride = null;
      const nextTopo = createTopology(activeThemeRepo || "rice-paddy");
      rebuildWorldForTopology(nextTopo);
    } else {
      const valid = TOPOLOGY_LIST.some((t) => t.id === topoIdOrNull);
      if (!valid) return world.getTopologyInfo();
      topologyOverride = topoIdOrNull;
      const nextTopo = createTopology(activeThemeRepo || "rice-paddy", { forceId: topoIdOrNull });
      rebuildWorldForTopology(nextTopo);
    }
    camTargetGoal = new THREE.Vector3(...activeStageCameras.all.target);
    camPosGoal = new THREE.Vector3(...activeStageCameras.all.pos);
    needsOneStaticFrame = true;
    return world.getTopologyInfo();
  };
  world.getTopologyInfo = () => ({
    id: activeTopology.id,
    autoId: pickTopologyForRepo(activeThemeRepo || "rice-paddy").topologyId,
    label: activeTopology.label,
    subtitle: activeTopology.subtitle,
    override: topologyOverride,
  });
  world.getTopologies = () => TOPOLOGY_LIST;
  world.setPreviewHarvestCount = (n) => {
    if (n === null || n === undefined) {
      world._previewHarvestCount = null;
      return world.mergedCount;
    }
    const next = Math.max(0, Math.floor(Number(n) || 0));
    world._previewHarvestCount = next;
    world.mergedCount = next;
    world.onCountsChanged();
    needsOneStaticFrame = true;
    return next;
  };

  // -------------------------------------------------------------------------
  // 13b. PER-REPO PROCEDURAL BIOMES & LIVE HARNESS VISUAL ACCENTS
  // -------------------------------------------------------------------------
  const REPO_BIOMES = [
    {
      name: "spring_longji", label: "Spring Longji",
      terrainTint: 0xffffff, pineDeep: 0x345748, pineMid: 0x496f5b, blossomA: 0xeee6da, blossomB: 0xe2ceca, roof: 0x2f3a3f,
      riceFresh: 0x5a9561, riceLush: 0x7ca96c,
      skyTop: 0x7ca2a6, skyMid: 0xc5dbd6, skyBot: 0xdce8e2, fog: 0xdce8e2,
      waterSky: 0xd2e5df, waterShallow: 0x6da6a0, waterDeep: 0x3f757b, karstNear: 0xffffff, karstMid: 0xf5faf8, karstFar: 0xecf5f4,
    },
    {
      name: "autumn_maple", label: "Autumn Maple",
      terrainTint: 0xf6e6c8, pineDeep: 0x5c5b34, pineMid: 0x8f7438, blossomA: 0xc94f32, blossomB: 0xe08e3c, roof: 0x3a322e,
      riceFresh: 0x999d4b, riceLush: 0xc8aa52,
      skyTop: 0x7b93a0, skyMid: 0xdcd2be, skyBot: 0xe8dec8, fog: 0xe6dbc4,
      waterSky: 0xe2d6c0, waterShallow: 0x7ca08e, waterDeep: 0x466d6c, karstNear: 0xf8ebda, karstMid: 0xf2e3d0, karstFar: 0xeee0ce,
    },
    {
      name: "winter_shuimo", label: "Winter Shuimo",
      terrainTint: 0xe5f0f2, pineDeep: 0x2b4b4c, pineMid: 0x486b6c, blossomA: 0xd44642, blossomB: 0xf4e8e8, roof: 0xd8e2e6,
      riceFresh: 0x688c7e, riceLush: 0x88aa9c,
      skyTop: 0x7e96a8, skyMid: 0xcad8e2, skyBot: 0xe2ebf0, fog: 0xdfe9ee,
      waterSky: 0xd8e6ee, waterShallow: 0x6d99a8, waterDeep: 0x3f657a, karstNear: 0xf2f7fa, karstMid: 0xe9f1f6, karstFar: 0xe4eef4,
    },
    {
      name: "bamboo_gorge", label: "Bamboo Gorge",
      terrainTint: 0xe4f5ea, pineDeep: 0x224c3e, pineMid: 0x377058, blossomA: 0xe6f2e2, blossomB: 0xc8e4d0, roof: 0x26353a,
      riceFresh: 0x458e58, riceLush: 0x67a86b,
      skyTop: 0x61929c, skyMid: 0xb2d4d2, skyBot: 0xd0e6e0, fog: 0xd0e5df,
      waterSky: 0xc4e2dc, waterShallow: 0x529b94, waterDeep: 0x2b646c, karstNear: 0xe6f5f2, karstMid: 0xddf0ee, karstFar: 0xd8ecea,
    },
    {
      name: "terracotta_dusk", label: "Terracotta Highlands",
      terrainTint: 0xf5e5d8, pineDeep: 0x435c47, pineMid: 0x667c54, blossomA: 0xf2c8c4, blossomB: 0xe6a8a2, roof: 0x423634,
      riceFresh: 0x6f9658, riceLush: 0x9ab066,
      skyTop: 0x8c8a9e, skyMid: 0xdec8c0, skyBot: 0xecdcd2, fog: 0xeadad0,
      waterSky: 0xe6d4cc, waterShallow: 0x769f9c, waterDeep: 0x486e78, karstNear: 0xf6e6dc, karstMid: 0xf2dfd6, karstFar: 0xf0dcd4,
    },
  ];

  const HARNESS_THEMES = {
    agy:      { banner: 0x3b7ea1, trim: 0x82ddd0, lantern: 0x88dfd4, emissive: 0x3696a6 },
    claude:   { banner: 0xd97757, trim: 0xf5c878, lantern: 0xf8b96a, emissive: 0xe87b2e },
    codex:    { banner: 0x10a37f, trim: 0xd8f0e6, lantern: 0x7be0b8, emissive: 0x1e8c68 },
    pi:       { banner: 0xc43c2c, trim: 0xe2b44f, lantern: 0xf8b064, emissive: 0xdf6628 },
    opencode: { banner: 0x6e5ba8, trim: 0xdad4f0, lantern: 0xdfd0f8, emissive: 0x7d65b8 },
    mock:     { banner: 0x5c7c72, trim: 0xd8d2be, lantern: 0xf8b96a, emissive: 0xe87b2e },
  };

  let activeThemeRepo = "";
  let activeThemeHarness = "";
  let activeBiome = REPO_BIOMES[0];

  world.setRepoTheme = (repoName, harnessName) => {
    const rKey = String(repoName || "").trim();
    const hKey = String(harnessName || "pi").trim().toLowerCase();

    if (rKey && rKey !== activeThemeRepo) {
      activeThemeRepo = rKey;
      const seed = hashStr(rKey);
      activeBiome = REPO_BIOMES[seed % REPO_BIOMES.length];

      if (topologyOverride === null) {
        const nextTopo = createTopology(rKey);
        if (nextTopo.id !== activeTopology.id || nextTopo.seed !== activeTopology.seed) {
          rebuildWorldForTopology(nextTopo);
        }
      }

      if (karstGroup) {
        const kScaleY = 0.92 + ((seed >>> 8) % 20) / 100;
        karstGroup.scale.set(1.0, kScaleY, 1.0);
        karstGroup.updateMatrix();
        karstGroup.updateMatrixWorld(true);
      }

      terrainMat.color.setHex(activeBiome.terrainTint);
      pineDeepMat.color.setHex(activeBiome.pineDeep);
      pineMidMat.color.setHex(activeBiome.pineMid);
      plumIvoryMat.color.setHex(activeBiome.blossomA);
      plumBlushMat.color.setHex(activeBiome.blossomB);
      slateMat.color.setHex(activeBiome.roof);
      colFreshRice.setHex(activeBiome.riceFresh);
      colLushRice.setHex(activeBiome.riceLush);
      updateRiceColors();

      artEngine.applyStyle(artEngine.getActiveStyle(), { moodKey: lastMoodKey, biome: activeBiome, immediate: false });
      renderer.shadowMap.needsUpdate = true;
    }

    if (hKey && hKey !== activeThemeHarness) {
      activeThemeHarness = hKey;
      const ht = HARNESS_THEMES[hKey] || HARNESS_THEMES.pi;
      harnessBannerMat.color.setHex(ht.banner);
      harnessTrimMat.color.setHex(ht.trim);
      palaceLanternCoreMat.color.setHex(ht.lantern);
      palaceLanternCoreMat.emissive.setHex(ht.emissive);
    }
  };
  world.getCurrentTheme = () => ({
    repo: activeThemeRepo,
    biome: activeBiome.label,
    harness: activeThemeHarness,
    topology: activeTopology.id,
    topologyLabel: activeTopology.label,
    artStyle: artEngine.getActiveStyle(),
  });

  controls.addEventListener("start", () => { camTargetGoal = null; camPosGoal = null; });
  const clock = new THREE.Clock(), projVec = new THREE.Vector3();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) clock.getDelta(); });

  // Strict frustum check (projVec.z in [-1, 1] prevents behind-camera ghost projections!)
  function projectWorldPoint(wx, wy, wz) {
    projVec.set(wx, wy, wz).project(camera);
    return {
      x: (projVec.x * 0.5 + 0.5) * viewW,
      y: (-projVec.y * 0.5 + 0.5) * viewH,
      visible: projVec.z >= -1 && projVec.z <= 1 && projVec.x >= -1.02 && projVec.x <= 1.02 && projVec.y >= -1.02 && projVec.y <= 1.02,
    };
  }

  // Anchor every task directly to its real 3D building, active worker, or physical landmark!
  function computeTaskAnchor3D(task, stageIndex) {
    const bId = taskToBuildingMap.get(task.id);
    if (bId && villageBuildings[bId]) {
      const vb = villageBuildings[bId];
      return { x: vb.plot.x, y: vb.y + vb.topY + 0.65, z: vb.plot.z, buildingId: bId, label: vb.data.file || vb.data.name };
    }
    // If active, tether directly above its assigned live Plant-Bot so it moves WITH the agent!
    if (task.status === "in_progress") {
      const assignedBot = Object.values(robots).find((r) => r.assignedTaskId === task.id) || robots.implementer;
      if (assignedBot) {
        return { x: assignedBot.root.position.x, y: assignedBot.root.position.y + 2.35, z: assignedBot.root.position.z, buildingId: null, label: assignedBot.def.label };
      }
    }
    const spread = ((stageIndex % 3) - 1) * 1.4;
    const ws = activeTopology.landmarks.wellSquare;
    const ww = activeTopology.landmarks.waterwheel || activeTopology.landmarks.paifang;
    if (task.status === "queued") return { x: ws.x + spread, y: sampleSmoothTerrainHeight(ws.x, ws.z) + 1.35, z: ws.z, buildingId: null, label: "Seedbed" };
    if (task.status === "awaiting_review" || task.status === "awaiting_answer") return { x: reviewBridgeMid.x + spread * 0.8, y: reviewBridgeMid.y + 0.55, z: reviewBridgeMid.z, buildingId: null, label: "Review Bridge" };
    if (task.status === "failed") return { x: ww.x + spread * 0.8, y: sampleSmoothTerrainHeight(ww.x, ww.z) + 2.45, z: ww.z, buildingId: null, label: "Waterwheel" };
    return { x: harvestAnchorPos.x, y: harvestAnchorPos.y + 1.85, z: harvestAnchorPos.z, buildingId: null, label: "Harvest Granary" };
  }

  // Pre-allocated zero-allocation scratch state for ambientLife.update()
  const MAX_AMBIENT_BUSY = 8;
  const ambientBusyPool = Array.from({ length: MAX_AMBIENT_BUSY }, () => ({ x: 0, y: 0, z: 0 }));
  const ambientBusyAnchors = [];
  const ambientFishingSpot = { x: 0, z: 0 };
  const ambientFluteSpot = { x: 0, y: 0, z: 0 };
  const ambientState = {
    activePhase: "",
    moodKey: "morning",
    isNightTime: false,
    mergedCount: 0,
    fishingSpot: null,
    fluteSpot: null,
    busyAnchors: ambientBusyAnchors,
  };

  function animate(nowMs = 0) {
    requestAnimationFrame(animate);
    if (document.hidden) return;
    parityTick++;
    if (ecoMode && parityTick % 2 === 1) return;

    const rawDt = Math.min(clock.getDelta(), 0.05);
    const frameDtMs = prevFrameNowMs > 0 ? (nowMs - prevFrameNowMs) : (rawDt * 1000 || 16.67);
    prevFrameNowMs = nowMs;
    if (!ecoMode) perfGov.tick(frameDtMs);

    const dt = motionPaused ? 0 : rawDt;
    const elapsed = motionPaused ? riceWindUniform.value : clock.elapsedTime;
    applyKeyboardPan(rawDt);

    if (Math.abs(insetLeftTarget - insetLeftCur) > 0.25 || Math.abs(insetRightTarget - insetRightCur) > 0.25) {
      const k = Math.min(1, rawDt * 10);
      insetLeftCur += (insetLeftTarget - insetLeftCur) * k;
      insetRightCur += (insetRightTarget - insetRightCur) * k;
      applyViewOffset();
    }

    if (camTargetGoal) {
      const camLerp = Math.min(1, rawDt * 6.5);
      controls.target.lerp(camTargetGoal, camLerp);
      if (camPosGoal) camera.position.lerp(camPosGoal, camLerp);
      if (controls.target.distanceTo(camTargetGoal) < 0.06 && (!camPosGoal || camera.position.distanceTo(camPosGoal) < 0.12)) {
        controls.target.copy(camTargetGoal);
        if (camPosGoal) camera.position.copy(camPosGoal);
        camTargetGoal = null; camPosGoal = null;
      }
    }

    controls.update();
    controls.target.x = Math.max(-24, Math.min(24, controls.target.x));
    controls.target.z = Math.max(-24, Math.min(24, controls.target.z));
    controls.target.y = Math.max(0.2, Math.min(5.5, controls.target.y));

    let moodKey = "morning";
    if (world.timeOverride === "night") moodKey = "moonlit";
    else if (world.timeOverride === "dusk") moodKey = "sunset";
    else if (world.timeOverride === "day") moodKey = world.factoryState === "circuit_open" ? "rain" : "morning";
    else moodKey = world.factoryState === "circuit_open" ? "rain" : world.factoryState === "paused" ? "moonlit" : (world.throttled || world.factoryState === "throttled") ? "sunset" : "morning";
    if (moodKey !== lastMoodKey) {
      lastMoodKey = moodKey;
      harvestMonument?.setMood(moodKey, artEngine.getActiveStyle());
      ambientLife?.setMood(moodKey, artEngine.getActiveStyle());
      renderer.shadowMap.needsUpdate = true;
    }

    const isNightTime = moodKey === "moonlit";
    const atmo = artEngine.update(elapsed, rawDt, { moodKey, biome: activeBiome });
    const mLerp = Math.min(1, Math.max(rawDt, 0.016) * 2.6);
    syncAuxiliaryAtmosphere(atmo, mLerp);
    hearthFireLight.intensity += (atmo.hearthGlow * (0.90 + Math.sin(elapsed * 8.5) * 0.08) - hearthFireLight.intensity) * mLerp;

    if (!motionPaused || needsOneStaticFrame) {
      needsOneStaticFrame = false;
      skyDome.update(elapsed);
      riceWindUniform.value = elapsed;
      waterUniforms.uTime.value = elapsed;
      mistRibbonUniforms.uTime.value = elapsed;

      if (wfDropMesh && wfDrops.length) {
        for (let i = 0; i < wfDrops.length; i++) {
          const d = wfDrops[i], u = (d.phase + elapsed * 0.68) % 1;
          dummy.position.set(d.sx + d.dx * u + d.jitter, d.yTop - (d.yTop - d.yBot) * (u * u), d.sz + d.dz * u + d.jitter);
          dummy.rotation.set(u * 2, u * 3, 0);
          const s = 0.65 + 0.4 * Math.sin(u * Math.PI);
          dummy.scale.set(s, s, s); dummy.updateMatrix();
          wfDropMesh.setMatrixAt(i, dummy.matrix);
        }
        wfDropMesh.instanceMatrix.needsUpdate = true;
      }

      for (let i = 0; i < harnessBanners.length; i++) {
        harnessBanners[i].rotation.x = Math.sin(elapsed * 2.1 + i * 1.4) * 0.085;
      }

      for (const mc of mistClouds) {
        const a = mc.angle + elapsed * mc.speed, my = mc.y + Math.sin(elapsed * 0.3 + mc.angle * 2.0) * mc.bobAmp;
        mc.mesh.position.set(Math.cos(a) * mc.dist, my, Math.sin(a) * mc.dist);
        mc.mesh.lookAt(0, my, 0);
      }

      const isRaining = world.factoryState === "circuit_open";
      rainMesh.visible = isRaining;
      if (isRaining) {
        for (let i = 0; i < rainCount; i++) {
          const rd = rainData[i];
          rd.y -= rd.speed * dt; if (rd.y < 0) rd.y = 18;
          dummy.position.set(rd.x, rd.y, rd.z); dummy.rotation.set(0, 0, 0.14); dummy.scale.set(1, 1, 1); dummy.updateMatrix();
          rainMesh.setMatrixAt(i, dummy.matrix);
        }
        rainMesh.instanceMatrix.needsUpdate = true;
      }

      // Ceramic Bots Movement + Inter-Agent Choreography + Assigned-Building Steering + Pairwise Separation
      const isPaused = world.factoryState === "paused";
      const p = isPaused ? "" : world.activePhase;
      const robotList = Object.values(robots);

      // Expire finished timed interactions (and clear work interactions immediately when paused)
      if (isPaused && activeInteraction && activeInteraction.kind !== "greet") {
        activeInteraction = null;
      }
      if (activeInteraction && (elapsed - activeInteraction.startTime) >= activeInteraction.duration) {
        activeInteraction = null;
      }

      // Resolve effective live interaction (live factory phases automatically engage paired agents!)
      let liveIx = activeInteraction;
      if (!isPaused && (!liveIx || liveIx.kind === "greet")) {
        if (p === "verifier") {
          liveIx = { kind: "verify", fromId: pickPrimaryImplementer(), toId: "verifier", startTime: elapsed, duration: 99, persistent: true };
        } else if (p === "judge") {
          liveIx = { kind: "review", fromId: pickPrimaryImplementer(), toId: "judge", startTime: elapsed, duration: 99, persistent: true };
        } else if (p === "merge") {
          liveIx = { kind: "harvest", fromId: pickPrimaryImplementer(), toId: null, startTime: elapsed, duration: 99, persistent: true };
        }
      }

      // Subtle daytime idle camaraderie: two passing agents pause briefly to greet each other!
      if (!liveIx && !isNightTime && p === "") {
        for (let i = 0; i < robotList.length && !liveIx; i++) {
          for (let j = i + 1; j < robotList.length && !liveIx; j++) {
            const a = robotList[i], b = robotList[j];
            if (a.state === "resting" || b.state === "resting") continue;
            const d = Math.hypot(a.root.position.x - b.root.position.x, a.root.position.z - b.root.position.z);
            const dy = Math.abs(a.root.position.y - b.root.position.y);
            if (d < 3.0 && dy < 1.2) {
              const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
              const lastGreet = greetCooldowns.get(pairKey) ?? -99;
              if (elapsed - lastGreet > 22) {
                greetCooldowns.set(pairKey, elapsed);
                triggerInteraction("greet", { fromId: a.id, toId: b.id });
                liveIx = activeInteraction;
              }
            }
          }
        }
      }

      // Helper: walk smoothly toward (tx, tz), stopping at stopDist and facing (faceX, faceZ)
      const steerToSpot = (r, tx, tz, stopDist, speed, faceX, faceZ) => {
        const dx = tx - r.root.position.x, dz = tz - r.root.position.z, dist = Math.hypot(dx, dz);
        if (dist > stopDist) {
          r.state = "walking";
          const step = Math.min(dist - stopDist * 0.65, speed * dt);
          r.root.position.x += (dx / dist) * Math.max(0, step);
          r.root.position.z += (dz / dist) * Math.max(0, step);
          r.yaw = lerpAngle(r.yaw, Math.atan2(dx, dz), Math.min(1, dt * 6));
          r.root.rotation.y = r.yaw;
          r.walkCycle += dt * (speed * 3.1);
          return false;
        }
        r.state = "acting";
        r.yaw = lerpAngle(r.yaw, Math.atan2(faceX - r.root.position.x, faceZ - r.root.position.z), Math.min(1, dt * 6.5));
        r.root.rotation.y = r.yaw;
        return true;
      };

      for (const r of robotList) {
        const role = r.baseRole;
        const isActive = !isPaused && (
          (role === "scout" && p === "scout") ||
          (role === "implementer" && (r.isBusy || (r.workerSlot === 1 && (p === "implementer" || p === "merge")))) ||
          (role === "verifier" && p === "verifier") ||
          (role === "judge" && p === "judge")
        );
        const isSelected = world.selectedUnitKey === r.id;

        // Check if this agent is currently participating in an inter-agent interaction!
        let ixRole = null; // "handoff_from" | "handoff_to" | "verify_from" | "verify_to" | "review_from" | "review_to" | "revise_from" | "revise_to" | "harvest" | "greet"
        let ixPartner = null;
        if (liveIx) {
          if (liveIx.kind === "harvest") {
            ixRole = "harvest";
          } else if (liveIx.fromId === r.id) {
            ixRole = `${liveIx.kind}_from`;
            ixPartner = robots[liveIx.toId] || null;
          } else if (liveIx.toId === r.id) {
            ixRole = `${liveIx.kind}_to`;
            ixPartner = robots[liveIx.fromId] || null;
          } else if (liveIx.kind === "review" && r.id === "judge2") {
            ixRole = "review_to";
            ixPartner = robots[liveIx.fromId] || null;
          }
        }

        const shouldRestAtNight = isNightTime && !isActive && !ixRole;
        const slotIdx = ROBOT_REST_SLOT_INDEX[r.id] ?? 0;
        const restSlot = activeRestSlots.length ? activeRestSlots[slotIdx % activeRestSlots.length] : null;
        let restingMode = null;
        let currentHobby = null;

        if (shouldRestAtNight && restSlot) {
          const dx = restSlot.x - r.root.position.x, dz = restSlot.z - r.root.position.z, dist = Math.hypot(dx, dz);
          if (dist > 0.2) {
            r.state = "walking";
            const step = Math.min(dist, 1.9 * dt);
            r.root.position.x += (dx / dist) * step; r.root.position.z += (dz / dist) * step;
            r.yaw = lerpAngle(r.yaw, Math.atan2(dx, dz), Math.min(1, dt * 6)); r.root.rotation.y = r.yaw; r.walkCycle += dt * 6.4;
          } else {
            r.state = "resting"; restingMode = restSlot.mode;
            const fy = restSlot.mode === "hearth" ? Math.atan2(restSlot.faceX - r.root.position.x, restSlot.faceZ - r.root.position.z) : (restSlot.yaw || 0);
            r.yaw = lerpAngle(r.yaw, fy, Math.min(1, dt * 5)); r.root.rotation.y = r.yaw;
          }
        } else if (ixRole === "handoff_from" && ixPartner) {
          // Scout-Bot walks right over to brief the starting Plant-Bot!
          steerToSpot(r, ixPartner.root.position.x, ixPartner.root.position.z, 2.2, 2.6, ixPartner.root.position.x, ixPartner.root.position.z);
        } else if (ixRole === "handoff_to" && ixPartner && (elapsed - liveIx.startTime) < 3.6) {
          // Starting Plant-Bot pauses & faces Scout-Bot to receive the blueprint scroll!
          r.state = "acting";
          r.yaw = lerpAngle(r.yaw, Math.atan2(ixPartner.root.position.x - r.root.position.x, ixPartner.root.position.z - r.root.position.z), Math.min(1, dt * 6.5));
          r.root.rotation.y = r.yaw;
        } else if (ixRole === "verify_to" && ixPartner) {
          // Inspect-Bot walks over beside Plant-Bot to run deterministic checks!
          steerToSpot(r, ixPartner.root.position.x, ixPartner.root.position.z, 2.35, 2.5, ixPartner.root.position.x, ixPartner.root.position.z);
        } else if (ixRole === "verify_from" && ixPartner) {
          r.state = "acting";
          r.yaw = lerpAngle(r.yaw, Math.atan2(ixPartner.root.position.x - r.root.position.x, ixPartner.root.position.z - r.root.position.z), Math.min(1, dt * 6));
          r.root.rotation.y = r.yaw;
        } else if (ixRole === "review_to" && ixPartner) {
          // Owl-Judge glides onto the primary review bridge to inspect diff pages!
          const bx = reviewBridgeMid.x + (r.id === "judge2" ? 1.4 : 0);
          const bz = reviewBridgeMid.z;
          steerToSpot(r, bx, bz, 0.35, 2.6, ixPartner.root.position.x, ixPartner.root.position.z);
        } else if (ixRole === "review_from" && ixPartner) {
          // Plant-Bot approaches the review bridge entrance to present its diff to Owl-Judge!
          steerToSpot(r, reviewBridgeApproach.x, reviewBridgeApproach.z, 0.45, 2.3, ixPartner.root.position.x, ixPartner.root.position.z);
        } else if ((ixRole === "revise_from" || ixRole === "revise_to") && ixPartner) {
          r.state = "acting";
          r.yaw = lerpAngle(r.yaw, Math.atan2(ixPartner.root.position.x - r.root.position.x, ixPartner.root.position.z - r.root.position.z), Math.min(1, dt * 6.5));
          r.root.rotation.y = r.yaw;
        } else if (ixRole === "harvest") {
          r.state = "acting";
          r.yaw = lerpAngle(r.yaw, Math.atan2(harvestAnchorPos.x - r.root.position.x, harvestAnchorPos.z - r.root.position.z), Math.min(1, dt * 5.5));
          r.root.rotation.y = r.yaw;
        } else if ((ixRole === "greet_from" || ixRole === "greet_to") && ixPartner) {
          r.state = "acting";
          r.yaw = lerpAngle(r.yaw, Math.atan2(ixPartner.root.position.x - r.root.position.x, ixPartner.root.position.z - r.root.position.z), Math.min(1, dt * 6.5));
          r.root.rotation.y = r.yaw;
        } else if (role === "implementer" && r.isBusy && r.assignedBuildingId && villageBuildings[r.assignedBuildingId]) {
          const vb = villageBuildings[r.assignedBuildingId];
          const angleOff = (r.workerSlot - 1) * 0.65;
          const tx = vb.doorWorld.x + Math.cos(angleOff) * (r.workerSlot > 1 ? 1.15 : 0);
          const tz = vb.doorWorld.z + Math.sin(angleOff) * (r.workerSlot > 1 ? 1.15 : 0);
          const dx = tx - r.root.position.x, dz = tz - r.root.position.z, dist = Math.hypot(dx, dz);
          if (dist > 0.26) {
            r.state = "walking";
            const step = Math.min(dist, 2.2 * dt);
            r.root.position.x += (dx / dist) * step; r.root.position.z += (dz / dist) * step;
            r.yaw = lerpAngle(r.yaw, Math.atan2(dx, dz), Math.min(1, dt * 6)); r.root.rotation.y = r.yaw; r.walkCycle += dt * 7.6;
          } else {
            r.state = "acting";
            r.yaw = lerpAngle(r.yaw, Math.atan2(vb.plot.x - r.root.position.x, vb.plot.z - r.root.position.z), Math.min(1, dt * 5)); r.root.rotation.y = r.yaw;
          }
        } else if (role === "implementer" && !isActive && !ixRole && r.hobbyProps) {
          // Idle daytime Plant-Bot enjoys a rotating chill rural hobby!
          if (previewHobbyLock && previewHobbyLock.workerSlot === r.workerSlot) {
            r.hobbyIdx = previewHobbyLock.idx;
          } else {
            const collidedWithOther = robotList.some((o) => o !== r && o.baseRole === "implementer" && o.hobbyIdx === r.hobbyIdx && o.workerSlot < r.workerSlot);
            if (r.hobbyIdx < 0 || collidedWithOther) {
              r.hobbyIdx = pickNextHobbyIdx(r);
            }
          }
          const st = activeHobbySpots[r.hobbyIdx];
          if (r.state === "resting") r.state = "walking";
          const stopRad = r._hobbyLabel === st.label ? 0.45 : 0.25;
          const arrived = steerToSpot(r, st.x, st.z, stopRad, 1.35, st.faceX, st.faceZ);
          if (arrived) {
            currentHobby = st;
            if (!previewHobbyLock || previewHobbyLock.workerSlot !== r.workerSlot) {
              r.hobbyTimer -= dt;
              if (r.hobbyTimer <= 0) {
                r.hobbyIdx = pickNextHobbyIdx(r);
                r.hobbyTimer = 15 + Math.random() * 9;
                r.state = "walking";
              }
            }
          }
        } else {
          if (r.state === "resting") r.state = "walking";
          const wp = r.def.waypoints[r.wpIdx];
          const dx = wp[0] - r.root.position.x, dz = wp[1] - r.root.position.z, dist = Math.hypot(dx, dz);
          if (r.state === "walking") {
            const speed = isActive ? 1.6 : 0.86;
            if (dist < 0.2) { r.state = "acting"; r.timer = isActive ? 2.4 + Math.random() * 1.5 : 3.6 + Math.random() * 2.6; }
            else {
              const step = Math.min(dist, speed * dt);
              r.root.position.x += (dx / dist) * step; r.root.position.z += (dz / dist) * step;
              r.yaw = lerpAngle(r.yaw, Math.atan2(dx, dz), Math.min(1, dt * 5)); r.root.rotation.y = r.yaw; r.walkCycle += dt * (isActive ? 7.2 : 4.6);
            }
          } else {
            r.timer -= dt;
            if (r.timer <= 0) { r.wpIdx = (r.wpIdx + 1) % r.def.waypoints.length; r.state = "walking"; }
          }
        }

        if (r.state !== "resting") {
          for (const other of robotList) {
            if (other === r || other.state === "resting") continue;
            const sdx = r.root.position.x - other.root.position.x, sdz = r.root.position.z - other.root.position.z, sd = Math.hypot(sdx, sdz);
            if (sd > 0.001 && sd < 1.65) {
              const push = ((1.65 - sd) / 1.65) * 1.6 * dt;
              r.root.position.x += (sdx / sd) * push; r.root.position.z += (sdz / sd) * push;
            }
          }
        }

        let targetY = getWalkY(r.root.position.x, r.root.position.z);
        if (restingMode === "kang" && restSlot) targetY = restSlot.y;
        else if (role === "judge" && Math.hypot(r.root.position.x - watchtowerPos.x, r.root.position.z - watchtowerPos.z) < 1.8) targetY = watchtowerDeckY;
        r.root.position.y += (targetY - r.root.position.y) * Math.min(1, dt * 8.0);

        let syTarget = 1.0, tiltZ = 0.0;
        if (r.state === "walking") {
          const s = Math.sin(r.walkCycle), hop = Math.abs(s);
          r.footL.position.z = 0.04 + s * 0.14; r.footR.position.z = 0.04 - s * 0.14;
          r.bodyGroup.rotation.x += (0.08 - r.bodyGroup.rotation.x) * Math.min(1, dt * 8);
          tiltZ = s * 0.06; r.bodyGroup.position.y = hop * 0.10; syTarget = 0.95 + hop * 0.11;
        } else if (restingMode === "kang") {
          const breath = Math.sin(elapsed * 1.4 + slotIdx);
          r.bodyGroup.rotation.x += (-Math.PI * 0.42 - r.bodyGroup.rotation.x) * Math.min(1, dt * 5);
          r.bodyGroup.position.y = 0.16 + breath * 0.015; syTarget = 0.96 + breath * 0.04;
        } else if (restingMode === "hearth") {
          const breath = Math.sin(elapsed * 1.8 + slotIdx);
          r.bodyGroup.rotation.x += (0.14 - r.bodyGroup.rotation.x) * Math.min(1, dt * 5);
          r.bodyGroup.position.y = -0.12 + breath * 0.016; syTarget = 0.95 + breath * 0.035;
        } else if (ixRole === "harvest") {
          // Synchronized happy cheer hop toward the Harvest Table!
          const cheer = Math.abs(Math.sin(elapsed * 6.2 + slotIdx * 0.7));
          r.bodyGroup.position.y = cheer * 0.24;
          r.bodyGroup.rotation.x += (-0.06 - r.bodyGroup.rotation.x) * Math.min(1, dt * 8);
          syTarget = 0.94 + cheer * 0.16;
        } else if (ixRole === "handoff_from" || ixRole === "handoff_to" || ixRole === "greet_from" || ixRole === "greet_to") {
          // Polite ceramic greeting nod/bow!
          const bow = Math.max(0, Math.sin(elapsed * 4.2 + (ixRole.endsWith("_to") ? 1.4 : 0)));
          r.bodyGroup.position.y = bow * 0.05;
          r.bodyGroup.rotation.x += (bow * 0.24 - r.bodyGroup.rotation.x) * Math.min(1, dt * 9);
          syTarget = 1.0 + bow * 0.06;
        } else if (ixRole === "verify_to" || ixRole === "review_to") {
          // Attentive inspecting lean & rhythmic check nods
          const scan = Math.sin(elapsed * 4.8);
          r.bodyGroup.position.y = Math.max(0, scan) * 0.06;
          r.bodyGroup.rotation.x += ((0.14 + scan * 0.08) - r.bodyGroup.rotation.x) * Math.min(1, dt * 8);
          syTarget = 1.0 + scan * 0.05;
        } else if (ixRole === "revise_to") {
          // Cute startled head/body wiggle on feedback arrival
          const wiggle = Math.sin(elapsed * 12.0);
          r.bodyGroup.position.y = Math.abs(wiggle) * 0.06;
          tiltZ = wiggle * 0.14;
          r.bodyGroup.rotation.x += (0.06 - r.bodyGroup.rotation.x) * Math.min(1, dt * 8);
          syTarget = 0.96 + Math.abs(wiggle) * 0.08;
        } else if (currentHobby) {
          // Bespoke relaxed body posture for each Plant-Bot chill hobby!
          if (currentHobby.key === "fishing") {
            const tugPhase = (elapsed * 0.42 + slotIdx) % 2.4;
            const isTug = tugPhase > 2.15;
            r.bodyGroup.position.y = isTug ? Math.abs(Math.sin(elapsed * 18)) * 0.10 : Math.sin(elapsed * 1.4) * 0.015;
            r.bodyGroup.rotation.x += ((isTug ? -0.14 : 0.12) - r.bodyGroup.rotation.x) * Math.min(1, dt * 7);
            tiltZ = Math.sin(elapsed * 0.9) * 0.04;
            syTarget = isTug ? 1.07 : 0.97 + Math.sin(elapsed * 1.4) * 0.02;
          } else if (currentHobby.key === "tea") {
            const sip = Math.max(0, Math.sin(elapsed * 0.95 + slotIdx));
            r.bodyGroup.position.y = -0.05 + sip * 0.025;
            r.bodyGroup.rotation.x += ((-sip * 0.14) - r.bodyGroup.rotation.x) * Math.min(1, dt * 6);
            syTarget = 0.94 + sip * 0.05;
          } else if (currentHobby.key === "painting") {
            const stroke = Math.sin(elapsed * 2.4 + slotIdx);
            r.bodyGroup.position.y = Math.abs(stroke) * 0.025;
            r.bodyGroup.rotation.x += (0.10 - r.bodyGroup.rotation.x) * Math.min(1, dt * 6);
            tiltZ = stroke * 0.07;
            syTarget = 1.0 + stroke * 0.03;
          } else if (currentHobby.key === "flute") {
            const sway = Math.sin(elapsed * 1.65 + slotIdx);
            r.bodyGroup.position.y = Math.abs(sway) * 0.03;
            r.bodyGroup.rotation.x += (-0.05 - r.bodyGroup.rotation.x) * Math.min(1, dt * 6);
            tiltZ = sway * 0.11;
            syTarget = 1.0 + Math.cos(elapsed * 3.3) * 0.03;
          } else if (currentHobby.key === "gardening") {
            const pour = Math.sin(elapsed * 1.8 + slotIdx);
            r.bodyGroup.position.y = Math.max(0, -pour) * 0.03;
            r.bodyGroup.rotation.x += ((0.16 + pour * 0.12) - r.bodyGroup.rotation.x) * Math.min(1, dt * 6);
            syTarget = 0.98 + pour * 0.04;
          } else {
            // Tai Chi slow meditative breathing & flowing sway
            const flow = Math.sin(elapsed * 0.9 + slotIdx);
            r.bodyGroup.position.y = 0.02 + Math.sin(elapsed * 1.8) * 0.04;
            r.bodyGroup.rotation.x += ((flow * 0.08) - r.bodyGroup.rotation.x) * Math.min(1, dt * 4);
            tiltZ = Math.cos(elapsed * 0.9 + slotIdx) * 0.09;
            syTarget = 0.96 + Math.sin(elapsed * 1.8) * 0.06;
          }
        } else {
          const wave = Math.sin(elapsed * (isActive ? 4.0 : 2.3) + r.wpIdx);
          r.bodyGroup.position.y = Math.max(0, wave) * (isActive ? 0.075 : 0.03);
          r.bodyGroup.rotation.x += ((role === "implementer" && isActive ? 0.20 : 0) - r.bodyGroup.rotation.x) * Math.min(1, dt * 6);
          syTarget = 1.0 + wave * (isActive ? 0.075 : 0.035);
        }

        const nextSy = r.bodyGroup.scale.y + (syTarget - r.bodyGroup.scale.y) * Math.min(1, dt * 10);
        const nextSxz = 1.0 / Math.sqrt(Math.max(0.7, nextSy));
        r.bodyGroup.scale.set(nextSxz, nextSy, nextSxz);
        r.bodyGroup.rotation.z += (tiltZ - r.bodyGroup.rotation.z) * Math.min(1, dt * 8);

        // Animate stub hands & chill hobby props on non-owl bots!
        if (!r.def.owl) {
          const armBaseY = r.def.inspector ? 0.72 : 0.64;
          let armLY = armBaseY, armRY = armBaseY, armLZ = 0.08, armRZ = 0.08;
          if (currentHobby) {
            if (currentHobby.key === "fishing") {
              armRY = 0.72; armRZ = 0.24; armLY = 0.62; armLZ = 0.14;
            } else if (currentHobby.key === "tea") {
              const sip = Math.max(0, Math.sin(elapsed * 0.95 + slotIdx));
              armLY = 0.68 + sip * 0.22; armRY = 0.68 + sip * 0.22;
              armLZ = 0.24; armRZ = 0.24;
            } else if (currentHobby.key === "painting") {
              armRY = 0.72 + Math.sin(elapsed * 3.4) * 0.08; armRZ = 0.24;
              armLY = 0.66; armLZ = 0.18;
            } else if (currentHobby.key === "flute") {
              armLY = 0.86; armRY = 0.86; armLZ = 0.28; armRZ = 0.28;
            } else if (currentHobby.key === "gardening") {
              const pour = Math.sin(elapsed * 1.8 + slotIdx);
              armRY = 0.70 - pour * 0.06; armRZ = 0.26; armLY = 0.62; armLZ = 0.10;
            } else if (currentHobby.key === "taichi") {
              const th = elapsed * 1.25 + slotIdx;
              armLY = 0.76 + Math.sin(th) * 0.18;
              armRY = 0.76 - Math.sin(th) * 0.18;
              armLZ = 0.26 + Math.cos(th) * 0.14;
              armRZ = 0.26 - Math.cos(th) * 0.14;
            }
          } else {
            const armRaise = ixRole === "harvest"
              ? 0.22 + Math.abs(Math.sin(elapsed * 6.2 + slotIdx)) * 0.16
              : (ixRole === "handoff_from" || ixRole === "handoff_to" || ixRole === "review_from" || ixRole === "verify_from")
                ? 0.08 + Math.sin(elapsed * 5.0) * 0.06
                : 0;
            const armFwd = (ixRole === "handoff_from" || ixRole === "handoff_to" || ixRole === "review_from") ? 0.14 : 0;
            armLY = armBaseY + armRaise; armRY = armBaseY + armRaise;
            armLZ = 0.08 + armFwd; armRZ = 0.08 + armFwd;
            if (r.def.inspector && (isActive || ixRole === "verify_to")) {
              // Inspect-Bot lifts its bronze magnifying glass and sweeps side-to-side while checking!
              armRY = 0.88 + Math.sin(elapsed * 3.8) * 0.08;
              armRZ = 0.24;
              r.armR.rotation.y = Math.sin(elapsed * 3.0) * 0.34;
              r.armR.rotation.x = -0.22;
            } else if (r.def.scout && (isActive || ixRole === "handoff_from" || r.state === "acting")) {
              // Scout-Bot raises its antique-bronze spyglass to survey the horizon!
              const scanAmt = isActive ? 1.0 : 0.45;
              armRY = 0.64 + 0.30 * scanAmt;
              armRZ = 0.08 + 0.18 * scanAmt;
              r.armR.rotation.y = Math.sin(elapsed * (isActive ? 2.4 : 1.1)) * 0.38 * scanAmt;
              r.armR.rotation.x = -0.28 * scanAmt;
            } else if (r.def.inspector || r.def.scout) {
              r.armR.rotation.y += (0 - r.armR.rotation.y) * Math.min(1, dt * 6);
              r.armR.rotation.x += (0 - r.armR.rotation.x) * Math.min(1, dt * 6);
            }
          }
          r.armL.position.y += (armLY - r.armL.position.y) * Math.min(1, dt * 10);
          r.armR.position.y += (armRY - r.armR.position.y) * Math.min(1, dt * 10);
          r.armL.position.z += (armLZ - r.armL.position.z) * Math.min(1, dt * 10);
          r.armR.position.z += (armRZ - r.armR.position.z) * Math.min(1, dt * 10);
        }

        // Toggle & animate Plant-Bot miniature 3D hobby props (zero draw calls when working/resting!)
        if (r.hobbyProps) {
          for (const [hk, hp] of Object.entries(r.hobbyProps)) {
            const on = Boolean(currentHobby && currentHobby.key === hk);
            if (hp.group.visible !== on) hp.group.visible = on;
          }
          if (currentHobby) {
            const hp = r.hobbyProps[currentHobby.key];
            if (currentHobby.key === "fishing") {
              const tugPhase = (elapsed * 0.42 + slotIdx) % 2.4;
              const isTug = tugPhase > 2.15;
              hp.rodPivot.rotation.x = isTug ? -0.26 - Math.sin(elapsed * 20) * 0.10 : Math.sin(elapsed * 1.4) * 0.04;
              hp.bobberGroup.position.y = -0.58 + (isTug ? -0.14 + Math.sin(elapsed * 24) * 0.06 : Math.sin(elapsed * 3.0) * 0.05);
            } else if (currentHobby.key === "tea") {
              const sip = Math.max(0, Math.sin(elapsed * 0.95 + slotIdx));
              hp.cupPivot.position.y = 0.66 + sip * 0.24;
              hp.cupPivot.rotation.x = -sip * 0.28;
              const su = (elapsed * 0.55 + slotIdx * 0.3) % 1;
              hp.steam.position.y = 0.14 + su * 0.44;
              hp.steam.position.x = Math.sin(elapsed * 2.5) * 0.04;
              hp.steam.scale.setScalar((1 - su) * 0.9 + 0.35);
            } else if (currentHobby.key === "painting") {
              hp.brushPivot.position.x = 0.14 + Math.sin(elapsed * 2.8) * 0.16;
              hp.brushPivot.position.y = 0.66 + Math.cos(elapsed * 4.2) * 0.09;
              hp.brushPivot.rotation.z = Math.sin(elapsed * 2.8) * 0.26;
            } else if (currentHobby.key === "flute") {
              hp.group.rotation.z = Math.sin(elapsed * 1.65 + slotIdx) * 0.08;
              const uA = (elapsed * 0.48) % 1;
              const uB = (elapsed * 0.48 + 0.5) % 1;
              hp.noteA.position.set(0.32 + Math.sin(elapsed * 2.8) * 0.14, 0.18 + uA * 0.85, 0.08);
              hp.noteA.rotation.y = elapsed * 2.5;
              hp.noteA.scale.setScalar(Math.sin(uA * Math.PI) * 1.15);
              hp.noteB.position.set(0.10 + Math.cos(elapsed * 2.4) * 0.16, 0.16 + uB * 0.85, 0.12);
              hp.noteB.rotation.y = -elapsed * 2.2;
              hp.noteB.scale.setScalar(Math.sin(uB * Math.PI) * 1.10);
            } else if (currentHobby.key === "gardening") {
              const pour = Math.sin(elapsed * 1.8 + slotIdx);
              hp.ladlePivot.rotation.x = 0.18 + pour * 0.28;
              hp.ladlePivot.rotation.z = Math.max(0, pour) * 0.34;
              for (let di = 0; di < hp.drops.length; di++) {
                const du = (elapsed * 1.3 + di / hp.drops.length) % 1;
                const pouring = pour > 0.05;
                hp.drops[di].visible = pouring;
                if (pouring) {
                  hp.drops[di].position.set((di - 1) * 0.06, -0.10 - du * 0.58, 0.64 + du * 0.16);
                  hp.drops[di].scale.setScalar(1 - du * 0.5);
                }
              }
            } else if (currentHobby.key === "taichi") {
              const th = elapsed * 1.25 + slotIdx;
              hp.chiL.position.set(-0.56 + Math.cos(th) * 0.12, 0.84 + Math.sin(th) * 0.22, 0.34 + Math.cos(th) * 0.16);
              hp.chiR.position.set(0.56 - Math.cos(th) * 0.12, 0.84 - Math.sin(th) * 0.22, 0.34 - Math.cos(th) * 0.16);
            }
          }
        }
        r._hobbyLabel = currentHobby ? currentHobby.label : null;
        r._hobbyKey = currentHobby ? currentHobby.key : null;

        r.blinkTimer -= dt;
        if (r.blinkTimer <= 0) r.blinkTimer = 2.8 + Math.random() * 3.2;
        const eyeSY = restingMode === "kang" || r.blinkTimer < 0.11 ? 0.10 : 1.12;
        for (const eye of r.eyes) eye.scale.y = eyeSY;

        // Characteristic owl head swivel & wing flutter, plus Inspect-Bot optical turret scan & spinning compass finial!
        if (r.def.inspector) {
          const scanning = isActive || ixRole === "verify_to";
          const fin = r.headGroup.userData.compassFinial;
          if (fin) fin.rotation.y += dt * (scanning ? 4.8 : 1.1);
          const headYawTarget = restingMode === "kang"
            ? 0
            : scanning
              ? Math.sin(elapsed * 2.4) * 0.34
              : (r.state === "acting" ? Math.sin(elapsed * 0.9) * 0.28 : 0);
          r.headGroup.rotation.y += (headYawTarget - r.headGroup.rotation.y) * Math.min(1, dt * 5.0);
        }
        if (r.def.owl) {
          const inspecting = ixRole === "review_to" || ixRole === "revise_from";
          const headYawTarget = restingMode === "kang"
            ? 0
            : inspecting
              ? Math.sin(elapsed * 2.2) * 0.22
              : (r.state === "acting" ? Math.sin(elapsed * 0.72 + r.workerSlot) * 0.44 : Math.sin(r.walkCycle) * 0.08);
          const headTiltTarget = restingMode === "kang"
            ? 0
            : inspecting
              ? Math.sin(elapsed * 2.6) * 0.18
              : (r.state === "acting" ? Math.sin(elapsed * 1.18 + r.workerSlot) * 0.13 : 0);
          r.headGroup.rotation.y += (headYawTarget - r.headGroup.rotation.y) * Math.min(1, dt * 5.0);
          r.headGroup.rotation.z += (headTiltTarget - r.headGroup.rotation.z) * Math.min(1, dt * 5.0);
          const wingFlap = ixRole === "harvest"
            ? 0.34 + Math.abs(Math.sin(elapsed * 7.5)) * 0.36
            : inspecting
              ? 0.20 + Math.abs(Math.sin(elapsed * 5.0)) * 0.22
              : r.state === "walking"
                ? Math.abs(Math.sin(r.walkCycle)) * 0.34
                : (isActive ? 0.18 + Math.sin(elapsed * 4.5) * 0.16 : 0.02 * Math.sin(elapsed * 1.8));
          r.armL.rotation.z = 0.16 + wingFlap;
          r.armR.rotation.z = -(0.16 + wingFlap);
        }

        if (r.lanternOrb) {
          // During code review, Owl-Judge floats its golden lantern slightly forward toward Plant-Bot!
          const lTargetZ = ixRole === "review_to" ? 0.88 : 0.24;
          const lTargetX = ixRole === "review_to" ? 0.34 : 0.68;
          r.lanternOrb.position.x += (lTargetX - r.lanternOrb.position.x) * Math.min(1, dt * 5);
          r.lanternOrb.position.z += (lTargetZ - r.lanternOrb.position.z) * Math.min(1, dt * 5);
          r.lanternOrb.position.y = 1.48 + Math.sin(elapsed * (ixRole === "review_to" ? 4.2 : 2.1)) * 0.10;
        }

        const ringPulse = 1 + Math.sin(elapsed * 3.0) * 0.06;
        r.selRing.scale.set(ringPulse, ringPulse, 1);
        if (isSelected) { r.selRing.material.color.setHex(0xd4943a); r.selRing.material.opacity = 0.85; }
        else if (ixRole && ixRole !== "greet_from" && ixRole !== "greet_to") {
          const ixHex = ixRole.startsWith("review") ? 0x7458a8 : ixRole.startsWith("revise") ? 0xb8382c : ixRole === "harvest" ? 0xdca53e : 0x2f8f63;
          r.selRing.material.color.setHex(ixHex); r.selRing.material.opacity = 0.78;
        }
        else if (isActive) { r.selRing.material.color.setHex(0x2f8f63); r.selRing.material.opacity = 0.70; }
        else { r.selRing.material.color.setHex(0x5d8d73); r.selRing.material.opacity = restingMode ? 0.10 : 0.22; }
        r._isActive = isActive || Boolean(ixRole && !ixRole.startsWith("greet"));
        r._restingMode = restingMode;
        r._ixRole = ixRole;
      }

      // Render Inter-Agent 3D Props & Calligraphy Exchange Arcs!
      ixArcPrimary.visible = false;
      ixArcSecondary.visible = false;
      ixArcBeadMesh.visible = false;
      ixScrollProp.visible = false;
      ixLensRing.visible = false;
      ixSparkleMesh.visible = false;
      ixRippleRing.visible = false;
      skyLanternBodyMesh.visible = false;
      skyLanternCoreMesh.visible = false;
      skyLanternEmberMesh.visible = false;
      for (const pg of ixDiffPages) pg.visible = false;
      for (const bd of ixVerifyBeads) bd.visible = false;

      if (liveIx) {
        const ixElapsed = Math.max(0, elapsed - liveIx.startTime);
        const rFrom = robots[liveIx.fromId];
        const rTo = liveIx.toId ? robots[liveIx.toId] : null;

        if (liveIx.kind === "handoff" && rFrom && rTo) {
          // Scout-Bot → Plant-Bot: Bamboo & Parchment Blueprint Scroll arc + arrival sparkle!
          ixPosA.set(rFrom.root.position.x, rFrom.root.position.y + 1.05, rFrom.root.position.z);
          ixPosB.set(rTo.root.position.x, rTo.root.position.y + 1.05, rTo.root.position.z);
          updateIxArcPositions(ixArcPrimary, ixPosA, ixPosB, 1.55, 0x2a6f82, 0.85, elapsed, true);
          const u = (ixElapsed * 0.58) % 1;
          ixScrollProp.position.set(
            ixPosA.x + (ixPosB.x - ixPosA.x) * u,
            ixPosA.y + (ixPosB.y - ixPosA.y) * u + Math.sin(u * Math.PI) * 1.55,
            ixPosA.z + (ixPosB.z - ixPosA.z) * u
          );
          ixScrollProp.rotation.set(elapsed * 2.2, Math.atan2(ixPosB.x - ixPosA.x, ixPosB.z - ixPosA.z), elapsed * 1.4);
          ixScrollProp.visible = true;

          // Warm golden-jade arrival sparkles orbiting Plant-Bot
          ixSparkleMat.color.setHex(0x6bd4a6);
          ixSparkleMesh.visible = true;
          for (let i = 0; i < IX_SPARKLE_COUNT; i++) {
            const ang = elapsed * 2.6 + (i / IX_SPARKLE_COUNT) * Math.PI * 2;
            const rad = 0.55 + (i % 3) * 0.22;
            const lift = ((elapsed * 0.9 + i * 0.17) % 1) * 1.2;
            dummy.position.set(ixPosB.x + Math.cos(ang) * rad, rTo.root.position.y + 0.4 + lift, ixPosB.z + Math.sin(ang) * rad);
            const sc = Math.sin(((elapsed * 0.9 + i * 0.17) % 1) * Math.PI) * 0.95;
            dummy.scale.set(sc, sc, sc); dummy.rotation.set(elapsed, ang, 0); dummy.updateMatrix();
            ixSparkleMesh.setMatrixAt(i, dummy.matrix);
          }
          ixSparkleMesh.instanceMatrix.needsUpdate = true;

          const ripU = (ixElapsed * 0.75) % 1;
          ixRippleRing.position.set(rTo.root.position.x, rTo.root.position.y + 0.08, rTo.root.position.z);
          ixRippleRing.scale.setScalar(1.0 + ripU * 2.4);
          ixRippleMat.color.setHex(0x3b9e6b);
          ixRippleMat.opacity = (1 - ripU) * 0.55;
          ixRippleRing.visible = true;
        } else if (liveIx.kind === "verify" && rFrom && rTo) {
          // Plant-Bot ↔ Inspect-Bot: Malachite-jade check beads pulsing back & forth + rotating compass lens!
          ixPosA.set(rFrom.root.position.x, rFrom.root.position.y + 1.0, rFrom.root.position.z);
          ixPosB.set(rTo.root.position.x, rTo.root.position.y + 1.0, rTo.root.position.z);
          updateIxArcPositions(ixArcPrimary, ixPosA, ixPosB, 1.35, 0x1f8e5d, 0.88, elapsed, true);
          ixMid.lerpVectors(ixPosA, ixPosB, 0.5);
          ixLensRing.position.set(ixMid.x, ixMid.y + 0.95, ixMid.z);
          ixLensRing.rotation.set(elapsed * 1.8, elapsed * 2.4, 0);
          ixLensRing.visible = true;
          for (let i = 0; i < ixVerifyBeads.length; i++) {
            const rawU = (elapsed * 0.72 + i * 0.25) % 1;
            const u = i % 2 === 0 ? rawU : (1 - rawU);
            const bd = ixVerifyBeads[i];
            bd.position.set(
              ixPosA.x + (ixPosB.x - ixPosA.x) * u,
              ixPosA.y + (ixPosB.y - ixPosA.y) * u + Math.sin(u * Math.PI) * 1.35,
              ixPosA.z + (ixPosB.z - ixPosA.z) * u
            );
            bd.rotation.set(elapsed * 3 + i, elapsed * 2, 0);
            bd.visible = true;
          }
        } else if (liveIx.kind === "review" && rFrom && rTo) {
          // Plant-Bot → Owl-Judge: Fluttering rice-paper code diff pages gliding along amethyst-gold arc!
          ixPosA.set(rFrom.root.position.x, rFrom.root.position.y + 1.10, rFrom.root.position.z);
          ixPosB.set(rTo.root.position.x, rTo.root.position.y + 1.20, rTo.root.position.z);
          const arcH = Math.max(1.8, Math.min(3.4, ixPosA.distanceTo(ixPosB) * 0.34));
          updateIxArcPositions(ixArcPrimary, ixPosA, ixPosB, arcH, 0x6f4ea0, 0.88, elapsed, true);

          for (let i = 0; i < ixDiffPages.length; i++) {
            const u = (elapsed * 0.44 + i / ixDiffPages.length) % 1;
            const pg = ixDiffPages[i];
            pg.position.set(
              ixPosA.x + (ixPosB.x - ixPosA.x) * u + Math.sin(elapsed * 3.5 + i * 2) * 0.14,
              ixPosA.y + (ixPosB.y - ixPosA.y) * u + Math.sin(u * Math.PI) * arcH,
              ixPosA.z + (ixPosB.z - ixPosA.z) * u + Math.cos(elapsed * 3.0 + i) * 0.12
            );
            pg.rotation.set(Math.sin(elapsed * 4 + i) * 0.35, elapsed * 1.9 + i * 2.1, Math.cos(elapsed * 3.2 + i) * 0.25);
            const sc = Math.sin(u * Math.PI) * 0.45 + 0.65;
            pg.scale.setScalar(sc);
            pg.visible = true;
          }

          // Dual-owl secondary arc when Judge #2 is scaled up!
          if (robots.judge2) {
            const pJ2 = new THREE.Vector3(robots.judge2.root.position.x, robots.judge2.root.position.y + 1.20, robots.judge2.root.position.z);
            updateIxArcPositions(ixArcSecondary, ixPosA, pJ2, arcH * 1.08, 0xdca53e, 0.72, elapsed, false);
          }

          // Amber inspection halo orbiting Owl-Judge
          ixRippleRing.position.set(rTo.root.position.x, rTo.root.position.y + 0.10, rTo.root.position.z);
          const ripU = (elapsed * 0.62) % 1;
          ixRippleRing.scale.setScalar(1.1 + ripU * 1.9);
          ixRippleMat.color.setHex(0xe2a83c);
          ixRippleMat.opacity = (1 - ripU) * 0.52;
          ixRippleRing.visible = true;
        } else if (liveIx.kind === "revise" && rFrom && rTo) {
          // Owl-Judge / Inspect-Bot → Plant-Bot: Cinnabar-stamped feedback scroll!
          ixPosA.set(rFrom.root.position.x, rFrom.root.position.y + 1.15, rFrom.root.position.z);
          ixPosB.set(rTo.root.position.x, rTo.root.position.y + 1.05, rTo.root.position.z);
          const arcH = Math.max(1.6, Math.min(3.2, ixPosA.distanceTo(ixPosB) * 0.30));
          updateIxArcPositions(ixArcPrimary, ixPosA, ixPosB, arcH, 0xb83526, 0.88, elapsed, true);
          const u = (ixElapsed * 0.65) % 1;
          ixScrollProp.position.set(
            ixPosA.x + (ixPosB.x - ixPosA.x) * u,
            ixPosA.y + (ixPosB.y - ixPosA.y) * u + Math.sin(u * Math.PI) * arcH,
            ixPosA.z + (ixPosB.z - ixPosA.z) * u
          );
          ixScrollProp.rotation.set(elapsed * 3.0, elapsed * 2.2, 0.4);
          ixScrollProp.visible = true;
        } else if (liveIx.kind === "harvest" && rFrom) {
          // Harvest Celebration: Sunlit golden rice-chaff & celadon motes arcing onto the Harvest Table!
          ixPosA.set(rFrom.root.position.x, rFrom.root.position.y + 1.2, rFrom.root.position.z);
          ixPosB.set(harvestAnchorPos.x, harvestAnchorPos.y + 1.35, harvestAnchorPos.z);
          updateIxArcPositions(ixArcPrimary, ixPosA, ixPosB, 2.4, 0xd99b2a, 0.85, elapsed, true);
          ixSparkleMat.color.setHex(0xf7cf62);
          ixSparkleMesh.visible = true;
          for (let i = 0; i < IX_SPARKLE_COUNT; i++) {
            const u = (elapsed * 0.52 + i / IX_SPARKLE_COUNT) % 1;
            const swirl = Math.sin(elapsed * 4.0 + i * 1.4) * 0.38;
            dummy.position.set(
              ixPosA.x + (ixPosB.x - ixPosA.x) * u + swirl,
              ixPosA.y + (ixPosB.y - ixPosA.y) * u + Math.sin(u * Math.PI) * 2.4 + Math.cos(elapsed * 3 + i) * 0.16,
              ixPosA.z + (ixPosB.z - ixPosA.z) * u + Math.cos(elapsed * 3.6 + i) * 0.32
            );
            const sc = (0.55 + Math.sin(u * Math.PI) * 0.85);
            dummy.scale.set(sc, sc * 1.35, sc * 0.6);
            dummy.rotation.set(elapsed * 2 + i, elapsed * 3, i);
            dummy.updateMatrix();
            ixSparkleMesh.setMatrixAt(i, dummy.matrix);
          }
          ixSparkleMesh.instanceMatrix.needsUpdate = true;

          const ripU = (elapsed * 0.68) % 1;
          ixRippleRing.position.set(harvestAnchorPos.x, harvestAnchorPos.y + 0.12, harvestAnchorPos.z);
          ixRippleRing.scale.setScalar(1.6 + ripU * 4.2);
          ixRippleMat.color.setHex(0xe5b244);
          ixRippleMat.opacity = (1 - ripU) * 0.62;
          ixRippleRing.visible = true;

          // Time-Adaptive Kongming Sky Lanterns drifting upward across Day, Dusk & Night!
          skyLanternBodyMat.color.setHex(
            moodKey === "moonlit" ? 0xf7a846 : moodKey === "sunset" ? 0xf08c34 : 0xc83c2c
          );
          skyLanternBodyMesh.visible = true;
          skyLanternCoreMesh.visible = true;
          skyLanternEmberMesh.visible = true;
          const riseCycle = 6.2;
          for (let i = 0; i < SKY_LANTERN_COUNT; i++) {
            const ls = skyLanternSeeds[i];
            const lt = ((ixElapsed - ls.delay) % riseCycle + riseCycle) % riseCycle;
            const u = lt / riseCycle;
            const active = ixElapsed >= ls.delay * 0.5;
            const lx = ls.x + Math.sin(elapsed * 1.15 + ls.phase) * ls.swayAmp;
            const ly = ls.baseY + lt * ls.speed;
            const lz = ls.z + Math.cos(elapsed * 0.95 + ls.phase) * ls.swayAmp;
            const env = active ? Math.min(1, u * 5.0) * Math.min(1, (1 - u) * 4.0) : 0;
            const sc = ls.scale * env;

            dummy.position.set(lx, ly, lz);
            dummy.rotation.set(Math.sin(elapsed * 1.3 + ls.phase) * 0.08, elapsed * 0.4 + ls.phase, Math.cos(elapsed * 1.1 + ls.phase) * 0.08);
            dummy.scale.setScalar(sc);
            dummy.updateMatrix();
            skyLanternBodyMesh.setMatrixAt(i, dummy.matrix);

            dummy.position.set(lx, ly - 0.16 * sc, lz);
            dummy.scale.setScalar(sc * (0.94 + Math.sin(elapsed * 9.0 + i) * 0.08));
            dummy.updateMatrix();
            skyLanternCoreMesh.setMatrixAt(i, dummy.matrix);

            for (let e = 0; e < 2; e++) {
              const eu = (elapsed * 0.85 + i * 0.23 + e * 0.5) % 1;
              dummy.position.set(
                lx + Math.sin(elapsed * 3.0 + i + e * 2.1) * 0.22,
                ly - 0.34 - eu * 0.95,
                lz + Math.cos(elapsed * 2.6 + i + e) * 0.22
              );
              dummy.rotation.set(elapsed * 2, elapsed * 3, 0);
              dummy.scale.setScalar(sc * (1 - eu) * 0.85);
              dummy.updateMatrix();
              skyLanternEmberMesh.setMatrixAt(i * 2 + e, dummy.matrix);
            }
          }
          skyLanternBodyMesh.instanceMatrix.needsUpdate = true;
          skyLanternCoreMesh.instanceMatrix.needsUpdate = true;
          skyLanternEmberMesh.instanceMatrix.needsUpdate = true;
        } else if (liveIx.kind === "greet" && rFrom && rTo) {
          // Subtle daytime friendly sparkle puff between two greeting bots
          ixMid.set(
            (rFrom.root.position.x + rTo.root.position.x) * 0.5,
            Math.max(rFrom.root.position.y, rTo.root.position.y) + 1.25,
            (rFrom.root.position.z + rTo.root.position.z) * 0.5
          );
          ixSparkleMat.color.setHex(0xf4d67c);
          ixSparkleMesh.visible = true;
          const u = Math.min(1, ixElapsed / liveIx.duration);
          for (let i = 0; i < IX_SPARKLE_COUNT; i++) {
            if (i >= 5) { dummy.scale.set(0, 0, 0); dummy.updateMatrix(); ixSparkleMesh.setMatrixAt(i, dummy.matrix); continue; }
            const ang = (i / 5) * Math.PI * 2 + elapsed * 2.0;
            const rad = 0.18 + u * 0.58;
            dummy.position.set(ixMid.x + Math.cos(ang) * rad, ixMid.y + u * 0.55, ixMid.z + Math.sin(ang) * rad);
            const sc = Math.sin(u * Math.PI) * 0.72;
            dummy.scale.set(sc, sc, sc); dummy.rotation.set(elapsed, ang, 0); dummy.updateMatrix();
            ixSparkleMesh.setMatrixAt(i, dummy.matrix);
          }
          ixSparkleMesh.instanceMatrix.needsUpdate = true;
        }
      }

      for (const t of activeTethers) {
        const p0 = t.fromRobot.root.position;
        const p1 = t.toRobot ? t.toRobot.root.position : t.toPos;
        const arr = t.line.geometry.attributes.position.array;
        const arcH = t.isConflict ? 2.8 : 2.1;
        for (let i = 0; i <= 24; i++) {
          const u = i / 24;
          arr[i * 3] = p0.x + (p1.x - p0.x) * u;
          arr[i * 3 + 1] = p0.y + 1.1 + (p1.y - (p0.y + 1.1)) * u + Math.sin(u * Math.PI) * arcH;
          arr[i * 3 + 2] = p0.z + (p1.z - p0.z) * u;
        }
        t.line.geometry.attributes.position.needsUpdate = true;
      }

      for (const [bId, vb] of Object.entries(villageBuildings)) {
        const isSel = world.selectedBuilding === bId, isHov = hoveredBuildingId === bId, showRing = isSel || isHov;
        vb.selRing.visible = showRing;
        if (showRing) {
          const pulse = 1 + Math.sin(elapsed * 3.2) * 0.04;
          vb.selRing.scale.set(pulse, pulse, 1);
          vb.selRing.material.color.setHex(isSel ? 0xc48624 : 0x2f8f63);
          vb.selRing.material.opacity = isSel ? 0.85 : 0.62;
        }
        if (vb.beaconOrb.visible) {
          vb.beaconOrb.position.y = vb.topY + 0.56 + Math.sin(elapsed * 2.8) * 0.12;
          vb.beaconOrb.rotation.y = elapsed * 1.4;
        }
      }

      // Populate pre-allocated ambientState with zero per-frame allocations!
      ambientBusyAnchors.length = 0;
      ambientState.activePhase = world.activePhase || "";
      ambientState.moodKey = moodKey;
      ambientState.isNightTime = isNightTime;
      ambientState.mergedCount = world.mergedCount || 0;
      ambientState.fishingSpot = null;
      ambientState.fluteSpot = null;

      let busyCursor = 0;
      for (const r of robotList) {
        if (r._hobbyKey === "fishing" && !ambientState.fishingSpot) {
          ambientFishingSpot.x = r.root.position.x + Math.sin(r.yaw) * 1.65;
          ambientFishingSpot.z = r.root.position.z + Math.cos(r.yaw) * 1.65;
          ambientState.fishingSpot = ambientFishingSpot;
        } else if (r._hobbyKey === "flute" && !ambientState.fluteSpot) {
          ambientFluteSpot.x = r.root.position.x;
          ambientFluteSpot.y = r.root.position.y + 0.85;
          ambientFluteSpot.z = r.root.position.z;
          ambientState.fluteSpot = ambientFluteSpot;
        }
        if (r._isActive && busyCursor < MAX_AMBIENT_BUSY) {
          const slot = ambientBusyPool[busyCursor++];
          if (r.assignedBuildingId && villageBuildings[r.assignedBuildingId]) {
            const vb = villageBuildings[r.assignedBuildingId];
            slot.x = vb.plot.x;
            slot.y = vb.y + vb.topY * 0.85;
            slot.z = vb.plot.z;
          } else {
            slot.x = r.root.position.x;
            slot.y = r.root.position.y + 1.1;
            slot.z = r.root.position.z;
          }
          ambientBusyAnchors.push(slot);
        }
      }

      harvestMonument?.update(elapsed, dt, moodKey);
      ambientLife?.update(elapsed, dt, ambientState);
    }

    renderer.render(scene, camera);

    if (onFrameProject) {
      const robotAnchors = [];
      const ixLabelMap = {
        handoff_from: "Handoff", handoff_to: "Briefing",
        verify_from: "Testing", verify_to: "Checking",
        review_from: "In Review", review_to: "Reviewing",
        revise_from: "Feedback", revise_to: "Revising",
        harvest: "Harvested!",
      };
      for (const r of Object.values(robots)) {
        // Tightly attached right above the bot's actual animated head/hat/ear-tufts!
        const headOffset = r._restingMode === "kang" ? 1.05 : (r.hat ? 1.82 : r.def.owl ? 1.74 : 1.62);
        const pr = projectWorldPoint(r.root.position.x, r.root.position.y + r.bodyGroup.position.y + headOffset, r.root.position.z);
        const ixTag = r._ixRole ? ixLabelMap[r._ixRole] : null;
        const label = ixTag
          ? `${r.def.label} · ${ixTag}`
          : r._isActive
            ? r.def.activeLabel
            : r._restingMode === "kang"
              ? `${r.def.label} · Resting`
              : r._restingMode === "hearth"
                ? `${r.def.label} · Hearth`
                : r._hobbyLabel
                  ? `${r.def.label} · ${r._hobbyLabel}`
                  : r.def.label;
        robotAnchors.push({
          id: r.id, role: r.baseRole, slot: r.workerSlot, label,
          active: Boolean(r._isActive), selected: world.selectedUnitKey === r.id,
          x: pr.x, y: pr.y, visible: pr.visible,
        });
      }

      const stageCounters = {}, taskAnchors = [];
      for (const t of currentTasks) {
        if (t.status === "merged" || t.status === "cancelled") continue;
        const idx = stageCounters[t.status] || 0;
        stageCounters[t.status] = idx + 1;
        const pos = computeTaskAnchor3D(t, idx);
        const pr = projectWorldPoint(pos.x, pos.y, pos.z);
        taskAnchors.push({ task: t, buildingId: pos.buildingId, anchorLabel: pos.label, x: pr.x, y: pr.y, visible: pr.visible });
      }
      onFrameProject({ robots: robotAnchors, tasks: taskAnchors, width: viewW, height: viewH });
    }
  }

  rebuildWorldForTopology(activeTopology);
  const initAtmo = artEngine.applyStyle(artEngine.getActiveStyle(), { moodKey: lastMoodKey, biome: activeBiome, immediate: true });
  syncAuxiliaryAtmosphere(initAtmo, 1.0);
  world.onCountsChanged();
  world.onMilestonesChanged();
  animate();

  return { getPerfStats: world.getPerfStats };
}
