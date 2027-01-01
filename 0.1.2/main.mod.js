import * as PT from "https://cdn.polymodloader.com/cb/PolyTrackMods/PolyModLoader/0.6.3/PolyTypes.js";

/*
 * Smooth Visuals 0.1.2 - nur Grafik und Kamera, die Physik bleibt unberuehrt.
 *
 * WICHTIG: PolyTrack ersetzt Math.* durch eigene WASM-Versionen, die Fehler
 * werfen, solange WASM nicht geladen ist. Deshalb nutzt diese Mod Math nirgends
 * selbst (eigene Hilfsfunktionen unten).
 *
 * Taste F9: Mod an/aus.
 */

const PolyMod = PT.PolyMod;

const CFG = {
    smoothPosition: true, // false = nur Rotation/Zoom, Position bleibt wie im Spiel
    posRate: 20,        // Positions-Traegheit (kleiner = traeger)
    maxLag: 0.5,        // HARTE Obergrenze fuer den Nachzieh-Abstand (Welteinheiten)
    rotRate: 12,        // Rotations-Traegheit
    zoomMaxExtra: 8,   // max. FOV-Erweiterung bei Topspeed (Grad)
    zoomRate: 3.5,
    snapDistance: 25,   // groesserer Sprung = Teleport -> kein Smoothing
    filter: "saturate(1.14) contrast(1.06) brightness(1.02)",
    vignetteBase: 0.28,
    vignetteSpeed: 0.22,
    streaks: 70,
    shadowMapSize: 4096,
    shadowRadius: 2.5,
};

const STORE_KEY = "smoothvisuals_enabled";
let enabled = true;
try { enabled = localStorage.getItem(STORE_KEY) !== "0"; } catch (e) {}

const S = { speedT: 0, renderers: [], cams: new WeakMap(), peak: 20, lastShadowScan: 0 };

/* ---------- Math-freie Hilfsfunktionen ---------- */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (t) => t * t * (3 - 2 * t);
const rate = (r, dt) => { const x = r * dt; return x / (1 + x); };
function sqrt(x) {
    if (x <= 0) return 0;
    let g = x > 1 ? x * 0.5 : 1;
    for (let i = 0; i < 14; i++) g = 0.5 * (g + x / g);
    return g;
}
let seed = 123456789;
function rnd() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
}

/* ---------- Renderer einfangen ---------- */
function hookRenderers() {
    if (globalThis.__svHooked) return;
    globalThis.__svHooked = true;

    // Weg 1: three.js Devtools-Event (falls vorhanden)
    if (!window.__THREE_DEVTOOLS__) {
        const target = new EventTarget();
        window.__THREE_DEVTOOLS__ = target;
    }
    try {
        window.__THREE_DEVTOOLS__.addEventListener("observe", (e) => {
            const o = e.detail;
            if (o && o.isWebGLRenderer) registerRenderer(o);
        });
    } catch (e) {}

    // Weg 2: wie die Render-Distance-Mod, aber fuer isWebGLRenderer
    // (die Kamera-Eigenschaft bleibt unberuehrt, damit andere Mods nicht kollidieren).
    // Der Konstruktor ist beim Setzen noch nicht fertig, daher spaeter patchen.
    try {
        Object.defineProperty(Object.prototype, "isWebGLRenderer", {
            configurable: true,
            enumerable: false,
            get() { return undefined; },
            set(v) {
                Object.defineProperty(this, "isWebGLRenderer", {
                    value: v, writable: true, configurable: true, enumerable: true
                });
                if (v === true) {
                    const self = this;
                    setTimeout(() => registerRenderer(self), 0);
                }
            }
        });
    } catch (e) {
        console.warn("[SmoothVisuals] Prototype-Hook fehlgeschlagen:", e);
    }
}

function registerRenderer(renderer) {
    if (!renderer || renderer.__svHooked || typeof renderer.render !== "function") return;
    renderer.__svHooked = true;
    S.renderers.push(renderer);

    const origRender = renderer.render.bind(renderer);
    renderer.render = function (scene, camera) {
        if (!enabled || !camera || camera.isPerspectiveCamera !== true) {
            return origRender(scene, camera);
        }
        let isMain = true;
        try { isMain = renderer.getRenderTarget() === null; } catch (e) {}
        if (!isMain) return origRender(scene, camera);

        try { scanShadows(renderer, scene); } catch (e) {}
        return renderWithCamera(origRender, scene, camera);
    };
    applyLook(renderer);
    console.log("[SmoothVisuals] Renderer verbunden");
}

/* ---------- Kamera: Traegheit + Speed-Zoom ---------- */
function renderWithCamera(origRender, scene, camera) {
    const rawPos = { x: camera.position.x, y: camera.position.y, z: camera.position.z };
    const rawQuat = camera.quaternion.clone();
    const rawFov = camera.fov;
    let modified = false;

    try {
        const now = performance.now();
        let st = S.cams.get(camera);
        if (!st) {
            st = { pos: { ...rawPos }, quat: rawQuat.clone(), last: { ...rawPos }, t: now, speed: 0, zoom: 0 };
            S.cams.set(camera, st);
        } else {
            const dtMs = now - st.t;
            if (dtMs >= 2) {
                const dt = clamp(dtMs / 1000, 0.001, 0.1);
                const dx = rawPos.x - st.last.x, dy = rawPos.y - st.last.y, dz = rawPos.z - st.last.z;
                const dist = sqrt(dx * dx + dy * dy + dz * dz);

                if (dist > CFG.snapDistance) {
                    st.pos = { ...rawPos };
                    st.quat.copy(rawQuat);
                    st.speed = 0;
                } else {
                    st.speed += (dist / dt - st.speed) * rate(4, dt);
                    const kp = rate(CFG.posRate, dt);
                    if (CFG.smoothPosition) {
                        st.pos.x += (rawPos.x - st.pos.x) * kp;
                        st.pos.y += (rawPos.y - st.pos.y) * kp;
                        st.pos.z += (rawPos.z - st.pos.z) * kp;
                        // Abstand zur echten Kamera begrenzen, sonst "springt" das Auto bei Tempo
                        const ox = st.pos.x - rawPos.x, oy = st.pos.y - rawPos.y, oz = st.pos.z - rawPos.z;
                        const ol = sqrt(ox * ox + oy * oy + oz * oz);
                        if (ol > CFG.maxLag) {
                            const f = CFG.maxLag / ol;
                            st.pos.x = rawPos.x + ox * f;
                            st.pos.y = rawPos.y + oy * f;
                            st.pos.z = rawPos.z + oz * f;
                        }
                    } else {
                        st.pos.x = rawPos.x; st.pos.y = rawPos.y; st.pos.z = rawPos.z;
                    }
                    st.quat.slerp(rawQuat, rate(CFG.rotRate, dt));
                }
                const p = S.peak * (1 - dt * 0.01);
                S.peak = st.speed > p ? st.speed : p < 20 ? 20 : p;
                const target = smooth(clamp((st.speed / S.peak - 0.35) / 0.6, 0, 1));
                st.zoom += (target - st.zoom) * rate(CFG.zoomRate, dt);
                S.speedT = st.zoom;
                st.last = { ...rawPos };
                st.t = now;
            }
        }
        if (!camera.parent || camera.parent.isScene) {
            camera.position.set(st.pos.x, st.pos.y, st.pos.z);
            camera.quaternion.copy(st.quat);
        }
        camera.fov = rawFov + st.zoom * CFG.zoomMaxExtra;
        camera.updateProjectionMatrix();
        modified = true;
    } catch (e) {
        // z.B. Math/WASM noch nicht bereit: unveraendert weiterrendern
    }

    try {
        return origRender(scene, camera);
    } finally {
        if (modified) {
            camera.position.set(rawPos.x, rawPos.y, rawPos.z);
            camera.quaternion.copy(rawQuat);
            camera.fov = rawFov;
            try { camera.updateProjectionMatrix(); } catch (e) {}
        }
    }
}

/* ---------- Schatten ---------- */
function scanShadows(renderer, scene) {
    const now = performance.now();
    if (now - S.lastShadowScan < 1000) return;
    S.lastShadowScan = now;
    if (renderer.shadowMap && renderer.shadowMap.enabled && renderer.shadowMap.type < 2) {
        renderer.shadowMap.type = 2; // PCFSoftShadowMap
        renderer.shadowMap.needsUpdate = true;
    }
    const maxTex = (renderer.capabilities && renderer.capabilities.maxTextureSize) || 2048;
    const size = CFG.shadowMapSize < maxTex ? CFG.shadowMapSize : maxTex;
    for (const o of scene.children) {
        if (!o.isLight || !o.castShadow || !o.shadow || o.__svShadow) continue;
        o.__svShadow = true;
        o.shadow.mapSize.set(size, size);
        o.shadow.radius = CFG.shadowRadius;
        if (!o.shadow.normalBias) o.shadow.normalBias = 0.03;
        if (o.shadow.map) { o.shadow.map.dispose(); o.shadow.map = null; }
    }
}

/* ---------- Look + Speed-Streifen ---------- */
let vignette = null, streakCanvas = null, streakCtx = null;
const streakList = [];

function applyLook(renderer) {
    const canvas = renderer.domElement;
    if (canvas) canvas.style.filter = enabled ? CFG.filter : "";
    if (vignette) return;

    vignette = document.createElement("div");
    vignette.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:1;" +
        "background:radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(0,0,0,1) 135%);" +
        "opacity:0;transition:opacity .3s;";
    document.body.appendChild(vignette);

    streakCanvas = document.createElement("canvas");
    streakCanvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;";
    document.body.appendChild(streakCanvas);
    streakCtx = streakCanvas.getContext("2d");
    window.addEventListener("resize", resizeStreaks);
    resizeStreaks();
    requestAnimationFrame(overlayLoop);
}

function resizeStreaks() {
    if (!streakCanvas) return;
    streakCanvas.width = window.innerWidth;
    streakCanvas.height = window.innerHeight;
}

function newStreak() {
    let x, y, d;
    do { x = rnd() * 2 - 1; y = rnd() * 2 - 1; d = x * x + y * y; } while (d > 1 || d < 0.01);
    const n = sqrt(d);
    return { dx: x / n, dy: y / n, r: 0.35 + rnd() * 0.5, v: 0.6 + rnd() * 0.9, len: 0.05 + rnd() * 0.12 };
}

function overlayLoop() {
    requestAnimationFrame(overlayLoop);
    try {
        const w = streakCanvas.width, h = streakCanvas.height;
        streakCtx.clearRect(0, 0, w, h);
        if (!enabled) { vignette.style.opacity = "0"; return; }
        const t = S.speedT;
        vignette.style.opacity = String(CFG.vignetteBase + CFG.vignetteSpeed * t);
        if (t < 0.05) return;

        while (streakList.length < CFG.streaks) streakList.push(newStreak());
        const cx = w / 2, cy = h / 2;
        const maxR = sqrt(cx * cx + cy * cy);
        streakCtx.lineCap = "round";
        for (const s of streakList) {
            s.r += s.v * 0.025 * (0.3 + t);
            if (s.r > 1.05) { Object.assign(s, newStreak()); s.r = 0.35; }
            const r0 = s.r * maxR;
            const r1 = (s.r + s.len * (0.4 + t)) * maxR;
            const alpha = clamp((s.r - 0.3) * 1.6, 0, 1) * t * 0.35;
            streakCtx.strokeStyle = "rgba(255,255,255," + alpha.toFixed(3) + ")";
            streakCtx.lineWidth = 1 + s.r * 1.6;
            streakCtx.beginPath();
            streakCtx.moveTo(cx + s.dx * r0, cy + s.dy * r0);
            streakCtx.lineTo(cx + s.dx * r1, cy + s.dy * r1);
            streakCtx.stroke();
        }
    } catch (e) {}
}

/* ---------- An/Aus ---------- */
function setEnabled(v) {
    enabled = v;
    try { localStorage.setItem(STORE_KEY, v ? "1" : "0"); } catch (e) {}
    for (const r of S.renderers) if (r.domElement) r.domElement.style.filter = v ? CFG.filter : "";
}
window.addEventListener("keydown", (e) => {
    if (e.key === "F9") { e.preventDefault(); setEnabled(!enabled); }
});

/* ---------- Mod-Klasse ---------- */
class SmoothVisualsMod extends PolyMod {
    preInit = (pml) => {
        // vor dem Erzeugen des Renderers
        try { hookRenderers(); console.log("[SmoothVisuals] Hook installiert"); }
        catch (e) { console.error("[SmoothVisuals] Hook fehlgeschlagen:", e); }
    }
    init = (pml) => {
        this.pml = pml;
        hookRenderers();
    }
    postInit = () => {
        console.log("[SmoothVisuals] aktiv, Renderer: " + S.renderers.length);
    }
}

export let polyMod = new SmoothVisualsMod();
