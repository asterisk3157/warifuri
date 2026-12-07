// Tests for reading the route of a travel booking back from its note (src/web/route.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute } from '../src/web/route.js';
import { noteOf } from '../src/transit/route.mjs';

const NOTE = [
  '新宿 09:02発 → 東京 09:40着(38分、乗り換え1回、IC 1,200円)',
  '新宿 09:02発 中央線快速・東京行',
  '神田 09:20着 09:25発 同駅内徒歩',
  '御茶ノ水 09:30着 09:33発 総武線・千葉行',
  '東京 09:40着',
  '家から新宿駅まで徒歩5分、東京駅から会社まで徒歩6分',
].join('\n');

test('route: the summary, the stops with what is taken from each, and the walks', () => {
  const r = parseRoute(NOTE);
  assert.equal(r.from, '新宿');
  assert.equal(r.to, '東京');
  assert.equal(r.departs, '09:02');
  assert.equal(r.arrives, '09:40');
  assert.equal(r.minutes, 38);
  assert.equal(r.transfers, 1);
  assert.equal(r.fare, '1,200');
  assert.deepEqual(r.stops.map((s) => [s.station, s.arrives, s.departs, s.line, s.walk]), [
    ['新宿', null, '09:02', '中央線快速・東京行', false],
    ['神田', '09:20', '09:25', '同駅内徒歩', true],
    ['御茶ノ水', '09:30', '09:33', '総武線・千葉行', false],
    ['東京', '09:40', null, null, false],
  ]);
  assert.deepEqual(r.walks, ['家から新宿駅まで徒歩5分', '東京駅から会社まで徒歩6分']);
  assert.equal(r.link, null);
});

test('route: reads the note noteOf writes, with its link', () => {
  const t = (hm) => new Date(2026, 0, 5, ...hm.split(':').map(Number)).getTime();
  const route = {
    departs: t('09:02'), arrives: t('09:40'), minutes: 38, transfers: 1, fare: null,
    legs: [
      { line: '中央線快速・東京行', from: '新宿', departs: t('09:02'), to: '神田', arrives: t('09:20') },
      { line: '山手線・品川行', from: '神田', departs: t('09:25'), to: '東京', arrives: t('09:40') },
    ],
  };
  const note = noteOf({ from: '家', to: '会社' }, { from: '新宿', to: '東京', walkFrom: 5, walkTo: 0 }, 'https://example.com/r', route);
  const r = parseRoute(note);
  assert.equal(r.fare, null);
  assert.deepEqual(r.stops.map((s) => s.station), ['新宿', '神田', '東京']);
  assert.deepEqual(r.walks, ['家から新宿駅まで徒歩5分']);
  assert.deepEqual(r.link, { label: 'Yahoo!乗換案内', url: 'https://example.com/r' });
});

test('route: the time taken may be in hours, and a line may say more after the train', () => {
  const r = parseRoute([
    '新宿 09:02発 → 東京 10:38着(1時間36分、乗り換え0回、IC 1,197円)',
    '新宿 09:02発 中央線快速・東京行(当駅始発)',
    '東京 10:38着',
  ].join('\n'));
  assert.equal(r.minutes, 96);
  assert.equal(r.stops[0].line, '中央線快速・東京行(当駅始発)');
  assert.equal(parseRoute('新宿 09:02発 → 東京 11:02着(2時間、乗り換え0回)\n新宿 09:02発 中央線\n東京 11:02着').minutes, 120);
  assert.equal(parseRoute('新宿 09:02発 → 東京 11:02着(、乗り換え0回)\n新宿 09:02発 中央線\n東京 11:02着'), null, 'no time taken');
});

test('route: a note in another form is not a route', () => {
  assert.equal(parseRoute(null), null);
  assert.equal(parseRoute('打ち合わせのメモ'), null);
  assert.equal(parseRoute('新宿 → 東京(経路を読めなかったので、時間は設定の移動時間です)'), null);
  assert.equal(parseRoute('新宿 09:02発 → 東京 09:40着(38分、乗り換え0回)'), null, 'no stops');
  assert.equal(parseRoute('新宿 09:02発 → 東京 09:40着(38分、乗り換え0回)\n新宿 09:02発 中央線'), null, 'no last stop');
});

test('route: only an https link is a link', () => {
  const r = parseRoute(`${NOTE}\nYahoo!乗換案内: javascript:alert(1)`);
  assert.equal(r.link, null);
  assert.deepEqual(r.rest, ['Yahoo!乗換案内: javascript:alert(1)']);
});
