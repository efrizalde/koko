# Trackpad pinch (dec-fixes), executed from patch_js.py after motion_native_js.py (shares its edit table): the
# `onPinch` prop, the payload's `scale`, and `simulatePinch` for the on-screen checks. GPUI's PinchEvent reaches JS as
# `pinch` with `x`/`y`, `scale` (this event's magnification: 0.1 is 10 % larger) and `touchPhase`.
edit('dist/mutations.js', '    ["onLoad", "load"],', '    ["onLoad", "load"],\n    ["onPinch", "pinch"],')
edit('dist/mutations.d.ts', 'readonly ["onLoad", "load"]]', 'readonly ["onLoad", "load"], readonly ["onPinch", "pinch"]]')
edit('dist/host.d.ts', '    onLoad?: (event: EventPayload) => void;', '    onLoad?: (event: EventPayload) => void;\n    /** A trackpad pinch over the element: `scale` is this event\'s magnification (0.1 is 10 % larger), `x`/`y` its centre, `touchPhase` its phase. */\n    onPinch?: (event: EventPayload) => void;')
edit('index.d.ts', '  touchPhase?: string\n', '  touchPhase?: string\n  /**\n   * How much a trackpad pinch magnified since its last event (0.1 is 10 % larger, negative shrinks).\n   * Populated for: pinch.\n   */\n  scale?: number\n')
edit('index.d.ts', 'export declare class GpuixRenderer {\n', 'export declare class GpuixRenderer {\n  simulatePinch(x:number,y:number,delta:number,phase:"started"|"moved"|"ended"|"cancelled",modifiers?:string|null):void\n')
