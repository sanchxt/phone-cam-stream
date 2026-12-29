// Picture effects on the GPU: cropping, digital zoom, auto framing, sharpening, color, background blur, drawn backdrops,
// straightening a desk seen at an angle, cleaning up paper, a second picture in the corner or alongside, and a name tag.
// A frame goes in, the finished picture is drawn to the preview canvas and, when an app is using the camera,
// read back as NV12 bytes for the virtual camera.
//
// Reading anything back from the GPU costs several milliseconds however small it is, so each frame is read back
// exactly once. (Auto framing also reads a tiny copy of the mask, but picks it up later, when it no longer has to wait.)
// The person finder for the background effects shares this WebGL context, which keeps its mask on the GPU.

const VISION = '../../node_modules/@mediapipe/tasks-vision';
const MASK_SIZE = 512;
const MASK_INTERVAL = 30;
const BLUR_LONG_SIDE = 480;
const PREVIEW_LONG_SIDE = 1920;
// How long a backdrop's animation takes to come back round with motion at its fastest.
const LOOP_SECONDS = 20;
// Auto framing looks at the person on a grid this fine, and never zooms in further than this.
const GRID = 64;
const FOLLOW_ZOOM = 2.5;
const FOLLOW_LOST_MS = 3000;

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

// Drawn backdrops that can stand in for the background. Each uses the first `colors` of the three chosen colors,
// and all but the still ones move and can be resized. Their order here is their number in the shader.
export const BACKDROPS = {
  solid: { label: 'Solid', colors: 1, still: true },
  gradient: { label: 'Gradient', colors: 2 },
  glow: { label: 'Glow', colors: 2 },
  halo: { label: 'Halo', colors: 2 },
  drift: { label: 'Drift', colors: 3 },
  waves: { label: 'Waves', colors: 3 },
  contours: { label: 'Contours', colors: 3 },
  dots: { label: 'Dots', colors: 2 },
  rings: { label: 'Rings', colors: 2 },
  grid: { label: 'Grid', colors: 2 },
  image: { label: 'My own picture', colors: 0, still: true },
};
const BACKDROP_NAMES = Object.keys(BACKDROPS);
const INTEGERS = new Set(['uTurns', 'uScene', 'uInsetTurns', 'uStyle']);
// Ways to show a page or a board, for reading rather than for looks. Their order here is their number in the shader.
export const STYLES = { paper: 'Clean paper', inverted: 'White on black', contrast: 'Yellow on black' };
const STYLE_NAMES = Object.keys(STYLES);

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
uniform vec2 uVisible;
uniform vec2 uPan;
uniform int uTurns;
uniform float uKeystone;
uniform float uWhole;
// The picture is turned upright for the person finder, so its mask lives in upright coordinates.
vec2 turned(vec2 p, int turns) { return turns == 1 ? vec2(p.y, 1.0 - p.x) : turns == 2 ? 1.0 - p : turns == 3 ? vec2(1.0 - p.y, p.x) : p; }
vec2 toSource(vec2 p) { return turned(p, uTurns); }
vec2 toUpright(vec2 p) { return uTurns == 1 ? vec2(1.0 - p.y, p.x) : uTurns == 2 ? 1.0 - p : uTurns == 3 ? vec2(p.y, 1.0 - p.x) : p; }
// Where in the source a point of the finished picture comes from. The keystone spreads out the far edge of a desk that the
// camera sees at an angle, keeping the near edge where it is.
vec2 view(vec2 p) {
  p = (p - 0.5) * uVisible + 0.5 + uPan;
  if (uKeystone > 0.0) {
    vec2 q = toUpright(p);
    float away = 1.0 - q.y;
    float w = 1.0 + uKeystone * away;
    p = toSource(vec2((q.x - 0.5) / w + 0.5, 1.0 - away * (1.0 + uKeystone) / w));
  }
  return p;
}
// The mask covers what is in view, or the whole source while auto framing decides what that is.
vec2 onMask(vec2 p) { return toUpright(uWhole > 0.5 ? view(p) : p); }
`;

// Paints a backdrop. Everything moves on whole turns of uPhase, so the animation loops without a seam, and colors
// are mixed in Oklab, where a blend of two colors stays clean instead of passing through grey.
const BACKDROP = `
uniform int uScene;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uColorC;
uniform float uPhase;
uniform float uAspect;
uniform float uPixel;
uniform float uScale;
uniform float uGrain;
uniform sampler2D uImage;
uniform vec2 uImageCrop;
// The virtual camera mirrors the whole picture last. Things that must not come out reversed are flipped here beforehand.
uniform float uMirror;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

vec3 fromLab(vec3 c) {
  float l = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
  float m = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
  float s = c.x - 0.0894841775 * c.y - 1.2914855480 * c.z;
  l = l * l * l;
  m = m * m * m;
  s = s * s * s;
  vec3 rgb = clamp(vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s), 0.0, 1.0);
  return mix(12.92 * rgb, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, rgb));
}

// 1 inside a shape whose edge is at distance 0, and 1 on a line of the given half width. Both have smooth edges.
float inside(float edge) { return 1.0 - smoothstep(-0.75 * uPixel, 0.75 * uPixel, edge); }
float line(float away, float halfWidth) { return inside(abs(away) - max(halfWidth, 0.6 * uPixel)); }

float terrain(vec2 p, float t) {
  vec2 a = 0.5 * vec2(cos(t), sin(t));
  vec2 b = 0.4 * vec2(cos(t + 2.0), sin(2.0 * t + 0.7));
  return sin(p.x * 2.3 + a.x + 1.2 * sin(p.y * 1.7 + a.y))
    + 0.8 * sin(p.y * 2.9 + b.y + 1.4 * sin(p.x * 1.3 + b.x))
    + 0.6 * sin(length(p - vec2(0.45, -0.2) - 0.3 * a) * 4.0);
}

// at: the place in the upright picture, 0 to 1 each way.
vec3 backdrop(vec2 at) {
  if (uScene == 11) {
    vec2 q = uMirror > 0.5 ? vec2(1.0 - at.x, at.y) : at;
    return textureLod(uImage, (q - 0.5) * uImageCrop + 0.5, 0.0).rgb;
  }
  vec2 p = (at - 0.5) * vec2(uAspect, 1.0);
  float t = uPhase * 6.2831853;
  vec3 lab = uColorA;

  if (uScene == 1) {
    lab.x *= 1.0 - 0.08 * smoothstep(0.3, 1.0, length(p));
  } else if (uScene == 2) {
    float angle = 1.0 + 0.35 * sin(t);
    float along = dot(p, vec2(cos(angle), sin(angle))) / (1.2 * uScale) + 0.5;
    lab = mix(uColorA, uColorB, smoothstep(0.0, 1.0, along));
  } else if (uScene == 3) {
    vec2 d = p - vec2(0.1 * uAspect * cos(t), -0.05 + 0.05 * sin(t));
    float radius = 0.5 * uScale * (1.0 + 0.06 * sin(2.0 * t));
    lab = mix(uColorA, uColorB, exp(-dot(d, d) / (radius * radius)));
  } else if (uScene == 4) {
    // A disc behind the head, with a small moon going round it.
    vec2 center = vec2(0.0, -0.05);
    float radius = 0.3 * uScale;
    float orbit = radius * 1.28;
    float d = length(p - center);
    float moon = inside(length(p - center - orbit * vec2(cos(t), sin(t))) - 0.014 * uScale);
    lab = mix(lab, uColorB, max(max(inside(d - radius), 0.45 * line(d - orbit, 0.0008)), moon));
  } else if (uScene == 5) {
    vec2 one = p - vec2(uAspect * (-0.28 + 0.14 * cos(t)), -0.18 + 0.16 * sin(t));
    vec2 two = p - vec2(uAspect * (0.3 + 0.12 * cos(t + 2.4)), 0.2 + 0.18 * sin(2.0 * t + 0.6));
    vec2 three = p - vec2(uAspect * (0.05 + 0.2 * sin(t + 4.0)), 0.45 + 0.1 * cos(t));
    float reach = 0.42 * uScale;
    reach *= reach;
    lab = mix(lab, uColorB, 0.9 * exp(-dot(one, one) / reach));
    lab = mix(lab, uColorC, 0.55 * exp(-dot(two, two) / (0.8 * reach)));
    lab = mix(lab, uColorB, 0.6 * exp(-dot(three, three) / (1.3 * reach)));
  } else if (uScene == 6) {
    // Five layered hills, sliding past each other, stepping from the first color to the last.
    float x = p.x / uScale;
    for (int i = 0; i < 5; i++) {
      float n = float(i);
      float way = i % 2 == 0 ? 1.0 : -1.0;
      float edge = -0.2 + n * 0.15
        + 0.035 * sin(x * (2.4 + n * 0.5) + way * t + n * 1.7)
        + 0.02 * sin(x * (5.1 + n * 0.9) - way * 2.0 * t + n * 4.1);
      float share = (n + 1.0) / 5.0;
      vec3 tone = share < 0.5 ? mix(uColorA, uColorB, share * 2.0) : mix(uColorB, uColorC, share * 2.0 - 1.0);
      lab = mix(lab, tone, inside(edge - p.y));
    }
  } else if (uScene == 7) {
    // Map contours of a slowly shifting landscape. Every fourth line is heavier and takes the third color.
    const float nudge = 0.002;
    vec2 q = p / uScale;
    float height = terrain(q, t) * 3.0;
    vec2 slope = (vec2(terrain(q + vec2(nudge, 0.0), t), terrain(q + vec2(0.0, nudge), t)) * 3.0 - height) / nudge;
    float level = round(height);
    float away = (height - level) / max(length(slope), 0.5) * uScale;
    bool heavy = mod(level, 4.0) < 0.5;
    lab = mix(lab, heavy ? uColorC : uColorB, line(away, heavy ? 0.0013 : 0.0008));
  } else if (uScene == 8) {
    // Staggered dots that swell as a slow wave passes through them.
    float cell = 0.075 * uScale;
    vec2 g = p / cell;
    float shift = 0.5 * mod(floor(g.y), 2.0);
    g.x += shift;
    vec2 center = floor(g) + 0.5;
    vec2 where = (center - vec2(shift, 0.0)) * cell;
    float wave = 0.5 + 0.5 * sin(where.x * 3.5 + where.y * 2.0 - 2.0 * t);
    lab = mix(lab, uColorB, inside(length(g - center) * cell - cell * (0.07 + 0.26 * wave * wave)));
  } else if (uScene == 9) {
    // Ripples spreading from the lower left and fading as they go.
    float d = length(p - vec2(-0.3 * uAspect, 0.22));
    float gap = 0.09 * uScale;
    float ripple = d / gap - 2.0 * uPhase;
    lab = mix(lab, uColorB, line((ripple - round(ripple)) * gap, 0.001) * exp(-1.4 * d));
  } else if (uScene == 10) {
    // Fine squared paper sliding diagonally, lit in the middle.
    float cell = 0.06 * uScale;
    vec2 g = p / cell + 4.0 * uPhase;
    vec2 fine = abs(g - round(g)) * cell;
    vec2 bold = abs(g / 4.0 - round(g / 4.0)) * cell * 4.0;
    float lines = max(0.35 * line(min(fine.x, fine.y), 0.0006), 0.9 * line(min(bold.x, bold.y), 0.0008));
    lab = mix(lab, uColorB, lines * (1.0 - 0.75 * smoothstep(0.15, 0.95, length(p))));
  }

  lab.x += (hash(gl_FragCoord.xy) - 0.5) * uGrain;
  // The last term is a dither of under one step, which stops smooth blends from showing bands.
  return fromLab(lab) + (hash(gl_FragCoord.xy + 17.0) - 0.5) / 255.0;
}
`;

const SHADERS = {
  // Plain copy. With uTurns set it also turns the picture upright.
  copy: `${HEADER}
uniform sampler2D uSource;
void main() { color = vec4(texture(uSource, view(toSource(uv))).rgb, 1.0); }`,

  // Takes the person finder's new mask. It arrives as coarse blocks, so it is softened, then eased from the previous
  // mask: quickly where the person appears, slowly where they vanish, so a frame the finder misses does not flash.
  // uKeep is how much of the previous mask stays, for a place the person has reached and for one they have left.
  settle: `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uPrevious;
uniform vec2 uKeep;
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
  // Well inside the person, a hole that opens suddenly is the finder slipping, not the person moving, so it is
  // filled in from before. Near their edge the mask follows at its usual pace.
  float inner = 1.0;
  for (int i = 0; i < 8; i++) {
    float angle = float(i) * 0.7853982;
    inner = min(inner, texture(uPrevious, uv + 0.025 * vec2(cos(angle), sin(angle))).r);
  }
  float leaving = mix(uKeep.y, 0.85, smoothstep(0.6, 0.9, inner));
  color = vec4(mix(found, before, found > before ? uKeep.x : leaving));
}`,

  // Shrinks the picture for blurring. The person is weighted out so they do not smear into the background.
  shrink: `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uMask;
uniform float uEven;
void main() {
  float weight = uEven > 0.5 ? 1.0 : 1.0 - smoothstep(0.05, 0.4, texture(uMask, onMask(uv)).r) + 0.02;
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
${BACKDROP}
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
uniform sampler2D uInset;
uniform vec4 uInsetBox;
uniform vec2 uInsetCrop;
uniform int uInsetTurns;
uniform float uFrame;
uniform vec2 uSpread;
uniform int uStyle;
uniform sampler2D uTag;
uniform float uTagged;

void main() {
  vec2 whole = toUpright(uv);
  // As it will be seen once the virtual camera has mirrored it.
  vec2 seen = uMirror > 0.5 ? vec2(1.0 - whole.x, whole.y) : whole;
  // Beside a second picture, this one gets the first half.
  vec2 part = seen * uSpread;
  vec2 at = toSource(uMirror > 0.5 ? vec2(1.0 - part.x, part.y) : part);
  vec2 p = view(at);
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
    vec4 blurred = texture(uBlurred, at);
    float person = smoothstep(0.2, 0.65, texture(uMask, onMask(at)).r);
    c = mix(blurred.rgb / max(blurred.a, 1e-3), c, person);
  }

  if (uStyle > 0) {
    // Judged against its own surroundings, paper is white in the light and in the shade, and ink is dark in both.
    vec4 around = texture(uBlurred, at);
    c = smoothstep(vec3(0.3), vec3(0.92), c / max(around.rgb / max(around.a, 1e-3), vec3(0.05)));
    float ink = 1.0 - dot(c, vec3(0.2126, 0.7152, 0.0722));
    if (uStyle == 2) c = vec3(ink);
    else if (uStyle == 3) c = ink * vec3(1.0, 0.88, 0.15);
  }

  c = pow(pow(c, vec3(2.2)) * uGain, vec3(1.0 / 2.2));
  c = (c - 0.5) * uContrast + 0.5;
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, uSaturation);
  c += mix(uShadows, uHighlights, smoothstep(0.0, 1.0, luma));
  c = c * (1.0 - uLift) + uLift;

  if (uScene > 0) {
    float person = smoothstep(0.35, 0.75, texture(uMask, onMask(at)).r);
    if (person < 0.999) c = mix(backdrop(toUpright(at)), c, person);
  }
  if (uInsetBox.z > 0.0) {
    vec2 shape = vec2(uFrame, 1.0);
    vec2 q = (seen - uInsetBox.xy) / uInsetBox.zw;
    // Rounded in the corner, square alongside.
    float corner = uSpread.x + uSpread.y > 2.5 ? 0.0 : 0.02;
    vec2 past = abs((q - 0.5) * uInsetBox.zw * shape) - 0.5 * uInsetBox.zw * shape + corner;
    float edge = length(max(past, 0.0)) + min(max(past.x, past.y), 0.0) - corner;
    c = mix(c, textureLod(uInset, turned((q - 0.5) * uInsetCrop + 0.5, uInsetTurns), 0.0).rgb, 1.0 - smoothstep(-0.5 * uPixel, 0.5 * uPixel, edge));
  }
  if (uTagged > 0.5) {
    vec4 tag = textureLod(uTag, seen, 0.0);
    c = c * (1.0 - tag.a) + tag.rgb;
  }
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

// Where the person is on the mask's grid, as shares of the picture, or null. Stray cells are ignored by asking for at
// least two in a row or column. The head is taken from the top of the figure.
function measurePerson(cells) {
  const inside = (x, y) => cells[(y * GRID + x) * 4] > 128;
  const rows = new Array(GRID).fill(0);
  const columns = new Array(GRID).fill(0);
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      if (!inside(x, y)) continue;
      rows[y]++;
      columns[x]++;
    }
  }
  const top = rows.findIndex((count) => count > 1);
  const left = columns.findIndex((count) => count > 1);
  const right = columns.findLastIndex((count) => count > 1);
  if (top < 0 || left < 0 || right - left < 3) return null;
  let sum = 0;
  let count = 0;
  for (let y = top; y < Math.min(GRID, top + 8); y++) {
    for (let x = 0; x < GRID; x++) {
      if (!inside(x, y)) continue;
      sum += x + 0.5;
      count++;
    }
  }
  return { left: left / GRID, right: (right + 1) / GRID, top: top / GRID, head: sum / count / GRID };
}

// A color like #1a2b3c as Oklab.
function toLab(hex) {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function createPicture(canvas, onFinderLost) {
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
  let phase = 0;
  let phaseAt = 0;
  let gridBuffer = null;
  let gridFence = null;
  let gridFrom = 0;
  let person = null;
  let personAt = 0;
  let goal = null;
  let framing = null;
  let framingAt = 0;
  let backdropImage = null;
  let backdropLoaded = false;
  let tagLoaded = null;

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
    textures = { source: texture(), inset: texture(), image: texture(), tag: texture() };
    backdropLoaded = false;
    tagLoaded = null;
    gridBuffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, gridBuffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, GRID * GRID * 4, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gridFence = null;
    targets = { grid: target(GRID, GRID, gl.RGBA8), mask: target(MASK_SIZE, MASK_SIZE, gl.R8), maskNext: target(MASK_SIZE, MASK_SIZE, gl.R8) };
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

  // spread is how many times wider and taller the finished picture is than the main one in it.
  function resize(sourceWidth, sourceHeight, spread, full) {
    const width = Math.max(4, Math.round(sourceWidth * spread[0]) & ~3);
    const height = Math.max(2, Math.round(sourceHeight * spread[1]) & ~1);
    // The canvas is smaller than the picture unless all of it is asked for, as a photo does.
    const preview = full ? 1 : Math.max(1, Math.ceil(Math.max(width, height) / PREVIEW_LONG_SIDE));
    const [canvasWidth, canvasHeight] = [Math.round(width / preview), Math.round(height / preview)];
    if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) Object.assign(canvas, { width: canvasWidth, height: canvasHeight });
    if (size && size.width === width && size.height === height && size.spread === spread.join()) return;
    release('picture', 'packed', 'blurA', 'blurB');

    const shrink = Math.min(1, BLUR_LONG_SIDE / Math.max(sourceWidth, sourceHeight));
    const blurWidth = Math.max(8, Math.round(sourceWidth * shrink));
    const blurHeight = Math.max(8, Math.round(sourceHeight * shrink));
    const blurFormat = floatTargets ? gl.RGBA16F : gl.RGBA8;
    targets.picture = target(width, height, gl.RGBA8);
    targets.packed = target(width / 4, height + height / 2, gl.RGBA8);
    targets.blurA = target(blurWidth, blurHeight, blurFormat);
    targets.blurB = target(blurWidth, blurHeight, blurFormat);

    size = { width, height, spread: spread.join() };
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
    gl.uniform2f(uniforms.uVisible, 1, 1);
    gl.uniform1f(uniforms.uKeystone, 0);
    gl.uniform1f(uniforms.uWhole, 0);
    gl.uniform2f(uniforms.uPan, 0, 0);
    gl.uniform1i(uniforms.uTurns, 0);
    for (const [uniform, value] of Object.entries(values)) {
      const location = uniforms[uniform];
      if (location == null) continue;
      if (INTEGERS.has(uniform)) gl.uniform1i(location, value);
      else if (typeof value === 'number') gl.uniform1f(location, value);
      else if (value.length === 2) gl.uniform2fv(location, value);
      else if (value.length === 4) gl.uniform4fv(location, value);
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

  // A blurred background hides a mask that trails behind someone moving, so it can ease slowly and never flicker.
  // A backdrop would show the room in that trail, so there the mask has to keep up.
  function findPerson(visible, pan, turns, keep) {
    const now = performance.now();
    if (maskReady && now - maskAt < MASK_INTERVAL) return;
    // The canvas doubles as the finder's input: the picture goes onto it upright, and the preview is drawn over it later.
    draw('copy', null, { uSource: textures.source }, { uVisible: visible, uPan: pan, uTurns: turns });
    try {
      segmenter.segmentForVideo(canvas, now, (result) => {
        const found = result.confidenceMasks?.[0];
        if (!found) return;
        draw('settle', targets.maskNext, { uSource: found.getAsWebGLTexture(), uPrevious: targets.mask.texture }, { uKeep: maskReady ? keep : [0, 0] });
        [targets.mask, targets.maskNext] = [targets.maskNext, targets.mask];
        maskReady = true;
        maskAt = now;
      });
    } catch (error) {
      // Carry on with the background as it is rather than lose the whole picture.
      console.error(error);
      segmenter = null;
      segmenterLoading = null;
      onFinderLost?.();
    } finally {
      restore();
    }
  }

  // Fetches a small copy of the mask without waiting for the GPU: asked for on one frame, collected on a later one.
  function watchPerson() {
    if (gridFence) {
      if (gl.clientWaitSync(gridFence, 0, 0) === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(gridFence);
      gridFence = null;
      const cells = new Uint8Array(GRID * GRID * 4);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, gridBuffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, cells);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const found = measurePerson(cells);
      if (found) personAt = performance.now();
      if (found || performance.now() - personAt > FOLLOW_LOST_MS) person = found;
    } else if (maskReady && maskAt !== gridFrom) {
      gridFrom = maskAt;
      draw('copy', targets.grid, { uSource: targets.mask.texture });
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, gridBuffer);
      gl.readPixels(0, 0, GRID, GRID, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gridFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }
  }

  // The view that keeps the person in the picture, as a zoom and a middle in upright coordinates. It holds still for small
  // movements and glides for big ones, so it feels like someone is working the camera rather than like it is shaking.
  function follow(base, turns) {
    const [wide, high] = turns % 2 ? [base[1], base[0]] : base;
    const inside = (value, share) => Math.min(1 - share / 2, Math.max(share / 2, value));
    const want = { zoom: 1, x: 0.5, y: 0.5 };
    if (person) {
      const { left, right, top, head } = person;
      want.zoom = Math.min(FOLLOW_ZOOM, Math.max(1, wide / ((right - left) * 1.9)));
      const across = wide / want.zoom;
      const down = high / want.zoom;
      const fits = right - left <= across;
      want.x = fits ? Math.min(left + across / 2, Math.max(right - across / 2, head)) : (left + right) / 2;
      want.y = top + 0.36 * down;
    }
    want.x = inside(want.x, wide / want.zoom);
    want.y = inside(want.y, high / want.zoom);

    const moved =
      !goal ||
      Math.abs(want.zoom / goal.zoom - 1) > 0.12 ||
      Math.abs(want.x - goal.x) > (0.07 * wide) / goal.zoom ||
      Math.abs(want.y - goal.y) > (0.07 * high) / goal.zoom;
    if (moved) goal = want;
    const now = performance.now();
    framing ||= { zoom: 1, x: 0.5, y: 0.5 };
    const ease = 1 - Math.exp(-Math.min(100, now - framingAt) / 600);
    framingAt = now;
    for (const key of ['zoom', 'x', 'y']) framing[key] += (goal[key] - framing[key]) * ease;

    const visible = base.map((share) => share / framing.zoom);
    const [x, y] = [inside(framing.x, wide / framing.zoom), inside(framing.y, high / framing.zoom)];
    const middle = turns === 1 ? [y, 1 - x] : turns === 2 ? [1 - x, 1 - y] : turns === 3 ? [1 - y, x] : [x, y];
    return { visible, pan: middle.map((value) => value - 0.5) };
  }

  // Puts an image, canvas or video into a texture.
  function upload(name, source) {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, textures[name]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  // The share of a picture to keep, each way, so that it covers a space of another shape.
  function cover(aspect, wanted) {
    return aspect > wanted ? [wanted / aspect, 1] : [1, aspect / wanted];
  }

  // Where the second picture goes, in shares of the whole: a half when alongside, otherwise the bottom right corner.
  function placeInset(inset, frame) {
    const { videoWidth, videoHeight } = inset.video;
    const aspect = inset.turns % 2 ? videoHeight / videoWidth : videoWidth / videoHeight;
    if (inset.beside) {
      const box = inset.beside === 'right' ? [0.5, 0, 0.5, 1] : [0, 0.5, 1, 0.5];
      return { box, crop: cover(aspect, (frame * box[2]) / box[3]) };
    }
    // About a quarter of the longer way across, and never so tall that it takes over.
    let across = frame >= 1 ? 0.26 : 0.42;
    let down = (across * frame) / aspect;
    const tallest = frame >= 1 ? 0.45 : 0.3;
    if (down > tallest) {
      across *= tallest / down;
      down = tallest;
    }
    return { box: [1 - across - 0.03 / Math.max(1, frame), 1 - down - 0.03 * Math.min(1, frame), across, down], crop: [1, 1] };
  }

  // options: base (the share of the picture's width and height to keep before zooming, for cropping to another shape),
  // follow (whether to frame the person automatically, which replaces zoom and pan), keystone (0 or more),
  // inset (null, or a playing video to add with its turns, and beside: 'right' or 'below' to give it half the picture
  // instead of a corner), mirror (whether the picture will be mirrored afterwards), style (a name from STYLES),
  // tag (a see-through canvas to lay over everything, or null), zoom (1 or more), pan (how far the zoomed view sits from the middle, as a share of the picture's
  // width and height), turns (0-3, how the picture will be turned afterwards), sharpen and blur (0-1),
  // look, brightness, contrast, saturation, warmth and tint (-1 to 1), and backdrop: null, or style (a name from
  // BACKDROPS), colors (three like #1a2b3c), motion (0-1), size (1 is normal) and grain (0-1).
  // full makes the canvas as large as the picture itself.
  // Returns the finished size, plus its NV12 bytes when wantBytes is set (the bytes are reused by the next call).
  // Returns null if the GPU is unavailable.
  function render(frame, options, wantBytes, showPreview, full = false) {
    try {
      if (!ready) build();
      if (gl.isContextLost()) return null;
      const started = performance.now();
      const base = options.base || [1, 1];
      const sideways = options.turns % 2 === 1;
      const inset = options.inset?.video.videoWidth ? options.inset : null;
      const content = [Math.round(frame.displayWidth * base[0]), Math.round(frame.displayHeight * base[1])];
      const spread = !inset?.beside ? [1, 1] : inset.beside === 'right' ? [2, 1] : [1, 2];
      resize(...content, sideways ? [spread[1], spread[0]] : spread, full);
      const { width, height } = size;
      const contentAspect = sideways ? content[1] / content[0] : content[0] / content[1];
      const frameAspect = sideways ? height / width : width / height;
      const zoom = Math.max(1, options.zoom);
      let visible = base.map((share) => share / zoom);
      let pan = (options.pan || [0, 0]).map((value, axis) => {
        const reach = 0.5 - visible[axis] / 2;
        return Math.min(reach, Math.max(-reach, value));
      });
      const whole = Boolean(options.follow && segmenter);
      const blur = options.blur > 0 && segmenter;
      const backdrop = !blur && segmenter && BACKDROPS[options.backdrop?.style] ? options.backdrop : null;
      const style = STYLE_NAMES.indexOf(options.style) + 1;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures.source);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, blur || style ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);

      if (blur || style) {
        gl.generateMipmap(gl.TEXTURE_2D);
      }
      if (blur || backdrop || whole) {
        findPerson(whole ? [1, 1] : visible, whole ? [0, 0] : pan, options.turns, blur ? [0.35, 0.8] : [0.25, 0.6]);
      }
      if (whole) {
        watchPerson();
        ({ visible, pan } = follow(base, options.turns));
      } else if (framing) {
        framing = goal = person = null;
      }
      const placing = { uVisible: visible, uPan: pan, uTurns: options.turns, uWhole: whole ? 1 : 0, uKeystone: options.keystone || 0 };
      const blurring = blur && maskReady;
      if (blurring || style) {
        const sigma = style ? 16 : 1.5 + options.blur * 12.5;
        const { blurA, blurB } = targets;
        draw('shrink', blurA, { uSource: textures.source, uMask: targets.mask.texture }, { ...placing, uEven: style ? 1 : 0 });
        draw('gauss', blurB, { uSource: blurA.texture }, { uStep: [1 / blurA.width, 0], uSigma: sigma });
        draw('gauss', blurA, { uSource: blurB.texture }, { uStep: [0, 1 / blurA.height], uSigma: sigma });
      }

      const painting = backdrop && maskReady;
      if (painting) {
        // Time only moves while frames arrive, and never jumps after a pause.
        phase = (phase + (Math.min(100, started - phaseAt) / 1000 / LOOP_SECONDS) * backdrop.motion) % 1;
        phaseAt = started;
      }
      // Without a picture of one's own yet, a plain color still hides the room.
      const scene = !painting ? 0 : backdrop.style === 'image' && !backdropImage ? 1 : BACKDROP_NAMES.indexOf(backdrop.style) + 1;
      if (scene === 11 && !backdropLoaded) {
        upload('image', backdropImage);
        backdropLoaded = true;
      }
      const colors = painting ? backdrop.colors.map(toLab) : [[0, 0, 0], [0, 0, 0], [0, 0, 0]];

      const graded = grade(options);
      let insetAt = { box: [0, 0, 0, 0], crop: [1, 1] };
      if (inset) {
        upload('inset', inset.video);
        insetAt = placeInset(inset, frameAspect);
      }
      if (options.tag && options.tag !== tagLoaded) {
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        upload('tag', options.tag);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        tagLoaded = options.tag;
      }
      draw(
        'finish',
        targets.picture,
        {
          uSource: textures.source,
          uBlurred: targets.blurA.texture,
          uMask: targets.mask.texture,
          uInset: textures.inset,
          uImage: textures.image,
          uTag: textures.tag,
        },
        {
          ...placing,
          uInsetBox: insetAt.box,
          uInsetCrop: insetAt.crop,
          uInsetTurns: inset?.turns || 0,
          uSpread: spread,
          uMirror: options.mirror ? 1 : 0,
          uFrame: frameAspect,
          uStyle: style,
          uTagged: options.tag ? 1 : 0,
          uImageCrop: scene === 11 ? cover(backdropImage.width / backdropImage.height, contentAspect) : [1, 1],
          uTexel: [1 / frame.displayWidth, 1 / frame.displayHeight],
          uSharpen: options.sharpen,
          uBlur: blurring ? 1 : 0,
          uGain: graded.gain,
          uContrast: graded.contrast,
          uSaturation: graded.saturation,
          uLift: graded.lift,
          uShadows: graded.shadows,
          uHighlights: graded.highlights,
          uScene: scene,
          uColorA: colors[0],
          uColorB: colors[1],
          uColorC: colors[2],
          uPhase: phase,
          uAspect: contentAspect,
          uPixel: 1 / (sideways ? width : height),
          uScale: painting ? backdrop.size : 1,
          uGrain: painting ? backdrop.grain * 0.08 : 0,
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

  // Loads the person finder for the background effects. Safe to call again; resolves once it is ready.
  // readFiles returns its compiled code and its model as bytes, because a local page cannot fetch its own files.
  function loadFinder(readFiles) {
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

  // An ImageBitmap for the backdrop of one's own.
  function setBackdropImage(image) {
    backdropImage?.close();
    backdropImage = image;
    backdropLoaded = false;
  }

  return { render, loadFinder, setBackdropImage, cost: () => cost };
}
