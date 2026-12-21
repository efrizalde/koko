// Display formulas in answers (#75): the page a sandboxed WebView typesets one formula in. It is
// MathJax 3.2.2's TeX-to-SVG bundle from jsDelivr, the version the desktop bundles, with every TeX
// extension. The page posts the drawn height, or an error when offline or when the TeX does not
// parse; Markdown's `MathBlock` then keeps the Unicode reading or the source.

export const MATHJAX_SCRIPT = "https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg-full.js";
/** The desktop worker's TeX limit; longer formulas stay source. */
export const MATH_SOURCE_LIMIT = 16_384;

/** JSON that cannot close the inline script it sits in. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/** `ink` is the theme's text color and `fontPx` the reader's prose size, so formulas match the reply. */
export function mathPage(tex: string, ink: string, fontPx: number): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:transparent;color:${ink};font-size:${fontPx}px}#d{display:flex;justify-content:center}mjx-container{margin:0!important}svg{max-width:100%;height:auto}</style>
<script>(function(){
var post=function(m){window.ReactNativeWebView.postMessage(JSON.stringify(m))};
window.kokoFail=function(e){post({error:String(e&&e.message||e)})};
window.MathJax={
tex:{maxBuffer:${MATH_SOURCE_LIMIT},formatError:function(_jax,err){throw err}},
svg:{fontCache:"local"},
options:{enableMenu:false},
startup:{typeset:false,pageReady:function(){
return MathJax.tex2svgPromise(${scriptJson(tex)},{display:true}).then(function(node){
document.head.appendChild(MathJax.svgStylesheet());
var d=document.getElementById("d");d.appendChild(node);
requestAnimationFrame(function(){post({height:Math.ceil(d.getBoundingClientRect().height)})});
}).catch(window.kokoFail)}}};
})();</script>
<script src="${MATHJAX_SCRIPT}" onerror="kokoFail('offline')"></script>
</head><body><div id="d"></div></body></html>`;
}
