// The Settings categories: which group each sits in, its icon, the current value
// the root list shows, and the page that renders it.
import { useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { router } from "expo-router";
import type { ReactNode } from "react";
import { useAccounts } from "../../state/accounts";
import { count } from "../../state/format";
import { displayConnectionStatus, machinesSummary } from "../../machines/labels";
import { activeEnvironment, useApp, useMachineView } from "../../state/runtime";
import { useSettings } from "../../state/settings";
import type { IconName } from "../../ui/primitives";
import { textScaleLabel } from "../../ui/textScale";
import { useTextScale, useTheme } from "../../ui/theme";
import { ReplySettings } from "./ReplySettings";
import { AccessSettings } from "./Access";
import { AccountsSettings } from "./Accounts";
import { AgentsSettings } from "./Agents";
import { APPEARANCE_LABELS, AppearanceSettings } from "./Appearance";
import { AppUpdatesSettings, appVersion } from "./AppUpdates";
import { MachinesSettings } from "./Machines";
import { BrowserUseSettingsPage } from "./BrowserUse";
import { ComputerUseSettingsPage } from "./ComputerUse";
import { DelegationSettings } from "./Delegation";
import { GeneralSettings } from "./General";
import { MemorySettingsPage } from "./Memory";
import { IntegrationsSettings } from "./Integrations";
import { SystemSettings } from "./System";
import { UsageSettings } from "./Usage";
import { BottomBarSettings } from "./BottomBar";
import { BOTTOM_BAR_SECTIONS } from "../BottomBar";
import { useBottomBarPrefs } from "../../state/bottomBar";
import { bottomBarLayout } from "../../state/bottomBarModel";

export type CategoryId =
  | "replies"
  | "appearance"
  | "bottombar"
  | "computers"
  | "updates"
  | "general"
  | "agents"
  | "delegation"
  | "accounts"
  | "usage"
  | "integrations"
  | "computer"
  | "browser"
  | "memory"
  | "system"
  | "access";

export type Category = { id: CategoryId; title: string; icon: IconName; subtitle: string; badge?: string };

export const TITLES: Record<CategoryId, string> = {
  replies: "Suggested replies",
  appearance: "Appearance",
  bottombar: "Bottom bar",
  computers: "Machines",
  updates: "App updates",
  general: "General",
  agents: "Agents",
  delegation: "Delegation",
  accounts: "Accounts",
  usage: "Limit & usage",
  integrations: "Connectors and plugins",
  computer: "Computer use",
  browser: "Browser use",
  memory: "Memory",
  system: "Background & updates",
  access: "Access",
};

/** Old links used "defaults" for General. */
export const categoryOf = (value: string | undefined): CategoryId =>
  value === "defaults" ? "general" : value && value in TITLES ? (value as CategoryId) : "appearance";

/** The two groups of the root list, with each row's current value. */
export function useCategories(): { phone: Category[]; computer: Category[]; computerName: string } {
  const app = useApp();
  const { appearance } = useTheme();
  const { prefs: bottomBarPrefs } = useBottomBarPrefs();
  const bottomBarShown = bottomBarLayout(bottomBarPrefs).bar
    .map((id) => BOTTOM_BAR_SECTIONS[id].short)
    .join(", ");
  const { textScale } = useTextScale();
  const { settings } = useSettings();
  const { accounts, loaded } = useAccounts();
  const environment = activeEnvironment();
  const machines = useMachineView().machines;
  // The machine Settings shows: the computer the phone is at, or another live one while it is away (#245).
  const choice = useSettingsChoice();
  const live = useSettingsLive();
  const shown = displayConnectionStatus(app.status, machines.find((m) => m.isLocal)?.phase);
  const connection = !environment ? "Not connected" : shown === "open" ? "Connected" : shown === "connecting" ? "Connecting" : shown === "reconnecting" ? "Reconnecting…" : "Offline";
  const phone: Category[] = [
    { id: "appearance", title: TITLES.appearance, icon: "circle.lefthalf.filled", subtitle: textScale === 1 ? APPEARANCE_LABELS[appearance] : `${APPEARANCE_LABELS[appearance]} · Text ${textScaleLabel(textScale)}` },
    { id: "replies", title: TITLES.replies, icon: "sparkles", subtitle: "Model and writing style" },
    {
      id: "bottombar",
      title: TITLES.bottombar,
      icon: "rectangle.bottomthird.inset.filled",
      subtitle: bottomBarShown
        ? `Home, ${bottomBarShown}, Menu, Search`
        : "Home, Menu, Search",
    },
    {
      id: "computers",
      title: TITLES.computers,
      icon: "laptopcomputer",
      subtitle: machines.length > 1 ? machinesSummary(machines) : environment ? `${environment.name} · ${connection}` : "Not connected",
    },
    { id: "updates", title: TITLES.updates, icon: "square.and.arrow.down", subtitle: "Check for a newer version" },
  ];
  const computerUse = live && settings ? (settings.computer_use.enabled ? "On" : "Off") : null;
  const browserUse = live && settings?.browser_use ? (settings.browser_use.enabled ? "On" : "Off") : null;
  const computer: Category[] = [
    { id: "general", title: TITLES.general, icon: "switch.2", subtitle: "Permissions, worktrees, notifications" },
    { id: "agents", title: TITLES.agents, icon: "person.2", subtitle: "Models and configuration" },
    { id: "delegation", title: TITLES.delegation, icon: "person.2.badge.gearshape", subtitle: "Coordinator, helper agents and limits" },
    {
      id: "accounts",
      title: TITLES.accounts,
      icon: "person.crop.circle",
      subtitle: live && loaded && accounts.length ? `Sign-ins for each agent · ${count(accounts.length, "account")}` : "Sign-ins for each agent",
    },
    { id: "usage", title: TITLES.usage, icon: "chart.bar", subtitle: "Costs, tokens, and plan limits" },
    { id: "integrations", title: TITLES.integrations, icon: "puzzlepiece.extension", subtitle: "MCP servers and plugins for each agent" },
    {
      id: "computer",
      title: TITLES.computer,
      icon: "display",
      subtitle: computerUse ? `Let agents use apps on the computer · ${computerUse}` : "Let agents use apps on the computer",
    },
    {
      id: "browser",
      title: TITLES.browser,
      icon: "macwindow",
      subtitle: browserUse ? `Let agents open and use web pages · ${browserUse}` : "Let agents open and use web pages",
    },
    {
      id: "memory",
      title: TITLES.memory,
      badge: "Experimental",
      icon: "brain",
      subtitle: live && settings?.project_memory ? `What agents learn in a project · ${settings.project_memory.enabled ? "On" : "Off"}` : "What agents learn in a project",
    },
    { id: "system", title: TITLES.system, icon: "power", subtitle: "Power, idle limits, and versions" },
    { id: "access", title: TITLES.access, icon: "iphone.and.arrow.forward", subtitle: "Paired devices and Tailscale" },
  ];
  return { phone, computer, computerName: choice?.name ?? environment?.name ?? "Your computer" };
}

/** A category's page: only its groups; the host supplies the scroll view. */
export function SettingsBody({ category }: { category: CategoryId }): ReactNode {
  switch (category) {
    case "replies":
      return <ReplySettings />;
    case "appearance":
      return <AppearanceSettings />;
    case "bottombar":
      return <BottomBarSettings />;
    case "computers":
      return <MachinesSettings />;
    case "updates":
      return <AppUpdatesSettings />;
    case "general":
      return <GeneralSettings />;
    case "agents":
      return <AgentsSettings />;
    case "delegation":
      return <DelegationSettings />;
    case "accounts":
      return <AccountsSettings />;
    case "usage":
      return <UsageSettings />;
    case "integrations":
      return <IntegrationsSettings />;
    case "computer":
      return <ComputerUseSettingsPage />;
    case "browser":
      return <BrowserUseSettingsPage />;
    case "memory":
      return <MemorySettingsPage />;
    case "system":
      return <SystemSettings />;
    case "access":
      return <AccessSettings />;
  }
}

/** Open a category on the phone, where each is its own page. */
export function openCategory(id: CategoryId) {
  if (id === "updates") router.push("/app-updates");
  else if (id === "integrations") router.push("/integrations");
  else router.push({ pathname: "/settings-detail", params: { category: id } });
}
