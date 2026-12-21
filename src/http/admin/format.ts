/**
 * Presentation formatting shared by the Eta administration templates. The
 * templates receive finished view data; they own structure and escaping.
 */

/** One timestamp as the templates render it: an ISO instant or a fallback. */
export type AdminTimestampView =
  | { readonly kind: 'time'; readonly iso: string }
  | { readonly kind: 'fallback'; readonly text: string };

export function timestampView(
  instant: Date | undefined,
  fallback: string,
): AdminTimestampView {
  if (instant === undefined) return { kind: 'fallback', text: fallback };
  const iso = instant.toISOString();
  return { kind: 'time', iso };
}

/** A cadence as a person reads it, with the exact milliseconds kept visible. */
export function formatInterval(ms: number): string {
  const seconds = ms / 1000;
  let human: string;
  if (seconds < 60) {
    human = `${round(seconds)}s`;
  } else {
    const minutes = seconds / 60;
    if (minutes < 60) {
      human = `${round(minutes)} min`;
    } else {
      const hours = minutes / 60;
      human = hours < 24 ? `${round(hours)} h` : `${round(hours / 24)} d`;
    }
  }
  return `${human} (${ms} ms)`;
}

function round(value: number): string {
  return String(Number(value.toFixed(1)));
}
