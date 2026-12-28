import { memo, useEffect, useRef } from 'react';

const VERT = `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

const BLACKHOLE_FRAG = `
  precision highp float;
  varying vec2 vUv;

  uniform vec2 uRes;
  uniform float uTime;
  uniform vec2 uTilt;
  uniform float uHdrEncode;
  uniform float uCenterOffset;

  const float RS = 1.0;
  const float B_CRIT = 2.59807621;
  const float R_IN = 3.15;
  const float R_OUT = 18.0;

  float hash31(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
  }

  vec3 hash33(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx);
  }

  float noise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);

    float n000 = hash31(i);
    float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash31(i + vec3(1.0, 1.0, 1.0));

    float nx00 = mix(n000, n100, u.x);
    float nx10 = mix(n010, n110, u.x);
    float nx01 = mix(n001, n101, u.x);
    float nx11 = mix(n011, n111, u.x);

    float nxy0 = mix(nx00, nx10, u.y);
    float nxy1 = mix(nx01, nx11, u.y);
    return mix(nxy0, nxy1, u.z);
  }

  float fbm3(vec3 p) {
    float v = 0.0;
    float a = 0.5;
    mat3 rot = mat3(
       0.80,  0.60,  0.00,
      -0.60,  0.80,  0.00,
       0.00,  0.00,  1.00
    );
    for (int i = 0; i < 3; i++) {
      v += a * noise3(p);
      p = rot * p * 2.02 + vec3(19.3, 37.1, 13.7);
      a *= 0.5;
    }
    return v * 1.142857;
  }

  float fbm4(vec3 p) {
    float v = 0.0;
    float a = 0.5;
    mat3 rot = mat3(
       0.80,  0.60,  0.00,
      -0.60,  0.80,  0.00,
       0.00,  0.00,  1.00
    );
    for (int i = 0; i < 4; i++) {
      v += a * noise3(p);
      p = rot * p * 2.02 + vec3(19.3, 37.1, 13.7);
      a *= 0.5;
    }
    return v * 1.066667;
  }

  vec3 geodesicAccel(vec3 p, float h2) {
    float invR = inversesqrt(dot(p, p));
    float invR2 = invR * invR;
    return -1.5 * RS * h2 * p * (invR2 * invR2 * invR);
  }

  vec4 sampleDisk(vec3 p, vec3 v, float time, int crossingIdx, float impactB) {
    float r = length(p.xz);
    if (r < R_IN - 0.25 || r > R_OUT) return vec4(0.0);

    float radialNorm = clamp((r - R_IN) / (R_OUT - R_IN), 0.0, 1.0);
    float innerEdge = smoothstep(R_IN - 0.16, R_IN + 0.55, r);
    float outerFade = pow(1.0 - radialNorm, 1.75);
    float radialProfile = innerEdge * outerFade * (1.45 / (0.36 + radialNorm * 2.15));

    float phi = atan(p.z, p.x);
    float lr = log(max(r, 1.0));

    float aSlow = phi + 2.6 * lr - time * 0.20;
    float aMid  = phi + 5.0 * lr - time * 0.36;
    float aFast = phi + 8.4 * lr - time * 0.58;

    float cSlow = cos(aSlow), sSlow = sin(aSlow);
    float cMid  = cos(aMid),  sMid  = sin(aMid);
    float cFast = cos(aFast), sFast = sin(aFast);

    float warp1 = fbm3(vec3(cSlow * 0.85, sSlow * 0.85, lr * 3.6 - time * 0.03));
    float warp2 = fbm3(vec3(cMid * 1.2 + warp1 * 0.5, sMid * 1.2 - warp1 * 0.5, lr * 7.2 + warp1 * 1.1));

    float streamA = fbm4(vec3(cMid * 0.72, sMid * 0.72, lr * 14.5 + warp1 * 1.6));
    float streamB = fbm4(vec3(cFast * 1.18, sFast * 1.18, lr * 26.0 - warp2 * 1.85));

    float ridgesA = smoothstep(0.16, 0.84, streamA);
    float ridgesB = pow(clamp(1.0 - abs(streamB * 2.0 - 1.0), 0.0, 1.0), 1.35);
    float fineDetail = smoothstep(0.35, 0.75, streamB) * 0.22;

    float plasma = mix(0.20, 1.18, ridgesA) * mix(0.48, 1.28, warp2) + (ridgesB * 0.36 + fineDetail) * smoothstep(0.22, 0.78, streamA);

    float innerDelta = (r - (R_IN + 0.32)) * 2.1;
    float innerGlow = exp(-(innerDelta * innerDelta)) * (0.55 + 0.75 * ridgesB);
    float density = radialProfile * plasma + innerGlow * 0.28 * innerEdge;

    vec3 velDir = normalize(vec3(p.z, 0.0, -p.x));
    float beta = clamp(sqrt(0.42 * RS / max(r - 0.85 * RS, 0.6)), 0.0, 0.42);
    float gamma = inversesqrt(1.0 - beta * beta);
    float cosTheta = dot(velDir, -v);
    float doppler = 1.0 / (gamma * (1.0 - beta * cosTheta));
    float gravRedshift = sqrt(max(1.0 - RS / max(r, 1.08), 0.16));
    float gFactor = doppler * gravRedshift;

    float beaming = pow(clamp(gFactor, 0.62, 1.44), 1.35);

    float heat = clamp(
      (1.0 - radialNorm) * 0.56 +
      (gFactor - 0.82) * 0.42 +
      ridgesB * 0.24 +
      innerGlow * 0.38,
      0.0, 1.35
    );

    vec3 cDeepEmber = vec3(0.18, 0.032, 0.004);
    vec3 cBurntOrg  = vec3(0.68, 0.17, 0.018);
    vec3 cSolarGold = vec3(1.00, 0.49, 0.09);
    vec3 cChampagne = vec3(1.00, 0.80, 0.44);
    vec3 cWhiteHot  = vec3(1.00, 0.96, 0.86);

    vec3 col = mix(cDeepEmber, cBurntOrg, smoothstep(0.00, 0.30, heat));
    col = mix(col, cSolarGold, smoothstep(0.24, 0.58, heat));
    col = mix(col, cChampagne, smoothstep(0.54, 0.90, heat));
    col = mix(col, cWhiteHot, smoothstep(0.84, 1.24, heat));

    float hotStreak = smoothstep(0.95, 1.28, gFactor) * smoothstep(6.5, R_IN, r) * smoothstep(0.35, 0.85, ridgesB + innerGlow);
    col += vec3(1.0, 0.95, 0.82) * pow(hotStreak, 1.8) * 0.42;

    col = mix(col, vec3(0.22, 0.045, 0.006), smoothstep(0.55, 0.98, radialNorm) * 0.55);

    float cosInc = abs(v.y);
    float pathBoost = clamp(0.28 / max(cosInc, 0.24), 0.72, 1.38);
    float intensity = density * beaming * pathBoost * 0.68;

    if (crossingIdx >= 2) {
      float aliasMask = smoothstep(B_CRIT + 0.04, B_CRIT + 0.24, impactB);
      intensity *= 0.68 * aliasMask;
      col = mix(col, vec3(1.0, 0.76, 0.40), 0.25);
    }

    float alpha = clamp(density * pathBoost * 0.72, 0.0, 0.92);
    return vec4(col * intensity, alpha);
  }

  vec3 rotParallax(vec3 d, vec2 shift) {
    float cy = cos(shift.x), sy = sin(shift.x);
    vec3 p = vec3(d.x * cy + d.z * sy, d.y, -d.x * sy + d.z * cy);
    float cx = cos(shift.y), sx = sin(shift.y);
    return vec3(p.x, p.y * cx - p.z * sx, p.y * sx + p.z * cx);
  }

  vec3 starLayer(vec3 dir, float scale, float densityThresh, float time) {
    vec3 p = dir * scale;
    vec3 cell = floor(p);
    vec3 f = fract(p);

    vec3 rnd = hash33(cell);
    if (rnd.x < densityThresh) return vec3(0.0);

    vec3 starPos = 0.20 + 0.60 * hash33(cell + 19.7);
    float d = length(f - starPos);

    float size = mix(0.024, 0.064, pow(rnd.y, 2.5));
    float core = exp(-(d * d) / (size * size * 0.18));
    float halo = exp(-d / (size * 0.9)) * 0.18 * smoothstep(0.42, 1.0, rnd.z);

    float twinkle = 0.80 + 0.20 * sin(time * (1.1 + rnd.z * 2.2) + rnd.x * 62.8);
    float mag = pow(rnd.z, 1.5) * 2.1 + 0.55;

    vec3 coldStar = vec3(0.74, 0.86, 1.0);
    vec3 midStar  = vec3(0.99, 0.99, 1.0);
    vec3 warmStar = vec3(1.0, 0.86, 0.66);
    vec3 tint = rnd.y < 0.5 ? mix(coldStar, midStar, rnd.y * 2.0) : mix(midStar, warmStar, (rnd.y - 0.5) * 2.0);
    return tint * (core + halo) * mag * twinkle;
  }

  vec3 sampleStars(vec3 dir, float time, vec2 tilt) {
    vec3 dNear = rotParallax(dir, tilt * 0.14);
    vec3 dMid  = rotParallax(dir, tilt * 0.085);
    vec3 dFar  = rotParallax(dir, tilt * 0.045);
    vec3 dDeep = rotParallax(dir, tilt * 0.022);

    vec3 stars = starLayer(dNear, 28.0, 0.875, time) * 1.65;
    stars += starLayer(dMid,  54.0, 0.885, time) * 1.25;
    stars += starLayer(dFar,  96.0, 0.900, time) * 0.90;
    stars += starLayer(dDeep, 158.0, 0.915, time) * 0.58;
    return stars;
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy - vec2((0.5 + uCenterOffset) * uRes.x, 0.5 * uRes.y)) / uRes.y;

    float camDist = 28.0;
    // Fixed cinematic Gargantua angle (stars still parallax with uTilt)
    float incl = 0.145;
    float yaw = 0.0;

    float cosIncl = cos(incl);
    vec3 camPos = vec3(
      camDist * cosIncl * sin(yaw),
      camDist * sin(incl),
      camDist * cosIncl * cos(yaw)
    );

    vec3 forward = normalize(-camPos);
    vec3 worldUp = normalize(vec3(0.044, 1.0, 0.0));
    vec3 right = normalize(cross(forward, worldUp));
    vec3 up = cross(right, forward);

    float visibleWidth = max(uRes.x * (1.0 - 2.0 * abs(uCenterOffset)), 1.0);
    float aspect = visibleWidth / max(uRes.y, 1.0);
    float fovScale = mix(0.66, 0.52, smoothstep(0.7, 1.35, aspect)) * (1.0 + abs(uCenterOffset) * 1.35);
    vec3 rayDir = normalize(forward + (uv.x * right + uv.y * up) * fovScale * 2.0);

    vec3 p = camPos;
    vec3 v = rayDir;

    vec3 angMom = cross(p, v);
    float h2 = dot(angMom, angMom);
    float impactB = sqrt(h2);

    vec3 accum = vec3(0.0);
    float transmittance = 1.0;
    bool absorbed = false;
    int crossings = 0;

    vec3 acc = geodesicAccel(p, h2);
    const int MAX_STEPS = 160;

    for (int i = 0; i < MAX_STEPS; i++) {
      float r2 = dot(p, p);
      if (r2 <= 1.024144 * RS * RS) {
        absorbed = true;
        break;
      }
      if (r2 > 1600.0 && dot(p, v) > 0.0) {
        break;
      }

      float r = sqrt(r2);
      float dt = clamp(0.055 * (r - 0.88), 0.02, 0.88);

      vec3 prevP = p;
      vec3 prevV = v;

      vec3 vHalf = v + 0.5 * dt * acc;
      p += dt * vHalf;
      acc = geodesicAccel(p, h2);
      v = vHalf + 0.5 * dt * acc;

      vec3 midP = 0.5 * (prevP + p);
      if (abs(midP.y) < 0.35) {
        float midR = length(midP.xz);
        if (midR > R_IN - 0.15 && midR < R_OUT * 0.88) {
          float diskH = 0.04 + 0.01 * (midR - R_IN);
          float vertFade = exp(-(midP.y * midP.y) / (2.0 * diskH * diskH));
          if (vertFade > 0.03) {
            float rn = clamp((midR - R_IN) / (R_OUT - R_IN), 0.0, 1.0);
            float env = smoothstep(R_IN - 0.12, R_IN + 0.55, midR) * pow(1.0 - rn, 2.6);
            vec3 velD = normalize(vec3(midP.z, 0.0, -midP.x));
            float dop = 1.0 + 0.24 * dot(velD, -normalize(v));
            vec3 hazeCol = mix(vec3(0.85, 0.34, 0.05), vec3(1.00, 0.82, 0.46), clamp((1.0 - rn) * 0.7 + (dop - 0.82) * 0.7, 0.0, 1.0));
            accum += transmittance * hazeCol * env * vertFade * dt * 0.07 * pow(dop, 1.25);
          }
        }
      }

      if ((prevP.y > 0.0 && p.y <= 0.0) || (prevP.y < 0.0 && p.y >= 0.0)) {
        float denom = prevP.y - p.y;
        float frac = abs(denom) > 1e-6 ? clamp(prevP.y / denom, 0.0, 1.0) : 0.5;
        vec3 hitP = mix(prevP, p, frac);
        vec3 hitV = normalize(mix(prevV, v, frac));

        crossings++;
        vec4 disk = sampleDisk(hitP, hitV, uTime, crossings, impactB);
        if (disk.a > 0.0005) {
          accum += transmittance * disk.rgb;
          transmittance *= (1.0 - disk.a * 0.74);
          if (transmittance < 0.015) break;
        }
      }
    }

    float pxB = (fovScale * 2.0 * camDist) / max(uRes.y, 1.0);
    float dB = impactB - (B_CRIT + 0.012);
    float ringSigma = dB < 0.0 ? max(pxB * 0.72, 0.014) : max(pxB * 1.18, 0.024);
    float ratioB = dB / ringSigma;
    float photonRing = exp(-(ratioB * ratioB));
    float ringHalo = exp(-max(dB, 0.0) / max(pxB * 4.5, 0.09)) * smoothstep(-pxB, 0.0, dB) * 0.12;

    float leftBias = 0.62 + 0.48 * smoothstep(0.16, -0.22, uv.x);
    vec3 ringCol = mix(vec3(0.96, 0.62, 0.24), vec3(1.0, 0.95, 0.84), smoothstep(0.75, 1.08, leftBias));
    float topBoost = 0.80 + 0.24 * smoothstep(-0.18, 0.18, uv.y);
    accum += transmittance * ringCol * (photonRing * 0.44 + ringHalo) * leftBias * topBoost;

    if (!absorbed && impactB > B_CRIT + 0.02) {
      vec3 stars = sampleStars(normalize(v), uTime, uTilt);
      float shadowMask = smoothstep(B_CRIT + 0.02, B_CRIT + 0.22, impactB);
      accum += transmittance * stars * shadowMask;
    }

    vec3 col = max(accum, vec3(0.0));
    if (uHdrEncode > 0.5) {
      col = col / (1.0 + col);
    }
    gl_FragColor = vec4(col, 1.0);
  }
`;

const BLUR_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uTex;
  uniform vec2 uDir;
  uniform float uThreshold;
  uniform float uHdrDecode;

  vec3 fetch(vec2 uv) {
    vec3 c = texture2D(uTex, uv).rgb;
    if (uHdrDecode > 0.5) {
      c = c / max(1.0 - c, vec3(0.008));
    }
    if (uThreshold > 0.0) {
      float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
      float soft = smoothstep(uThreshold * 0.45, uThreshold * 1.65, lum);
      c *= soft;
    }
    return c;
  }

  void main() {
    vec3 sum = fetch(vUv) * 0.204164;
    sum += (fetch(vUv + uDir * 1.407333) + fetch(vUv - uDir * 1.407333)) * 0.304005;
    sum += (fetch(vUv + uDir * 3.294215) + fetch(vUv - uDir * 3.294215)) * 0.093913;
    if (uHdrDecode > 0.5) {
      sum = sum / (1.0 + sum);
    }
    gl_FragColor = vec4(sum, 1.0);
  }
`;

const COMPOSITE_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uScene;
  uniform sampler2D uBloom;
  uniform float uHdrDecode;
  uniform float uCenterOffset;

  vec3 decodeHDR(vec3 c) {
    return uHdrDecode > 0.5 ? c / max(1.0 - c, vec3(0.008)) : c;
  }

  vec3 aces(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  void main() {
    vec3 scene = decodeHDR(texture2D(uScene, vUv).rgb);
    vec3 bloom = decodeHDR(texture2D(uBloom, vUv).rgb);

    vec3 col = scene + bloom * vec3(0.22, 0.19, 0.14);

    vec2 fromCenter = vUv - vec2(0.5 + uCenterOffset, 0.5);
    float vig = 1.0 - dot(fromCenter * vec2(1.0, 1.15), fromCenter * vec2(1.0, 1.15)) * 0.26;
    col *= clamp(vig, 0.80, 1.0);

    col = aces(col * 1.06);
    col = pow(col, vec3(1.0 / 2.2));
    // Clamp faint dark noise to pure pitch black
    col = max(col - vec3(0.012), vec3(0.0)) * 1.012;
    col += (ign(gl_FragCoord.xy) - 0.5) / 255.0;

    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }
`;

interface FBO {
  fbo: WebGLFramebuffer | null;
  tex: WebGLTexture | null;
  w: number;
  h: number;
}

const GargantuaBackground = memo(function GargantuaBackground({
  dimmed = false,
  sidebarOpen = false,
}: {
  dimmed?: boolean;
  sidebarOpen?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  const dimmedRef = useRef(dimmed);
  dimmedRef.current = dimmed;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl =
      canvas.getContext('webgl2', {
        antialias: false,
        alpha: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
      }) ||
      canvas.getContext('webgl', {
        antialias: false,
        alpha: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
      });
    if (!gl) return;

    const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const floatExt = isWebGL2 ? gl.getExtension('EXT_color_buffer_float') : null;
    const useHDRTex = Boolean(isWebGL2 && floatExt);

    const compile = (type: number, src: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };

    const makeProgram = (vsSrc: string, fsSrc: string) => {
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return null;
      const prog = gl.createProgram();
      if (!prog) return null;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
      }
      return prog;
    };

    const bhProg = makeProgram(VERT, BLACKHOLE_FRAG);
    const blurProg = makeProgram(VERT, BLUR_FRAG);
    const compProg = makeProgram(VERT, COMPOSITE_FRAG);
    if (!bhProg || !blurProg || !compProg) return;

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const bindQuad = (prog: WebGLProgram) => {
      gl.useProgram(prog);
      const loc = gl.getAttribLocation(prog, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    };

    const createFBO = (w: number, h: number): FBO => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      if (useHDRTex && isWebGL2) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { fbo, tex, w, h };
    };

    const destroyFBO = (target: FBO | null) => {
      if (!target) return;
      gl.deleteFramebuffer(target.fbo);
      gl.deleteTexture(target.tex);
    };

    const QUALITY_TIERS = [0.55, 0.68, 0.8, 0.9, 1.0];
    let qualityIdx = 3;

    let sceneFBO: FBO | null = null;
    let bloomA: FBO | null = null;
    let bloomB: FBO | null = null;
    let canvasW = 1;
    let canvasH = 1;
    let sceneW = 1;
    let sceneH = 1;

    const resize = (force: boolean) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
      const outW = Math.min(Math.round(rect.width * dpr), 2560);
      const outH = Math.min(Math.round(rect.height * dpr), 1440);

      const scale = QUALITY_TIERS[qualityIdx];
      const sw = Math.max(2, Math.min(Math.round(outW * scale), 1920));
      const sh = Math.max(2, Math.min(Math.round(outH * scale), 1080));

      if (!force && outW === canvasW && outH === canvasH && sw === sceneW && sh === sceneH && sceneFBO) {
        return;
      }

      canvasW = outW;
      canvasH = outH;
      sceneW = sw;
      sceneH = sh;
      canvas.width = outW;
      canvas.height = outH;

      destroyFBO(sceneFBO);
      destroyFBO(bloomA);
      destroyFBO(bloomB);

      const bw = Math.max(2, Math.round(sw * 0.5));
      const bh = Math.max(2, Math.round(sh * 0.5));
      sceneFBO = createFBO(sw, sh);
      bloomA = createFBO(bw, bh);
      bloomB = createFBO(bw, bh);
    };

    const targetTilt = { x: 0, y: 0 };
    const curTilt = { x: 0, y: 0 };
    const onPointerMove = (e: PointerEvent) => {
      targetTilt.x = (e.clientX / window.innerWidth - 0.5) * 2.0;
      targetTilt.y = -(e.clientY / window.innerHeight - 0.5) * 2.0;
    };
    const onMouseLeave = () => {
      targetTilt.x = 0;
      targetTilt.y = 0;
    };
    const onResize = () => resize(false);

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', onMouseLeave);
    window.addEventListener('resize', onResize);

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const hdrFlag = useHDRTex ? 0.0 : 1.0;

    const uBH = {
      res: gl.getUniformLocation(bhProg, 'uRes'),
      time: gl.getUniformLocation(bhProg, 'uTime'),
      tilt: gl.getUniformLocation(bhProg, 'uTilt'),
      hdr: gl.getUniformLocation(bhProg, 'uHdrEncode'),
      centerOffset: gl.getUniformLocation(bhProg, 'uCenterOffset'),
    };
    const uBlur = {
      tex: gl.getUniformLocation(blurProg, 'uTex'),
      dir: gl.getUniformLocation(blurProg, 'uDir'),
      thresh: gl.getUniformLocation(blurProg, 'uThreshold'),
      hdr: gl.getUniformLocation(blurProg, 'uHdrDecode'),
    };
    const uComp = {
      scene: gl.getUniformLocation(compProg, 'uScene'),
      bloom: gl.getUniformLocation(compProg, 'uBloom'),
      hdr: gl.getUniformLocation(compProg, 'uHdrDecode'),
      centerOffset: gl.getUniformLocation(compProg, 'uCenterOffset'),
    };

    const getTargetCenterOffset = () => {
      if (!sidebarOpenRef.current || window.innerWidth <= 860) return 0;
      return 138 / Math.max(window.innerWidth, 1);
    };
    let curCenterOffset = getTargetCenterOffset();

    let alive = true;
    let raf = 0;
    let elapsed = 4.2;
    let lastNow = performance.now();
    let lastRenderNow = 0;
    let frameTimeAccum = 0;
    let frameSamples = 0;
    let cooldownFrames = 30;

    resize(true);

    const scheduleFrame = () => {
      if (!alive || document.hidden) return;
      raf = requestAnimationFrame(frame);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
      } else {
        lastNow = performance.now();
        lastRenderNow = 0;
        scheduleFrame();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const frame = (now: number) => {
      if (!alive) return;
      raf = 0;
      if (document.hidden) return;
      scheduleFrame();

      // Throttle dimmed background behind active messages to ~30fps for silky 60fps scrolling & lower GPU power
      if (dimmedRef.current && lastRenderNow > 0 && now - lastRenderNow < 32) {
        return;
      }
      lastRenderNow = now;

      const rawDtMs = now - lastNow;
      lastNow = now;
      const dtSec = Math.min(Math.max(rawDtMs * 0.001, 0.001), 0.1);

      if (!reduceMotion.matches) {
        elapsed += dtSec;
      }

      if (cooldownFrames > 0) {
        cooldownFrames--;
      } else if (rawDtMs > 0 && rawDtMs < 200) {
        frameTimeAccum += rawDtMs;
        frameSamples++;
        if (frameSamples >= 35) {
          const avgMs = frameTimeAccum / frameSamples;
          if (avgMs > 21.5 && qualityIdx > 0) {
            qualityIdx--;
            resize(false);
            cooldownFrames = 45;
          } else if (avgMs < 13.0 && qualityIdx < QUALITY_TIERS.length - 1) {
            qualityIdx++;
            resize(false);
            cooldownFrames = 90;
          }
          frameTimeAccum = 0;
          frameSamples = 0;
        }
      }

      if (!sceneFBO || !bloomA || !bloomB) resize(true);
      if (!sceneFBO || !bloomA || !bloomB) return;

      const smooth = 1.0 - Math.exp(-dtSec * 4.5);
      curTilt.x += (targetTilt.x - curTilt.x) * smooth;
      curTilt.y += (targetTilt.y - curTilt.y) * smooth;

      const offsetSmooth = 1.0 - Math.exp(-dtSec * 11.0);
      curCenterOffset += (getTargetCenterOffset() - curCenterOffset) * offsetSmooth;

      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
      gl.viewport(0, 0, sceneFBO.w, sceneFBO.h);
      bindQuad(bhProg);
      gl.uniform2f(uBH.res, sceneFBO.w, sceneFBO.h);
      gl.uniform1f(uBH.time, elapsed);
      gl.uniform2f(uBH.tilt, curTilt.x, curTilt.y);
      gl.uniform1f(uBH.hdr, hdrFlag);
      gl.uniform1f(uBH.centerOffset, curCenterOffset);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      bindQuad(blurProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(uBlur.tex, 0);
      gl.uniform1f(uBlur.hdr, hdrFlag);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
      gl.viewport(0, 0, bloomA.w, bloomA.h);
      gl.bindTexture(gl.TEXTURE_2D, sceneFBO.tex);
      gl.uniform2f(uBlur.dir, 1.75 / bloomA.w, 0.0);
      gl.uniform1f(uBlur.thresh, 0.72);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fbo);
      gl.viewport(0, 0, bloomB.w, bloomB.h);
      gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
      gl.uniform2f(uBlur.dir, 0.0, 1.25 / bloomB.h);
      gl.uniform1f(uBlur.thresh, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fbo);
      gl.bindTexture(gl.TEXTURE_2D, bloomB.tex);
      gl.uniform2f(uBlur.dir, 3.3 / bloomA.w, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fbo);
      gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
      gl.uniform2f(uBlur.dir, 0.0, 2.2 / bloomB.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvasW, canvasH);
      bindQuad(compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sceneFBO.tex);
      gl.uniform1i(uComp.scene, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, bloomB.tex);
      gl.uniform1i(uComp.bloom, 1);
      gl.uniform1f(uComp.hdr, hdrFlag);
      gl.uniform1f(uComp.centerOffset, curCenterOffset);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    scheduleFrame();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('mouseleave', onMouseLeave);
      window.removeEventListener('resize', onResize);
      destroyFBO(sceneFBO);
      destroyFBO(bloomA);
      destroyFBO(bloomB);
      gl.deleteBuffer(quad);
      gl.deleteProgram(bhProg);
      gl.deleteProgram(blurProg);
      gl.deleteProgram(compProg);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className={`gargantua-bg${dimmed ? ' gargantua-bg--dimmed' : ''}`}
      aria-hidden="true"
    />
  );
});

export default GargantuaBackground;
