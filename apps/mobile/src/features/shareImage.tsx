// Share a message as an image (#341), mobile half. The card itself is the shared SVG
// builder (`shareCard.ts`); this file resolves its assets the way the transcript does
// (diagrams through a sandboxed WebView with the same Mermaid settings as `Mermaid.tsx`,
// captured to PNG because the SVG rasterizer cannot apply Mermaid's stylesheet; images
// through the daemon or the network), rasterizes each page offscreen with
// react-native-svg, and hands the PNG files to the platform share sheet. A long message
// shares as several images, said out loud before the first sheet opens.
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useEffect, useRef, useState } from "react";
import { Image as RNImage, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import {
  buildShareCard,
  shareCardNeeds,
  type ShareAssets,
  type ShareFigure,
  type ShareImageAsset,
  type SharePalette,
} from "../../../../packages/koko-client/src/shareCard";
import { isRemoteImage, localImagePath } from "../ui/markdownModel";
import { threadImageSource } from "../state/machineRequests";
import { showToast } from "../ui/Toast";
import { MONO, useTheme, type Colors } from "../ui/theme";

const SOURCE_LIMIT = 32_768;
const SCRIPT = "https://cdn.jsdelivr.net/npm/mermaid@12.0.0/dist/mermaid.min.js";
const DIAGRAM_MS = 20_000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const SCALE = 2;

export function mobileSharePalette(colors: Colors, dark: boolean): SharePalette {
  return {
    dark,
    background: colors.background,
    surface: colors.code,
    text: colors.ink,
    muted: colors.secondary,
    faint: colors.muted,
    accent: colors.accent,
    border: colors.line,
    codeText: colors.ink,
    syntax: {
      keyword: dark ? "#C7B4FA" : "#6E3A9F",
      string: dark ? "#A6D7A5" : "#286A38",
      comment: colors.secondary,
      number: dark ? "#EBC08C" : "#945018",
    },
    monoFamily: MONO,
  };
}

// --- Host: the hidden WebView and SVG rasterizer the share flow drives -------

interface DiagramJob {
  id: number;
  source: string;
  dark: boolean;
  ink: string;
  parts: Map<number, string>;
  resolve: (figure: ShareFigure | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RasterJob {
  xml: string;
  width: number;
  height: number;
  resolve: (base64: string | null) => void;
}

interface HostApi {
  renderDiagram: (source: string, dark: boolean, ink: string) => Promise<ShareFigure | null>;
  rasterize: (xml: string, width: number, height: number) => Promise<string | null>;
}

let host: HostApi | null = null;

const RasterSvg = SvgXml as React.ComponentType<{
  ref?: React.Ref<{ toDataURL?: (cb: (data: string) => void) => void }>;
  xml: string;
  width: number;
  height: number;
}>;

function diagramPage(job: DiagramJob): string {
  // Same renderer settings as the transcript's diagrams; the SVG is drawn to a canvas
  // here because react-native-svg does not apply the stylesheet Mermaid emits.
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:transparent;color:${job.ink}}</style>
<script src="${SCRIPT}"></script></head><body><div id="d"></div><script>
(function(){var post=function(m){window.ReactNativeWebView.postMessage(JSON.stringify(m))};
if(!window.mermaid){post({error:"offline"});return}
try{mermaid.initialize({startOnLoad:false,securityLevel:"strict",theme:${job.dark ? '"dark"' : '"default"'},flowchart:{htmlLabels:false},fontFamily:"-apple-system,system-ui,Roboto,sans-serif"});
mermaid.render("k",${JSON.stringify(job.source)}).then(function(r){
var d=document.getElementById("d");d.innerHTML=r.svg;var svg=d.querySelector("svg");
var box=svg.viewBox&&svg.viewBox.baseVal;var w=box&&box.width?box.width:svg.getBoundingClientRect().width;
var h=box&&box.height?box.height:svg.getBoundingClientRect().height;
var img=new Image();img.onload=function(){try{
var c=document.createElement("canvas");c.width=Math.round(w*${SCALE});c.height=Math.round(h*${SCALE});
c.getContext("2d").drawImage(img,0,0,c.width,c.height);
var data=c.toDataURL("image/png").split(",")[1];var CHUNK=131072;var chunks=Math.ceil(data.length/CHUNK);
for(var i=0;i<chunks;i++)post({chunk:i,data:data.slice(i*CHUNK,(i+1)*CHUNK)});
post({done:true,chunks:chunks,width:w,height:h});
}catch(e){post({error:String(e&&e.message||e)})}};
img.onerror=function(){post({error:"draw"})};
img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
}).catch(function(e){post({error:String(e&&e.message||e)})})}
catch(e){post({error:String(e&&e.message||e)})}})();</script></body></html>`;
}

export function ShareImageHost() {
  const [diagram, setDiagram] = useState<DiagramJob | null>(null);
  const [raster, setRaster] = useState<RasterJob | null>(null);
  const diagramQueue = useRef<DiagramJob[]>([]);
  const svgRef = useRef<{ toDataURL?: (cb: (data: string) => void) => void } | null>(null);
  let nextId = useRef(1).current;

  useEffect(() => {
    const api: HostApi = {
      renderDiagram: (source, dark, ink) =>
        new Promise((resolve) => {
          if (source.length > SOURCE_LIMIT) return resolve(null);
          const job: DiagramJob = {
            id: nextId++,
            source,
            dark,
            ink,
            parts: new Map(),
            resolve,
            timer: setTimeout(() => finishDiagram(job, null), DIAGRAM_MS),
          };
          diagramQueue.current.push(job);
          pumpDiagrams();
        }),
      rasterize: (xml, width, height) =>
        new Promise((resolve) => setRaster({ xml, width, height, resolve })),
    };
    host = api;
    return () => {
      if (host === api) host = null;
    };
  }, []);

  const finishDiagram = (job: DiagramJob, figure: ShareFigure | null) => {
    clearTimeout(job.timer);
    diagramQueue.current = diagramQueue.current.filter((queued) => queued !== job);
    setDiagram((current) => (current === job ? null : current));
    job.resolve(figure);
    pumpDiagrams();
  };
  const pumpDiagrams = () => {
    setDiagram((current) => current ?? diagramQueue.current[0] ?? null);
  };

  const onDiagramMessage = (event: WebViewMessageEvent) => {
    const job = diagram;
    if (!job) return;
    try {
      const data = JSON.parse(event.nativeEvent.data) as {
        error?: string;
        chunk?: number;
        data?: string;
        done?: boolean;
        chunks?: number;
        width?: number;
        height?: number;
      };
      if (data.error) return finishDiagram(job, null);
      if (data.chunk !== undefined && data.data !== undefined) job.parts.set(data.chunk, data.data);
      else if (data.done && data.chunks !== undefined && data.width && data.height) {
        let base64 = "";
        for (let i = 0; i < data.chunks; i++) {
          const part = job.parts.get(i);
          if (part === undefined) return finishDiagram(job, null);
          base64 += part;
        }
        finishDiagram(job, { dataUri: `data:image/png;base64,${base64}`, width: data.width, height: data.height });
      }
    } catch {
      finishDiagram(job, null);
    }
  };

  useEffect(() => {
    if (!raster) return;
    const timer = setTimeout(() => {
      raster.resolve(null);
      setRaster(null);
    }, DIAGRAM_MS);
    const frame = requestAnimationFrame(() => {
      const node = svgRef.current;
      if (!node?.toDataURL) {
        clearTimeout(timer);
        raster.resolve(null);
        setRaster(null);
        return;
      }
      node.toDataURL((data) => {
        clearTimeout(timer);
        raster.resolve(data || null);
        setRaster(null);
      });
    });
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [raster]);

  return (
    <View pointerEvents="none" style={{ position: "absolute", top: -10000, left: 0, opacity: 0 }}>
      {diagram && (
        <WebView
          key={diagram.id}
          source={{ html: diagramPage(diagram) }}
          originWhitelist={["about:blank", "https://cdn.jsdelivr.net"]}
          onMessage={onDiagramMessage}
          onShouldStartLoadWithRequest={(request) => request.url === "about:blank" || request.url.startsWith("https://cdn.jsdelivr.net/")}
          scrollEnabled={false}
          incognito
          javaScriptEnabled
          setSupportMultipleWindows={false}
          allowsLinkPreview={false}
          style={{ width: 800, height: 600, backgroundColor: "transparent" }}
          containerStyle={{ backgroundColor: "transparent" }}
        />
      )}
      {raster && (
        // SvgXml forwards its ref to the underlying Svg (whose toDataURL rasterizes),
        // but its published types omit the ref prop.
        <RasterSvg ref={svgRef} xml={raster.xml} width={raster.width * SCALE} height={raster.height * SCALE} />
      )}
    </View>
  );
}

// --- Asset resolution ---------------------------------------------------------

function imageSize(uri: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    RNImage.getSize(uri, (width, height) => resolve(width > 0 && height > 0 ? { width, height } : null), () => resolve(null));
  });
}

async function resolveImage(threadId: string | undefined, target: string): Promise<ShareImageAsset | null> {
  try {
    let uri: string;
    let media: string;
    if (isRemoteImage(target)) {
      uri = target;
      media = "";
    } else {
      const path = localImagePath(target);
      if (!path || !threadId) return null;
      const source = threadImageSource(threadId, path);
      if (!source) return null;
      const dir = new Directory(Paths.cache, "koko-share");
      dir.create({ idempotent: true, intermediates: true });
      const file = await File.downloadFileAsync(source.uri, new File(dir, `img-${Date.now()}`), {
        headers: source.headers,
        idempotent: true,
      });
      uri = file.uri;
      media = "";
      const size = await imageSize(uri);
      if (!size) return null;
      const base64 = await file.base64();
      if (base64.length > MAX_IMAGE_BYTES * 1.4) return null;
      return { dataUri: `data:${guessMedia(base64)};base64,${base64}`, ...size };
    }
    const size = await imageSize(uri);
    if (!size) return null;
    const response = await fetch(uri);
    if (!response.ok) return null;
    media = response.headers.get("content-type")?.split(";")[0] ?? "";
    if (!media.startsWith("image/")) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    return { dataUri: `data:${media};base64,${bytesToBase64(bytes)}`, ...size };
  } catch {
    return null;
  }
}

function guessMedia(base64: string): string {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("R0lGOD")) return "image/gif";
  if (base64.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

function bytesToBase64(bytes: Uint8Array): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    out += chars[a >> 2] + chars[((a & 3) << 4) | (b >> 4)] + (i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : "=") + (i + 2 < bytes.length ? chars[c & 63] : "=");
  }
  return out;
}

function base64ToBytes(base64: string): Uint8Array {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (chars.indexOf(clean[i]!) << 18) |
      (chars.indexOf(clean[i + 1] ?? "A") << 12) |
      (chars.indexOf(clean[i + 2] ?? "A") << 6) |
      chars.indexOf(clean[i + 3] ?? "A");
    if (at < bytes.length) bytes[at++] = (n >> 16) & 255;
    if (at < bytes.length) bytes[at++] = (n >> 8) & 255;
    if (at < bytes.length) bytes[at++] = n & 255;
  }
  return bytes;
}

// --- The share flow -----------------------------------------------------------

export function useShareMessageAsImage() {
  const { colors, dark } = useTheme();
  return async (markdown: string, threadId?: string, plain = false) => {
    if (!host) {
      showToast("Couldn't share as image");
      return;
    }
    showToast("Preparing image…");
    try {
      const needs = shareCardNeeds(markdown);
      const assets: ShareAssets = { diagrams: new Map(), images: new Map() };
      for (const source of needs.diagrams) assets.diagrams!.set(source, await host.renderDiagram(source, dark, colors.ink));
      await Promise.all(needs.images.map(async (target) => assets.images!.set(target, await resolveImage(threadId, target))));
      const card = buildShareCard(markdown, mobileSharePalette(colors, dark), assets, { plain });
      const dir = new Directory(Paths.cache, "koko-share");
      dir.create({ idempotent: true, intermediates: true });
      const files: string[] = [];
      for (let i = 0; i < card.pages.length; i++) {
        const page = card.pages[i]!;
        const base64 = await host.rasterize(page.svg, page.width, page.height);
        if (!base64) throw Error("rasterize");
        const file = new File(dir, card.pages.length > 1 ? `koko-message-${i + 1}.png` : "koko-message.png");
        if (!file.exists) file.create();
        file.writeSync(base64ToBytes(base64));
        files.push(file.uri);
      }
      if (card.paginated) showToast(`Long message: sharing ${files.length} images`);
      for (const uri of files) await Sharing.shareAsync(uri, { mimeType: "image/png", dialogTitle: "Share message" });
    } catch {
      showToast("Couldn't share as image");
    }
  };
}
