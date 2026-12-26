// The places of the settings screen, put in order without the DOM, so that it can be tested in
// Node (test/places-view.test.mjs).

// Is path b inside a? Both as they are written on one device; / and \\ both separate.
const parts = (p) => p.split(/[\\/]+/).filter(Boolean);
function inside(a, b) {
  const [x, y] = [parts(a), parts(b)];
  return y.length > x.length && x.every((part, i) => part === y[i]);
}
const holds = (a, b) => a.paths.some((x) => b.paths.some((y) => x.device === y.device && inside(x.path, y.path)));
const newest = (a, b) => ((a.last_active_at ?? '') < (b.last_active_at ?? '') ? 1 : -1);

// [{ profile, places: [{ …place, inner: [place] }] }]: a profile is as recent as its most recent
// place. A place in the directory of another of its profile, such as a worktree, goes under it.
export function placesByProfile(places) {
  const groups = new Map();
  for (const p of [...places].sort(newest)) {
    const key = p.profile ?? null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups].map(([profile, list]) => {
    const tops = list.filter((p) => !list.some((q) => q !== p && holds(q, p)));
    // Of the places around it, the widest is a top one.
    return { profile, places: tops.map((p) => ({ ...p, inner: list.filter((q) => !tops.includes(q) && tops.find((x) => holds(x, q)) === p) })) };
  });
}

// A path with the home directory as ~, the way a shell shows it.
export const shortPath = (p) => p.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/, '~');

// What to look at first: only what an agent can put right with the place tool.
// [{ kind, places }]: no_path (on no device), no_profile, same_name (two or more of one name and
// profile). A place with no path is told as that alone.
export function placeIssues(places) {
  const noPath = places.filter((p) => !p.paths.length);
  const rest = places.filter((p) => p.paths.length);
  const by = new Map();
  for (const p of rest) {
    const key = JSON.stringify([p.name.normalize('NFC'), p.profile ?? null]);
    by.set(key, [...(by.get(key) ?? []), p]);
  }
  return [
    { kind: 'no_path', places: noPath },
    { kind: 'no_profile', places: rest.filter((p) => !p.profile) },
    { kind: 'same_name', places: [...by.values()].filter((l) => l.length > 1).flat() },
  ].filter((x) => x.places.length);
}
