// Live delegate rows for the chat stream.
//
// The final answer stays on the terminal frame, after the output gate. These
// rows are the delegate tool events the route already forwards: a start, then
// the artifact summary when that tool finishes. They are not the answer.

export interface DelegateProgress {
  readonly name: string;
  readonly state: "running" | "done";
  readonly summary: string;
}

export function delegateProgressLabel(name: string): string {
  if (name === "delegate_meal_logging") return "记录这餐";
  if (name === "delegate_evidence_research") return "查依据";
  if (name === "delegate_planning") return "规划";
  return name;
}

function clip(text: string): string {
  return text.length > 160 ? text.slice(0, 160) : text;
}

function summaryOf(result: string): string {
  try {
    const parsed: unknown = JSON.parse(result);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const record = parsed as { readonly summary?: unknown; readonly reason?: unknown };
    if (typeof record.summary === "string" && record.summary.length > 0) return clip(record.summary);
    if (typeof record.reason === "string") return clip(record.reason);
    return "";
  } catch {
    return "";
  }
}

export function noteDelegateProgress(
  rows: readonly DelegateProgress[],
  event: {
    readonly type: "act" | "observe";
    readonly toolCall?: { readonly name: string };
    readonly toolResult?: { readonly name: string; readonly result: string };
  },
): readonly DelegateProgress[] {
  if (event.type === "act" && event.toolCall?.name.startsWith("delegate_")) {
    return [...rows, { name: event.toolCall.name, state: "running", summary: "" }];
  }
  if (event.type !== "observe" || !event.toolResult?.name.startsWith("delegate_")) return rows;
  const name = event.toolResult.name;
  const summary = summaryOf(event.toolResult.result);
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row && row.name === name && row.state === "running") {
      at = i;
      break;
    }
  }
  if (at < 0) return [...rows, { name, state: "done", summary }];
  return rows.map((row, index) => (index === at ? { name, state: "done", summary } : row));
}
