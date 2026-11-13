// The chat route's orchestrator. Tier defaults to flash. Thinking defaults to
// off: this agent routes and narrates, and the subagents keep their own
// setting. Set NUTRIBUDDY_ORCHESTRATOR_TIER=pro or NUTRIBUDDY_ORCHESTRATOR_THINKING=on
// to change either one.

import type { ModelTier } from "@/harness/types";

export interface OrchestratorSetting {
  readonly tier: ModelTier;
  readonly thinking: boolean;
}

export function readOrchestratorConfig(
  env: Readonly<Record<string, string | undefined>>,
): OrchestratorSetting {
  const tierRaw = env.NUTRIBUDDY_ORCHESTRATOR_TIER?.trim().toLowerCase();
  const tier: ModelTier = tierRaw === "pro" ? "pro" : "flash";
  const thinkingRaw = env.NUTRIBUDDY_ORCHESTRATOR_THINKING?.trim().toLowerCase();
  const thinking = thinkingRaw === "1" || thinkingRaw === "true" || thinkingRaw === "on";
  return { tier, thinking };
}

export function orchestratorDimensionNote(
  current: OrchestratorSetting,
  previous?: OrchestratorSetting,
): string {
  const label = (setting: OrchestratorSetting) =>
    `${setting.tier}, thinking ${setting.thinking ? "on" : "off"}`;
  if (!previous || (previous.tier === current.tier && previous.thinking === current.thinking)) {
    return `- orchestrator: ${label(current)}`;
  }
  return `- orchestrator: ${label(previous)} → ${label(current)} (tier or thinking changed, so cost is a different measurement)`;
}
