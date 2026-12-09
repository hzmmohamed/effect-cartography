struct Styled {
  color: vec4f,
  stroke: vec4f,
  radius: f32,
  strokeWidth: f32,
  visible: u32,
}

@group(0) @binding(0) var<storage, read_write> styled: array<Styled>;

struct Feature_stops {
  pos: vec2f,
  route: u32,
  mode: u32,
  load: f32,
}

@group(1) @binding(2) var<storage, read> features: array<Feature_stops>;

@group(1) @binding(3) var<storage, read> status: array<u32>;

struct Camera {
  matrix: mat4x4f,
  viewport: vec2f,
  zoom: f32,
  pixelRatio: f32,
}

@group(1) @binding(0) var<uniform> camera: Camera;

struct Env {
  t_accent: vec4f,
  t_muted: vec4f,
  t_ink: vec4f,
  t_warning: vec4f,
  t_halo: vec4f,
  s_selectedRoute: u32,
}

@group(1) @binding(1) var<uniform> env: Env;

fn style_stop_dots(feature: Feature_stops, status_1: u32) -> Styled {
  let t0 = camera.zoom;
  let t1 = feature.mode;
  let t2 = select(select(env.t_accent, env.t_accent, (status_1 == 5u)), select(select(select(env.t_muted, env.t_ink, (t1 == 1u)), env.t_accent, (t1 == 2u)), env.t_warning, (feature.load > 1f)), (status_1 == 4u));
  let t3 = (&env.t_accent);
  let t4 = select(select(vec4f(((*t3).xyz * 0.6499999761581421f), (*t3).w), env.t_halo, (status_1 == 5u)), env.t_halo, (status_1 == 4u));
  return Styled((vec4f((t2.xyz * t2.w), t2.w) * 1f), (vec4f((t4.xyz * t4.w), t4.w) * 1f), (mix(1.5f, 6f, clamp(((t0 - 10f) / 6f), 0f, 1f)) * (0.5f + min(max(feature.load, 0f), 1.5f))), select(select(3f, 2f, (status_1 == 5u)), 0.5f, (status_1 == 4u)), select(0u, 1u, ((env.s_selectedRoute == 0u) || (feature.route == env.s_selectedRoute))));
}

@compute @workgroup_size(64) fn kernel(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if ((i >= arrayLength(&styled))) {
    return;
  }
  styled[i] = style_stop_dots(features[i], status[i]);
}