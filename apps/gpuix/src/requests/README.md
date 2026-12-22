# Cards that pause a turn for a person

Approval, question, password, secret, sign-in, permission, and pick requests share the same arrangement: title, content well, choices, and shortcut hint. Changes must reach the keyboard path and the displayed rows together.

| Module | Responsibility |
| :--- | :--- |
| `model.ts` | Builds each approval’s title and choices. Only display a session-wide option when the harness can actually grant the advertised scope. |
| `shell.ts` | Splits plain command chains for display while preserving nested syntax and quoted or complex source. Rules use the original command, not the visible fragments. |
| `actions.ts` and `ui.ts` | Route selections, note fields, cancellation, in-flight state, and expanded wells. Resolve the provider from the request’s thread. |
| `Card.tsx` | Defines common wells, row layout, notes, and hints. Keep title and choice labels aligned, with rows bleeding slightly into the gutter. |
| `ScheduleCard.tsx` and `scheduleProposal.ts` | Review the proposing thread’s waiting schedule, edit timing and run settings in the tray, ask for changes, approve or reject on the home daemon. |
| `Question.tsx` and `Secret.tsx` | Render normalized questions and masked fields. Questions use the first paragraph as their title and bound the remaining Markdown. |
| `Pick.tsx` and `attach.ts` | Drive element crops, file and folder picks, image uploads, and window capture. Page content remains untrusted data. |
| `Login.tsx`, `Prompt.tsx`, `Permission.tsx`, `Deadline.tsx` | Host summoned auth and permission flows. Only timed questions show a countdown. |
| `PlanStrip.tsx` | Show the running turn's checklist above the composer, read by `packages/koko-client/src/plan.ts`. Check it with `bun src/requests/plan.verify.ts`. |
| `progress.ts` | Restores request progress after connect and clears it on resolution. A terminal progress item can open its tab. |

Digits match visible options and Decline is last. The schedule toolbar keeps Reject on digit 4 at the left and Approve on digit 1 at the right. Its arrow keys follow the visual order. Arrows move focus. Return chooses from the card root, while a field or link keeps its native key action. Escape cancels a turn unless a form or overlay takes precedence. Cmd+E expands clamped content. Input from another thread’s composer does not select a choice.

In a multipart question, each item retains attachments and a draft. The custom reply opens inline, with Return to send and Shift+Return for a new line. A wide card can show the option preview to the side. Narrower cards show it under the focused option. Answers go through `koko_answers`; the daemon adapts them to the provider. For decline notes, the native Claude and daemon cards preserve the reason. Where a provider discards it, the follow-up queue carries the text.

The typing guard holds cards that would replace an active composer. A hint appears until 1.5 seconds of quiet or an allowed manual action. The draft stays intact and held question deadlines pause.

Verify with `bun test src/requests`. The native fixtures `keys.verify.ts`, `typing.verify.ts`, and `summoned.verify.ts` cover focus, typing, and summoned states. Use the patched addon for the screenshot scripts.
