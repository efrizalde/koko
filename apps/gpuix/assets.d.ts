declare module '*.svg' {
  const source: string
  export default source
}

declare module "*.sh" { const text: string; export default text }
declare module "*.wasm" { const path: string; export default path }
