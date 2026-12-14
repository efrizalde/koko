declare module 'mathjax' {
  export function init(config: Record<string, unknown>): Promise<{
    tex2svg: (tex: string, options?: { display?: boolean }) => unknown
    startup: { adaptor: { innerHTML: (node: unknown) => string } }
  }>
}
