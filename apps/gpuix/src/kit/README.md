# Build desktop controls from the shared kit

Start with a kit component for controls used across settings, the composer, dialogs, reviews, and the transcript. Draw colors from the theme, use `Label` for system typography, and give input targets stable test IDs. Hover changes should be responsive, and a reduced-motion path should keep interactions clear.

| Need | Where to look |
| :--- | :--- |
| Actions and form values | Button, Checkbox, Toggle, Slider, Segmented, field, and select components |
| A contextual menu or details peek | Overlay/menu routing, the shared hover controller, and HoverCard |
| Application-wide interruption | AlertDialog or Sheet, with focus capture, Escape, and restoration |
| Readable feedback | Labels, status pills, progress, toast stack, and Problem |
| Inspector navigation | Tabs, resize handles, and the status/people primitives |
| Loading | Spinner (busy ring), Working (named wait, agent at work), Skeleton (first load), PixelRefresh |
| An animation cue | Spin, Pop, and the shared motion package |

Pick semantic variants by interaction and importance. Disabled controls need consistent pointer and keyboard behavior. Inspect default, hover, pressed, focused, disabled, and selected states in both themes. Use `Problem` for actionable failures. Put retry or recovery actions next to the explanation, retain useful error details, and avoid repeating the same failure as a toast and an inline card.

When changing popups or interactive regions, verify visible clipping, stacking, dismiss behavior, and focus order. For sheets and alerts, test outside clicks and keyboard Escape independently. Test tabs and resize with supported pointer and keyboard input. See [the motion notes](../motion/README.md) for the retained-paint APIs and [the desktop page](../../README.md#develop) for captures of actual screens.

The kit gallery is the fast way to inspect isolated visual states. Use a seeded application fixture as well for changes that affect menus, focus, theme, or parent layout across components.

## Commands and examples

Open a block for the commands and code behind this page. Timings apply only to the revision they name.

<details>
<summary>Problems (Problem.tsx, problems/, shell/toasts.tsx)</summary>

```tsx
<ProblemState {...problemProps(describeProblem(error, { action: 'load pull requests' }), { retry: refresh, projectId })} />
toastProblem(error, { action: 'start the thread', retry, projectId })   // problems/toast.ts: the same, as a toast with Copy
```

</details>
