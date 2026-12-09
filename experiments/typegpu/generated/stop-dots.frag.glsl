#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
struct Feature_stops {
  vec2 pos;
  uint route;
  uint mode;
  float load;
};

uniform usampler2D status;

uniform bool status_flipY;

struct Camera {
  mat4 matrix;
  vec2 viewport;
  float zoom;
  float pixelRatio;
};

uniform Camera camera;

struct Env {
  vec4 t_accent;
  vec4 t_muted;
  vec4 t_ink;
  vec4 t_warning;
  vec4 t_halo;
  uint s_selectedRoute;
};

uniform Env env;

struct Styled {
  vec4 color;
  vec4 stroke;
  float radius;
  float strokeWidth;
  uint visible;
};

Styled style_stop_dots(Feature_stops feature, uint status_1) {
  float t0 = camera.zoom;
  uint t1 = feature.mode;
  vec4 t2 = mix(mix(env.t_accent, env.t_accent, bvec4((status_1 == 5u))), mix(mix(mix(env.t_muted, env.t_ink, bvec4((t1 == 1u))), env.t_accent, bvec4((t1 == 2u))), env.t_warning, bvec4((feature.load > 1.0))), bvec4((status_1 == 4u)));
  vec4 t3 = env.t_accent;
  vec4 t4 = mix(mix(vec4((t3.xyz * 0.6499999761581421), t3.w), env.t_halo, bvec4((status_1 == 5u))), env.t_halo, bvec4((status_1 == 4u)));
  return Styled((vec4((t2.xyz * t2.w), t2.w) * 1.0), (vec4((t4.xyz * t4.w), t4.w) * 1.0), (mix(1.5, 6.0, clamp(((t0 - 10.0) / 6.0), 0.0, 1.0)) * (0.5 + min(max(feature.load, 0.0), 1.5))), ((status_1 == 4u) ? 0.5 : ((status_1 == 5u) ? 2.0 : 3.0)), (((env.s_selectedRoute == 0u) || (feature.route == env.s_selectedRoute)) ? 1u : 0u));
}

vec2 cornerOf(uint i) {
  return vec2(((float((i & 1u)) * 2.0) - 1.0), ((float((i >> 1u)) * 2.0) - 1.0));
}

vec4 place(vec2 pos, Styled styled, vec2 corner) {
  vec4 centre = (camera.matrix * vec4(pos, 0.0, 1.0));
  float size = ((styled.radius + styled.strokeWidth) + 1.0);
  vec2 offset = ((corner * ((size * 2.0) * centre.w)) / camera.viewport);
  vec4 shown = vec4((centre.xy + offset), centre.z, centre.w);
  return mix(vec4(2, 2, 2, 1), shown, bvec4((styled.visible == 1u)));
}



layout(location=0) out vec4 _fragColor;

struct fragment_Input {
  vec4 color;
  vec4 stroke;
  float radius;
  float strokeWidth;
  vec2 extrude;
};

flat in vec4 vary_color;

flat in vec4 vary_stroke;

flat in float vary_radius;

flat in float vary_strokeWidth;

in vec2 vary_extrude;

void main() {
  fragment_Input _arg_0 = fragment_Input(vary_color, vary_stroke, vary_radius, vary_strokeWidth, vary_extrude);
  float total = (_arg_0.radius + _arg_0.strokeWidth);
  float dist = ((length(_arg_0.extrude) * (total + 1.0)) / total);
  float blur = ((-1.0 / camera.pixelRatio) / total);
  float opacity = smoothstep(0.0, blur, (dist - 1.0));
  float edge = smoothstep(blur, 0.0, (dist - (_arg_0.radius / total)));
  float stroke = ((_arg_0.strokeWidth < 0.01) ? 0.0 : edge);
  _fragColor = (mix(_arg_0.color, _arg_0.stroke, stroke) * opacity);
}