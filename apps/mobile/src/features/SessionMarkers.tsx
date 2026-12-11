// The lines between turns from issue #297: "New session" after `/clear` (the hairline row a context refresh uses) and
// "Opus 5.5 · High" when the model or effort changed before the next turn. Both come from the shared projection.
import { findModel } from "../../../../packages/koko-client/src/models";
import { settingsChangeText } from "../../../../packages/koko-client/src/transcript";
import { useProviders } from "../state/machineProviders";
import { threadProviderMachine } from "../state/providerSource";
import { useThreadConnection } from "../state/runtime";
import { modelLabel } from "../state/tasksModel";
import type { Block } from "../state/transcript";
import { SystemRowLine } from "./CoordinatorCards";
import { SettledLine } from "./RequestCards";
import { openThread } from "./taskActions";

export function SessionClearedRow() {
  return <SystemRowLine text="New session" />;
}

/** The fork boundary (#277): where this thread branched off its source. Tapping opens the original. */
export function ForkedRow({ block }: { block: Extract<Block, { kind: "forked" }> }) {
  return (
    <SystemRowLine
      text={`Forked from “${block.sourceTitle}”`}
      hint="Opens the original thread"
      onPress={() => openThread(block.sourceThreadId)}
    />
  );
}

const effortName = (effort: string) => (effort === "xhigh" ? "X-High" : effort.charAt(0).toUpperCase() + effort.slice(1));

export function SettingsChangedRow({ block, threadId }: { block: Extract<Block, { kind: "settings_changed" }>; threadId: string }) {
  const providers = useProviders(threadProviderMachine(useThreadConnection(threadId)));
  const kind = block.change.provider.kind;
  const catalog = providers.find((provider) => provider.kind === kind)?.models ?? [];
  const text = settingsChangeText(block.change, (model) => modelLabel(kind, findModel(catalog, model)?.display_name ?? model), effortName);
  return <SettledLine icon="cpu" text={text} />;
}
