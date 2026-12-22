/**
 * The Bun.build plugin every packager uses for the compiled app (`package-app.ts` on macOS,
 * `package-windows.ts` on Windows, `package-linux.ts` on Linux). Source files under `src/` find their fonts and artwork with
 * `new URL('./x', import.meta.url)`, which points into Bun's virtual filesystem once compiled; this
 * rewrites that base to the install's resources folder (`KOKO_GPUIX_RESOURCES`, set by the entry
 * file), where the same relative layout is copied. It also gives the packaged build its app name and,
 * on Linux, the app id (Wayland app_id / X11 WM_CLASS) that matches its desktop entry, so docks group and pin it.
 */
import { cpSync, readFileSync } from 'node:fs'
import path from 'node:path'

// Bun only embeds workers listed as additional compile entrypoints; each loads from
// `./src/transcript/<name>.js` inside the executable (`mermaid.ts`, `math.ts`).
const WORKERS = ['src/transcript/mermaidWorker.ts', 'src/transcript/mathWorker.ts']

export function appEntrypoints(root: string, entry: string) {
  return [path.join(root, entry), ...WORKERS.map(worker => path.join(root, worker))]
}

// The MathJax components the packaged math worker loads at startup (`src/transcript/mathWorker.ts`):
// TeX input with every extension, SVG output, and the SVG fonts. The rest of `es5` stays behind.
const MATHJAX_COMPONENTS = ['input/tex-full.js', 'output/svg.js', 'output/svg']

export function copyMathJax(root: string, resources: string) {
  for (const part of MATHJAX_COMPONENTS) {
    cpSync(path.join(root, 'node_modules/mathjax/es5', part), path.join(resources, 'mathjax', part), { recursive: true })
  }
}

export function resourceUrlPlugin(root: string, options: { appId?: string } = {}): import('bun').BunPlugin {
  const normal = (file: string) => file.replaceAll('\\', '/')
  const src = `${normal(root)}/src/`
  return { name: 'bundle-resource-urls', setup(build) {
    build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async args => {
      const file = normal(args.path)
      if (!file.startsWith(src)) return
      let contents = readFileSync(args.path, 'utf8')
      if (file === `${src}main.tsx`) contents = contents.replace("appName: 'Koko'", `appName: 'Koko'${options.appId ? `, appId: '${options.appId}'` : ''}`)
      if (contents.includes('import.meta.url')) {
        const relative = normal(path.relative(root, args.path))
        // pathToFileURL escapes spaces, `#` and drive letters; string concatenation does not.
        contents = `import { pathToFileURL as __kokoPathToFileURL } from 'node:url';\n${contents.replaceAll('import.meta.url', `new URL(${JSON.stringify(relative)}, __kokoPathToFileURL(process.env.KOKO_GPUIX_RESOURCES + '/').href).href`)}`
      }
      return { contents, loader: file.endsWith('tsx') ? 'tsx' : file.endsWith('ts') ? 'ts' : 'js' }
    })
  } }
}
