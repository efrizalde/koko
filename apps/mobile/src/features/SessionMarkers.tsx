// The lines between turns from issue #297, each a wavy event line (`SystemRowLine`, the row a context refresh uses):
// "New session" after `/clear`, "Opus 5.5 · High" when the model or effort changed before the next turn, the permission
// mode or branch the next turn runs under, an agent update, and a rewind. All come from the shared projection.
import { findModel } from "../../../../packages/koko-client/src/models";
import { branchChangeText, permissionChangeText, settingsChangeText } from "../../../../packages/koko-client/src/transcript";
import { providerDisplayName } from "../../../../packages/koko-client/src/types";
import { useProviders } from "../state/machineProviders";
import { threadProviderMachine } from "../state/providerSource";
import { useThreadConnection } from "../state/runtime";
import { modelLabel } from "../state/tasksModel";
import type { Block } from "../state/transcript";
import { SystemRowLine } from "./CoordinatorCards";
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

export const effortName = (effort: string) => (effort === "xhigh" ? "X-High" : effort.charAt(0).toUpperCase() + effort.slice(1));

export function SettingsChangedRow({ block, threadId }: { block: Extract<Block, { kind: "settings_changed" }>; threadId: string }) {
  const providers = useProviders(threadProviderMachine(useThreadConnection(threadId)));
  const kind = block.change.provider.kind;
  const catalog = providers.find((provider) => provider.kind === kind)?.models ?? [];
  const text = settingsChangeText(block.change, (model) => modelLabel(kind, findModel(catalog, model)?.display_name ?? model), effortName);
  return <SystemRowLine icon="cpu" text={text} />;
}

/** The permission mode or branch the next turn runs under: one line per part that changed. */
export function ContextChangedRow({ block }: { block: Extract<Block, { kind: "context_changed" }> }) {
  const permission = permissionChangeText(block);
  const branch = branchChangeText(block);
  return (
    <>
      {permission ? <SystemRowLine icon={block.permissionMode === "full-access" ? "lock.open" : "lock"} text={permission} /> : null}
      {branch ? <SystemRowLine icon="arrow.triangle.branch" text={branch} /> : null}
    </>
  );
}

export function AgentUpdatedRow({ block }: { block: Extract<Block, { kind: "agent_updated" }> }) {
  return <SystemRowLine icon="arrow.down.circle" text={`${providerDisplayName(block.provider)} updated`} />;
}

/** A rewind, where it happened. */
export function RewindRow({ block }: { block: Extract<Block, { kind: "reverted" }> }) {
  return (
    <SystemRowLine
      icon="arrow.uturn.backward"
      text={block.filesRestored ? `Reverted to checkpoint ${block.commit.slice(0, 7)}` : "Rewound · files kept"}
    />
  );
}
