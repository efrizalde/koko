import { createContext, type RefObject, useContext, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, View, useWindowDimensions, type GestureResponderEvent } from "react-native";
import { Canvas, Fill, ImageShader, Shader, Skia, makeImageFromView, rect, type SkImage } from "@shopify/react-native-skia";
import { useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { useMaterial } from "./useMaterial";
import { useTheme } from "./theme";

export const SceneTarget = createContext<RefObject<View | null> | undefined>(undefined);
export const glide = { stiffness: 196, damping: 21, mass: 1 };
const press = { stiffness: 256, damping: 19.2, mass: 1 };

// Observe touches without claiming the responder from the underlying buttons.
export function useGlassTouch() {
  const reduced = useReducedMotion();
  const origin = useRef({ x: 0, y: 0 });
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const down = useSharedValue(0);
  function release() {
    x.value = withSpring(0, { stiffness: 289, damping: 14.28 });
    y.value = withSpring(0, { stiffness: 144, damping: 8.16 });
    down.value = withSpring(0, press);
  }
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateX: x.value }, { translateY: y.value },
      { scaleX: 1 + down.value * .035 + (Math.abs(x.value) - Math.abs(y.value)) * .004 },
      { scaleY: 1 + down.value * .065 + (Math.abs(y.value) - Math.abs(x.value)) * .005 },
    ],
  }));
  return { style, events: reduced ? {} : {
    onTouchStart({ nativeEvent: e }: GestureResponderEvent) {
      origin.current = { x: e.pageX, y: e.pageY };
      down.value = withSpring(1, press);
    },
    onTouchMove({ nativeEvent: e }: GestureResponderEvent) {
      const drag = { stiffness: 1600, damping: 79.92 };
      x.value = withSpring(7 * Math.tanh((e.pageX - origin.current.x) / 50), drag);
      y.value = withSpring(6 * Math.tanh((e.pageY - origin.current.y) / 50), drag);
    },
    onTouchEnd: release, onTouchCancel: release,
  } };
}

type Scene = { image: SkImage; x: number; y: number; width: number; height: number };
const scrollListeners = new Set<() => void>();
export function glassDidScroll() {
  scrollListeners.forEach(refresh => refresh());
}

// The target excludes the dock and native modal. Both dock lenses share one
// in-memory image. During scrolling only the live native blur is visible.
export function useGlassScene(enabled: boolean, watchScroll = false) {
  const target = useContext(SceneTarget);
  const { width, height } = useWindowDimensions();
  const { dark } = useTheme();
  const { solid } = useMaterial();
  const [scene, setScene] = useState<Scene | null>(null);
  useEffect(() => {
    setScene(null);
    if (!enabled || !target || solid) return;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      const ticket = ++revision;
      setScene(null);
      if (AppState.currentState !== "active") return;
      timer = setTimeout(() => {
        target?.current?.measureInWindow(async (x, y, w, h) => {
          if (!w || !h || ticket !== revision) return;
          try {
            const image = await makeImageFromView(target);
            if (image && ticket === revision) setScene({ image, x, y, width: w, height: h });
          } catch { /* The navigator can detach between measurement and capture. */ }
        });
      }, 220);
    }
    refresh();
    if (watchScroll) scrollListeners.add(refresh);
    const subscription = AppState.addEventListener("change", refresh);
    return () => {
      revision++;
      clearTimeout(timer);
      scrollListeners.delete(refresh);
      subscription.remove();
    };
  }, [enabled, target, solid, width, height, dark, watchScroll]);
  return enabled && !solid ? scene : null;
}

// Rounded rectangle distance field. Bend three wavelengths by slightly
// different amounts at the bevel, leaving the native frosted center clear.
const lens = Skia.RuntimeEffect.Make(`
uniform shader scene;
uniform float2 size;
uniform float corner;
half4 main(float2 p) {
  float2 halfSize = size * .5;
  float r = min(corner, min(halfSize.x, halfSize.y));
  float2 v = p - halfSize;
  float2 q = v - clamp(v, r - halfSize, halfSize - r);
  float d = r - length(q);
  if (d > 12. || d < 0.) return half4(0.);
  float2 normal = q / max(length(q), .001);
  float edge = 1. - smoothstep(0., 12., d);
  float2 bend = normal * (edge * edge * 13.);
  float2 uv = p - bend;
  half3 rgb = half3(scene.eval(uv - bend * .09).r, scene.eval(uv).g, scene.eval(uv + bend * .09).b);
  // Soften narrow strokes from text behind the glass before compositing.
  rgb = .20 * (rgb + scene.eval(uv + float2(2., 1.)).rgb
                   + scene.eval(uv - float2(2., 1.)).rgb
                   + scene.eval(uv + float2(-1., 2.)).rgb
                   + scene.eval(uv - float2(-1., 2.)).rgb);
  float shine = pow(abs(dot(normal, float2(.68, .733))), 6.);
  float rim = (1. - smoothstep(.2, 1.6, d)) * (.25 + .75 * shine);
  rim += (1. - rim) * shine * .43 * (1. - smoothstep(1., 7., d));
  float a = edge * (.27 + .19 * shine);
  return half4(rgb * a * (1. - rim) + rim, a + rim * (1. - a));
}`);

export function LiquidLens({ scene, corner = 999 }: { scene: Scene | null; corner?: number }) {
  const view = useRef<View>(null);
  const size = useSharedValue({ width: 0, height: 0 });
  const uniforms = useDerivedValue(() => ({ size: [size.value.width, size.value.height], corner }));
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!scene) return;
    view.current?.measureInWindow((x, y) => setOffset({ x: scene.x - x, y: scene.y - y }));
  }, [scene]);
  if (!lens || !scene) return null;
  return (
    <View
      ref={view}
      collapsable={false}
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      onLayout={({ nativeEvent: { layout } }) => {
        size.value = { width: layout.width, height: layout.height };
      }}
    >
      {offset && (
        <Canvas style={StyleSheet.absoluteFill}>
          <Fill>
            <Shader source={lens} uniforms={uniforms}>
              <ImageShader image={scene.image} fit="fill" rect={rect(offset.x, offset.y, scene.width, scene.height)} />
            </Shader>
          </Fill>
        </Canvas>
      )}
    </View>
  );
}
