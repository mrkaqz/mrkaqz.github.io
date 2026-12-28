'use strict';
// All LAS content here is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./core.js');

const NUL = -999.25;
const BASE = 45000; // arbitrary OLE day

function makeLas(curves, rows, opt = {}) {
  const lines = ['~VERSION INFORMATION', ' VERS. 2.0 : v', ' WRAP. ' + (opt.wrap || 'NO') + ' : w',
    '~WELL INFORMATION', ' NULL. -999.25 : null', ' WELL. ' + (opt.well || 'TEST-1') + ' : WELL NAME',
    '~CURVE INFORMATION'];
  const all = [];
  if (!opt.noTime) all.push({ mnem: 'TIME_1900', unit: 'd' });
  all.push(...curves);
  for (const c of all) {
    const tool = c.tool ? '(RT)    (' + c.tool + ')    ' : '';
    lines.push(`${c.mnem}.${c.unit || ''}   : ${tool}desc`);
  }
  lines.push('~ASCII');
  rows.forEach((r, i) => {
    const t = r.t !== undefined ? r.t : i * (opt.step || 10);
    const vals = curves.map((c) => (r[c.id || c.mnem] === undefined ? NUL : r[c.id || c.mnem]));
    lines.push((opt.noTime ? vals : [(BASE + t / 86400).toFixed(10), ...vals]).join(' '));
  });
  return lines.join('\r\n') + '\r\n';
}

const RPM = { mnem: 'RPM', tool: 'DRILLING_SURFACE' };
const DEPTH = { mnem: 'DEPTH', unit: 'ft', tool: 'WF' };
const ch = (mnem, tool) => ({ mnem, tool, id: mnem + '@' + tool });

/** n rows of 10 s, channel values every row */
function steady(n, extra) {
  return Array.from({ length: n }, (_, i) => Object.assign({ RPM: 100, DEPTH: 1000 + i }, typeof extra === 'function' ? extra(i) : extra));
}
const run = (curves, rows, tool, opts, lasOpt) => C.evaluateTool(C.parseLAS(makeLas(curves, rows, lasOpt)), tool, opts);
const crit = (res, slot, level) => res.criteria.find((c) => c.slot === slot && c.level === level);

test('parser: rejects non-LAS, WRAP YES, no time index, no rows', () => {
  assert.throws(() => C.parseLAS('hello world'), /LAS/);
  assert.throws(() => C.parseLAS(makeLas([RPM], [{ RPM: 1 }], { wrap: 'YES' })), /WRAP/);
  assert.throws(() => C.parseLAS(makeLas([RPM], [{ RPM: 1 }], { noTime: true })), /time/i);
  assert.throws(() => C.parseLAS(makeLas([RPM], [])), /data rows/i);
});

test('parser: duplicated mnemonics stay separate by tool; NULL becomes NaN', () => {
  const las = C.parseLAS(makeLas([ch('VIB_LAT', 'RTA675'), ch('VIB_LAT', 'DV6MT')], [{ 'VIB_LAT@RTA675': 3 }, { 'VIB_LAT@DV6MT': 9 }]));
  assert.equal(las.n, 2);
  assert.deepEqual(las.curves.filter((c) => c.mnem === 'VIB_LAT').map((c) => c.key), ['VIB_LAT|RTA675', 'VIB_LAT|DV6MT']);
  assert.equal(las.data['VIB_LAT|RTA675'][0], 3);
  assert.ok(Number.isNaN(las.data['VIB_LAT|DV6MT'][0]));
  assert.equal(las.well.WELL, 'TEST-1');
});

test('parser: TIME string column used when TIME_1900 absent', () => {
  const text = '~V\nVERS. 2.0:\nWRAP. NO:\n~W\nNULL. -999.25:\n~C\nTIME.s :(10s) Time\nRPM.c/min :(RT) (X) r\n~A\n10:00:00/05-Jan-2026 1\n10:00:10/05-Jan-2026 2\n';
  const las = C.parseLAS(text);
  assert.equal(Math.round(las.t[1] - las.t[0]), 10);
  assert.equal(new Date((las.t[0] - 25569 * 86400) * 1000).toISOString().slice(0, 19), '2026-01-05T10:00:00');
});

test('threshold is strictly greater, with epsilon', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const tool = { id: 'DV6MT' };
  for (const [v, secs] of [[10, 0], [10.00001, 0], [9.99999, 0], [10.01, 100]]) {
    const r = run(curves, steady(10, { 'VIB_LAT@DV6MT': v }), tool);
    assert.equal(crit(r, 'grms', 'H').used, secs, 'value ' + v);
  }
});

test('a reading holds until age reaches the cap', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = steady(100, (i) => (i === 0 ? { 'VIB_LAT@DV6MT': 20 } : {}));
  const r = run(curves, rows, { id: 'DV6MT' });
  assert.equal(crit(r, 'grms', 'H').used, 300);
  assert.equal(crit(r, 'grms', 'H').gapSeconds, 700);
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }, { cap: 140 }), 'grms', 'H').used, 140);
});

test('row gap longer than the cap is capped', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = [{ t: 0, RPM: 100, DEPTH: 1, 'VIB_LAT@DV6MT': 20 }, { t: 1000, RPM: 100, DEPTH: 1 }, { t: 1010, RPM: 100, DEPTH: 1 }];
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }), 'grms', 'H').used, 300);
});

test('non-rotating rows are skipped unless the rule is off; null RPM counts', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('SHKPK', 'DV6MT')];
  const rows = steady(10, (i) => ({ RPM: i < 4 ? 0 : i === 4 ? NUL : 100, 'VIB_LAT@DV6MT': 20, 'SHKPK@DV6MT': 200 }));
  const on = run(curves, rows, { id: 'DV6MT' });
  assert.equal(crit(on, 'grms', 'H').used, 60);
  assert.equal(crit(on, 'g', 'H').used, 6);
  const off = run(curves, rows, { id: 'DV6MT' }, { rotatingOnly: false });
  assert.equal(crit(off, 'grms', 'H').used, 100);
});

test('Orbit full-scale readings are excluded and clear the held value', () => {
  const curves = [RPM, DEPTH, ch('VIB_AXL', 'PDORBIT_675')];
  const rows = steady(30, (i) => (i === 0 ? { 'VIB_AXL@PDORBIT_675': 10 } : i === 5 ? { 'VIB_AXL@PDORBIT_675': 66 } : {}));
  const r = run(curves, rows, { id: 'ORBIT' });
  const c = crit(r, 'ax', 'H');
  assert.equal(c.used, 50);
  assert.equal(c.excluded, 1);
  assert.equal(c.unexcluded.used, 300);
  assert.equal(crit(run(curves, rows, { id: 'ORBIT' }, { excludeFullScale: false }), 'ax', 'H').used, 300);
  assert.equal(crit(run(curves, rows, { id: 'ORBIT' }, { fullScale: { VIB_AXL: 70 } }), 'ax', 'H').excluded, 0);
});

test('full-scale cutoffs do not apply to other tools', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'RTA675')];
  const r = run(curves, steady(10, { 'VIB_LAT@RTA675': 70 }), { id: 'RTA' });
  assert.equal(crit(r, 'lat', 'H').used, 100);
});

test('depth filter is inclusive; null depth is not counted', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = steady(10, (i) => ({ DEPTH: i === 9 ? NUL : 1000 + i, 'VIB_LAT@DV6MT': 20 }));
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }, { from: 1002, to: 1004 }), 'grms', 'H').used, 30);
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }), 'grms', 'H').used, 90);
});

test('no DEPTH channel: whole file computed even with a range set', () => {
  const curves = [RPM, ch('VIB_LAT', 'DV6MT')];
  const r = run(curves, steady(10, { 'VIB_LAT@DV6MT': 20 }), { id: 'DV6MT' }, { from: 5, to: 6 });
  assert.equal(crit(r, 'grms', 'H').used, 100);
});

test('status boundaries and remaining', () => {
  assert.equal(C.statusOf(101, 100, true), 'out');
  assert.equal(C.statusOf(100, 100, true), 'near');
  assert.equal(C.statusOf(80, 100, true), 'near');
  assert.equal(C.statusOf(79.9, 100, true), 'ok');
  assert.equal(C.statusOf(0, 100, false), 'nodata');
  const curves = [RPM, DEPTH, ch('SHKPK', 'TELE675')];
  const r = run(curves, steady(8, { 'SHKPK@TELE675': 200 }), { id: 'TELE' });
  const h = crit(r, 'g', 'H');
  assert.equal(h.used, 8);
  assert.equal(h.limit, 5);
  assert.equal(h.remaining, 0);
  assert.equal(h.over, 3);
  assert.equal(h.status, 'out');
  assert.equal(h.cross.depth, 1005);
  assert.equal(r.status, 'out');
});

test('missing channels are never a clean pass', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'RTA675')];
  const r = run(curves, steady(10, { 'VIB_LAT@RTA675': 1 }), { id: 'RTA' });
  assert.equal(r.status, 'incomplete');
  assert.ok(r.missing.some((m) => /Axial/.test(m)));
  assert.ok(r.missing.some((m) => /peak/i.test(m)));
  assert.equal(crit(r, 'ax', 'H').status, 'nodata');
  const none = run(curves, steady(10, { 'VIB_LAT@RTA675': 1 }), { id: 'ECO' });
  assert.equal(none.status, 'nodata', 'never borrows another tool');
});

test('channel present but no reading in range is NO DATA', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = steady(100, (i) => (i === 0 ? { 'VIB_LAT@DV6MT': 1 } : {}));
  const r = run(curves, rows, { id: 'DV6MT' }, { from: 1050, to: 1090 });
  assert.equal(crit(r, 'grms', 'H').status, 'nodata');
});

test('lateral and axial peaks are evaluated separately, not summed', () => {
  const curves = [RPM, DEPTH, ch('SHKPK_LAT', 'PDORBIT_675'), ch('SHKPK_AXL', 'PDORBIT_675')];
  const rows = steady(4, { 'SHKPK_LAT@PDORBIT_675': 326, 'SHKPK_AXL@PDORBIT_675': 50 });
  const r = run(curves, rows, { id: 'ORBIT' });
  const g = r.criteria.filter((c) => (c.slot === 'g' || c.slot === 'gax') && c.level === 'H');
  assert.deepEqual(g.map((c) => c.used), [4, 0]);
  assert.deepEqual(g.map((c) => c.key), ['SHKPK_LAT|PDORBIT_675', 'SHKPK_AXL|PDORBIT_675']);
});

test('probe group (Xbolt)', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'XBOLT'), ch('SHKPK', 'XBOLT')];
  const r = run(curves, steady(200, { 'VIB_LAT@XBOLT': 26, 'SHKPK@XBOLT': 230 }), { id: 'XBOLT' });
  assert.equal(crit(r, 'grms', 'H').used, 2000);
  assert.equal(crit(r, 'grms', 'H').status, 'out');
  assert.equal(crit(r, 'grms', 'M').limit, 7200);
  assert.equal(crit(r, 'g', 'M').used, 200);
  assert.equal(crit(r, 'g', 'H').used, 0);
});

test('single-axis custom tool: cps time and cumulative counter with reset', () => {
  const curves = [RPM, DEPTH, ch('SHKR', 'MYTOOL'), ch('SHKCUM', 'MYTOOL')];
  const vals = [1000, 51000, 101000, 500, 90500];
  const rows = steady(5, (i) => ({ 'SHKR@MYTOOL': 11, 'SHKCUM@MYTOOL': vals[i] }));
  const r = run(curves, rows, { id: 'custom1', name: 'My Tool', group: 'single' });
  assert.equal(crit(r, 'cps', 'H').used, 50);
  const c = crit(r, 'counts', 'H');
  assert.equal(c.used, 50000 + 50000 + 500 + 90000);
  assert.equal(c.limit, 200000);
  assert.equal(c.mediumMark, 100000);
  assert.equal(c.status, 'near'); // 190,500 of 200,000
});

test('counter: readings outside the depth range do not add counts', () => {
  const curves = [RPM, DEPTH, ch('SHKCUM', 'MYTOOL')];
  const depth = [100, 101, 500, 500, 102, 103];
  const vals = [0, 10, 5000, 9000, 9100, 9130];
  const rows = steady(6, (i) => ({ DEPTH: depth[i], 'SHKCUM@MYTOOL': vals[i] }));
  const r = run(curves, rows, { id: 'c', name: 'MYTOOL', group: 'single' }, { from: 0, to: 200 });
  assert.equal(crit(r, 'counts', 'H').used, 10 + 30);
});

test('mapping override and group override', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'OTHER')];
  const rows = steady(10, { 'VIB_LAT@OTHER': 8 });
  const r = run(curves, rows, { id: 'ECO', mapping: { grms: 'VIB_LAT|OTHER' } });
  assert.equal(crit(r, 'grms', 'M').used, 100);
  const g = run(curves, rows, { id: 'ECO', group: 'inserts', mapping: { grms: 'VIB_LAT|OTHER' } });
  assert.equal(crit(g, 'grms', 'H').used, 100);
  assert.equal(run(curves, rows, { id: 'ECO', mapping: { grms: '' } }).status, 'nodata');
});

test('stick/slip: thresholds switch with CRPM, fallback from STICK/ratio', () => {
  const curves = [RPM, DEPTH, ch('CRPM', 'TELE675'), ch('STICK', 'TELE675'), ch('STICKRATIO', 'TELE675')];
  const eval1 = (crpm, ratio, stick) => {
    const rows = steady(10, { 'CRPM@TELE675': crpm, 'STICK@TELE675': stick === undefined ? 100 : stick, 'STICKRATIO@TELE675': ratio });
    const s = C.evaluateStick(C.parseLAS(makeLas(curves, rows)));
    return [s.criteria[0].used, s.criteria[1].used];
  };
  assert.deepEqual(eval1(99, 140), [100, 0]);
  assert.deepEqual(eval1(100, 140), [100, 100]);
  assert.deepEqual(eval1(200, 110), [100, 0]);
  assert.deepEqual(eval1(201, 110), [100, 100]);
  assert.deepEqual(eval1(NUL, 110, 484), [100, 100]); // 484 / (2*1.1) = 220 rpm
  assert.deepEqual(eval1(NUL, 110, 110), [100, 0]); // 50 rpm: >100 only
});

test('stick/slip: ceiling count, limits, NO DATA', () => {
  const curves = [RPM, DEPTH, ch('CRPM', 'TELE675'), ch('STICK', 'TELE675'), ch('STICKRATIO', 'TELE675')];
  const rows = steady(400, { 'CRPM@TELE675': 120, 'STICK@TELE675': 381, 'STICKRATIO@TELE675': 160 });
  const s = C.evaluateStick(C.parseLAS(makeLas(curves, rows)));
  assert.equal(s.ceiling, 400);
  assert.equal(s.criteria[0].limit, 86400);
  assert.equal(s.criteria[1].limit, 3600);
  assert.equal(s.criteria[1].used, 4000);
  assert.equal(s.status, 'out');
  const none = C.evaluateStick(C.parseLAS(makeLas([RPM, DEPTH], steady(3, {}))));
  assert.equal(none.status, 'nodata');
});

test('IWOB: time per severity level, no verdict', () => {
  const curves = [RPM, DEPTH, ch('TOR_VIB', 'IWOB')];
  const vals = [100, 1500, 2600, 3001];
  const rows = steady(4, (i) => ({ 'TOR_VIB@IWOB': vals[i] }));
  const r = run(curves, rows, { id: 'IWOB', size: '6.75' });
  assert.deepEqual(r.levels.map((l) => l.seconds), [10, 10, 10, 10]);
  assert.equal(r.status, 'info');
  const r8 = run(curves, rows, { id: 'IWOB', size: '8' }); // bounds 1650 / 2600 / 3100
  assert.deepEqual(r8.levels.map((l) => l.seconds), [20, 10, 10, 0]);
});

test('tools present in the file are detected even without shock channels', () => {
  const las = C.parseLAS(makeLas([RPM, DEPTH, ch('STICKRATIO', 'TELE675'), ch('VIB_LAT', 'DV6MT')], steady(3, {})));
  assert.deepEqual(C.detectTools(las), ['TELE', 'DV6MT']);
  assert.equal(C.evaluateTool(las, { id: 'TELE' }).status, 'nodata');
});

test('overall status combination', () => {
  assert.equal(C.overall(['ok', 'out', 'nodata']), 'out');
  assert.equal(C.overall(['ok', 'near', 'nodata']), 'near');
  assert.equal(C.overall(['ok', 'nodata']), 'incomplete');
  assert.equal(C.overall(['ok', 'incomplete']), 'incomplete');
  assert.equal(C.overall(['ok', 'info']), 'ok');
  assert.equal(C.overall([]), 'nodata');
});

/* ---------- review findings ---------- */

const STICK_CH = [RPM, DEPTH, ch('CRPM', 'TELE675'), ch('STICK', 'TELE675'), ch('STICKRATIO', 'TELE675')];
const stickOf = (rows, opts, curves) => C.evaluateStick(C.parseLAS(makeLas(curves || STICK_CH, rows)), opts);
const ORBIT_CH = [RPM, DEPTH, ch('VIB_LAT', 'PDORBIT_675'), ch('VIB_AXL', 'PDORBIT_675'), ch('SHKPK_LAT', 'PDORBIT_675'), ch('SHKPK_AXL', 'PDORBIT_675')];
const orbit = (f, n) => steady(n || 100, (i) => {
  const v = f(i);
  return { 'VIB_LAT@PDORBIT_675': v[0], 'VIB_AXL@PDORBIT_675': v[1], 'SHKPK_LAT@PDORBIT_675': v[2], 'SHKPK_AXL@PDORBIT_675': v[3] };
});

test('M1: stick/slip that cannot be classified is No data, never a pass', () => {
  const curves = [RPM, DEPTH, ch('STICKRATIO', 'TELE675')];
  const s = stickOf(steady(1000, { 'STICKRATIO@TELE675': 120 }), {}, curves);
  assert.equal(s.criteria[1].status, 'nodata');
  // the Medium level is decidable (120% is above every Medium band), so the whole is Incomplete
  assert.equal(s.status, 'incomplete');
});

test('M1: partly unclassified stick/slip is Incomplete and reports the time', () => {
  const rows = steady(100, (i) => ({ 'STICKRATIO@TELE675': 120, 'CRPM@TELE675': i < 10 ? 150 : NUL }));
  const h = stickOf(rows).criteria[1];
  assert.equal(h.status, 'incomplete');
  assert.equal(h.unclassifiedSeconds, 1000 - 390);
});

test('M1: a ratio above or below every CRPM band is classified without CRPM', () => {
  const curves = [RPM, DEPTH, ch('STICKRATIO', 'TELE675')];
  assert.equal(stickOf(steady(500, { 'STICKRATIO@TELE675': 300 }), {}, curves).status, 'out');
  assert.equal(stickOf(steady(500, { 'STICKRATIO@TELE675': 20 }), {}, curves).status, 'ok');
});

test('M2: full-scale exclusion cannot create a pass', () => {
  const r = run(ORBIT_CH, orbit((i) => [i ? 66 : 30, 1, 1, 1], 300), { id: 'ORBIT' });
  const c = crit(r, 'lat', 'H');
  assert.equal(c.status, 'unconfirmed');
  assert.equal(c.excluded, 299);
  assert.equal(c.used, 10);
  assert.equal(c.unexcluded.used, 3000);
  assert.notEqual(r.status, 'ok');
  assert.equal(C.pageStatus('ok', [r], []), 'unconfirmed');
});

test('M2: a level at or above the cutoff is Not assessable when readings were excluded', () => {
  const r = run(ORBIT_CH, orbit((i) => [1, 1, 1, i ? 300 : 1]), { id: 'ORBIT' });
  for (const level of ['M', 'H']) assert.equal(crit(r, 'gax', level).status, 'unassessable');
  assert.equal(r.status, 'unassessable');
  const clean = run(ORBIT_CH, orbit(() => [1, 1, 1, 1]), { id: 'ORBIT' });
  assert.equal(crit(clean, 'gax', 'H').status, 'ok');
  assert.equal(clean.status, 'ok');
});

test('M2: a real OUT stays OUT; the comparison keeps the other settings', () => {
  const rows = orbit((i) => [i % 5 === 4 ? 66 : 30, 1, 1, 1]); // 20% excluded, under the thin-data limit
  assert.equal(crit(run(ORBIT_CH, rows, { id: 'ORBIT' }, { cap: 300 }), 'lat', 'H').status, 'ok');
  const hot = steady(600, (i) => ({ 'VIB_LAT@PDORBIT_675': i % 20 === 19 ? 66 : 30 }));
  assert.equal(crit(run(ORBIT_CH, hot, { id: 'ORBIT' }), 'lat', 'H').status, 'out');
  const stopped = steady(400, (i) => ({ RPM: 0, 'VIB_LAT@PDORBIT_675': i ? 66 : 1 }));
  assert.equal(crit(run(ORBIT_CH, stopped, { id: 'ORBIT' }), 'lat', 'H').unexcluded.used, 0);
});

test('M3: channels of unrecognised or unselected tools are listed and block a pass', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('SHKPK', 'DV6MT'), ch('VIB_LAT', 'ARC675'), ch('VIB_ROT', 'DV6MT'), ch('VIB_LAT', 'RTA675')];
  const las = C.parseLAS(makeLas(curves, steady(10, { 'VIB_LAT@DV6MT': 1, 'SHKPK@DV6MT': 1, 'VIB_LAT@ARC675': 90, 'VIB_ROT@DV6MT': 1, 'VIB_LAT@RTA675': 90 })));
  const dv = C.evaluateTool(las, { id: 'DV6MT' });
  const unchecked = C.uncheckedChannels(las, [dv]);
  assert.deepEqual(unchecked, ['VIB_LAT|ARC675', 'VIB_LAT|RTA675']);
  assert.equal(dv.status, 'ok');
  assert.equal(C.pageStatus('ok', [dv], unchecked), 'incomplete');
  assert.equal(C.pageStatus('ok', [dv], []), 'ok');
});

test('M4: every matching channel is evaluated, worst wins', () => {
  const dup = run([RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), { mnem: 'VIB_LAT', tool: 'DV6MT', id: 'second' }],
    steady(300, { 'VIB_LAT@DV6MT': 1, second: 20 }), { id: 'DV6MT' });
  assert.deepEqual(dup.criteria.filter((c) => c.slot === 'grms' && c.level === 'H').map((c) => c.used), [0, 3000]);
  assert.equal(dup.status, 'out');
  const xcel = run([RPM, DEPTH, ch('VIB_LAT', 'XCEL675'), ch('VIB_AXL', 'XCEL675'), ch('VIB_ROT', 'XCEL675')],
    steady(300, { 'VIB_LAT@XCEL675': 1, 'VIB_AXL@XCEL675': 30, 'VIB_ROT@XCEL675': 99 }), { id: 'XCEL' });
  assert.equal(xcel.status, 'out');
  assert.deepEqual(xcel.criteria.filter((c) => c.slot === 'grms' && c.level === 'H').map((c) => c.key), ['VIB_LAT|XCEL675', 'VIB_AXL|XCEL675']);
  assert.deepEqual(xcel.info.map((i) => i.mnem), ['VIB_ROT']);
});

test('M5: null sentinels and negative measurements are rejected', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const bad = [-999, -999.25, -9999, -9999.25, -5];
  const las = C.parseLAS(makeLas(curves, steady(5, (i) => ({ RPM: bad[i], 'VIB_LAT@DV6MT': bad[i] }))));
  assert.ok(las.data['VIB_LAT|DV6MT'].every(Number.isNaN));
  assert.ok(las.data['RPM|DRILLING_SURFACE'].every(Number.isNaN));
  assert.equal(las.negativeValues, 2);
  assert.equal(C.evaluateTool(las, { id: 'DV6MT' }).status, 'nodata');
});

test('M6: the hold never exceeds the cap, also across a long row interval', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = steady(30, (i) => (i ? {} : { 'VIB_LAT@DV6MT': 20 })).map((r, i) => Object.assign(r, { t: i * 10 }));
  rows.push({ t: 2990, RPM: 100, DEPTH: 1 }, { t: 3000, RPM: 100, DEPTH: 1 });
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }), 'grms', 'H').used, 300);
  const uneven = [{ t: 0, 'VIB_LAT@DV6MT': 20 }, { t: 290 }, { t: 900 }, { t: 910 }].map((r) => Object.assign({ RPM: 100, DEPTH: 1 }, r));
  assert.equal(crit(run(curves, uneven, { id: 'DV6MT' }), 'grms', 'H').used, 300);
});

test('M6: the CRPM age cap applies inside a long row interval', () => {
  const rows = [{ t: 0, 'CRPM@TELE675': 250 }, { t: 290, 'STICKRATIO@TELE675': 120 }, { t: 700 }, { t: 710 }]
    .map((r) => Object.assign({ RPM: 100, DEPTH: 1 }, r));
  const h = stickOf(rows).criteria[1];
  assert.equal(h.used, 10);
  assert.equal(h.unclassifiedSeconds, 290);
});

test('S1: sub-second and fractional steps do not drift', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  for (const [step, n, secs] of [[0.5, 1000, 500], [1.4, 1000, 1400], [10, 180, 1800]]) {
    const rows = steady(n, { 'VIB_LAT@DV6MT': 20 }).map((r, i) => Object.assign(r, { t: i * step }));
    const c = crit(run(curves, rows, { id: 'DV6MT' }), 'grms', 'H');
    assert.equal(c.used, secs, 'step ' + step);
  }
});

test('S2/S3: counter across stopped rows; fewer than two readings is No data', () => {
  const curves = [RPM, DEPTH, ch('SHKCUM', 'ABC')];
  const tool = { id: 'c', name: 'ABC', group: 'single' };
  const vals = [0, 10, 50000, 250000, 250000, 250010];
  const rows = steady(6, (i) => ({ RPM: i === 2 || i === 3 ? 0 : 100, 'SHKCUM@ABC': vals[i] }));
  const c = crit(run(curves, rows, tool), 'counts', 'H');
  assert.equal(c.used, 20);
  assert.equal(c.lastValue, 250010);
  const one = crit(run(curves, steady(10, (i) => (i === 5 ? { 'SHKCUM@ABC': 500000 } : {})), tool), 'counts', 'H');
  assert.equal(one.status, 'nodata');
  assert.equal(one.lastValue, 500000);
});

test('S4: IWOB information alone cannot support a pass', () => {
  const r = run([RPM, DEPTH, ch('TOR_VIB', 'IWOB')], steady(4, { 'TOR_VIB@IWOB': 3500 }), { id: 'IWOB' });
  assert.equal(r.highSeconds, 40);
  assert.equal(C.pageStatus('ok', [r], []), 'incomplete');
});

test('S5: STICKRATIO on a fraction scale is never In spec', () => {
  const s = stickOf(steady(100, { 'CRPM@TELE675': 100, 'STICK@TELE675': 381, 'STICKRATIO@TELE675': 1.9 }));
  assert.equal(s.scaleSuspect, true);
  assert.equal(s.status, 'unconfirmed');
  const fine = stickOf(steady(100, { 'CRPM@TELE675': 100, 'STICK@TELE675': 100, 'STICKRATIO@TELE675': 50 }));
  assert.equal(fine.scaleSuspect, false);
});

test('S6: rows are sorted, exact duplicates dropped, equal timestamps never double count', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('SHKPK', 'DV6MT')];
  const mk = (t, v, p) => ({ t, RPM: 100, DEPTH: 1, 'VIB_LAT@DV6MT': v, 'SHKPK@DV6MT': p });
  const las = C.parseLAS(makeLas(curves, [mk(20, 20, 300), mk(0, 20, 300), mk(10, 20, 300), mk(10, 20, 300), mk(10, 1, 200)]));
  assert.equal(las.duplicateRows, 1);
  assert.equal(las.unsortedRows, 1);
  assert.equal(las.n, 4);
  const r = C.evaluateTool(las, { id: 'DV6MT' });
  assert.equal(crit(r, 'grms', 'H').used, 30);
  assert.equal(crit(r, 'g', 'H').used, 4);
});

test('only a lateral peak: the axial peak is reported missing', () => {
  const r = run([RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('SHKPK_LAT', 'DV6MT')],
    steady(10, { 'VIB_LAT@DV6MT': 1, 'SHKPK_LAT@DV6MT': 1 }), { id: 'DV6MT' });
  assert.ok(r.missing.some((m) => /axial/i.test(m)));
  assert.equal(r.status, 'incomplete');
});

/* ---------- S7: literal guideline values ---------- */

test('S7: every limit and unit in the guidelines', () => {
  const flat = {};
  for (const [id, g] of Object.entries(C.GROUPS)) {
    flat[id] = g.measures.map((m) => [m.slot, m.unit,
      m.M ? [m.M.threshold, m.M.limit, m.M.type] : null, [m.H.threshold, m.H.limit, m.H.type]]);
  }
  assert.deepEqual(flat, {
    probe: [['grms', 'gRMS', [20, 7200, 'time'], [25, 1800, 'time']], ['g', 'g', [225, 60, 'count'], [325, 5, 'count']]],
    hanger: [['lat', 'gRMS', [20, 7200, 'time'], [25, 1800, 'time']], ['ax', 'gRMS', [5, 7200, 'time'], [7, 1800, 'time']], ['g', 'g', [225, 60, 'count'], [325, 5, 'count']]],
    fixed: [['grms', 'gRMS', [6, 7200, 'time'], [10, 1800, 'time']], ['g', 'g', [100, 60, 'count'], [175, 5, 'count']]],
    inserts: [['grms', 'gRMS', [4, 7200, 'time'], [7, 1800, 'time']], ['g', 'g', [75, 60, 'count'], [125, 5, 'count']]],
    single: [['counts', 'counts', null, [null, 200000, 'counter']], ['cps', 'cps', [5, 43200, 'time'], [10, 1800, 'time']]],
    iwob: [],
  });
  assert.equal(C.GROUPS.single.measures[0].H.mediumMark, 100000);
});

test('S7: tool groups, defaults, rpm rule, STICK ceiling, IWOB and stick tables', () => {
  assert.deepEqual(Object.fromEntries(C.TOOLS.map((t) => [t.id, t.group])), {
    TELE: 'inserts', ECO: 'fixed', STETHO: 'fixed', XCEL: 'fixed', X6: 'hanger', ORBIT: 'hanger',
    NEOSTEER: 'hanger', XBOLT: 'probe', RTA: 'hanger', DV6MT: 'fixed', IWOB: 'iwob',
  });
  assert.deepEqual(C.DEFAULTS, { from: null, to: null, cap: 300, rotatingOnly: true, excludeFullScale: true,
    fullScale: { VIB_LAT: 64, VIB_AXL: 64, SHKPK_LAT: 330, SHKPK_AXL: 64 } });
  assert.equal(C.STICK_CEILING, 381);
  assert.deepEqual(C.IWOB_BOUNDS, { '6.75': [1500, 2500, 3000], '8': [1650, 2600, 3100], '9.5': [1750, 2800, 3200] });
  assert.deepEqual([99, 100, 200, 201].map(C.stickThresholds), [{ M: 100, H: 150 }, { M: 75, H: 125 }, { M: 75, H: 125 }, { M: 50, H: 100 }]);
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const rows = [5, 4.99, 5].map((rpm) => ({ RPM: rpm, DEPTH: 1, 'VIB_LAT@DV6MT': 20 }));
  assert.equal(crit(run(curves, rows, { id: 'DV6MT' }), 'grms', 'H').used, 20);
});

test('S7: CRPM age cap and crossing depth', () => {
  const rows = steady(40, (i) => ({ 'CRPM@TELE675': i ? NUL : 250, 'STICKRATIO@TELE675': 120 }));
  const h = stickOf(rows).criteria[1];
  assert.equal(h.used, 300);
  assert.equal(h.unclassifiedSeconds, 100);
  const hot = run([RPM, DEPTH, ch('VIB_LAT', 'DV6MT')], steady(200, { 'VIB_LAT@DV6MT': 20 }), { id: 'DV6MT' });
  const c = crit(hot, 'grms', 'H');
  assert.equal(c.cross.depth, 1180);
  assert.equal(c.used, 2000);
});

/* ---------- round 3 ---------- */
const FIX = { id: 'DV6MT' };
const clean = () => run([RPM, DEPTH, ch('VIB_LAT', 'DV6MT')], steady(100, { 'VIB_LAT@DV6MT': 1 }), FIX);
const unchecked = (mnem, tool) => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('SHKPK', 'DV6MT'), ch(mnem, tool)];
  const las = C.parseLAS(makeLas(curves, steady(3, { 'VIB_LAT@DV6MT': 1, 'SHKPK@DV6MT': 1, [mnem + '@' + tool]: 90 })));
  const r = C.evaluateTool(las, FIX);
  const list = C.uncheckedChannels(las, [r]);
  return { list, page: C.pageStatus('ok', [r], list) };
};

test('N1: every shock/vibration name is detected; surface torque is not', () => {
  for (const m of ['GRMS', 'VIBRMS', 'VIB_RMS', 'CSHK', 'CUMSHK', 'SHKTOT', 'SHOCK_PK', 'AXVIB']) {
    assert.deepEqual(unchecked(m, 'ARC675'), { list: [m + '|ARC675'], page: 'incomplete' }, m);
  }
  assert.deepEqual(unchecked('TOR', 'IWOB').list, ['TOR|IWOB']);
  for (const m of ['STOR', 'TORQUE', 'MOTOR']) assert.deepEqual(unchecked(m, 'DRILLING_SURFACE'), { list: [], page: 'ok' }, m);
});

test('N1: negative values are rejected for the same set; informational channels do not block', () => {
  const las = C.parseLAS(makeLas([ch('GRMS', 'A'), ch('SHOCK_PK', 'A'), ch('TORQUE', 'S')], [{ 'GRMS@A': -1, 'SHOCK_PK@A': -2, 'TORQUE@S': -3 }]));
  assert.equal(las.negativeValues, 2);
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT'), ch('VIB_ROT', 'DV6MT'), ch('VIB_X', 'DV6MT'), ch('SHKRSK', 'DV6MT'), ch('SHKL', 'DV6MT')];
  const all = C.parseLAS(makeLas(curves, steady(3, { 'VIB_LAT@DV6MT': 1, 'VIB_ROT@DV6MT': 9, 'VIB_X@DV6MT': 9, 'SHKRSK@DV6MT': 3, 'SHKL@DV6MT': 3 })));
  assert.deepEqual(C.uncheckedChannels(all, [C.evaluateTool(all, FIX)]), []);
});

test('N2: more than 25% unusable time or rows is Not confirmed', () => {
  assert.equal(C.MAX_UNUSABLE_SHARE, 0.25);
  assert.equal(crit(clean(), 'grms', 'H').status, 'ok');
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const opts = { cap: 10 };
  // reading held 10 s on 10 s rows: rows without a value are gaps
  const rows = (missing) => steady(100, (i) => (i < missing ? {} : { 'VIB_LAT@DV6MT': 1 }));
  assert.equal(crit(run(curves, rows(25), FIX, opts), 'grms', 'H').status, 'ok');
  const bad = crit(run(curves, rows(26), FIX, opts), 'grms', 'H');
  assert.equal(bad.status, 'unconfirmed');
  assert.match(bad.reason, /26% of the counted time/);
  assert.equal(crit(run(curves, rows(100), FIX, opts), 'grms', 'H').status, 'nodata');
  const hot = steady(1000, (i) => (i < 400 ? {} : { 'VIB_LAT@DV6MT': 20 }));
  assert.equal(crit(run(curves, hot, FIX, opts), 'grms', 'H').status, 'out');
  // gap time is measured against rotating rows only while that rule is on
  const stopped = steady(100, (i) => (i < 60 ? { RPM: 0 } : i < 72 ? {} : { 'VIB_LAT@DV6MT': 1 }));
  assert.equal(crit(run(curves, stopped, FIX, opts), 'grms', 'H').status, 'unconfirmed');
  assert.equal(crit(run(curves, stopped, FIX, { cap: 10, rotatingOnly: false }), 'grms', 'H').status, 'unconfirmed');
  const s = stickOf(steady(100, (i) => (i < 40 ? {} : { 'CRPM@TELE675': 100, 'STICKRATIO@TELE675': 10 })), { cap: 10 });
  assert.equal(s.criteria[1].status, 'unconfirmed');
});

test('N2: many skipped or depth-less rows are Not confirmed', () => {
  const curves = [RPM, DEPTH, ch('VIB_LAT', 'DV6MT')];
  const text = makeLas(curves, steady(60, { 'VIB_LAT@DV6MT': 1 })) + 'bad row\r\n'.repeat(30);
  const c = crit(C.evaluateTool(C.parseLAS(text), FIX), 'grms', 'H');
  assert.equal(c.status, 'unconfirmed');
  assert.match(c.reason, /rows could not be read/);
  const nd = crit(run(curves, steady(100, (i) => (i < 30 ? { DEPTH: NUL, 'VIB_LAT@DV6MT': 1 } : { 'VIB_LAT@DV6MT': 1 })), FIX), 'grms', 'H');
  assert.equal(nd.status, 'unconfirmed');
  assert.match(nd.reason, /no depth/);
});

test('N3: readings above threshold on non-rotating rows are counted for a warning', () => {
  const r = run([RPM, DEPTH, ch('VIB_LAT', 'DV6MT')], steady(100, (i) => (i < 5 ? { RPM: 0, 'VIB_LAT@DV6MT': i < 3 ? 20 : 8 } : { 'VIB_LAT@DV6MT': 1 })), FIX);
  assert.equal(crit(r, 'grms', 'H').stoppedAbove, 3);
  assert.equal(crit(r, 'grms', 'M').stoppedAbove, 5);
  assert.equal(crit(r, 'grms', 'H').used, 0);
  const s = stickOf(steady(100, (i) => (i < 4 ? { RPM: 0, 'CRPM@TELE675': 0, 'STICKRATIO@TELE675': 200 } : { 'CRPM@TELE675': 100, 'STICKRATIO@TELE675': 10 })));
  assert.equal(s.criteria[1].stoppedAbove, 4);
});

test('N4: a threshold at or above the default full scale stays Not assessable', () => {
  const curves = [RPM, DEPTH, ch('SHKPK_AXL', 'PDORBIT_675')];
  const rows = steady(100, (i) => ({ 'SHKPK_AXL@PDORBIT_675': i < 5 ? 64 : 1 }));
  for (const opts of [{}, { excludeFullScale: false }, { fullScale: { SHKPK_AXL: 500 } }]) {
    assert.equal(crit(run(curves, rows, { id: 'ORBIT' }, opts), 'gax', 'H').status, 'unassessable', JSON.stringify(opts));
  }
  const real = steady(100, { 'SHKPK_AXL@PDORBIT_675': 300 });
  assert.equal(crit(run(curves, real, { id: 'ORBIT' }, { excludeFullScale: false }), 'gax', 'M').status, 'out');
});

test('N5: a counter above the limit with a small increment is Not confirmed', () => {
  const tool = { id: 'c', name: 'ABC', group: 'single' };
  const c = crit(run([RPM, DEPTH, ch('SHKCUM', 'ABC')], steady(100, (i) => ({ 'SHKCUM@ABC': 250000 + i })), tool), 'counts', 'H');
  assert.equal(c.used, 99);
  assert.equal(c.status, 'unconfirmed');
  assert.match(c.reason, /counter reads 250099/);
});

test('STICK_BOUNDS: without CRPM only values outside every band are classified', () => {
  const at = (ratio) => stickOf(steady(10, { 'STICKRATIO@TELE675': ratio })).criteria;
  const [m80, h80] = at(80);
  assert.deepEqual([m80.status, m80.unclassifiedSeconds, h80.status, h80.unclassifiedSeconds], ['nodata', 100, 'ok', 0]);
  const [m140, h140] = at(140);
  assert.deepEqual([m140.used, m140.unclassifiedSeconds, h140.status, h140.unclassifiedSeconds], [100, 0, 'nodata', 100]);
});
