// Picture effects on the GPU: digital zoom, sharpening, color and background blur.
// A frame goes in, the finished picture is drawn to the preview canvas and, when an app is using the camera,
// read back as NV12 bytes for the virtual camera.
//
// Reading anything back from the GPU costs several milliseconds however small it is, so each frame is read back
// exactly once. The person finder for background blur shares this WebGL context, which keeps its mask on the GPU.

const VISION = '../../node_modules/@mediapipe/tasks-vision';
const MASK_SIZE = 512;
const MASK_INTERVAL = 30;
const BLUR_LONG_SIDE = 480;
const PREVIEW_LONG_SIDE = 1920;

// R'G'B' (0..1) to limited-range Y'CbCr, scaled to 0..1.
const MATRICES = {
  bt601: { y: [65.481, 128.553, 24.966], u: [-37.797, -74.203, 112.0], v: [112.0, -93.786, -18.214] },
  bt709: { y: [46.559, 156.629, 15.812], u: [-25.664, -86.336, 112.0], v: [112.0, -101.73, -10.27] },
};

const LOOKS = {
  none: {},
  warm: { warmth: 0.35, saturation: 0.08, contrast: 0.04 },
  cool: { warmth: -0.35, tint: 0.05, contrast: 0.04 },
  vivid: { saturation: 0.3, contrast: 0.12 },
  soft: { contrast: -0.14, brightness: 0.12, saturation: -0.06, lift: 0.02 },
  film: { contrast: 0.08, saturation: -0.12, lift: 0.04, shadows: [-0.02, 0.012, 0.03], highlights: [0.03, 0.012, -0.03] },
  mono: { saturation: -1, contrast: 0.1 },
};

const VERTEX = `#version 300 es
uniform float uFlip;
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, mix(p.y, 1.0 - p.y, uFlip));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEADER = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
uniform float uZoom;
uniform int uTurns;
vec2 view(vec2 p) { return (p - 0.5) / uZoom + 0.5; }
// The picture is turned upright for the person finder, so its mask lives in upright coordinates.
vec2 toSource(vec2 p) { return uTurns == 1 ? vec2(p.y, 1.0 - p.x) : uTurns == 2 ? 1.0 - p : uTurns == 3 ? vec2(1.0 - p.y, p.x) : p; }
vec2 toUpright(vec2 p) { return uTurns == 1 ? vec2(1.0 - p.y, p.x) : uTurns == 2 ? 1.0 - p : uTurns == 3 ? vec2(p.y, 1.0 - p.x) : p; }
`;

const SHADERS = {
  // Plain copy. With uTurns set it also turns the picture upright.
  copy: `${HEADER}
uniform sampler2D uSource;
void main() { color = vec4(texture(uSource, view(toSource(uv))).rgb, 1.0); }`,

  // Takes the person finder's new mask. It arrives as coarse blocks, so it is softened, then eased from the previous
  // mask: quickly where the person appears, slowly where they vanish, so a frame the finder misses does not flash.
  settle: `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uPrevious;
uniform float uKeep;
void main() {
  float found = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float weight = (2.0 - abs(float(x))) * (2.0 - abs(float(y)));
      found += texture(uSource, uv + vec2(x, y) / 256.0).r * weight;
    }
  }
  found /= 16.0;
  float before = texture(uPrevious, uv).r;
  color = vec4(mix(found, before, uKeep * (found > before ? 0.35 : 0.8)));
}`,

  // Shrinks the picture for blurring. The person is weighted out so they do not smear into the background.
  shrink: `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uMask;
void main() {
  float weight = 1.0 - smoothstep(0.05, 0.4, texture(uMask, toUpright(uv)).r) + 0.02;
  color = vec4(texture(uSource, view(uv)).rgb * weight, weight);
}`,

  gauss: `${HEADER}
uniform sampler2D uSource;
uniform vec2 uStep;
uniform float uSigma;
void main() {
  vec4 sum = texture(uSource, uv);
  float total = 1.0;
  for (int i = 1; i <= 40; i++) {
    float x = float(i);
    if (x > uSigma * 2.5) break;
    float g = exp(-0.5 * x * x / (uSigma * uSigma));
    sum += g * (texture(uSource, uv + uStep * x) + texture(uSource, uv - uStep * x));
    total += 2.0 * g;
  }
  color = sum / total;
}`,

  finish: `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uBlurred;
uniform sampler2D uMask;
uniform vec2 uTexel;
uniform float uSharpen;
uniform float uBlur;
uniform vec3 uGain;
uniform float uContrast;
uniform float uSaturation;
uniform float uLift;
uniform vec3 uShadows;
uniform vec3 uHighlights;

void main() {
  vec2 p = view(uv);
  vec3 c = textureLod(uSource, p, 0.0).rgb;

  if (uSharpen > 0.0) {
    // Contrast-adaptive sharpening: strong on soft detail, gentle on edges that are already crisp, so no halos.
    vec3 n = textureLod(uSource, p - vec2(0.0, uTexel.y), 0.0).rgb;
    vec3 w = textureLod(uSource, p - vec2(uTexel.x, 0.0), 0.0).rgb;
    vec3 e = textureLod(uSource, p + vec2(uTexel.x, 0.0), 0.0).rgb;
    vec3 s = textureLod(uSource, p + vec2(0.0, uTexel.y), 0.0).rgb;
    vec3 low = min(c, min(min(n, w), min(e, s)));
    vec3 high = max(c, max(max(n, w), max(e, s)));
    vec3 amount = sqrt(clamp(min(low, 1.0 - high) / max(high, 1e-4), 0.0, 1.0)) * (-0.2 * uSharpen);
    c = clamp(((n + w + e + s) * amount + c) / (1.0 + 4.0 * amount), 0.0, 1.0);
  }

  if (uBlur > 0.5) {
    vec4 blurred = texture(uBlurred, uv);
    float person = smoothstep(0.2, 0.65, texture(uMask, toUpright(uv)).r);
    c = mix(blurred.rgb / max(blurred.a, 1e-3), c, person);
  }

  c = pow(pow(c, vec3(2.2)) * uGain, vec3(1.0 / 2.2));
  c = (c - 0.5) * uContrast + 0.5;
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, uSaturation);
  c += mix(uShadows, uHighlights, smoothstep(0.0, 1.0, luma));
  c = c * (1.0 - uLift) + uLift;
  color = vec4(clamp(c, 0.0, 1.0), 1.0);
}`,

  // Writes NV12 into an RGBA target a quarter as wide: every texel carries four bytes of the output.
  pack: `${HEADER}
uniform sampler2D uSource;
uniform vec2 uSize;
uniform vec3 uY;
uniform vec3 uU;
uniform vec3 uV;
void main() {
  vec2 at = floor(gl_FragCoord.xy);
  vec4 packed;
  if (at.y < uSize.y) {
    float y = (at.y + 0.5) / uSize.y;
    for (int i = 0; i < 4; i++) {
      float x = (at.x * 4.0 + float(i) + 0.5) / uSize.x;
      packed[i] = dot(texture(uSource, vec2(x, y)).rgb, uY) + 16.0 / 255.0;
    }
  } else {
    float y = ((at.y - uSize.y) * 2.0 + 1.0) / uSize.y;
    for (int i = 0; i < 2; i++) {
      float x = ((at.x * 2.0 + float(i)) * 2.0 + 1.0) / uSize.x;
      vec3 c = texture(uSource, vec2(x, y)).rgb;
      packed[i * 2] = dot(c, uU) + 128.0 / 255.0;
      packed[i * 2 + 1] = dot(c, uV) + 128.0 / 255.0;
    }
  }
  color = packed;
}`,
};

export const LOOK_NAMES = Object.keys(LOOKS);

function grade(options) {
  const look = LOOKS[options.look] || LOOKS.none;
  const brightness = options.brightness + (look.brightness || 0);
  const contrast = options.contrast + (look.contrast || 0);
  const saturation = options.saturation + (look.saturation || 0);
  const warmth = options.warmth + (look.warmth || 0);
  const tint = options.tint + (look.tint || 0);

  const gain = [1 + warmth * 0.28, 1 - tint * 0.2, 1 - warmth * 0.28];
  const level = 2 ** (brightness * 1.4) / (gain[0] * 0.2126 + gain[1] * 0.7152 + gain[2] * 0.0722);
  return {
    gain: gain.map((value) => value * level),
    contrast: contrast >= 0 ? 1 + contrast * 0.8 : 1 + contrast * 0.6,
    saturation: Math.max(0, 1 + saturation),
    lift: look.lift || 0,
    shadows: look.shadows || [0, 0, 0],
    highlights: look.highlights || [0, 0, 0],
  };
}

export function createPicture(canvas, onBlurLost) {
  let gl = null;
  let ready = false;
  let programs = null;
  let floatTargets = false;
  let textures = {};
  let targets = {};
  let size = null;
  let bytes = new Uint8Array(0);
  let shape = null;
  let segmenter = null;
  let segmenterLoading = null;
  let maskReady = false;
  let maskAt = 0;
  let cost = 0;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  function build() {
    const context = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    if (!context) throw new Error('WebGL 2 is not available');
    gl = context;
    floatTargets = Boolean(gl.getExtension('EXT_color_buffer_float'));

    const vertex = compile(gl.VERTEX_SHADER, VERTEX);
    programs = {};
    for (const [name, source] of Object.entries(SHADERS)) {
      const program = gl.createProgram();
      gl.attachShader(program, vertex);
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, source));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      const uniforms = {};
      for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
        const { name: uniform } = gl.getActiveUniform(program, i);
        uniforms[uniform] = gl.getUniformLocation(program, uniform);
      }
      programs[name] = { program, uniforms };
    }

    gl.getExtension('OES_texture_float_linear');
    shape = gl.createVertexArray();
    textures = { source: texture() };
    targets = { mask: target(MASK_SIZE, MASK_SIZE, gl.R8), maskNext: target(MASK_SIZE, MASK_SIZE, gl.R8) };
    size = null;
    maskReady = false;
    ready = true;
  }

  function texture() {
    const created = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, created);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return created;
  }

  function target(width, height, format) {
    const created = { texture: texture(), framebuffer: gl.createFramebuffer(), width, height };
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, created.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, created.texture, 0);
    return created;
  }

  function release(...names) {
    for (const name of names) {
      if (!targets[name]) continue;
      gl.deleteTexture(targets[name].texture);
      gl.deleteFramebuffer(targets[name].framebuffer);
      delete targets[name];
    }
  }

  function resize(sourceWidth, sourceHeight) {
    const width = Math.max(4, sourceWidth & ~3);
    const height = Math.max(2, sourceHeight & ~1);
    if (size && size.width === width && size.height === height) return;
    release('picture', 'packed', 'blurA', 'blurB');

    const shrink = Math.min(1, BLUR_LONG_SIDE / Math.max(width, height));
    const blurWidth = Math.max(8, Math.round(width * shrink));
    const blurHeight = Math.max(8, Math.round(height * shrink));
    const blurFormat = floatTargets ? gl.RGBA16F : gl.RGBA8;
    targets.picture = target(width, height, gl.RGBA8);
    targets.packed = target(width / 4, height + height / 2, gl.RGBA8);
    targets.blurA = target(blurWidth, blurHeight, blurFormat);
    targets.blurB = target(blurWidth, blurHeight, blurFormat);

    const preview = Math.max(1, Math.ceil(Math.max(width, height) / PREVIEW_LONG_SIDE));
    canvas.width = Math.round(width / preview);
    canvas.height = Math.round(height / preview);
    size = { width, height };
    bytes = new Uint8Array(width * height * 1.5);
    maskReady = false;
  }

  function draw(name, output, inputs, values = {}) {
    const { program, uniforms } = programs[name];
    gl.bindFramebuffer(gl.FRAMEBUFFER, output ? output.framebuffer : null);
    gl.viewport(0, 0, output ? output.width : canvas.width, output ? output.height : canvas.height);
    gl.useProgram(program);
    gl.bindVertexArray(shape);
    let unit = 0;
    for (const [uniform, input] of Object.entries(inputs)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, input);
      gl.uniform1i(uniforms[uniform], unit++);
    }
    gl.uniform1f(uniforms.uFlip, output ? 0 : 1);
    gl.uniform1f(uniforms.uZoom, 1);
    gl.uniform1i(uniforms.uTurns, 0);
    for (const [uniform, value] of Object.entries(values)) {
      const location = uniforms[uniform];
      if (location == null) continue;
      if (uniform === 'uTurns') gl.uniform1i(location, value);
      else if (typeof value === 'number') gl.uniform1f(location, value);
      else if (value.length === 2) gl.uniform2fv(location, value);
      else gl.uniform3fv(location, value);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // The person finder draws with this same context and leaves its own settings behind.
  function restore() {
    for (const feature of [gl.BLEND, gl.SCISSOR_TEST, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE]) gl.disable(feature);
    gl.colorMask(true, true, true, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  function findPerson(zoom, turns) {
    const now = performance.now();
    if (maskReady && now - maskAt < MASK_INTERVAL) return;
    // The canvas doubles as the finder's input: the picture goes onto it upright, and the preview is drawn over it later.
    draw('copy', null, { uSource: textures.source }, { uZoom: zoom, uTurns: turns });
    try {
      segmenter.segmentForVideo(canvas, now, (result) => {
        const found = result.confidenceMasks?.[0];
        if (!found) return;
        draw('settle', targets.maskNext, { uSource: found.getAsWebGLTexture(), uPrevious: targets.mask.texture }, { uKeep: maskReady ? 1 : 0 });
        [targets.mask, targets.maskNext] = [targets.maskNext, targets.mask];
        maskReady = true;
        maskAt = now;
      });
    } catch (error) {
      // Carry on without blur rather than lose the whole picture.
      console.error(error);
      segmenter = null;
      segmenterLoading = null;
      onBlurLost?.();
    } finally {
      restore();
    }
  }

  // options: zoom (1 or more), turns (0-3, how the picture will be turned afterwards), sharpen and blur (0-1),
  // look, and brightness, contrast, saturation, warmth and tint (-1 to 1).
  // Returns the finished size, plus its NV12 bytes when wantBytes is set (the bytes are reused by the next call).
  // Returns null if the GPU is unavailable.
  function render(frame, options, wantBytes, showPreview) {
    try {
      if (!ready) build();
      if (gl.isContextLost()) return null;
      const started = performance.now();
      resize(frame.displayWidth, frame.displayHeight);
      const { width, height } = size;
      const zoom = Math.max(1, options.zoom);
      const blur = options.blur > 0 && segmenter;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures.source);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, blur ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);

      if (blur) {
        gl.generateMipmap(gl.TEXTURE_2D);
        findPerson(zoom, options.turns);
      }
      const blurring = blur && maskReady;
      if (blurring) {
        const sigma = 1.5 + options.blur * 12.5;
        const { blurA, blurB } = targets;
        draw('shrink', blurA, { uSource: textures.source, uMask: targets.mask.texture }, { uZoom: zoom, uTurns: options.turns });
        draw('gauss', blurB, { uSource: blurA.texture }, { uStep: [1 / blurA.width, 0], uSigma: sigma });
        draw('gauss', blurA, { uSource: blurB.texture }, { uStep: [0, 1 / blurA.height], uSigma: sigma });
      }

      const graded = grade(options);
      draw(
        'finish',
        targets.picture,
        { uSource: textures.source, uBlurred: targets.blurA.texture, uMask: targets.mask.texture },
        {
          uZoom: zoom,
          uTurns: options.turns,
          uTexel: [1 / frame.displayWidth, 1 / frame.displayHeight],
          uSharpen: options.sharpen,
          uBlur: blurring ? 1 : 0,
          uGain: graded.gain,
          uContrast: graded.contrast,
          uSaturation: graded.saturation,
          uLift: graded.lift,
          uShadows: graded.shadows,
          uHighlights: graded.highlights,
        }
      );

      if (showPreview) draw('copy', null, { uSource: targets.picture.texture });

      if (wantBytes) {
        const matrix = MATRICES[frame.colorSpace?.matrix === 'bt709' ? 'bt709' : 'bt601'];
        draw(
          'pack',
          targets.packed,
          { uSource: targets.picture.texture },
          {
            uSize: [width, height],
            uY: matrix.y.map((value) => value / 255),
            uU: matrix.u.map((value) => value / 255),
            uV: matrix.v.map((value) => value / 255),
          }
        );
        gl.readPixels(0, 0, width / 4, height * 1.5, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        // Only timed here, where reading the result back waits for the GPU to finish.
        const took = performance.now() - started;
        cost = cost ? cost * 0.9 + took * 0.1 : took;
      }
      return { width, height, bytes: wantBytes ? bytes : null };
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  // Loads the person finder for background blur. Safe to call again; resolves once it is ready.
  // readFiles returns its compiled code and its model as bytes, because a local page cannot fetch its own files.
  function loadBlur(readFiles) {
    segmenterLoading ||= (async () => {
      if (!ready) build();
      const [vision, files] = await Promise.all([import(`${VISION}/vision_bundle.mjs`), readFiles()]);
      self.Module = { wasmBinary: files.code };
      const wasm = new URL(`${VISION}/wasm/vision_wasm_internal`, import.meta.url).href;
      segmenter = await vision.ImageSegmenter.createFromOptions(
        { wasmLoaderPath: `${wasm}.js`, wasmBinaryPath: `${wasm}.wasm` },
        {
          baseOptions: { modelAssetBuffer: files.model, delegate: 'GPU' },
          canvas,
          runningMode: 'VIDEO',
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        }
      );
      restore();
    })().catch((error) => {
      segmenterLoading = null;
      throw error;
    });
    return segmenterLoading;
  }

  canvas.addEventListener('webglcontextlost', (event) => event.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => (ready = false));

  return { render, loadBlur, cost: () => cost };
}
