/* Shock & vibration limit screening: LAS 2.0 parser and accumulation engine.
 * Classic script (exposes SnvCore) so index.html works from file://; Node can require() it.
 * Limits follow published shock and vibration guidelines (2011). Screening aid only. */
(function (root) {
  'use strict';

  var EPS = 1e-3; // LAS holds values such as 24.99999
  var OLE_EPOCH_DAYS = 25569; // OLE date of 1970-01-01
  var ROTATING_MIN_RPM = 5;
  var NEAR_FRACTION = 0.8;
  var STICK_CEILING = 381;
  var NULL_SENTINELS = [-999, -999.25, -9999, -9999.25];
  var NON_NEGATIVE = /^(RPM|CRPM|STICK|STICKRATIO)$/;
  var SHOCK_VIB_NAME = /VIB|SHK|SHOCK|GRMS/i;
  var MAX_UNUSABLE_SHARE = 0.25;
  var HOLD_MARGIN = 0.01; // s: a remaining hold shorter than this is timestamp noise

  var DEFAULTS = {
    from: null, to: null, cap: 300, rotatingOnly: true, excludeFullScale: true,
    fullScale: { VIB_LAT: 64, VIB_AXL: 64, SHKPK_LAT: 330, SHKPK_AXL: 64 }
  };

  /* ---------- limit tables ---------- */

  function time(thr, limit) { return { threshold: thr, limit: limit, type: 'time' }; }
  function count(thr, limit) { return { threshold: thr, limit: limit, type: 'count' }; }
  var H2 = 2 * 3600, M30 = 30 * 60;

  // slot: which channel role; levels M/H; need: whether a missing channel makes the data incomplete
  var GROUPS = {
    probe: { label: 'Probe + rubber bumper', measures: [
      { slot: 'grms', label: 'gRMS', unit: 'gRMS', M: time(20, H2), H: time(25, M30) },
      { slot: 'g', label: 'Shock peak', unit: 'g', M: count(225, 60), H: count(325, 5) }] },
    hanger: { label: 'Electronic + hanger to collar', measures: [
      { slot: 'lat', label: 'Lateral gRMS', unit: 'gRMS', M: time(20, H2), H: time(25, M30) },
      { slot: 'ax', label: 'Axial gRMS', unit: 'gRMS', M: time(5, H2), H: time(7, M30) },
      { slot: 'g', label: 'Shock peak', unit: 'g', M: count(225, 60), H: count(325, 5) }] },
    fixed: { label: 'Fixed chassis to collar', measures: [
      { slot: 'grms', label: 'gRMS', unit: 'gRMS', M: time(6, H2), H: time(10, M30) },
      { slot: 'g', label: 'Shock peak', unit: 'g', M: count(100, 60), H: count(175, 5) }] },
    inserts: { label: 'Chassis + bumper inserts', measures: [
      { slot: 'grms', label: 'gRMS', unit: 'gRMS', M: time(4, H2), H: time(7, M30) },
      { slot: 'g', label: 'Shock peak', unit: 'g', M: count(75, 60), H: count(125, 5) }] },
    single: { label: 'Single-axis (no triaxial)', measures: [
      { slot: 'counts', label: 'Cumulative counts >50 g', unit: 'counts', H: { threshold: null, limit: 200000, type: 'counter', mediumMark: 100000 } },
      { slot: 'cps', label: 'Shock rate >50 g', unit: 'cps', M: time(5, 12 * 3600), H: time(10, M30) }] },
    iwob: { label: 'IWOB torsional (time only)', measures: [] }
  };

  // ft.lbf bounds: [medium from, high above, severe above]
  var IWOB_BOUNDS = { '6.75': [1500, 2500, 3000], '8': [1650, 2600, 3100], '9.5': [1750, 2800, 3200] };

  var TOOLS = [
    { id: 'TELE', name: 'TeleScope (MVC)', group: 'inserts', match: /TELE/i },
    { id: 'ECO', name: 'EcoScope', group: 'fixed', match: /^ECO/i },
    { id: 'STETHO', name: 'StethoScope', group: 'fixed', match: /STETHO|STTH/i },
    { id: 'XCEL', name: 'PowerDrive Xcel', group: 'fixed', match: /XCEL/i },
    { id: 'X6', name: 'PowerDrive X6', group: 'hanger', match: /PD_?X6|PDRIVE_?X6|^X6/i },
    { id: 'ORBIT', name: 'PowerDrive Orbit G2', group: 'hanger', match: /ORBIT/i },
    { id: 'NEOSTEER', name: 'NeoSteer', group: 'hanger', match: /NEOST|NEOS_|^NEOS/i },
    { id: 'XBOLT', name: 'Xbolt G2', group: 'probe', match: /XBOLT/i },
    { id: 'RTA', name: 'RTA675', group: 'hanger', match: /^RTA/i, note: 'Mounting group assigned by the user; not in the guidelines' },
    { id: 'DV6MT', name: 'DV6MT', group: 'fixed', match: /DV6MT/i, note: 'Mounting group assigned by the user; not in the guidelines' },
    { id: 'IWOB', name: 'IWOB (torsional)', group: 'iwob', match: /IWOB/i }
  ];

  // every channel matching a slot is evaluated; order is display order
  var SLOT_MNEMONICS = {
    grms: [/^VIB_LAT$/i, /^VIB_AXL$/i, /^VIB_AXIAL$/i, /^(VIB|GRMS|VIB_RMS|VIBRMS)$/i],
    lat: [/^VIB_LAT$/i],
    ax: [/^VIB_AXL$/i, /^VIB_AXIAL$/i],
    g: [/^SHKPK$/i, /^SHKPK_LAT$/i],
    gax: [/^SHKPK_AXL$/i],
    counts: [/^(SHKCUM|SHK_CUM|SHKTOT|SHKCNT|CSHK|CUMSHK)$/i],
    cps: [/^SHKR$/i, /^SHKRATE$/i],
    vibtor: [/TOR/i]
  };
  var INFO_MNEMONICS = /^(SHKRSK|SHKL|VIB_ROT|VIB_X|SHKR)$/i;

  /* ---------- LAS parser ---------- */

  function LasError(message) { var e = new Error(message); e.name = 'LasError'; return e; }

  function headerLine(line, lastColon) {
    var m = /^\s*([^.\s:]+)\s*\.(\S*)([\s\S]*)$/.exec(line);
    if (!m) return null;
    var rest = m[3];
    var unit = m[2];
    if (unit.indexOf(':') >= 0) { rest = unit.slice(unit.indexOf(':')) + rest; unit = unit.slice(0, unit.indexOf(':')); }
    var at = lastColon ? rest.lastIndexOf(':') : rest.indexOf(':');
    return {
      mnem: m[1], unit: unit,
      data: (at >= 0 ? rest.slice(0, at) : rest).trim(),
      desc: (at >= 0 ? rest.slice(at + 1) : '').trim()
    };
  }

  function toolFromDesc(desc) {
    var groups = [], re = /\(([A-Za-z0-9_\-]+)\)/g, m;
    while ((m = re.exec(desc))) groups.push(m[1]);
    return groups.length > 1 ? groups[1] : '';
  }

  var MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  function parseTimeToken(s) {
    var m = /^(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)\/(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
    if (!m || MONTHS[m[5].toLowerCase()] === undefined) return NaN;
    var ms = Date.UTC(+m[6], MONTHS[m[5].toLowerCase()], +m[4], +m[1], +m[2], 0) + (+m[3]) * 1000;
    return ms / 1000 + OLE_EPOCH_DAYS * 86400;
  }

  function median(a) {
    if (!a.length) return 0;
    var s = a.slice().sort(function (x, y) { return x - y; });
    return s[Math.floor(s.length / 2)];
  }

  /* Shock/vibration channel: the general names, every name a slot accepts, and torsional names only
   * on an IWOB tool (a bare TOR would also catch surface torque). */
  function isShockVib(mnem, tool) {
    if (SHOCK_VIB_NAME.test(mnem)) return true;
    return Object.keys(SLOT_MNEMONICS).some(function (slot) {
      if (slot === 'vibtor' && !toolMatches(toolDefinition({ id: 'IWOB' }), tool)) return false;
      return SLOT_MNEMONICS[slot].some(function (re) { return re.test(mnem); });
    });
  }

  function seconds(a, b) { return Math.round((a - b) * 1000) / 1000; }

  function parseLAS(text) {
    if (typeof text !== 'string') throw LasError('Not a LAS file');
    var lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    var section = '', header = {}, well = {}, curves = [], dataStart = -1, seenVersion = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line || line.charAt(0) === '#') continue;
      if (line.charAt(0) === '~') {
        section = line.charAt(1).toUpperCase();
        if (section === 'V') seenVersion = true;
        if (section === 'A') { dataStart = i + 1; break; }
        continue;
      }
      if (section === 'V' || section === 'W' || section === 'C') {
        var h = headerLine(line, section !== 'C');
        if (!h) continue;
        if (section === 'V') header[h.mnem.toUpperCase()] = h.data;
        else if (section === 'W') well[h.mnem.toUpperCase()] = h.data;
        else curves.push({ mnem: h.mnem.toUpperCase(), unit: h.unit, desc: h.desc, tool: toolFromDesc(h.desc) });
      }
    }
    if (!seenVersion || !curves.length || dataStart < 0) throw LasError('Not a LAS 2.0 file (missing ~V, ~C or ~A section)');
    if (/^y/i.test(header.WRAP || '')) throw LasError('LAS with WRAP YES is not supported. Please export again with WRAP NO.');

    var nullValue = parseFloat(well.NULL);
    if (!isFinite(nullValue)) nullValue = -999.25;

    var used = {};
    curves.forEach(function (c, col) {
      var key = c.mnem + '|' + c.tool, n = 2;
      while (used[key]) key = c.mnem + '|' + c.tool + '#' + (n++);
      used[key] = true;
      c.key = key; c.col = col;
    });

    function find(re) { for (var k = 0; k < curves.length; k++) if (re.test(curves[k].mnem)) return curves[k]; return null; }
    var timeCurve = find(/^TIME_1900$/), timeIsOle = !!timeCurve;
    if (!timeCurve) timeCurve = find(/^TIME$/);
    if (!timeCurve) throw LasError('No time channel (TIME_1900 or TIME). A time-based LAS is required.');

    function isNull(v) {
      if (Math.abs(v - nullValue) < 1e-6) return true;
      for (var i = 0; i < NULL_SENTINELS.length; i++) if (Math.abs(v - NULL_SENTINELS[i]) < 1e-6) return true;
      return false;
    }

    var nCols = curves.length, rows = [], badRows = 0, negativeValues = 0;
    var textCols = curves.map(function (c) { return c.mnem === 'TIME'; });
    var noNegative = curves.map(function (c) { return NON_NEGATIVE.test(c.mnem) || isShockVib(c.mnem, c.tool); });
    for (var j = dataStart; j < lines.length; j++) {
      var row = lines[j].trim();
      if (!row || row.charAt(0) === '#') continue;
      var p = row.split(/\s+/);
      if (p.length !== nCols) { badRows++; continue; }
      var raw = p[timeCurve.col], sec = timeIsOle ? Number(raw) * 86400 : parseTimeToken(raw);
      if (!isFinite(sec) || (timeIsOle && isNull(Number(raw)))) { badRows++; continue; }
      var values = [];
      for (var c = 0; c < nCols; c++) {
        var v = textCols[c] ? NaN : Number(p[c]);
        if (!isFinite(v) || isNull(v)) v = NaN;
        else if (v < 0 && noNegative[c]) { v = NaN; negativeValues++; }
        values.push(v);
      }
      // timestamps are rounded to the millisecond once, so OLE-day floats cannot drift
      rows.push({ t: Math.round(sec * 1000) / 1000, v: values });
    }
    if (!rows.length) throw LasError('No data rows in the ~A section');

    var unsortedRows = 0;
    for (var u = 1; u < rows.length; u++) if (rows[u].t < rows[u - 1].t) unsortedRows++;
    if (unsortedRows) rows.sort(function (a, b) { return a.t - b.t; }); // stable

    var t = [], cols = curves.map(function () { return []; }), duplicateRows = 0, sameTime = {};
    var timeCols = curves.map(function (cv) { return /^TIME/.test(cv.mnem); });
    rows.forEach(function (r) {
      var id = r.v.filter(function (x, i) { return !timeCols[i]; }).join(' ');
      if (!t.length || t[t.length - 1] !== r.t) sameTime = {};
      else if (sameTime[id]) { duplicateRows++; return; }
      sameTime[id] = true;
      t.push(r.t);
      for (var i = 0; i < nCols; i++) cols[i].push(r.v[i]);
    });

    var data = {};
    curves.forEach(function (cv, idx) { data[cv.key] = cols[idx]; });

    var steps = [];
    for (var s = 1; s < t.length; s++) if (t[s] > t[s - 1]) steps.push(seconds(t[s], t[s - 1]));

    var depthCurve = find(/^(DEPTH|DEPT)$/);
    var depth = depthCurve ? data[depthCurve.key] : null;
    var depthMin = null, depthMax = null;
    if (depth) {
      for (var d = 0; d < depth.length; d++) {
        if (isNaN(depth[d])) continue;
        if (depthMin === null || depth[d] < depthMin) depthMin = depth[d];
        if (depthMax === null || depth[d] > depthMax) depthMax = depth[d];
      }
      if (depthMin === null) depth = null;
    }
    var rpmCurve = null;
    curves.forEach(function (cv) {
      if (cv.mnem !== 'RPM') return;
      if (!rpmCurve || /SURF/i.test(cv.tool)) rpmCurve = cv;
    });
    var rpm = rpmCurve ? data[rpmCurve.key] : null;
    if (rpm && !rpm.some(function (x) { return !isNaN(x); })) rpm = null;

    return {
      well: well, curves: curves, n: t.length, t: t, data: data,
      depth: depth, depthUnit: depthCurve ? depthCurve.unit : '', depthMin: depthMin, depthMax: depthMax,
      rpm: rpm, medianStep: median(steps) || 10, badRows: badRows,
      negativeValues: negativeValues, duplicateRows: duplicateRows, unsortedRows: unsortedRows
    };
  }

  /* ---------- row walking ---------- */

  function options(o) {
    var r = {}, k;
    for (k in DEFAULTS) r[k] = DEFAULTS[k];
    for (k in o || {}) if (o[k] !== undefined) r[k] = o[k];
    var fs = {};
    for (k in DEFAULTS.fullScale) fs[k] = DEFAULTS.fullScale[k];
    for (k in (o && o.fullScale) || {}) fs[k] = o.fullScale[k];
    r.fullScale = fs;
    return r;
  }

  function inDepth(las, o, k) {
    if (!las.depth) return true;
    var d = las.depth[k];
    if (isNaN(d)) return false;
    if (o.from !== null && d < o.from - EPS) return false;
    if (o.to !== null && d > o.to + EPS) return false;
    return true;
  }

  function rotating(las, o, k) {
    if (!o.rotatingOnly || !las.rpm) return true;
    var r = las.rpm[k];
    return isNaN(r) || r >= ROTATING_MIN_RPM;
  }

  function rowDt(las, k) {
    return k + 1 < las.n ? seconds(las.t[k + 1], las.t[k]) : las.medianStep;
  }

  function curveByKey(las, key) {
    for (var i = 0; i < las.curves.length; i++) if (las.curves[i].key === key) return las.curves[i];
    return null;
  }

  function fullScaleFor(las, key, o) {
    if (!o.excludeFullScale) return null;
    var c = curveByKey(las, key);
    if (!c || !/ORBIT/i.test(c.tool)) return null;
    var v = o.fullScale[c.mnem];
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  /* Calls cb(k, held, reading, dt, dtRaw, age) for each counted row (depth + rotating) of one channel.
   * held is the value in force (null once it is older than the cap), reading the value on this row,
   * dt the part of the row interval the held value may cover. */
  function walk(las, key, o, cb) {
    var values = las.data[key], fs = fullScaleFor(las, key, o), cap = o.cap;
    var held = null, stats = { excluded: 0, readings: 0 };
    for (var k = 0; k < las.n; k++) {
      var v = values[k], deep = inDepth(las, o, k), reading = null;
      if (!isNaN(v)) {
        if (fs !== null && v >= fs - EPS) { held = null; if (deep) stats.excluded++; }
        else {
          reading = v;
          // rows sharing a timestamp: keep the worst value
          held = { t: las.t[k], v: held && held.t === las.t[k] ? Math.max(held.v, v) : v };
        }
      }
      if (!deep || !rotating(las, o, k)) continue;
      var dtRaw = rowDt(las, k);
      var age = held === null ? 0 : seconds(las.t[k], held.t);
      var valid = held !== null && cap - age > HOLD_MARGIN;
      if (valid && reading !== null) stats.readings++;
      cb(k, valid ? held.v : null, valid ? reading : null, valid ? Math.min(dtRaw, cap - age) : 0, dtRaw, age);
    }
    return stats;
  }

  function statusOf(used, limit, hasData) {
    if (!hasData) return 'nodata';
    if (used > limit + 1e-9) return 'out';
    if (used >= NEAR_FRACTION * limit - 1e-9) return 'near';
    return 'ok';
  }

  function roundMs(x) { return Math.round(x * 1000) / 1000; }

  /* Accumulator shared by all criteria types. offset: seconds into the row interval. */
  function accumulator(las, limit) {
    var a = { used: 0, gapSeconds: 0, unclassified: 0, classified: 0, cross: null, series: [] };
    a.add = function (k, amount, dt, offset) {
      if (!amount) return;
      var t0 = las.t[k] + (offset || 0), before = a.used, s = a.series, last = s[s.length - 1];
      a.used = roundMs(a.used + amount);
      if (last && last[0] === t0 && last[1] === before) {
        // contiguous ramp at the same rate: extend instead of adding points
        var prev = s[s.length - 2];
        if (prev && dt && Math.abs((last[1] - prev[1]) * dt - amount * (last[0] - prev[0])) < 1e-6 && last[0] > prev[0]) s.pop();
      } else s.push([t0, before]);
      s.push([t0 + dt, a.used]);
      if (!a.cross && a.used > limit + 1e-9) a.cross = { t: las.t[k], depth: las.depth ? las.depth[k] : null };
    };
    return a;
  }

  function runTime(las, key, o, def) {
    var a = accumulator(las, def.limit), lastT = null, lastV = null;
    var st = walk(las, key, o, function (k, v, reading, dt, dtRaw) {
      a.gapSeconds += Math.max(0, dtRaw - dt);
      if (def.type === 'count') {
        if (reading === null || reading <= def.threshold + EPS) return;
        if (las.t[k] === lastT && reading === lastV) return; // same sample repeated at one timestamp
        lastT = las.t[k]; lastV = reading;
        a.add(k, 1, 0);
      } else if (v !== null && v > def.threshold + EPS) a.add(k, dt, dt);
    });
    a.excluded = st.excluded; a.readings = st.readings;
    return a;
  }

  /* Cumulative counter: positive increments between consecutive readings; a decrease is a reset.
   * Stopped rows move the baseline without adding; leaving the depth range breaks the chain.
   * Fewer than two usable readings give no increment, hence No data. */
  function runCounter(las, key, o, def) {
    var a = accumulator(las, def.limit), values = las.data[key], cap = o.cap;
    var prev = null, held = null, pairs = 0, lastValue = null;
    for (var k = 0; k < las.n; k++) {
      var v = values[k], deep = inDepth(las, o, k), has = !isNaN(v);
      if (has) held = las.t[k];
      if (!deep) { if (has) prev = null; continue; }
      if (has) lastValue = v;
      if (!rotating(las, o, k)) { if (has) prev = v; continue; }
      if (held === null || cap - seconds(las.t[k], held) <= HOLD_MARGIN) a.gapSeconds += rowDt(las, k);
      if (!has) continue;
      if (prev !== null) { pairs++; a.add(k, v >= prev ? v - prev : v, 0); }
      prev = v;
    }
    a.excluded = 0; a.readings = pairs; a.lastValue = lastValue;
    return a;
  }

  function finish(a, def) {
    var has = a.readings > 0 || a.used > 0;
    return {
      used: a.used, limit: def.limit,
      remaining: Math.max(0, roundMs(def.limit - a.used)),
      over: Math.max(0, roundMs(a.used - def.limit)),
      percent: 100 * a.used / def.limit,
      status: statusOf(a.used, def.limit, has),
      hasData: has, cross: a.cross, series: a.series,
      excluded: a.excluded, readings: a.readings, gapSeconds: a.gapSeconds
    };
  }

  function emptyResult(def) {
    return finish({ used: 0, readings: 0, excluded: 0, gapSeconds: 0, cross: null, series: [] }, def);
  }

  var RANK = { nodata: 0, ok: 1, near: 2, out: 3 };

  /* Why the data behind a result is too thin to support a pass, or '' when it is not. */
  function thinData(las, o, gapSeconds) {
    var counted = 0, noDepth = 0, k;
    for (k = 0; k < las.n; k++) {
      if (las.depth && isNaN(las.depth[k])) noDepth++;
      if (inDepth(las, o, k) && rotating(las, o, k)) counted += rowDt(las, k);
    }
    function percent(x) { return Math.round(100 * x) + '%'; }
    var reasons = [], skipped = las.badRows / (las.n + las.badRows), depthless = noDepth / las.n;
    if (counted && gapSeconds / counted > MAX_UNUSABLE_SHARE) reasons.push('no usable value for ' + percent(gapSeconds / counted) + ' of the counted time');
    if (skipped > MAX_UNUSABLE_SHARE) reasons.push(percent(skipped) + ' of the rows could not be read');
    if (depthless > MAX_UNUSABLE_SHARE) reasons.push(percent(depthless) + ' of the rows have no depth');
    return reasons.join('; ');
  }

  /* OUT stays OUT and No data stays No data; Not assessable is already more specific. */
  function capStatus(res, reason) {
    if (!reason || res.status === 'out' || res.status === 'nodata') return;
    res.reason = res.reason ? res.reason + '; ' + reason : reason;
    if (res.status !== 'unassessable') res.status = 'unconfirmed';
  }

  /* The PowerDrive Orbit full scale of a channel, whatever the current settings are. */
  function knownFullScale(las, key) {
    var c = curveByKey(las, key);
    return c && /ORBIT/i.test(c.tool) ? DEFAULTS.fullScale[c.mnem] : undefined;
  }

  /* Readings above the threshold that the rotation rule left out. */
  function stoppedAbove(las, key, o, def) {
    var values = las.data[key], fs = fullScaleFor(las, key, o), n = 0;
    for (var k = 0; k < las.n; k++) {
      var v = values[k];
      if (v > def.threshold + EPS && (fs === null || v < fs - EPS) && inDepth(las, o, k) && !rotating(las, o, k)) n++;
    }
    return n;
  }

  function computeCriterion(las, key, o, def) {
    var res = measure(las, key, o, def);
    if (!key) return res;
    var full = knownFullScale(las, key);
    if (def.type !== 'counter' && full !== undefined && full <= def.threshold + EPS && res.status !== 'out' && res.status !== 'nodata' &&
        las.data[key].some(function (v, k) { return v >= full - EPS && inDepth(las, o, k); })) res.status = 'unassessable';
    capStatus(res, thinData(las, o, res.gapSeconds));
    if (def.type !== 'counter') res.stoppedAbove = stoppedAbove(las, key, o, def);
    // a counter already past the limit is never a pass, however small the increase in range
    else if (res.lastValue > def.limit && res.status !== 'out') {
      var note = 'the counter reads ' + res.lastValue + ', above the ' + def.limit + ' limit';
      res.reason = res.reason ? res.reason + '; ' + note : note;
      if (res.status !== 'nodata') res.status = 'unconfirmed';
    }
    return res;
  }

  function measure(las, key, o, def) {
    if (!key) return emptyResult(def);
    if (def.type === 'counter') {
      var counted = runCounter(las, key, o, def), out = finish(counted, def);
      out.lastValue = counted.lastValue;
      return out;
    }
    var res = finish(runTime(las, key, o, def), def);
    var cutoff = fullScaleFor(las, key, o);
    if (cutoff === null || !res.excluded) return res;

    // Excluding full-scale readings must never turn into a pass.
    var alt = {}, k;
    for (k in o) alt[k] = o[k];
    alt.excludeFullScale = false;
    var other = finish(runTime(las, key, alt, def), def);
    res.unexcluded = { used: other.used, status: other.status };
    if (res.status === 'out') return res;
    if (cutoff <= def.threshold + EPS) res.status = 'unassessable';
    else if (RANK[other.status] > RANK[res.status] && other.status !== 'ok') res.status = 'unconfirmed';
    return res;
  }

  /* ---------- tools ---------- */

  function norm(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  function toolDefinition(tool) {
    var base = null;
    for (var i = 0; i < TOOLS.length; i++) if (TOOLS[i].id === tool.id) base = TOOLS[i];
    return {
      id: tool.id,
      name: tool.name || (base ? base.name : tool.id),
      group: tool.group || (base ? base.group : 'single'),
      match: base ? base.match : null,
      mapping: tool.mapping || {},
      size: tool.size || '6.75'
    };
  }

  function toolMatches(def, curveTool) {
    if (!curveTool) return false;
    if (def.match) return def.match.test(curveTool);
    var n = norm(def.name);
    return n.length > 1 && norm(curveTool).indexOf(n) >= 0;
  }

  function slotsOfGroup(group) {
    if (group === 'iwob') return ['vibtor'];
    var out = [];
    GROUPS[group].measures.forEach(function (m) { out.push(m.slot); if (m.slot === 'g') out.push('gax'); });
    return out;
  }

  /* Auto matching only ever picks channels whose tool name matches this tool. */
  function autoMatch(las, tool) {
    var def = toolDefinition(tool), out = {};
    slotsOfGroup(def.group).forEach(function (slot) {
      out[slot] = [];
      SLOT_MNEMONICS[slot].forEach(function (re) {
        las.curves.forEach(function (c) {
          if (re.test(c.mnem) && toolMatches(def, c.tool) && out[slot].indexOf(c.key) < 0) out[slot].push(c.key);
        });
      });
    });
    return out;
  }

  /* mapping[slot]: undefined/null = auto (all matches), '' = none, key = only that channel */
  function matchChannels(las, tool) {
    var def = toolDefinition(tool), out = autoMatch(las, tool);
    Object.keys(out).forEach(function (slot) {
      var m = def.mapping[slot];
      if (m === '') out[slot] = [];
      else if (m && las.data[m]) out[slot] = [m];
    });
    return out;
  }

  /* A tool is in the file if any channel carries its name, even with no shock channel:
   * it must then show as NO DATA rather than silently disappear. */
  function detectTools(las) {
    return TOOLS.filter(function (tool) {
      return las.curves.some(function (c) { return c.tool && tool.match.test(c.tool); });
    }).map(function (t) { return t.id; });
  }

  /* Worst status wins; anything but a clean set of passes is never reported as In spec. */
  function overall(statuses) {
    var s = statuses.filter(function (x) { return x !== 'info'; });
    if (!s.length) return 'nodata';
    var order = ['out', 'unconfirmed', 'near', 'unassessable'];
    for (var i = 0; i < order.length; i++) if (s.indexOf(order[i]) >= 0) return order[i];
    if (s.indexOf('nodata') >= 0 || s.indexOf('incomplete') >= 0) return 'incomplete';
    return 'ok';
  }

  function combine(criteria) {
    if (criteria.every(function (c) { return c.status === 'nodata'; })) return 'nodata';
    return overall(criteria.map(function (c) { return c.status; }));
  }

  /* Verdict for the whole BHA. A pass needs a judged tool and no unchecked shock/vibration channel. */
  function pageStatus(stickStatus, tools, unchecked) {
    var status = overall([stickStatus].concat(tools.map(function (t) { return t.status; })));
    var judged = tools.some(function (t) { return t.group !== 'iwob'; });
    if (status === 'ok' && (!judged || unchecked.length)) return 'incomplete';
    return status;
  }

  /* Shock/vibration channels with data that no selected tool evaluates or shows. */
  function uncheckedChannels(las, results) {
    var seen = {};
    results.forEach(function (r) {
      r.criteria.forEach(function (c) { if (c.key) seen[c.key] = true; });
      (r.channels || []).forEach(function (c) { seen[c.key] = true; });
      r.info.forEach(function (i) { seen[i.key] = true; });
    });
    return las.curves.filter(function (c) {
      return isShockVib(c.mnem, c.tool) && !seen[c.key] && las.data[c.key].some(function (v) { return !isNaN(v); });
    }).map(function (c) { return c.key; });
  }

  function channelInfo(las, def, o, usedKeys) {
    var out = [];
    las.curves.forEach(function (c) {
      if (!INFO_MNEMONICS.test(c.mnem) || usedKeys[c.key] || !toolMatches(def, c.tool)) return;
      var max = null, n = 0, v = las.data[c.key];
      for (var k = 0; k < las.n; k++) {
        if (isNaN(v[k]) || !inDepth(las, o, k) || !rotating(las, o, k)) continue;
        n++;
        if (max === null || v[k] > max) max = v[k];
      }
      out.push({ key: c.key, mnem: c.mnem, unit: c.unit, n: n, max: max });
    });
    return out;
  }

  function evaluateIwob(las, def, keys, o) {
    var bounds = IWOB_BOUNDS[def.size] || IWOB_BOUNDS['6.75'];
    var names = ['Low', 'Medium', 'High', 'Severe'];
    var channels = keys.map(function (key) {
      var levels = names.map(function (n) { return { name: n, seconds: 0 }; });
      var readings = walk(las, key, o, function (k, v, reading, dt) {
        if (v === null) return;
        var i = v > bounds[2] + EPS ? 3 : v > bounds[1] + EPS ? 2 : v >= bounds[0] - EPS ? 1 : 0;
        levels[i].seconds = roundMs(levels[i].seconds + dt);
      }).readings;
      return { key: key, levels: levels, readings: readings };
    });
    // worst channel per level (never summed across channels)
    var levels = names.map(function (n, i) {
      return { name: n, seconds: channels.reduce(function (m, c) { return Math.max(m, c.levels[i].seconds); }, 0) };
    });
    var withData = channels.filter(function (c) { return c.readings; }).length;
    var high = channels.reduce(function (m, c) { return Math.max(m, c.levels[2].seconds + c.levels[3].seconds); }, 0);
    return {
      id: def.id, name: def.name, group: def.group, size: def.size, bounds: bounds,
      mapping: { vibtor: keys }, criteria: [], info: [], channels: channels, levels: levels,
      highSeconds: high, readings: withData,
      status: withData ? 'info' : 'nodata', incomplete: false, missing: []
    };
  }

  function evaluateTool(las, tool, opts) {
    var o = options(opts), def = toolDefinition(tool), mapping = matchChannels(las, tool);
    if (def.group === 'iwob') return evaluateIwob(las, def, mapping.vibtor, o);
    var criteria = [], missing = [], usedKeys = {};

    function addRows(m, slot, label, key) {
      var statuses = [];
      ['M', 'H'].forEach(function (level) {
        var d = m[level];
        if (!d) return;
        var r = computeCriterion(las, key, o, d);
        r.id = def.id + ':' + slot + ':' + level + ':' + (key || '');
        r.slot = slot; r.level = level; r.label = label; r.key = key;
        r.threshold = d.threshold; r.type = d.type; r.thresholdUnit = m.unit;
        r.unit = d.type === 'time' ? 's' : 'count';
        if (d.mediumMark) r.mediumMark = d.mediumMark;
        criteria.push(r);
        statuses.push(r.status);
      });
      if (!key) missing.push(label);
      else {
        usedKeys[key] = true;
        if (statuses.every(function (s) { return s === 'nodata'; })) missing.push(label + ' ' + key.split('|')[0] + ' (no values in range)');
      }
    }

    GROUPS[def.group].measures.forEach(function (m) {
      if (m.slot !== 'g') {
        if (!mapping[m.slot].length) addRows(m, m.slot, m.label, null);
        mapping[m.slot].forEach(function (key) { addRows(m, m.slot, m.label, key); });
        return;
      }
      var lateral = false, total = false;
      mapping.g.forEach(function (key) {
        var c = curveByKey(las, key);
        if (c.mnem === 'SHKPK_LAT') lateral = true; else total = true;
        addRows(m, 'g', m.label + (c.mnem === 'SHKPK_LAT' ? ' (lateral)' : ''), key);
      });
      var axial = mapping.gax.filter(function (key) { return mapping.g.indexOf(key) < 0; });
      axial.forEach(function (key) { addRows(m, 'gax', m.label + ' (axial)', key); });
      if (!mapping.g.length && !axial.length) addRows(m, 'g', m.label, null);
      else if (lateral && !total && !axial.length) addRows(m, 'gax', m.label + ' (axial)', null);
    });

    return {
      id: def.id, name: def.name, group: def.group, mapping: mapping, criteria: criteria,
      status: combine(criteria), missing: missing, incomplete: missing.length > 0,
      info: channelInfo(las, def, o, usedKeys)
    };
  }

  /* ---------- stick / slip ---------- */

  function stickChannels(las, toolName) {
    var ratio = null;
    las.curves.forEach(function (c) {
      if (c.mnem !== 'STICKRATIO') return;
      if (!ratio || (toolName !== undefined && c.tool === toolName)) ratio = c;
    });
    if (!ratio) return { ratio: null, crpm: null, stick: null, tool: '' };
    function sibling(mnem) {
      for (var i = 0; i < las.curves.length; i++) {
        var c = las.curves[i];
        if (c.mnem === mnem && c.tool === ratio.tool) return c.key;
      }
      return null;
    }
    return { ratio: ratio.key, crpm: sibling('CRPM'), stick: sibling('STICK'), tool: ratio.tool };
  }

  /* CRPM sources per row: the latest CRPM reading (usable while younger than the cap) and, as a
   * fallback, STICK / (2 x ratio) from the latest ratio reading. */
  function crpmByRow(las, ch) {
    var fresh = new Array(las.n), freshT = new Array(las.n), derived = new Array(las.n);
    var c = null, s = null;
    var crpm = ch.crpm ? las.data[ch.crpm] : null, stick = ch.stick ? las.data[ch.stick] : null;
    var ratio = las.data[ch.ratio];
    for (var k = 0; k < las.n; k++) {
      if (crpm && !isNaN(crpm[k])) c = { t: las.t[k], v: crpm[k] };
      if (!isNaN(ratio[k])) s = { r: ratio[k], stick: stick ? stick[k] : NaN };
      fresh[k] = c ? c.v : null;
      freshT[k] = c ? c.t : null;
      derived[k] = s && s.r && !isNaN(s.stick) ? s.stick / (2 * s.r / 100) : null;
    }
    return { fresh: fresh, freshT: freshT, derived: derived };
  }

  function stickThresholds(crpm) {
    if (crpm < 100 - EPS) return { M: 100, H: 150 };
    if (crpm <= 200 + EPS) return { M: 75, H: 125 };
    return { M: 50, H: 100 };
  }

  // lowest and highest threshold of each level over all CRPM bands
  var STICK_BOUNDS = { M: [50, 100], H: [100, 150] };

  function runStick(las, key, o, level, limit, src) {
    var a = accumulator(las, limit);
    var st = walk(las, key, o, function (k, v, reading, dt, dtRaw) {
      a.gapSeconds += Math.max(0, dtRaw - dt);
      if (v === null) return;
      var left = src.fresh[k] === null ? 0 : Math.max(0, o.cap - seconds(las.t[k], src.freshT[k]));
      if (left <= HOLD_MARGIN) left = 0;
      var first = Math.min(dt, left);
      part(k, v, src.fresh[k], first, 0);
      part(k, v, src.derived[k], roundMs(dt - first), first);
    });
    function part(k, v, crpm, dur, offset) {
      if (dur <= 0) return;
      var thr;
      if (crpm !== null) thr = stickThresholds(crpm)[level];
      // without CRPM, only values outside every band can still be classified
      else if (v <= STICK_BOUNDS[level][0] + EPS) thr = STICK_BOUNDS[level][0];
      else if (v > STICK_BOUNDS[level][1] + EPS) thr = STICK_BOUNDS[level][1];
      else { a.unclassified = roundMs(a.unclassified + dur); return; }
      a.classified += dur;
      if (v > thr + EPS) a.add(k, dur, dur, offset);
    }
    a.excluded = st.excluded;
    a.readings = a.classified > 0 ? st.readings || 1 : 0;
    return a;
  }

  /* A STICKRATIO logged as a fraction would read about 100 times smaller than STICK / (2 x CRPM). */
  function ratioScaleSuspect(las, ch, o) {
    if (!ch.ratio || !ch.stick || !ch.crpm) return false;
    var ratio = las.data[ch.ratio], stick = las.data[ch.stick], crpm = las.data[ch.crpm];
    var last = null, factors = [];
    for (var k = 0; k < las.n; k++) {
      if (!isNaN(crpm[k])) last = { t: las.t[k], v: crpm[k] };
      if (!(ratio[k] > 0) || !(stick[k] > 0) || !last || !(last.v > 0)) continue;
      if (seconds(las.t[k], last.t) >= o.cap) continue;
      factors.push(stick[k] / (2 * last.v) * 100 / ratio[k]);
    }
    var m = median(factors);
    return m > 50 && m < 200;
  }

  function stickStopped(las, key, o, level, src) {
    var values = las.data[key], n = 0;
    for (var k = 0; k < las.n; k++) {
      if (isNaN(values[k]) || !inDepth(las, o, k) || rotating(las, o, k)) continue;
      var crpm = src.fresh[k] !== null && o.cap - seconds(las.t[k], src.freshT[k]) > HOLD_MARGIN ? src.fresh[k] : src.derived[k];
      var threshold = crpm === null ? STICK_BOUNDS[level][1] : stickThresholds(crpm)[level];
      if (values[k] > threshold + EPS) n++;
    }
    return n;
  }

  function evaluateStick(las, opts, toolName) {
    var o = options(opts), ch = stickChannels(las, toolName), criteria = [];
    var src = ch.ratio ? crpmByRow(las, ch) : null;
    var suspect = ratioScaleSuspect(las, ch, o);
    [{ level: 'M', limit: 24 * 3600 }, { level: 'H', limit: 3600 }].forEach(function (l) {
      var def = { limit: l.limit }, r, unclassified = 0;
      if (ch.ratio) {
        var a = runStick(las, ch.ratio, o, l.level, l.limit, src);
        r = finish(a, def);
        unclassified = a.unclassified;
        if (unclassified > 0 && r.hasData && r.status !== 'out') r.status = 'incomplete';
      } else r = emptyResult(def);
      if (suspect && (r.status === 'ok' || r.status === 'near' || r.status === 'incomplete')) r.status = 'unconfirmed';
      r.unclassifiedSeconds = unclassified;
      if (ch.ratio) {
        capStatus(r, thinData(las, o, r.gapSeconds));
        r.stoppedAbove = stickStopped(las, ch.ratio, o, l.level, src);
      }
      r.id = 'STICK:' + l.level; r.slot = 'stick'; r.level = l.level; r.label = 'Stick %';
      r.key = ch.ratio; r.type = 'time'; r.unit = 's'; r.thresholdUnit = '%'; r.threshold = null;
      criteria.push(r);
    });
    // CRPM in force at each row, for plotting
    var crpm = null;
    if (src) {
      crpm = src.fresh.map(function (v, k) {
        return v !== null && o.cap - seconds(las.t[k], src.freshT[k]) > HOLD_MARGIN ? v : src.derived[k];
      });
    }
    var ceiling = 0;
    if (ch.stick) {
      var v = las.data[ch.stick];
      for (var k = 0; k < las.n; k++) if (v[k] >= STICK_CEILING - EPS && inDepth(las, o, k) && rotating(las, o, k)) ceiling++;
    }
    return { criteria: criteria, status: combine(criteria), channels: ch, crpm: crpm, ceiling: ceiling, scaleSuspect: suspect };
  }

  var SnvCore = {
    parseLAS: parseLAS, evaluateTool: evaluateTool, evaluateStick: evaluateStick,
    matchChannels: matchChannels, autoMatch: autoMatch, detectTools: detectTools,
    toolDefinition: toolDefinition, slotsOfGroup: slotsOfGroup, stickThresholds: stickThresholds,
    statusOf: statusOf, overall: overall, pageStatus: pageStatus, uncheckedChannels: uncheckedChannels, inDepth: inDepth, rotating: rotating,
    GROUPS: GROUPS, TOOLS: TOOLS, STICK_BOUNDS: STICK_BOUNDS, MAX_UNUSABLE_SHARE: MAX_UNUSABLE_SHARE, IWOB_BOUNDS: IWOB_BOUNDS, DEFAULTS: DEFAULTS,
    STICK_CEILING: STICK_CEILING
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = SnvCore;
  else root.SnvCore = SnvCore;
})(this);
