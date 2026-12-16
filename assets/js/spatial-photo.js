import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';

/**
 * Apple-style Spatial Photo (2D + AI Depth Map -> Interactive 3D Parallax Occlusion)
 * Uses 24-step raymarched Parallax Occlusion Mapping with 5-step binary refinement
 * so foreground subjects cleanly occlude the background without rubbery tearing.
 */

export const SPATIAL_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const SPATIAL_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uColorMap;
  uniform sampler2D uDepthMap;
  uniform vec2 uPointer;      // normalized [-1, 1] parallax offset
  uniform float uStrength;    // parallax depth amplitude (0.0 = flat 2D, ~0.045 = Apple spatial)
  uniform float uFocus;       // depth pivot plane (0.45 keeps midground anchored)
  uniform float uOverscan;    // subtle UV zoom (1.06) to hide shifted borders
  uniform float uSheen;       // subtle warm glass specular highlight
  uniform float uMix3D;       // 0.0 -> 1.0 smooth transition between 2D and 3D

  varying vec2 vUv;

  float sampleDepth(vec2 uv) {
    return texture2D(uDepthMap, clamp(uv, 0.002, 0.998)).r;
  }

  vec2 parallaxOcclusionUV(vec2 baseUv, vec2 shift) {
    const int STEPS = 24;
    const int REFINE = 5;

    // Physically accurate window-parallax raymarch:
    // Start at foreground plane (h = 1.0) and march to background (h = 0.0).
    // Moving eye/cursor right (+shift.x) shifts foreground left & reveals background to the right.
    vec2 startUv = baseUv + shift * (1.0 - uFocus);
    vec2 endUv   = baseUv - shift * uFocus;
    vec2 stepUv  = (endUv - startUv) / float(STEPS);

    float layerStep = 1.0 / float(STEPS);
    float currH = 1.0;
    vec2 currUv = startUv;
    float currD = sampleDepth(currUv);

    vec2 prevUv = currUv;
    float prevH = currH;

    for (int i = 0; i < STEPS; i++) {
      if (currD >= currH) {
        break;
      }
      prevUv = currUv;
      prevH  = currH;
      currUv += stepUv;
      currH  -= layerStep;
      currD  = sampleDepth(currUv);
    }

    // Binary search refinement for razor-sharp foreground edges
    vec2 loUv = prevUv;
    float loH = prevH;
    vec2 hiUv = currUv;
    float hiH = currH;

    for (int j = 0; j < REFINE; j++) {
      vec2 midUv = 0.5 * (loUv + hiUv);
      float midH = 0.5 * (loH + hiH);
      float midD = sampleDepth(midUv);
      if (midD >= midH) {
        hiUv = midUv;
        hiH  = midH;
      } else {
        loUv = midUv;
        loH  = midH;
      }
    }

    return 0.5 * (loUv + hiUv);
  }

  void main() {
    // Apply slight overscan zoom around center so parallax never reveals clamped edges
    float zoom = mix(1.0, uOverscan, uMix3D);
    vec2 centeredUv = (vUv - 0.5) / zoom + 0.5;

    vec2 shift = vec2(uPointer.x, -uPointer.y) * (uStrength * uMix3D);
    vec2 uv = (uMix3D > 0.001 && length(shift) > 0.0001)
      ? parallaxOcclusionUV(centeredUv, shift)
      : centeredUv;

    uv = clamp(uv, 0.002, 0.998);
    vec4 color = texture2D(uColorMap, uv);

    // Subtle Apple Spatial depth lighting: foreground catches warm light, background slightly deeper
    float d = sampleDepth(uv);
    float tiltShade = (d - 0.45) * 0.06 * uMix3D;
    color.rgb *= (1.0 + tiltShade);

    // Soft glass specular sheen drifting with pointer
    vec2 sheenCenter = vec2(0.5 + uPointer.x * 0.35, 0.5 - uPointer.y * 0.35);
    float dist = length((vUv - sheenCenter) * vec2(1.2, 1.0));
    float gloss = smoothstep(0.65, 0.0, dist) * uSheen * uMix3D * (0.4 + 0.6 * d);
    color.rgb += vec3(1.0, 0.96, 0.9) * gloss;

    gl_FragColor = vec4(color.rgb, 1.0);
  }
`;

export function createSpatialMaterial(colorTex, depthTex, opts = {}) {
  return new THREE.ShaderMaterial({
    vertexShader: SPATIAL_VERT,
    fragmentShader: SPATIAL_FRAG,
    uniforms: {
      uColorMap: { value: colorTex },
      uDepthMap: { value: depthTex },
      uPointer:  { value: new THREE.Vector2(0, 0) },
      uStrength: { value: opts.strength ?? 0.052 },
      uFocus:    { value: opts.focus ?? 0.45 },
      uOverscan: { value: opts.overscan ?? 1.075 },
      uSheen:    { value: opts.sheen ?? 0.075 },
      uMix3D:    { value: opts.enabled === false ? 0.0 : 1.0 }
    }
  });
}

// Shared device gyroscope state (for iPhone / iPad / Android tilt)
export const gyroState = {
  active: false,
  x: 0,
  y: 0
};

let gyroBound = false;
export async function enableGyroTilt() {
  if (typeof DeviceOrientationEvent === 'undefined') return false;
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== 'granted') return false;
    } catch {
      return false;
    }
  }
  if (!gyroBound) {
    gyroBound = true;
    window.addEventListener('deviceorientation', (e) => {
      if (e.gamma == null || e.beta == null) return;
      // Normalize comfortable viewing tilt (~45° beta, ±25° gamma) to [-1, 1]
      gyroState.x = Math.max(-1, Math.min(1, e.gamma / 24));
      gyroState.y = Math.max(-1, Math.min(1, (e.beta - 45) / 24));
      gyroState.active = true;
    }, { passive: true });
  }
  gyroState.active = true;
  return true;
}

// Per-renderer texture loader helper (avoids sharing WebGLTexture state across contexts)
export function createTextureStore(maxAnisotropy = 4) {
  const loader = new THREE.TextureLoader();
  const colors = new Map();
  const depths = new Map();
  return {
    color(url) {
      if (!colors.has(url)) {
        const t = loader.load(url);
        t.colorSpace = THREE.SRGBColorSpace;
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.anisotropy = Math.min(8, maxAnisotropy);
        colors.set(url, t);
      }
      return colors.get(url);
    },
    depth(url) {
      if (!depths.has(url)) {
        const t = loader.load(url);
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        depths.set(url, t);
      }
      return depths.get(url);
    }
  };
}

/**
 * Self-contained Three.js Spatial Photo Canvas Controller
 * Used for each Residence Gallery stage and the Fullscreen Lightbox.
 */
export class SpatialPhotoViewer {
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = opts;
    this.enabled3D = true;
    this.isHovered = false;
    this.isVisible = true;
    this.targetX = 0;
    this.targetY = 0;
    this.currX = 0;
    this.currY = 0;
    this.currMix = 1;
    this.rafId = 0;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'spatial-canvas';
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
    container.prepend(this.canvas);

    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance'
      });
    } catch {
      this.canvas.remove();
      this.fallback = true;
      return;
    }

    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.textures = createTextureStore(this.renderer.capabilities.getMaxAnisotropy());
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    this.camera.position.z = 1;

    // 1x1 placeholder textures until setPhoto() is called
    const blank = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    blank.needsUpdate = true;
    this.material = createSpatialMaterial(blank, blank, {
      strength: opts.strength ?? 0.056,
      overscan: opts.overscan ?? 1.08,
      sheen: opts.sheen ?? 0.08
    });

    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.scene.add(this.mesh);

    this.clock = new THREE.Clock();
    this._bindEvents();
    this.resize();
    this._startLoop();
  }

  setPhoto(colorUrl, depthUrl) {
    if (this.fallback) return;
    this.material.uniforms.uColorMap.value = this.textures.color(colorUrl);
    this.material.uniforms.uDepthMap.value = this.textures.depth(depthUrl);
  }

  set3DEnabled(flag) {
    this.enabled3D = !!flag;
  }

  resize() {
    if (this.fallback) return;
    const w = this.container.clientWidth || 659;
    const h = this.container.clientHeight || 450;
    this.renderer.setSize(w, h, false);
  }

  _bindEvents() {
    const onMove = (clientX, clientY) => {
      const r = this.container.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const nx = ((clientX - r.left) / r.width - 0.5) * 2;
      const ny = ((clientY - r.top) / r.height - 0.5) * 2;
      this.targetX = Math.max(-1, Math.min(1, nx));
      this.targetY = Math.max(-1, Math.min(1, ny));
      this.isHovered = true;
    };

    this.container.addEventListener('pointermove', (e) => onMove(e.clientX, e.clientY));
    this.container.addEventListener('pointerleave', () => { this.isHovered = false; });
    this.container.addEventListener('touchmove', (e) => {
      if (e.touches.length) onMove(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });
    this.container.addEventListener('touchend', () => { this.isHovered = false; });

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.container);

    if ('IntersectionObserver' in window) {
      this.io = new IntersectionObserver((entries) => {
        this.isVisible = entries[0].isIntersecting;
      }, { threshold: 0.05 });
      this.io.observe(this.container);
    }
  }

  _startLoop() {
    const tick = () => {
      this.rafId = requestAnimationFrame(tick);
      if (!this.isVisible) return;

      const t = this.clock.getElapsedTime();
      const desiredMix = this.enabled3D ? 1.0 : 0.0;
      this.currMix += (desiredMix - this.currMix) * 0.1;
      this.material.uniforms.uMix3D.value = this.currMix;

      let gx, gy;
      if (this.isHovered) {
        gx = this.targetX;
        gy = this.targetY;
      } else if (gyroState.active) {
        gx = gyroState.x;
        gy = gyroState.y;
      } else {
        // Gentle Apple Spatial "breathing" orbit when idle
        gx = Math.sin(t * 0.72) * 0.44;
        gy = Math.sin(t * 0.48 + 1.1) * 0.28;
      }

      this.currX += (gx - this.currX) * 0.085;
      this.currY += (gy - this.currY) * 0.085;
      this.material.uniforms.uPointer.value.set(this.currX, this.currY);

      // Subtle Apple-style 3D glass card tilt on the parent frame
      if (this.opts.tiltFrame && this.currMix > 0.02) {
        const rx = (-this.currY * 3.2 * this.currMix).toFixed(2);
        const ry = (this.currX * 4.2 * this.currMix).toFixed(2);
        this.container.style.transform = `perspective(1100px) rotateX(${rx}deg) rotateY(${ry}deg)`;
      } else if (this.opts.tiltFrame) {
        this.container.style.transform = '';
      }

      this.renderer.render(this.scene, this.camera);
    };
    tick();
  }
}
