// Token estimate for the context budget (RFC 0020 M2).
// CJK ideographs, kana, and hangul count as one token. Every other character
// counts as a quarter token, rounded up per run of them. Callers can replace it.

export type TokenEstimator = (text: string) => number;

function isCjk(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

/** Character heuristic. Monotonic in string prefixes, so truncation can search. */
export function estimateTokens(text: string): number {
  let tokens = 0;
  let latin = 0;
  for (const char of text) {
    if (isCjk(char)) {
      if (latin > 0) {
        tokens += Math.ceil(latin / 4);
        latin = 0;
      }
      tokens += 1;
    } else {
      latin += 1;
    }
  }
  if (latin > 0) tokens += Math.ceil(latin / 4);
  return tokens;
}

/** Longest prefix whose estimate is within `budget`. Empty when the budget is 0. */
export function truncateToTokenBudget(
  text: string,
  budget: number,
  estimate: TokenEstimator = estimateTokens,
): string {
  if (budget <= 0 || text.length === 0) return "";
  if (estimate(text) <= budget) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimate(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}
