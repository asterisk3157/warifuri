// The カレンダー screen's hours.

import test from 'node:test';
import assert from 'node:assert/strict';
import { firstHour } from '../src/web/pages/calendar.js';

test('firstHour: 7:00, or the whole hour an earlier booking starts in, never before 0:00', () => {
  assert.equal(firstHour([]), 7);
  assert.equal(firstHour([9, 21.5]), 7);
  assert.equal(firstHour([9, 6.5]), 6);
  assert.equal(firstHour([0]), 0);
});
