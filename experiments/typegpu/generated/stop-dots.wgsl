struct Feature_stops {
  pos: vec2f,
  route: u32,
  mode: u32,
  load: f32,
}

@group(0) @binding(2) var<storage, read> features: array<Feature_stops>;

@group(0) @binding(3) var<storage, read> status: array<u32>;

struct Camera {
  matrix: mat4x4f,
  viewport: vec2f,
  zoom: f32,
  pixelRatio: f32,
}

@group(0) @binding(0) var<uniform> camera: Camera;

struct Env {
  t_accent: vec4f,
  t_muted: vec4f,
  t_ink: vec4f,
  t_warning: vec4f,
  t_halo: vec4f,
  s_selectedRoute: u32,
}

@group(0) @binding(1) var<uniform> env: Env;

struct Styled {
  color: vec4f,
  stroke: vec4f,
  radius: f32,
  strokeWidth: f32,
  visible: u32,
}

fn style_stop_dots(feature: Feature_stops, status_1: u32) -> Styled {
  let t0 = camera.zoom;
  let t1 = feature.mode;
  let t2 = select(select(env.t_accent, env.t_accent, (status_1 == 5u)), select(select(select(env.t_muted, env.t_ink, (t1 == 1u)), env.t_accent, (t1 == 2u)), env.t_warning, (feature.load > 1f)), (status_1 == 4u));
  let t3 = (&env.t_accent);
  let t4 = select(select(vec4f(((*t3).xyz * 0.6499999761581421f), (*t3).w), env.t_halo, (status_1 == 5u)), env.t_halo, (status_1 == 4u));
  return Styled((vec4f((t2.xyz * t2.w), t2.w) * 1f), (vec4f((t4.xyz * t4.w), t4.w) * 1f), (mix(1.5f, 6f, clamp(((t0 - 10f) / 6f), 0f, 1f)) * (0.5f + min(max(feature.load, 0f), 1.5f))), select(select(3f, 2f, (status_1 == 5u)), 0.5f, (status_1 == 4u)), select(0u, 1u, ((env.s_selectedRoute == 0u) || (feature.route == env.s_selectedRoute))));
}

fn cornerOf(i: u32) -> vec2f {
  return vec2f(((f32((i & 1u)) * 2f) - 1f), ((f32((i >> 1u)) * 2f) - 1f));
}

fn place(pos: vec2f, styled: Styled, corner: vec2f) -> vec4f {
  let centre = (camera.matrix * vec4f(pos, 0f, 1f));
  let size = ((styled.radius + styled.strokeWidth) + 1f);
  let offset = ((corner * ((size * 2f) * centre.w)) / camera.viewport);
  let shown = vec4f((centre.xy + offset), centre.z, centre.w);
  return select(vec4f(2, 2, 2, 1), shown, (styled.visible == 1u));
}

struct vertex_Output {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
  @location(1) @interpolate(flat) stroke: vec4f,
  @location(2) @interpolate(flat) radius: f32,
  @location(3) @interpolate(flat) strokeWidth: f32,
  @location(4) extrude: vec2f,
}

@vertex fn vertex(@builtin(vertex_index) vertex_1: u32, @builtin(instance_index) instance: u32) -> vertex_Output {
  let feature = (&features[instance]);
  let styled = style_stop_dots((*feature), status[instance]);
  let corner = cornerOf(vertex_1);
  let p = place((*feature).pos, styled, corner);
  return vertex_Output(vec4f(p.xy, ((p.z + p.w) * 0.5f), p.w), styled.color, styled.stroke, styled.radius, styled.strokeWidth, corner);
}

struct fragment_Input {
  @location(0) @interpolate(flat) color: vec4f,
  @location(1) @interpolate(flat) stroke: vec4f,
  @location(2) @interpolate(flat) radius: f32,
  @location(3) @interpolate(flat) strokeWidth: f32,
  @location(4) extrude: vec2f,
}

@fragment fn fragment(_arg_0: fragment_Input) -> @location(0) vec4f {
  let total = (_arg_0.radius + _arg_0.strokeWidth);
  let dist = ((length(_arg_0.extrude) * (total + 1f)) / total);
  let blur = ((-1f / camera.pixelRatio) / total);
  let opacity = smoothstep(0f, blur, (dist - 1f));
  let edge = smoothstep(blur, 0f, (dist - (_arg_0.radius / total)));
  let stroke = select(edge, 0f, (_arg_0.strokeWidth < 0.01f));
  return (mix(_arg_0.color, _arg_0.stroke, stroke) * opacity);
}