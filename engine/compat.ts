// What browsers a few years old lack. Phones often can't be updated, and one
// missing function would otherwise leave them with an empty page.

/** Map.groupBy, which came to Safari in 17.4. */
export function groupBy<T, K>(items: Iterable<T>, key: (x: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const x of items) {
    const k = key(x);
    const group = groups.get(k);
    if (group) group.push(x);
    else groups.set(k, [x]);
  }
  return groups;
}

/** AbortSignal.any, which came to Safari in 17.4. */
export function anySignal(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const all = new AbortController();
  const stop = (e: Event) => end(e.target as AbortSignal);
  const end = (s: AbortSignal) => {
    for (const x of signals) x.removeEventListener("abort", stop);
    all.abort(s.reason);
  };
  const over = signals.find((s) => s.aborted);
  if (over) end(over);
  else for (const s of signals) s.addEventListener("abort", stop);
  return all.signal;
}
