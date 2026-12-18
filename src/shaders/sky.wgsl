// Swash sky library: plain functions, no bindings. Textures and samplers are parameters, so the
// same code runs in raw pipelines and in three.js materials (see src/render/sky/nodes.ts).
//
// Textures, all owned by the class Sky in src/render/sky/sky.ts
//   view        rgba16float       sky radiance, upper hemisphere, without sun, moon, stars, cirrus
//   reflection  rgba16float, mips sky with cirrus above and sand/sea below the horizon, mips = roughness
//   data        rgba32float       row 0: parameters (SKY_SLOT_*), row 1: transmittance by elevation
//   cirrus      rgba8unorm, mips  tiling cloud pattern: rgb cirrus, a cumulus
// Samplers: `smp` is linear with clamp to edge, `cirrusSmp` is linear with repeat.
//
// Directions are unit vectors in world space (Y up) pointing away from the eye. Radiance is linear
// sRGB in units of 10 klx per steradian, irradiance in units of 10 klx. `pixelAngle` is the angle
// covered by one pixel in radians: 2 * tan(fovY / 2) / viewport height.

const SKY_PI = 3.14159265359;
// Share of the view map repeated beyond the azimuth seam, so a clamping sampler never shows it.
const SKY_VIEW_GUTTER = 0.015625;
// Keeps discs finite in rgba16float targets (largest half float: 65504).
const SKY_MAX_RADIANCE = 60000.0;

const SKY_PLANET_RADIUS = 6371.0;
const SKY_CIRRUS_ALTITUDE = 9.0;
// Size of one repeat of the large and the small cloud pattern in kilometres.
const SKY_CIRRUS_TILES = vec2f(78.0, 23.0);

const SKY_SLOT_SUN_DIRECTION = 0;      // xyz, angular radius
const SKY_SLOT_SUN_ILLUMINANCE = 1;    // rgb on a surface facing the sun, luminance
const SKY_SLOT_MOON_DIRECTION = 2;     // xyz, angular radius
const SKY_SLOT_MOON_ILLUMINANCE = 3;   // rgb on a surface facing the moon, luminance
const SKY_SLOT_SPACE_SUN = 4;          // rgb illuminance above the atmosphere
const SKY_SLOT_SPACE_MOON = 5;         // rgb illuminance above the atmosphere for the disc, visibility
const SKY_SLOT_IRRADIANCE = 6;         // 9 slots: cosine convolved spherical harmonics
const SKY_SLOT_EXTINCTION = 15;        // rgb at sea level per metre
const SKY_SLOT_GROUND = 16;            // rgb radiance of sand and sea seen from above, sea share
const SKY_SLOT_CIRRUS = 17;            // drift of the large pattern xy and of the small one zw, in tiles
const SKY_SLOT_CIRRUS_LIGHT = 18;      // rgb illuminance of the main light at cloud height, cover 0..1
const SKY_SLOT_CIRRUS_AMBIENT = 19;    // rgb mean radiance around the cloud layer
const SKY_SLOT_CIRRUS_DIRECTION = 20;  // xyz towards the main light of the clouds
const SKY_SLOT_STARS = 21;             // brightness factor, time in seconds
const SKY_SLOT_CUMULUS_LIGHT = 22;     // rgb illuminance of the main light at the cumulus, cover 0..1
const SKY_SLOT_CUMULUS = 23;           // drift of the large pattern xy and of the small one zw, in tiles
const SKY_SLOT_FORMATIONS = 24;        // x above 0 once the panorama of cloud formations is drawn
const SKY_SLOT_STORM = 25;             // x overcast 0..1, y rain 0..1, z lightning cloud glow, w time % 3600
const SKY_SLOT_LIGHTNING = 26;         // xyz direction toward active lightning bolt, w spread

// Fair-weather cumulus: flat bases, rounded tops, kilometres of air between them and the eye. Heights in km.
const SKY_CUMULUS_BASE = 0.9;
const SKY_CUMULUS_TOP = 2.0;
// Size of one repeat of the large and the small pattern in kilometres (alpha of the pattern texture).
const SKY_CUMULUS_TILES = vec2f(26.0, 9.5);
// Extinction per kilometre in the dense heart of a cloud; the edges are thinner.
const SKY_CUMULUS_SIGMA = 14.0;

// ------------------------------------------------------------------------------------ mappings

fn sky_saturate(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }

// Azimuth and elevation map. Rows follow the square root of the elevation, which puts most of the
// resolution into the haze gradient above the horizon. Row 0 lies exactly on the horizon.
fn sky_view_uv(dir: vec3f, size: vec2f) -> vec2f {
  let azimuth = atan2(dir.z, dir.x + select(0.0, 1e-9, dir.x == 0.0));
  let t = sqrt(asin(clamp(dir.y, 0.0, 1.0)) * (2.0 / SKY_PI));
  return vec2f(0.5 + azimuth / (2.0 * SKY_PI) * (1.0 - 2.0 * SKY_VIEW_GUTTER), (t * (size.y - 1.0) + 0.5) / size.y);
}

fn sky_view_direction(uv: vec2f, size: vec2f) -> vec3f {
  let azimuth = (uv.x - 0.5) / (1.0 - 2.0 * SKY_VIEW_GUTTER) * 2.0 * SKY_PI;
  let t = sky_saturate((uv.y * size.y - 0.5) / (size.y - 1.0));
  let elevation = t * t * 0.5 * SKY_PI;
  return vec3f(cos(azimuth) * cos(elevation), sin(elevation), sin(azimuth) * cos(elevation));
}

// Octahedral map of the full sphere, also warped towards the horizon (the inner diamond). No
// trigonometry, no azimuth seam and no pole, which matters for the small mips. The outermost texel
// centres lie exactly on the border of the square: both halves of an edge show the same directions,
// so the fold stays invisible even at 16 x 16 texels. sky_reflection_level applies the offset.
fn sky_octahedral(dir: vec3f) -> vec2f {
  let side = abs(dir.x) + abs(dir.z);
  let up = abs(dir.y);
  let t = sqrt(up / (side + up));
  var p = dir.xz / ((side + up) * (1.0 + t));
  if (dir.y < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return p * 0.5 + 0.5;
}

fn sky_octahedral_direction(uv: vec2f) -> vec3f {
  let p = uv * 2.0 - 1.0;
  let below = abs(p.x) + abs(p.y) > 1.0;
  let q = select(p, (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)), below);
  let t = 1.0 - min(abs(q.x) + abs(q.y), 1.0);
  let up = select(t * t, -t * t, below);
  return normalize(vec3f(q.x * (1.0 + t), up, q.y * (1.0 + t)));
}

// Solid angle per unit of uv area, for averaging texels of the octahedral map.
fn sky_octahedral_density(dir: vec3f) -> f32 {
  let side = abs(dir.x) + abs(dir.z);
  let up = abs(dir.y);
  let t = sqrt(up / (side + up));
  return 8.0 * t * (1.0 + t) * pow(side + up, 3.0);
}

// ------------------------------------------------------------------------------------ sky light

// Smooth sky radiance in any direction. Below the horizon it continues the horizon colour, so the
// rim of a finite sea mesh never shows a dark gap.
fn sky_radiance(view: texture_2d<f32>, smp: sampler, dir: vec3f) -> vec3f {
  return textureSampleLevel(view, smp, sky_view_uv(dir, vec2f(textureDimensions(view))), 0.0).rgb;
}

fn sky_reflection_level(reflection: texture_2d<f32>, smp: sampler, place: vec2f, level: f32) -> vec3f {
  let size = f32(textureDimensions(reflection, i32(level)).x);
  return textureSampleLevel(reflection, smp, (place * (size - 1.0) + 0.5) / size, level).rgb;
}

// Radiance reflected by a rough surface, for the mirror direction `dir` of the view ray.
// `roughness` is perceptual (GGX alpha = roughness squared). Sun and moon discs are not included:
// light them analytically with sky_sun_illuminance.
fn sky_reflection(reflection: texture_2d<f32>, smp: sampler, dir: vec3f, roughness: f32) -> vec3f {
  let lod = pow(sky_saturate(roughness), 2.0 / 3.0) * f32(textureNumLevels(reflection) - 1u);
  let place = sky_octahedral(dir);
  let sharp = sky_reflection_level(reflection, smp, place, floor(lod));
  if (fract(lod) == 0.0) { return sharp; }
  return mix(sharp, sky_reflection_level(reflection, smp, place, floor(lod) + 1.0), fract(lod));
}

// Weight of sky_reflection for a surface with normal incidence reflectance f0 (Karis 2013 fit of
// the split sum). `cosView` is the cosine between normal and view ray.
fn sky_specular_weight(f0: vec3f, roughness: f32, cosView: f32) -> vec3f {
  let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
  let a = min(r.x * r.x, exp2(-9.28 * sky_saturate(cosView))) * r.x + r.y;
  return f0 * (-1.04 * a + r.z) + vec3f(1.04 * a + r.w);
}

// Irradiance from sky and ground, without direct sun or moon. Diffuse radiance = albedo / PI * this.
fn sky_irradiance(normal: vec3f, data: texture_2d<f32>) -> vec3f {
  let n = normal;
  var e = textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE, 0), 0).rgb;
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 1, 0), 0).rgb * n.y;
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 2, 0), 0).rgb * n.z;
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 3, 0), 0).rgb * n.x;
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 4, 0), 0).rgb * (n.x * n.y);
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 5, 0), 0).rgb * (n.y * n.z);
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 6, 0), 0).rgb * (3.0 * n.z * n.z - 1.0);
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 7, 0), 0).rgb * (n.x * n.z);
  e += textureLoad(data, vec2i(SKY_SLOT_IRRADIANCE + 8, 0), 0).rgb * (n.x * n.x - n.y * n.y);
  return max(e, vec3f(0.0));
}

// Same as sky_irradiance for callers that bind the uniform block (field `irradiance`).
fn sky_irradiance_sh(normal: vec3f, sh: array<vec4f, 9>) -> vec3f {
  let n = normal;
  let e = sh[0].rgb + sh[1].rgb * n.y + sh[2].rgb * n.z + sh[3].rgb * n.x + sh[4].rgb * (n.x * n.y) + sh[5].rgb * (n.y * n.z)
    + sh[6].rgb * (3.0 * n.z * n.z - 1.0) + sh[7].rgb * (n.x * n.z) + sh[8].rgb * (n.x * n.x - n.y * n.y);
  return max(e, vec3f(0.0));
}

fn sky_sun_direction(data: texture_2d<f32>) -> vec3f { return textureLoad(data, vec2i(SKY_SLOT_SUN_DIRECTION, 0), 0).xyz; }
// On a surface facing the sun, at the ground.
fn sky_sun_illuminance(data: texture_2d<f32>) -> vec3f { return textureLoad(data, vec2i(SKY_SLOT_SUN_ILLUMINANCE, 0), 0).rgb; }
fn sky_moon_direction(data: texture_2d<f32>) -> vec3f { return textureLoad(data, vec2i(SKY_SLOT_MOON_DIRECTION, 0), 0).xyz; }
fn sky_moon_illuminance(data: texture_2d<f32>) -> vec3f { return textureLoad(data, vec2i(SKY_SLOT_MOON_ILLUMINANCE, 0), 0).rgb; }

// Share of light from space that reaches the ground, by sine of elevation.
fn sky_transmittance(data: texture_2d<f32>, sinElevation: f32) -> vec3f {
  let last = f32(textureDimensions(data).x) - 1.0;
  let x = sqrt(asin(clamp(sinElevation, 0.0, 1.0)) * (2.0 / SKY_PI)) * last;
  let i = min(floor(x), last - 1.0);
  return mix(textureLoad(data, vec2i(i32(i), 1), 0).rgb, textureLoad(data, vec2i(i32(i) + 1, 1), 0).rgb, x - i);
}

// ------------------------------------------------------------------------------------ aerial haze

// Light gained and lost over `distance` metres of sea air along `dir`: rgb in-scattered radiance,
// a mean transmittance. At great distance the result meets the sky at the horizon without a seam.
fn sky_aerial(view: texture_2d<f32>, smp: sampler, data: texture_2d<f32>, distance: f32, dir: vec3f) -> vec4f {
  let through = exp(-textureLoad(data, vec2i(SKY_SLOT_EXTINCTION, 0), 0).rgb * distance);
  let horizon = sky_radiance(view, smp, vec3f(dir.x, 0.0, dir.z));
  return vec4f(horizon * (vec3f(1.0) - through), dot(through, vec3f(0.2126, 0.7152, 0.0722)));
}

// Applies the haze to the radiance of a surface `distance` metres away, with coloured extinction.
fn sky_aerial_apply(view: texture_2d<f32>, smp: sampler, data: texture_2d<f32>, radiance: vec3f, distance: f32, dir: vec3f) -> vec3f {
  let through = exp(-textureLoad(data, vec2i(SKY_SLOT_EXTINCTION, 0), 0).rgb * distance);
  let horizon = sky_radiance(view, smp, vec3f(dir.x, 0.0, dir.z));
  return mix(horizon, radiance, through);
}

// ------------------------------------------------------------------------------------ sun, moon, stars

// Offset from the disc centre in units of its radius: x to the side, y up. Refraction squashes
// discs that touch the horizon.
fn sky_disc_offset(dir: vec3f, centre: vec4f) -> vec2f {
  let offset = dir - centre.xyz;
  let up = normalize(vec3f(0.0, 1.0, 0.0) - centre.xyz * min(centre.y, 0.9999));
  let side = cross(up, centre.xyz);
  let squash = 1.0 - 0.16 * exp(-max(centre.y, 0.0) / 0.04);
  return vec2f(dot(offset, side), dot(offset, up) / squash) / centre.w;
}

// Radiance of the solar disc with limb darkening, dimmed and reddened by the air below it. Zero
// outside the disc. Add it on top of sky_radiance; keep it out of reflection maps.
fn sky_sun_disc(data: texture_2d<f32>, dir: vec3f, pixelAngle: f32) -> vec3f {
  let sun = textureLoad(data, vec2i(SKY_SLOT_SUN_DIRECTION, 0), 0);
  let r = length(sky_disc_offset(dir, sun));
  let soft = max(pixelAngle / sun.w, 1e-4);
  if (r > 1.0 + soft || dir.y < -pixelAngle || dot(dir, sun.xyz) < 0.0) { return vec3f(0.0); }
  // Power law limb darkening (Hestroffer and Magnan 1998), normalised to the mean of the disc.
  let power = vec3f(0.397, 0.503, 0.652);
  let mu = sqrt(max(1.0 - r * r, 0.0025));
  let limb = pow(vec3f(mu), power) * (power + 2.0) * 0.5;
  let mean = textureLoad(data, vec2i(SKY_SLOT_SPACE_SUN, 0), 0).rgb / (SKY_PI * sun.w * sun.w);
  let edge = sky_saturate((1.0 - r) / soft + 0.5) * smoothstep(-pixelAngle, pixelAngle, dir.y);
  let colour = mean * limb * sky_transmittance(data, dir.y);
  // Scale all channels together, or the clamp would bleach the disc.
  return colour * (min(1.0, SKY_MAX_RADIANCE / max(max(colour.r, max(colour.g, colour.b)), 1e-6)) * edge);
}

fn sky_hash(p: vec3f) -> vec4f {
  var q = fract(p.xyzx * vec4f(0.1031, 0.1030, 0.0973, 0.1099));
  q += dot(q, q.wzxy + 33.33);
  return fract((q.xxyz + q.yzzw) * q.zywx);
}

fn sky_noise(p: vec2f, seed: f32) -> f32 {
  let i = floor(p);
  let f = p - i;
  let w = f * f * (3.0 - 2.0 * f);
  let a = mix(sky_hash(vec3f(i, seed)).x, sky_hash(vec3f(i + vec2f(1.0, 0.0), seed)).x, w.x);
  let b = mix(sky_hash(vec3f(i + vec2f(0.0, 1.0), seed)).x, sky_hash(vec3f(i + vec2f(1.0, 1.0), seed)).x, w.x);
  return mix(a, b, w.y);
}

// Dark lava plains of the near side: centre and radii on the disc, north up.
const SKY_MARIA = array<vec4f, 10>(
  vec4f(-0.28, 0.53, 0.30, 0.27), vec4f(0.28, 0.46, 0.18, 0.17), vec4f(0.48, 0.15, 0.23, 0.18), vec4f(0.80, 0.29, 0.08, 0.11), vec4f(0.74, -0.12, 0.11, 0.20),
  vec4f(0.54, -0.26, 0.09, 0.10), vec4f(-0.25, -0.35, 0.21, 0.17), vec4f(-0.58, -0.40, 0.11, 0.12), vec4f(-0.70, 0.22, 0.22, 0.42), vec4f(0.02, 0.83, 0.38, 0.05));

// Reflectance of the lunar disc relative to its mean.
fn sky_moon_albedo(p: vec2f) -> f32 {
  let rough = vec2f(sky_noise(p * 7.0 + 3.1, 7.0), sky_noise(p * 7.0 + 9.7, 11.0)) - 0.5;
  var plains = 0.0;
  for (var i = 0; i < 10; i++) {
    let m = SKY_MARIA[i];
    plains = max(plains, 1.0 - smoothstep(0.55, 1.2, length((p + rough * 0.14 - m.xy) / m.zw)));
  }
  let tycho = p - vec2f(-0.14, -0.69);
  let rays = exp(-dot(tycho, tycho) * 9.0) * 0.22;
  return 1.16 - 0.48 * plains + rays + (sky_noise(p * 19.0, 5.0) - 0.5) * 0.16;
}

// Moon disc lit from the direction of the sun, so its phase is right. rgb radiance, a coverage.
fn sky_moon_disc(data: texture_2d<f32>, dir: vec3f, pixelAngle: f32) -> vec4f {
  let light = textureLoad(data, vec2i(SKY_SLOT_SPACE_MOON, 0), 0);
  let moon = textureLoad(data, vec2i(SKY_SLOT_MOON_DIRECTION, 0), 0);
  if (light.w <= 0.0 || dot(dir, moon.xyz) < 0.99) { return vec4f(0.0); }
  let o = sky_disc_offset(dir, moon);
  let r = length(o);
  let soft = max(pixelAngle / moon.w, 1e-4);
  if (r > 1.0 + soft) { return vec4f(0.0); }
  let up = normalize(vec3f(0.0, 1.0, 0.0) - moon.xyz * min(moon.y, 0.9999));
  let normal = normalize(cross(up, moon.xyz) * o.x + up * o.y - moon.xyz * sqrt(max(1.0 - r * r, 0.0)));
  // Lunar soil scatters back strongly: the full disc is almost evenly bright.
  let lit = smoothstep(-0.05, 0.25, dot(normal, sky_sun_direction(data)));
  let albedo = sky_moon_albedo(o);
  let coverage = sky_saturate((1.0 - r) / soft + 0.5) * light.w * smoothstep(-pixelAngle, pixelAngle, dir.y);
  return vec4f(light.rgb / (SKY_PI * moon.w * moon.w) * (lit * albedo + 0.002) * sky_transmittance(data, dir.y), 1.0) * coverage;
}

// Faint star field with a realistic brightness distribution. Stars keep their energy at any
// resolution because their spot never gets smaller than a pixel.
fn sky_stars(data: texture_2d<f32>, dir: vec3f, pixelAngle: f32) -> vec3f {
  let field = textureLoad(data, vec2i(SKY_SLOT_STARS, 0), 0);
  let gain = field.x;
  let time = field.y;
  if (gain <= 0.0 || dir.y <= 0.0) { return vec3f(0.0); }
  // Tilted cube grid, one candidate star per cell.
  let d = vec3f(0.8 * dir.x - 0.6 * dir.y, 0.6 * dir.x + 0.8 * dir.y, dir.z);
  let a = abs(d);
  var face = 0.0;
  var p = vec3f(d.yz, d.x);
  if (a.y >= a.x && a.y >= a.z) { face = 1.0; p = vec3f(d.xz, d.y); }
  else if (a.z >= a.x) { face = 2.0; p = vec3f(d.xy, d.z); }
  if (p.z < 0.0) { face += 3.0; }
  let cells = 56.0;
  let grid = atan(p.xy / abs(p.z)) * (4.0 / SKY_PI) * cells;
  let cell = floor(grid);
  let h = sky_hash(vec3f(cell, face * 17.0 + 5.0));
  let star = (cell + 0.2 + 0.6 * h.xy) * (SKY_PI / (4.0 * cells));
  let axis = normalize(vec3f(tan(star), 1.0));
  let offset = length(normalize(vec3f(p.xy, abs(p.z))) - axis);
  let sigma = max(0.55 * pixelAngle, 0.00035);
  if (offset > 4.0 * sigma) { return vec3f(0.0); }
  // Star counts grow by 10^(0.5 m), so flux follows rank^-0.8. Capped at about magnitude 0.
  let flux = min(3.0e-13 * pow(max(h.z, 1e-5), -0.8), 2.5e-10);
  let twinkle = 1.0 + 0.35 * exp(-4.0 * dir.y) * sin(time * (5.0 + 6.0 * h.w) + h.x * 90.0);
  let tint = mix(vec3f(1.12, 0.96, 0.78), vec3f(0.84, 0.98, 1.22), h.w);
  let spot = exp(-0.5 * offset * offset / (sigma * sigma)) / (2.0 * SKY_PI * sigma * sigma);
  return tint * (gain * flux * twinkle * spot) * sky_transmittance(data, dir.y);
}

// ------------------------------------------------------------------------------------ cirrus

fn sky_lobe(cosine: f32, g: f32) -> f32 {
  return (1.0 - g * g) / (4.0 * SKY_PI * pow(1.0 + g * g - 2.0 * g * cosine, 1.5));
}

// Thin ice cloud at 9 km. rgb is light added in front of the sky, a is the share of sun, moon and
// stars that still shines through. See sky_background for how to combine it.
fn sky_cirrus(data: texture_2d<f32>, cirrus: texture_2d<f32>, cirrusSmp: sampler, dir: vec3f, pixelAngle: f32) -> vec4f {
  let light = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_LIGHT, 0), 0);
  let cover = light.w;
  if (cover <= 0.0 || dir.y <= 0.004) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let drift = textureLoad(data, vec2i(SKY_SLOT_CIRRUS, 0), 0);
  let b = SKY_PLANET_RADIUS * dir.y;
  let range = sqrt(b * b + SKY_CIRRUS_ALTITUDE * (2.0 * SKY_PLANET_RADIUS + SKY_CIRRUS_ALTITUDE)) - b;
  // Cosine between the ray and the vertical where it crosses the layer.
  let slant = (b + range) / (SKY_PLANET_RADIUS + SKY_CIRRUS_ALTITUDE);
  let place = dir.xz * range;
  let texels = f32(textureDimensions(cirrus).x) * pixelAngle * range / sqrt(slant);
  let large = place / SKY_CIRRUS_TILES.x + drift.xy;
  let small = vec2f(place.x * 0.94 + place.y * 0.34, place.y * 0.94 - place.x * 0.34) / SKY_CIRRUS_TILES.y + drift.zw;
  let veil = textureSampleLevel(cirrus, cirrusSmp, large, log2(max(texels / SKY_CIRRUS_TILES.x, 1.0)));
  let wisps = textureSampleLevel(cirrus, cirrusSmp, small, log2(max(texels / SKY_CIRRUS_TILES.y, 1.0)));
  let patches = smoothstep(0.78 - 0.62 * cover, 1.12 - 0.5 * cover, veil.g + 0.35 * wisps.g);
  let fibres = veil.r * (0.55 + 0.75 * wisps.r) + 0.18 * veil.b;
  let depth = cover * patches * fibres * fibres * 1.15 / max(slant, 0.2);
  let ambient = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_AMBIENT, 0), 0).rgb;
  let cosine = dot(dir, textureLoad(data, vec2i(SKY_SLOT_CIRRUS_DIRECTION, 0), 0).xyz);
  let phase = 0.42 * sky_lobe(cosine, 0.88) + 0.4 * sky_lobe(cosine, 0.45) + 0.18 * sky_lobe(cosine, -0.2);
  let opacity = 1.0 - exp(-depth);
  // Two thirds of the air lie below the cloud and veil it towards the horizon.
  let through = pow(sky_transmittance(data, dir.y), vec3f(0.68)) * smoothstep(0.004, 0.09, dir.y);
  return vec4f((light.rgb * phase + ambient) * opacity * through, exp(-0.7 * depth));
}

// ------------------------------------------------------------------------------------ cumulus

// Cloud at a point of the cumulus layer: `xz` km over the ground, `h` 0..1 from base to top. The pattern holds
// heaps of every size; the weather over them (the blue channel, a field stretched along the wind) gathers them into
// banks and decides how high they grow, from flat heaps to towers. Where a heap stands above the threshold of the
// cover it is cloud from the flat base up to a dome; the small pattern, looked up a little further downwind the
// higher it goes, puts turrets on the tops and bulges on the sides. `lod` mip levels of the patterns.
fn sky_cumulus_density(cirrus: texture_2d<f32>, cirrusSmp: sampler, drift: vec4f, cover: f32, xz: vec2f, h: f32, lod: vec2f) -> f32 {
  let big = textureSampleLevel(cirrus, cirrusSmp, xz / SKY_CUMULUS_TILES.x + drift.xy, lod.x);
  let turned = vec2f(xz.x * 0.8 - xz.y * 0.6, xz.y * 0.8 + xz.x * 0.6);
  let small = textureSampleLevel(cirrus, cirrusSmp, turned / SKY_CUMULUS_TILES.y + drift.zw + vec2f(0.03 * h, 0.0), lod.y).a;
  let weather = big.b;
  let shape = big.a + 0.24 * (small - 0.5);
  let above = (shape - (0.86 - 0.42 * cover) + 0.24 * (weather - 0.5)) / 0.3;
  if (above <= 0.0) { return 0.0; }
  let tall = mix(0.5, 1.0, smoothstep(0.3, 0.75, weather));
  let top = sqrt(min(above, 1.0)) * tall + 0.1 * (small - 0.5);
  // The base is flat where the heap is whole and lifts a little under its thin edges.
  let base = 0.02 + 0.08 * (1.0 - smoothstep(0.0, 0.6, above));
  return smoothstep(0.0, 0.07, top - h) * smoothstep(base, base + 0.05, h) * smoothstep(0.0, 0.18, above);
}

// Low cumulus seen along `dir` from the ground: rgb light added in front of what lies behind, a the share of that
// still seen through. Marched through the layer in twelve steps, each lit by the main light through the cloud
// towards it (in three orders of scattering, the higher ones reaching deeper and less bent forward, as Frostbite
// and Horizon approximate the many bounces in a cloud; their sunlit edges darkened by the powder term, which is
// what draws the turrets) and by the sky around, the base darker than the tops; far clouds fade into the haze.
fn sky_cumulus(data: texture_2d<f32>, cirrus: texture_2d<f32>, cirrusSmp: sampler, dir: vec3f, pixelAngle: f32) -> vec4f {
  let light = textureLoad(data, vec2i(SKY_SLOT_CUMULUS_LIGHT, 0), 0);
  let cover = light.w;
  if (cover <= 0.0 || dir.y <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let drift = textureLoad(data, vec2i(SKY_SLOT_CUMULUS, 0), 0);
  let towards = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_DIRECTION, 0), 0).xyz;
  let ambient = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_AMBIENT, 0), 0).rgb;
  let b = SKY_PLANET_RADIUS * dir.y;
  let enter = sqrt(b * b + SKY_CUMULUS_BASE * (2.0 * SKY_PLANET_RADIUS + SKY_CUMULUS_BASE)) - b;
  // The first few kilometres of the layer along the ray: low clouds behind them are hidden or lost in haze.
  let leave = min(sqrt(b * b + SKY_CUMULUS_TOP * (2.0 * SKY_PLANET_RADIUS + SKY_CUMULUS_TOP)) - b, enter + 7.0);
  // Clouds beyond some 70 km are lost in the haze over the horizon.
  let fade = exp(-enter / 24.0);
  if (fade < 0.01) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let texels = f32(textureDimensions(cirrus).x) * pixelAngle * enter;
  let lod = log2(max(vec2f(texels) / SKY_CUMULUS_TILES, vec2f(1.0)));
  // Most of the sky is clear between the clouds: a few coarse looks at the large pattern along the way tell
  // whether a heap rises there at all, before the march. The small pattern adds at most 0.12 to it, the weather 0.1.
  let rises = 0.86 - 0.42 * cover - 0.12 - 0.1 - 0.05;
  var any_ = false;
  for (var k = 0; k < 6; k++) {
    let q = dir * (enter + (f32(k) + 0.5) * (leave - enter) / 6.0);
    if (textureSampleLevel(cirrus, cirrusSmp, q.xz / SKY_CUMULUS_TILES.x + drift.xy, lod.x + 1.0).a > rises) { any_ = true; break; }
  }
  if (!any_) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let cosine = dot(dir, towards);
  // Forward scattering towards the light, a little back to it; each higher order is bent forward less.
  let phase0 = 0.55 * sky_lobe(cosine, 0.6) + 0.45 * sky_lobe(cosine, -0.15);
  let phase1 = 0.55 * sky_lobe(cosine, 0.3) + 0.45 * sky_lobe(cosine, -0.08);
  let phase2 = 1.0 / (4.0 * SKY_PI);
  let steps = 12;
  let ds = (leave - enter) / f32(steps);
  let jitter = sky_hash(dir * 4096.0).x;
  var through = 1.0;
  var glow = vec3f(0.0);
  for (var i = 0; i < steps; i++) {
    let t = enter + (f32(i) + jitter) * ds;
    let q = dir * t;
    let h = (length(vec3f(q.x, q.y + SKY_PLANET_RADIUS, q.z)) - SKY_PLANET_RADIUS - SKY_CUMULUS_BASE) / (SKY_CUMULUS_TOP - SKY_CUMULUS_BASE);
    if (h < 0.0 || h > 1.0) { continue; }
    let d = sky_cumulus_density(cirrus, cirrusSmp, drift, cover, q.xz, h, lod);
    if (d <= 0.001) { continue; }
    // Cloud between here and the light: one look 0.4 km towards it.
    let s = q + towards * 0.4;
    let hs = clamp((length(vec3f(s.x, s.y + SKY_PLANET_RADIUS, s.z)) - SKY_PLANET_RADIUS - SKY_CUMULUS_BASE) / (SKY_CUMULUS_TOP - SKY_CUMULUS_BASE), 0.0, 1.0);
    let depth = SKY_CUMULUS_SIGMA * (0.5 * sky_cumulus_density(cirrus, cirrusSmp, drift, cover, s.xz, hs, lod + 1.0) + 0.35 * d) * (1.0 - hs * 0.5);
    let lit = phase0 * exp(-depth) + 0.5 * phase1 * exp(-0.4 * depth) + 0.25 * phase2 * exp(-0.15 * depth);
    // Powder: the thin skin of a heap towards the light has not yet gathered the light scattered inside it.
    let powder = 1.0 - 0.55 * exp(-3.0 * d);
    // The light that went in bounces about inside: the sunlit side glows, the shaded one is lit by the sky.
    let inside = light.rgb * (lit * 4.6 * powder + 0.05) + ambient * mix(0.3, 1.0, h * h);
    let a = 1.0 - exp(-SKY_CUMULUS_SIGMA * d * ds);
    glow += through * a * inside;
    through *= 1.0 - a;
    if (through < 0.02) { break; }
  }
  // The air below veils the cloud towards the horizon.
  let air = pow(sky_transmittance(data, dir.y), vec3f(0.35)) * fade;
  return vec4f(glow * air, mix(1.0, through, fade));
}

// ------------------------------------------------------------------------------------ formations

// Volumetric cloud formations around the visitor, drawn by Cloud Lab into a panorama (render/sky/formations.ts):
// u is the bearing, v the square root of the elevation over 90 degrees, rows from the horizon up. A texel holds
// what the formation returns of a unit of main light (r) and of a unit of sky and ground light (g), both as square
// roots over the ranges 6 and 1.5, its distance over 128 km times its opacity (b), and its opacity (a). The light
// itself is the sky's own, so the clouds follow the hour, and the sea air in front of them veils the far ones.
// rgb is light added in front of everything else in the sky, a the share of that still seen through.
// `smp` repeats (the bearing wraps) and filters linearly.
fn sky_formations(data: texture_2d<f32>, formations: texture_2d<f32>, smp: sampler, dir: vec3f) -> vec4f {
  if (dir.y <= 0.0 || textureLoad(data, vec2i(SKY_SLOT_FORMATIONS, 0), 0).x <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let size = vec2f(textureDimensions(formations));
  let v = clamp(sqrt(asin(min(dir.y, 1.0)) / (0.5 * SKY_PI)), 0.5 / size.y, 1.0 - 0.5 / size.y);
  let u = atan2(dir.x, dir.z) / (2.0 * SKY_PI) + 0.5;
  let s = textureSampleLevel(formations, smp, vec2f(u, v), 0.0);
  if (s.a < 0.002) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let e = s.rg * s.rg * vec2f(6.0, 1.5);
  let low = textureLoad(data, vec2i(SKY_SLOT_CUMULUS_LIGHT, 0), 0).rgb;
  let high = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_LIGHT, 0), 0).rgb;
  let ambient = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_AMBIENT, 0), 0).rgb;
  // Kilometres to the cloud. The air thins with height (scale 2 km), so a ray that climbs crosses less of it.
  let far = s.b * 128.0 / max(s.a, 0.004);
  let rise = max(far * dir.y, 0.02) / 2.0;
  let overcast = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0).x;
  let sunShare = e.x * 0.36 * mix(1.0, 0.04, smoothstep(0.1, 0.85, overcast));
  let ambTint = mix(vec3f(1.0), vec3f(0.28, 0.34, 0.44), overcast);
  let rainExt = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0).y * 0.00004;
  let ext = textureLoad(data, vec2i(SKY_SLOT_EXTINCTION, 0), 0).rgb + vec3f(rainExt);
  let throughStorm = exp(-ext * far * 1000.0 * (1.0 - exp(-rise)) / rise);
  let glow = (mix(low, high, 0.35) * sunShare + ambient * e.y * 1.5 * ambTint) * throughStorm;
  return vec4f(glow, 1.0 - s.a * dot(throughStorm, vec3f(0.2126, 0.7152, 0.0722)));
}

// Low nimbostratus storm deck and horizon rain haze. Reuses the cirrus texture with no extra bindings.
// rgb is light added in front of the sky behind it, a is transmittance through the storm deck.
fn sky_storm_deck(data: texture_2d<f32>, cirrus: texture_2d<f32>, cirrusSmp: sampler, dir: vec3f) -> vec4f {
  let storm = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0);
  let overcast = storm.x;
  if (overcast <= 0.001 || dir.y <= -0.02) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let elev = max(dir.y, 0.06);
  let mist = smoothstep(0.015, 0.22, max(dir.y, 0.0));
  let b = SKY_PLANET_RADIUS * elev;
  let h = 1.05;
  let range = sqrt(b * b + h * (2.0 * SKY_PLANET_RADIUS + h)) - b;
  let uv = dir.xz * range;
  let t = storm.w;
  let p0 = uv / 18.0 + vec2f(t * 0.0065, t * 0.0028);
  let p1 = vec2f(uv.x * 0.76 - uv.y * 0.65, uv.y * 0.76 + uv.x * 0.65) / 7.2 + vec2f(t * 0.011, -t * 0.004);
  let lod = clamp(log2(max(range * 0.25, 1.0)), 0.0, 6.0);
  let n0 = textureSampleLevel(cirrus, cirrusSmp, p0, lod);
  let n1 = textureSampleLevel(cirrus, cirrusSmp, p1, lod);
  let rawBillow = clamp(n0.g * 0.58 + n1.g * 0.42 + (n1.r - 0.5) * 0.25, 0.0, 1.0);
  let billow = mix(0.48, rawBillow, mist);
  let darkCore = smoothstep(0.25, 0.85, billow);
  let coverNoise = mix(0.55, n0.g, mist);
  let cover = clamp(overcast * (0.62 + 0.5 * coverNoise + 0.25 * n1.b * mist), 0.0, 1.0);
  // Thick slate rain-curtain band near the horizon.
  let horizonCurtain = (1.0 - smoothstep(0.0, 0.16, max(dir.y, 0.0))) * (0.65 + 0.35 * storm.y);
  let opacity = clamp(max(cover, overcast * horizonCurtain * 0.94), 0.0, 1.0);
  let ambient = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_AMBIENT, 0), 0).rgb;
  let l = dot(ambient, vec3f(0.2126, 0.7152, 0.0722));
  let slate = mix(ambient, l * vec3f(0.68, 0.76, 0.90), 0.75);
  let zenithShade = mix(0.22, 0.42, clamp(elev * 1.4, 0.0, 1.0));
  let relief = mix(0.68, 1.25, 1.0 - darkCore);
  let lowLight = textureLoad(data, vec2i(SKY_SLOT_CUMULUS_LIGHT, 0), 0).rgb;
  let towards = textureLoad(data, vec2i(SKY_SLOT_CIRRUS_DIRECTION, 0), 0).xyz;
  let fwd = pow(max(dot(dir, towards), 0.0), 4.0) * (1.0 - overcast * 0.78) * 0.22 * mist;
  let cloudCol = slate * zenithShade * relief * (1.0 - 0.22 * storm.y * horizonCurtain) + lowLight * fwd * (1.0 - darkCore * 0.65);
  let mistCol = slate * 0.24 * (1.0 - 0.18 * storm.y);
  let col = mix(mistCol, cloudCol, mist);
  return vec4f(col * opacity, 1.0 - opacity * 0.96);
}

// Live lightning glow scattering inside the thunderhead belly. Added only in the sky pass so it never bakes into reflections.
fn sky_storm_flash(data: texture_2d<f32>, dir: vec3f, cloudOpacity: f32) -> vec3f {
  let storm = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0);
  if (storm.z <= 0.0 || dir.y <= -0.02) { return vec3f(0.0); }
  let bolt = textureLoad(data, vec2i(SKY_SLOT_LIGHTNING, 0), 0).xyz;
  let align = max(dot(dir, bolt), 0.0);
  let a2 = align * align;
  let a4 = a2 * a2;
  let a8 = a4 * a4;
  let a16 = a8 * a8;
  let bloom = a2 * align * 0.45 + a8 * a4 * a2 * 1.5 + a16 * a16 * a16 * 3.0;
  let horizonFade = smoothstep(-0.02, 0.08, dir.y);
  let spread = mix(0.28, 1.0, clamp(cloudOpacity + storm.x, 0.0, 1.0));
  return vec3f(0.72, 0.84, 1.0) * (storm.z * bloom * spread * horizonFade);
}

// Everything behind the scene except the solar disc and the formations: sky, stars, moon, cirrus and cumulus.
fn sky_background(view: texture_2d<f32>, cirrus: texture_2d<f32>, data: texture_2d<f32>, smp: sampler, cirrusSmp: sampler, dir: vec3f, pixelAngle: f32) -> vec3f {
  let moon = sky_moon_disc(data, dir, pixelAngle);
  let cloud = sky_cirrus(data, cirrus, cirrusSmp, dir, pixelAngle);
  let low = sky_cumulus(data, cirrus, cirrusSmp, dir, pixelAngle);
  // About a quarter of the sky light is scattered above the cloud layer.
  let sky = sky_radiance(view, smp, dir) * mix(1.0, cloud.a, 0.25);
  // Low cumulus hides the high cloud and what is behind it; the haze in front of it is in the sky's own light.
  let behind = sky + cloud.rgb + (sky_stars(data, dir, pixelAngle) * (1.0 - moon.a) + moon.rgb) * cloud.a;
  let clear = behind * mix(1.0, low.a, 0.85) + low.rgb;
  let deck = sky_storm_deck(data, cirrus, cirrusSmp, dir);
  return clear * deck.a + deck.rgb;
}

// Solar disc seen through the clouds. Separate, so bloom and reflections can treat it on their own.
fn sky_sun(cirrus: texture_2d<f32>, data: texture_2d<f32>, cirrusSmp: sampler, dir: vec3f, pixelAngle: f32) -> vec3f {
  let disc = sky_sun_disc(data, dir, pixelAngle);
  if (disc.g <= 0.0 && disc.r <= 0.0) { return vec3f(0.0); }
  let overcast = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0).x;
  let cover = 1.0 - smoothstep(0.2, 0.85, overcast);
  if (cover <= 0.0) { return vec3f(0.0); }
  return disc * cover * sky_cirrus(data, cirrus, cirrusSmp, dir, pixelAngle).a * sky_cumulus(data, cirrus, cirrusSmp, dir, pixelAngle).a;
}

// ------------------------------------------------------------------------------------ lower hemisphere

// What a reflection sees below the horizon: sand and water, with the sky mirrored by the sea
// towards grazing angles. Used to fill the lower half of the reflection map.
fn sky_ground(view: texture_2d<f32>, smp: sampler, data: texture_2d<f32>, dir: vec3f) -> vec3f {
  let ground = textureLoad(data, vec2i(SKY_SLOT_GROUND, 0), 0);
  let down = sky_saturate(-dir.y);
  // Waves tilt the mirror, so a real sea reflects the sky from higher up than a flat one.
  let mirrored = normalize(vec3f(dir.x, down + 0.12, dir.z));
  let fresnel = 0.02 + 0.68 * pow(1.0 - down, 6.0);
  let oc = textureLoad(data, vec2i(SKY_SLOT_STORM, 0), 0).x;
  return mix(ground.rgb * (1.0 - 0.62 * oc), sky_radiance(view, smp, mirrored) * (1.0 - 0.68 * oc), fresnel * ground.w);
}
