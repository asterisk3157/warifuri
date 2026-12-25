// The places of the settings screen (src/web/places.js). Every name and path is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { placesByProfile, placeIssues, shortPath } from '../src/web/places.js';

const place = (name, profile, day, ...paths) => ({ id: name, name, profile, last_active_at: day ? `2026-11-${day}T00:00:00.000Z` : null, paths: paths.map(([device, path]) => ({ device, path })) });

test('places go under their profile, the most recent first, and inside the place that holds them', () => {
  const list = [
    place('old', '趣味', '01', ['laptop', '/Users/alex/old']),
    place('app', '趣味', '10', ['laptop', '/Users/alex/app'], ['desk', 'C:\\Users\\Alex\\app']),
    place('app wt', '趣味', '12', ['laptop', '/Users/alex/app/wt']),
    place('app wt deep', '趣味', '03', ['laptop', '/Users/alex/app/wt/deep']),
    place('app2', '趣味', '09', ['laptop', '/Users/alex/app2']),
    place('other machine', '趣味', '02', ['server', '/Users/alex/app/x']),
    place('paper', '研究', '11', ['laptop', '/Users/alex/app/paper']),
    place('loose', null, null),
  ];
  const shape = placesByProfile(list).map((g) => [g.profile, g.places.map((p) => [p.name, p.inner.map((q) => q.name)])]);
  assert.deepEqual(shape, [
    ['趣味', [['app', ['app wt', 'app wt deep']], ['app2', []], ['other machine', []], ['old', []]]],
    ['研究', [['paper', []]]],
    [null, [['loose', []]]],
  ]);
  assert.deepEqual(placesByProfile([]), []);
});

test('a path is shown from the home directory', () => {
  assert.deepEqual(['/Users/alex/app', '/home/alex', 'C:\\Users\\Alex\\app', '/srv/app', '/home/alexander/x'].map(shortPath), ['~/app', '~', '~\\app', '/srv/app', '~/x']);
});

const spot = (id, name, profile, path) => ({ id, name, profile, paths: path ? [{ device: 'laptop', path }] : [] });

test('places with no path, with no profile, and of the same name in one profile', () => {
  const list = [
    spot('a', 'app', '趣味', '/home/alex/app'), spot('b', 'app', '趣味', '/home/alex/old/app'), spot('c', 'app', '研究', '/home/alex/lab/app'),
    spot('d', 'app', '趣味', null), spot('e', 'notes', null, '/home/alex/notes'),
  ];
  assert.deepEqual(placeIssues(list).map((x) => [x.kind, x.places.map((p) => p.id)]), [['no_path', ['d']], ['no_profile', ['e']], ['same_name', ['a', 'b']]]);
  assert.deepEqual(placeIssues([list[0]]), []);
});
