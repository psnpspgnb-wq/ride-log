
    'use strict';
    /* ============================================================
       解析（集計・NP・ベストパワー・ハイライト・ペダリング検出）
       ============================================================ */
    function isNum(v) { return typeof v === 'number' && isFinite(v); }

    function meanOf(recs, key) {
      var s = 0, c = 0;
      for (var i = 0; i < recs.length; i++) { var v = recs[i][key]; if (isNum(v)) { s += v; c++; } }
      return c ? s / c : null;
    }
    function maxOf(recs, key) {
      var m = null;
      for (var i = 0; i < recs.length; i++) { var v = recs[i][key]; if (isNum(v) && (m === null || v > m)) m = v; }
      return m;
    }
    /* 時間重み付き平均（記録間隔で重み付け、間隔は最大30秒でキャップ） */
    function timeWeightedMean(recs, key) {
      var s = 0, w = 0;
      for (var i = 0; i < recs.length; i++) {
        var v = recs[i][key];
        if (!isNum(v) || !isNum(recs[i].t)) continue;
        var dt = 1;
        if (i + 1 < recs.length && isNum(recs[i + 1].t)) dt = Math.min(30, Math.max(0, (recs[i + 1].t - recs[i].t) / 1000));
        else if (i > 0 && isNum(recs[i - 1].t)) dt = Math.min(30, Math.max(0, (recs[i].t - recs[i - 1].t) / 1000));
        s += v * dt; w += dt;
      }
      return w ? s / w : null;
    }
    function gpsDistanceTotal(recs) {
      var total = 0, prev = null;
      recs.forEach(function (r) {
        if (isNum(r.lat) && isNum(r.lon)) {
          if (prev) {
            var dLat = (r.lat - prev.lat) * Math.PI / 180;
            var dLon = (r.lon - prev.lon) * Math.PI / 180;
            var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                    Math.cos(prev.lat * Math.PI / 180) * Math.cos(r.lat * Math.PI / 180) *
                    Math.sin(dLon / 2) * Math.sin(dLon / 2);
            total += 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          }
          prev = r;
        }
      });
      return total > 0 ? total : null;
    }
    function calcElevationGain(recs) {
      /* 高度を平滑化してから、1m以上の上昇分だけを積算（ノイズ対策） */
      var alts = [];
      recs.forEach(function (r) { if (isNum(r.alt)) alts.push(r.alt); });
      if (alts.length < 3) return null;
      var gain = 0, ref = alts[0], sm = alts[0];
      for (var i = 0; i < alts.length; i++) {
        var from = Math.max(0, i - 2), to = Math.min(alts.length - 1, i + 2), s = 0, c = 0;
        for (var j = from; j <= to; j++) { s += alts[j]; c++; }
        sm = s / c;
        if (sm - ref >= 1) { gain += sm - ref; ref = sm; }
        else if (sm < ref) { ref = sm; }
      }
      return gain > 0 ? gain : 0;
    }
    /* パワーを「走った時間（タイマー）」基準の1秒系列にする。
       CA600は休憩中（自動ポーズ）は記録自体が止まるため、壁時計で
       0埋めするとNP・ゾーン・平均が薄まってしまう（12/12実測:
       壁時計NP67.9 vs CA600のNP74.1）。
       記録の並びをそのまま1秒ずつ数え、10秒以下の欠けだけ0で埋め、
       10秒超の空白（休憩）は系列から除く。 */
    function resamplePower1Hz(recs, startT, durationSec) {
      var out = [];
      var prevT = null;
      recs.forEach(function (r) {
        if (!isNum(r.t) || !isNum(r.power)) return;
        if (prevT !== null) {
          var gapSec = Math.round((r.t - prevT) / 1000);
          if (gapSec > 1 && gapSec <= 10) {
            for (var g = 1; g < gapSec; g++) out.push(0);
          }
        }
        out.push(r.power);
        prevT = r.t;
      });
      return out;
    }
    /* 壁時計基準の1秒系列（10秒超の空白は0）。ベストパワー用 */
    function resamplePowerWall(recs, startT, durationSec) {
      var out = new Array(Math.max(0, Math.floor(durationSec)) + 1).fill(0);
      var idx = 0, lastVal = 0, lastT = null;
      for (var s = 0; s < out.length; s++) {
        var target = startT + s * 1000;
        while (idx < recs.length && isNum(recs[idx].t) && recs[idx].t <= target) {
          if (isNum(recs[idx].power)) { lastVal = recs[idx].power; lastT = recs[idx].t; }
          idx++;
        }
        out[s] = (lastT !== null && target - lastT <= 10000) ? lastVal : 0;
      }
      return out;
    }
    function normalizedPower(p1) {
      if (!p1 || p1.length < 30) return null;
      var win = 30, sum = 0, acc = 0, cnt = 0;
      for (var i = 0; i < p1.length; i++) {
        sum += p1[i];
        if (i >= win) sum -= p1[i - win];
        if (i >= win - 1) { var avg = sum / win; acc += Math.pow(avg, 4); cnt++; }
      }
      if (!cnt) return null;
      return Math.pow(acc / cnt, 0.25);
    }
    function bestPowerCurve(p1) {
      var durations = [5, 30, 60, 300, 1200, 3600];
      var labels = { 5: '5秒', 30: '30秒', 60: '1分', 300: '5分', 1200: '20分', 3600: '1時間' };
      var prefix = [0];
      for (var i = 0; i < p1.length; i++) prefix.push(prefix[i] + p1[i]);
      var out = [];
      durations.forEach(function (d) {
        if (p1.length < d) return;
        var best = 0;
        for (var s = 0; s + d <= p1.length; s++) {
          var avg = (prefix[s + d] - prefix[s]) / d;
          if (avg > best) best = avg;
        }
        out.push({ sec: d, label: labels[d], watts: best });
      });
      return out;
    }
    function fastest1km(recs) {
      var pts = recs.filter(function (r) { return isNum(r.dist) && isNum(r.t); });
      if (pts.length < 2) return null;
      var j = 0, best = null;
      for (var i = 0; i < pts.length; i++) {
        if (j < i) j = i;
        while (j < pts.length && pts[j].dist - pts[i].dist < 1000) j++;
        if (j >= pts.length) break;
        var dt = (pts[j].t - pts[i].t) / 1000;
        if (dt > 0 && (best === null || dt < best)) best = dt;
      }
      return best;
    }

    /* 開発者フィールドからペダリング効率・フォースベクトルを検出 */
    function detectPedaling(recs) {
      var names = {};
      recs.forEach(function (r) { Object.keys(r.dev || {}).forEach(function (k) { names[k] = true; }); });
      var result = { effL: null, effR: null, effAny: null, force: null };
      var forceSides = { left: {}, right: {}, any: {} };
      var forceFound = false;
      Object.keys(names).forEach(function (name) {
        var low = name.toLowerCase();
        var sample = null;
        for (var i = 0; i < recs.length; i++) {
          var v = recs[i].dev ? recs[i].dev[name] : null;
          if (v !== null && v !== undefined) { sample = v; break; }
        }
        if (sample === null) return;
        if (low.indexOf('efficien') >= 0 && typeof sample === 'number') {
          if (/left/.test(low)) result.effL = name;
          else if (/right/.test(low)) result.effR = name;
          else if (/(^|_)l$/.test(low)) result.effL = name;
          else if (/(^|_)r$/.test(low)) result.effR = name;
          else result.effAny = name;
          return;
        }
        if (Array.isArray(sample) && sample.length >= 12 &&
            /(force|vector|tangential|radial|normal)/.test(low)) {
          var side = /left/.test(low) ? 'left' : (/right/.test(low) ? 'right' : 'any');
          var kind = /(tangential|tangent)/.test(low) ? 't' :
                     /(radial|normal)/.test(low) ? 'r' : 'mag';
          forceSides[side][kind] = name;
          forceFound = true;
        }
      });
      if (forceFound) result.force = forceSides;
      return result;
    }
    function devSeries(recs, name) {
      if (!name) return null;
      var out = recs.map(function (r) {
        var v = r.dev ? r.dev[name] : null;
        return isNum(v) ? v : null;
      });
      return out.some(function (v) { return v !== null; }) ? out : null;
    }


    /* 最高速度は「3秒平均の最大」で数える。1秒だけ跳ねる値
       （GPS/速度センサーの瞬間的な誤差）を最高速度にしないため。
       グラフも同じ平滑化系列を使うので、数字とグラフが一致する */
    function smoothedSpeedSeries(recs) {
      var idx = [];
      recs.forEach(function (r, i) { if (isNum(r.speed)) idx.push(i); });
      var out = new Array(recs.length).fill(null);
      for (var k = 0; k < idx.length; k++) {
        var sum = 0, cnt = 0;
        for (var j = Math.max(0, k - 2); j <= k; j++) { sum += recs[idx[j]].speed; cnt++; }
        out[idx[k]] = sum / cnt;
      }
      return out;
    }

    function analyzeRide(parsed) {
      var recs = parsed.records;
      var session = parsed.session || {};
      var n = recs.length;
      var startT = n && isNum(recs[0].t) ? recs[0].t : (isNum(session[2]) ? session[2] : null);
      var endT = n && isNum(recs[n - 1].t) ? recs[n - 1].t : (isNum(session[253]) ? session[253] : startT);
      var elapsed = (startT !== null && endT !== null) ? (endT - startT) / 1000 : null;
      var timerTime = isNum(session[8]) ? session[8] : elapsed;
      var lastDist = n && isNum(recs[n - 1].dist) ? recs[n - 1].dist : null;
      var distance = isNum(session[9]) ? session[9] : (lastDist !== null ? lastDist : gpsDistanceTotal(recs));
      var hasPower = recs.some(function (r) { return isNum(r.power); });
      var p1 = null, np = null, best = [];
      if (hasPower && startT !== null && elapsed && elapsed > 0 && elapsed < 60 * 60 * 30) {
        p1 = resamplePower1Hz(recs, startT, elapsed);
        np = normalizedPower(p1);
        /* ベストパワーだけは壁時計の窓で数える（CA600のMMPと一致:
           20分 58.5 vs CA600 58.8。タイマー系列で数えると休憩を
           またいで72.6まで膨らむ） */
        best = bestPowerCurve(resamplePowerWall(recs, startT, elapsed));
      }
      if (!isNum(np) && isNum(session[34])) np = session[34];
      /* 平均パワーは「エネルギー ÷ 走った時間」。壁時計で重み付けすると
         休憩分だけ低く出るため使わない */
      var avgPower = null;
      if (p1 && p1.length && timerTime) {
        avgPower = p1.reduce(function (s, w) { return s + w; }, 0) / timerTime;
      }
      if (!isNum(avgPower) && isNum(session[20])) avgPower = session[20];
      var ascent = isNum(session[22]) ? session[22] : calcElevationGain(recs);
      /* 左右バランス: 踏んでいない間のバランス値（0x80=右0%）を混ぜると
         片脚だけの記録でも「左37:右63」のような嘘の平均になる。
         左右パワーの合計（エネルギー比）を優先し、なければ
         パワー>0の記録だけを平均する */
      var avgBalR = null, oneSided = null, dupSides = false;
      var sumLP = 0, sumRP = 0, cntLP = 0, cntRP = 0, hasDevPow = false;
      var eqPow = 0, bothPow = 0;
      recs.forEach(function (r) {
        var lp = r.dev ? r.dev.left_power : null;
        var rp = r.dev ? r.dev.right_power : null;
        if (isNum(lp)) { sumLP += lp; if (lp > 0) cntLP++; hasDevPow = true; }
        if (isNum(rp)) { sumRP += rp; if (rp > 0) cntRP++; hasDevPow = true; }
        if (isNum(lp) && isNum(rp) && lp > 0 && rp > 0) { bothPow++; if (lp === rp) eqPow++; }
      });
      /* 左右が毎秒まったく同じ値のライドは、片側の値を両側に写した記録
         （2025年9月の2本が該当）。50:50でも本当の両脚計測ではない */
      if (bothPow >= 30 && eqPow / bothPow > 0.95) dupSides = true;
      if (hasDevPow && sumLP + sumRP > 0) {
        avgBalR = sumRP / (sumLP + sumRP) * 100;
        if (cntLP < 30 && cntRP >= 30) oneSided = 'left';
        else if (cntRP < 30 && cntLP >= 30) oneSided = 'right';
      } else {
        var balRecs = recs.filter(function (r) { return isNum(r.balR) && isNum(r.power) && r.power > 0; });
        if (balRecs.length) {
          avgBalR = balRecs.reduce(function (s, r) { return s + r.balR; }, 0) / balRecs.length;
          if (avgBalR >= 97) oneSided = 'left';
          else if (avgBalR <= 3) oneSided = 'right';
        } else if (isNum(session[37])) {
          var masked = session[37] & 0x7FFF;
          avgBalR = (session[37] & 0x8000) ? masked : (100 - masked);
        }
      }
      var pedal = detectPedaling(recs);
      var effLSeries = devSeries(recs, pedal.effL);
      var effRSeries = devSeries(recs, pedal.effR);
      var effAnySeries = devSeries(recs, pedal.effAny);
      function seriesMean(s) {
        if (!s) return null;
        var vals = s.filter(isNum);
        return vals.length ? vals.reduce(function (a, b) { return a + b; }, 0) / vals.length : null;
      }
      function effMean(series, sideKey) {
        /* 効率は、その脚が踏んでいる間だけの平均（止まっている間の0を含めない）。
           数秒分しかない脚の効率は当てにならないので30秒未満は表示しない
           （12/12は左が5秒分だけで、39%と出てしまっていた） */
        if (!series) return null;
        var sum = 0, cnt = 0;
        for (var i = 0; i < recs.length; i++) {
          var v = series[i];
          if (!isNum(v)) continue;
          var pw = recs[i].dev ? recs[i].dev[sideKey] : null;
          if (isNum(pw) ? pw > 0 : v > 0) { sum += v; cnt++; }
        }
        return cnt >= 30 ? sum / cnt : null;
      }
      /* ゾーン配分・がんばり度・力の平均（.db変換FITの開発者フィールド対応） */
      var cfgA = readConfig();
      var ftp = cfgA.ftp || 63, maxHrCfg = cfgA.maxHr || 190;
      var PZ = [[0,55],[55,75],[75,90],[90,105],[105,120],[120,150],[150,1e9]];
      var powerZones = [0,0,0,0,0,0,0], pzTotal = 0;
      if (p1) p1.forEach(function(w){
        var pct = w / ftp * 100;
        for (var zi = 0; zi < 7; zi++) if (pct >= PZ[zi][0] && pct < PZ[zi][1]) { powerZones[zi]++; break; }
        pzTotal++;
      });
      var HZ = [[0,60],[60,70],[70,80],[80,90],[90,1e9]];
      var hrZones = [0,0,0,0,0], hzTotal = 0;
      recs.forEach(function(r){
        if (!isNum(r.hr)) return;
        var pct = r.hr / maxHrCfg * 100;
        for (var zi = 0; zi < 5; zi++) if (pct >= HZ[zi][0] && pct < HZ[zi][1]) { hrZones[zi]++; break; }
        hzTotal++;
      });
      var ifVal = (isNum(np) && ftp) ? np / ftp : null;
      var tssVal = (ifVal !== null && timerTime) ? (timerTime / 3600) * ifVal * ifVal * 100 : null;
      var energyKj = null;
      if (p1) energyKj = p1.reduce(function(s2, w){ return s2 + w; }, 0) / 1000;
      var calories2 = isNum(session[11]) ? session[11] : (energyKj !== null ? Math.round(energyKj) : null);
      function forceAvg(side){
        if (!pedal.force || !pedal.force[side]) return null;
        var tName = pedal.force[side].t, rName = pedal.force[side].r;
        if (!tName) return null;
        var tSum = [], rSum = [], cnt = 0;
        for (var i = 0; i < 12; i++) { tSum.push(0); rSum.push(0); }
        recs.forEach(function(r){
          var pwSide = side === "left" ? (r.dev ? r.dev.left_power : null) : (r.dev ? r.dev.right_power : null);
          if (!isNum(pwSide) || pwSide < 20) return;
          var tv = r.dev ? r.dev[tName] : null;
          if (!Array.isArray(tv) || tv.length < 12) return;
          var rv = rName && r.dev ? r.dev[rName] : null;
          for (var i = 0; i < 12; i++) { tSum[i] += tv[i] || 0; rSum[i] += (rv && rv[i]) || 0; }
          cnt++;
        });
        if (cnt < 30) return null;
        return { t: tSum.map(function(x){ return x / cnt; }), r: rSum.map(function(x){ return x / cnt; }), n: cnt };
      }
      var forceL = forceAvg("left"), forceR = forceAvg("right");
      return {
        startT: startT, endT: endT, elapsed: elapsed, timerTime: timerTime,
        powerZones: pzTotal ? powerZones : null, hrZones: hzTotal ? hrZones : null,
        ifVal: ifVal, tssVal: tssVal, ftp: ftp,
        forceL: forceL, forceR: forceR,
        distance: distance,
        avgSpeed: isNum(session[14]) ? session[14] : (distance && timerTime ? distance / timerTime : null),
        maxSpeed: (function () {
          var sm = smoothedSpeedSeries(recs).filter(isNum);
          if (sm.length) return Math.max.apply(null, sm);
          return isNum(session[15]) ? session[15] : maxOf(recs, 'speed');
        })(),
        maxSpeedRaw: Math.max(isNum(session[15]) ? session[15] : 0, maxOf(recs, 'speed') || 0) || null,
        avgPower: avgPower,
        maxPower: (isNum(session[21]) && session[21] < 2000) ? session[21] : maxOf(recs, 'power'),
        np: np, p1: p1, bestPower: best,
        avgCad: isNum(session[18]) ? session[18] : timeWeightedMean(recs, 'cad'),
        maxCad: isNum(session[19]) ? session[19] : maxOf(recs, 'cad'),
        avgHr: isNum(session[16]) ? session[16] : timeWeightedMean(recs, 'hr'),
        maxHr: isNum(session[17]) ? session[17] : maxOf(recs, 'hr'),
        ascent: ascent,
        descent: isNum(session[23]) ? session[23] : null,
        calories: calories2,
        avgBalR: avgBalR, oneSided: oneSided, dupSides: dupSides,
        avgTemp: timeWeightedMean(recs, 'temp'),
        avgLeftTE: isNum(session[41]) ? session[41] : timeWeightedMean(recs, 'leftTE'),
        avgRightTE: isNum(session[42]) ? session[42] : timeWeightedMean(recs, 'rightTE'),
        avgLeftPS: isNum(session[43]) ? session[43] : timeWeightedMean(recs, 'leftPS'),
        avgRightPS: isNum(session[44]) ? session[44] : timeWeightedMean(recs, 'rightPS'),
        pedal: pedal,
        effLSeries: effLSeries, effRSeries: effRSeries, effAnySeries: effAnySeries,
        avgEffL: effMean(effLSeries, 'left_power'), avgEffR: effMean(effRSeries, 'right_power'), avgEffAny: seriesMean(effAnySeries),
        fastest1km: fastest1km(recs),
        hasGPS: recs.filter(function (r) { return isNum(r.lat) && isNum(r.lon); }).length >= 2,
        hasPower: hasPower
      };
    }

    function computeLaps(parsed) {
      var recs = parsed.records;
      var lapsRaw = parsed.lapsRaw || [];
      function sliceStats(slice) {
        if (!slice.length) return { avgPower: null, avgHr: null, avgCad: null };
        return {
          avgPower: meanOf(slice, 'power'),
          avgHr: meanOf(slice, 'hr'),
          avgCad: meanOf(slice, 'cad')
        };
      }
      if (lapsRaw.length) {
        return {
          auto: false,
          rows: lapsRaw.map(function (lf, i) {
            var start = lf[2], end = lf[253];
            var slice = (isNum(start) && isNum(end)) ? recs.filter(function (r) { return isNum(r.t) && r.t >= start && r.t <= end; }) : [];
            var st = sliceStats(slice);
            var dist = isNum(lf[9]) ? lf[9] : null;
            if (dist === null && slice.length > 1 && isNum(slice[0].dist) && isNum(slice[slice.length - 1].dist)) {
              dist = slice[slice.length - 1].dist - slice[0].dist;
            }
            var time = isNum(lf[8]) ? lf[8] : (isNum(lf[7]) ? lf[7] : (isNum(start) && isNum(end) ? (end - start) / 1000 : null));
            return {
              no: i + 1, time: time, dist: dist,
              avgSpeed: isNum(lf[13]) ? lf[13] : (dist && time ? dist / time : null),
              avgPower: isNum(st.avgPower) ? st.avgPower : (isNum(lf[19]) ? lf[19] : null),
              avgHr: isNum(st.avgHr) ? st.avgHr : (isNum(lf[15]) ? lf[15] : null),
              avgCad: isNum(st.avgCad) ? st.avgCad : (isNum(lf[17]) ? lf[17] : null)
            };
          })
        };
      }
      /* ラップ記録がない場合：5kmごとの参考区間 */
      var rows = [], cur = [], curStartDist = null;
      recs.forEach(function (r) {
        if (!isNum(r.dist)) return;
        if (curStartDist === null) curStartDist = r.dist;
        cur.push(r);
        if (r.dist - curStartDist >= 5000) {
          rows.push(cur); cur = []; curStartDist = null;
        }
      });
      if (cur.length > 1) rows.push(cur);
      return {
        auto: true,
        rows: rows.map(function (slice, i) {
          var st = sliceStats(slice);
          var dist = slice[slice.length - 1].dist - slice[0].dist;
          var time = (slice[slice.length - 1].t - slice[0].t) / 1000;
          return {
            no: i + 1, time: time, dist: dist,
            avgSpeed: time > 0 ? dist / time : null,
            avgPower: st.avgPower, avgHr: st.avgHr, avgCad: st.avgCad
          };
        })
      };
    }

    /* ============================================================
       表示フォーマット
       ============================================================ */


/* ============================================================
   ライドログ アプリ本体
   - Google Driveの指定フォルダにあるFITを、開くたびに自動で読み込む
   - 設定（クライアントID・フォルダ）はURLの # 以降と localStorage の
     両方に持つ。読み込みは「ハッシュ優先→localStorage」。
     Androidで「アプリをインストール」してマニフェストの start_url
     （ハッシュなし）から起動しても、localStorage側の設定が残る
   ============================================================ */
var DEFAULT_FOLDER = "1zMXGtwMczXQHEDDFfPDLF9MDdTkbZMDm"; /* Drive「ライドログ」フォルダ */
var DEFAULT_CID = "645609696448-2bq9m7hnjrte3g9pe5m5c3cvjmcb6l3f.apps.googleusercontent.com"; /* SaさんのOAuthクライアントID（公開ID。生成元・リダイレクトURIはこのサイトに制限済みのため初期値として内蔵し、端末ごとの貼り付けを不要にする） */
var APP_VERSION = "v38";
var state = { rides: [], view: "home", calCursor: null, calSel: null, detailId: null, chartMetric: "speed", token: null, loading: false, _ready: false, _ridesDirty: true, ridesShown: 30, _returnScroll: 0, _prevView: "home" };
/* 集計の数え方を全画面で統一する: 1km未満はテスト記録として件数・合計から除く */
function realRides(){ return state.rides.filter(function(r){ return (r.a.distance||0) >= 1000; }); }
function excludedCount(){ return state.rides.length - realRides().length; }
function rideCountText(){
  var ex = excludedCount();
  return realRides().length + "本を表示中" + (ex ? "（テスト記録" + ex + "件を除く）" : "");
}

function $(id){ return document.getElementById(id); }
function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
function fmt1(v){ return (v===null||v===undefined||!isFinite(v)) ? "—" : (Math.round(v*10)/10).toFixed(1); }
function fmtInt(v){ return (v===null||v===undefined||!isFinite(v)) ? "—" : String(Math.round(v)); }
function fmtKm(m){ return (m===null||m===undefined||!isFinite(m)) ? "—" : fmt1(m/1000); }
function fmtDur(sec){
  if(sec===null||sec===undefined||!isFinite(sec)) return "—";
  sec = Math.round(sec);
  var h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60), s = sec%60;
  if(h>0) return h + "時間" + (m>0 ? m + "分" : "");
  if(m>0) return m + "分" + (s>0 ? s + "秒" : "");
  return s + "秒";
}
var DOW = ["日","月","火","水","木","金","土"];
function fmtWhen(ms){
  var d = new Date(ms);
  return (d.getMonth()+1) + "月" + d.getDate() + "日（" + DOW[d.getDay()] + "）" +
    d.getHours() + ":" + ("0"+d.getMinutes()).slice(-2);
}
function toast(msg){
  var t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(function(){ t.classList.remove("show"); }, 3200);
}

/* ---------- 設定（URLハッシュ優先 → localStorage） ---------- */
var CONFIG_KEY = "raidorogu-config";
function readStoredConfig(){
  try{
    var raw = window.localStorage.getItem(CONFIG_KEY);
    if(!raw) return null;
    var cfg = JSON.parse(raw);
    if(!cfg || typeof cfg !== "object") return null;
    return {
      cid: typeof cfg.cid === "string" ? cfg.cid : "",
      folder: (typeof cfg.folder === "string" && cfg.folder) ? cfg.folder : DEFAULT_FOLDER,
      ftp: isNum(cfg.ftp) && cfg.ftp > 0 ? cfg.ftp : 63,
      maxHr: isNum(cfg.maxHr) && cfg.maxHr > 0 ? cfg.maxHr : 190
    };
  }catch(e){ return null; }
}
function storeConfig(cfg){
  try{
    window.localStorage.setItem(CONFIG_KEY, JSON.stringify({
      cid: cfg.cid || "",
      folder: cfg.folder || DEFAULT_FOLDER,
      ftp: cfg.ftp || 63,
      maxHr: cfg.maxHr || 190
    }));
  }catch(e){ /* localStorageが使えない環境ではハッシュのみで続行 */ }
}
function readConfig(){
  var h = location.hash.replace(/^#/, "");
  var hashCfg = { cid: "", folder: "" }, hasHash = false;
  h.split("&").forEach(function(pair){
    var i = pair.indexOf("="); if(i < 0) return;
    var k = pair.slice(0,i), v = "";
    try{ v = decodeURIComponent(pair.slice(i+1)); }catch(e){ v = pair.slice(i+1); }
    if(k === "cid" && v){ hashCfg.cid = v; hasHash = true; }
    if(k === "folder" && v){ hashCfg.folder = v; hasHash = true; }
  });
  var stored = readStoredConfig();
  var cfg = {
    cid: hashCfg.cid || (stored && stored.cid ? stored.cid : DEFAULT_CID),
    folder: hashCfg.folder || (stored ? stored.folder : DEFAULT_FOLDER),
    ftp: stored ? stored.ftp : 63,
    maxHr: stored ? stored.maxHr : 190
  };
  /* ハッシュで開いた設定は端末にも残し、次回のアイコン起動へ引き継ぐ */
  if(hasHash && cfg.cid) storeConfig(cfg);
  return cfg;
}
function writeConfig(cfg){
  storeConfig(cfg);
  var parts = [];
  if(cfg.cid) parts.push("cid=" + encodeURIComponent(cfg.cid));
  if(cfg.folder && cfg.folder !== DEFAULT_FOLDER) parts.push("folder=" + encodeURIComponent(cfg.folder));
  history.replaceState(null, "", location.pathname + location.search + (parts.length ? "#" + parts.join("&") : ""));
}
function extractFolderId(text){
  text = (text || "").trim();
  var m = text.match(/folders\/([A-Za-z0-9_-]+)/) || text.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if(m) return m[1];
  return text;
}


/* ---------- 端末内キャッシュ（IndexedDB） ----------
   開いた瞬間に前回のデータを表示し、Driveは差分（新規・変更）だけ読み込む。 */
var CACHE_DB = "raidorogu-cache", CACHE_VER = 4; /* v17: パワー異常値の除外を反映するため全件再解析 */
function idbOpen(){
  return new Promise(function(res, rej){
    if(!window.indexedDB){ rej(new Error("no idb")); return; }
    var req = indexedDB.open(CACHE_DB, 1);
    req.onupgradeneeded = function(){ req.result.createObjectStore("rides", { keyPath: "key" }); };
    req.onsuccess = function(){ res(req.result); };
    req.onerror = function(){ rej(req.error); };
  });
}
function idbAll(){
  return idbOpen().then(function(db){ return new Promise(function(res, rej){
    var out = [];
    var cur = db.transaction("rides", "readonly").objectStore("rides").openCursor();
    cur.onsuccess = function(){ var c = cur.result; if(c){ out.push(c.value); c.continue(); } else res(out); };
    cur.onerror = function(){ rej(cur.error); };
  });}).catch(function(){ return []; });
}
function idbPut(entry){
  return idbOpen().then(function(db){ return new Promise(function(res){
    var tx = db.transaction("rides", "readwrite");
    tx.objectStore("rides").put(entry);
    tx.oncomplete = function(){ res(true); };
    tx.onerror = function(){ res(false); };
  });}).catch(function(){ return false; });
}
function idbDelete(key){
  return idbOpen().then(function(db){ return new Promise(function(res){
    var tx = db.transaction("rides", "readwrite");
    tx.objectStore("rides").delete(key);
    tx.oncomplete = function(){ res(true); };
    tx.onerror = function(){ res(false); };
  });}).catch(function(){ return false; });
}
function makeCacheEntry(key, name, size, modifiedTime, parsed, a){
  var recs = parsed.records;
  var stride = Math.max(1, Math.ceil(recs.length / 900));
  function ds(arr){ if(!arr) return null; return arr.filter(function(_, i){ return i % stride === 0; }); }
  var recsDs = recs.filter(function(_, i){ return i % stride === 0; }).map(function(r){
    return { t: r.t, lat: r.lat, lon: r.lon, alt: r.alt, dist: r.dist, speed: r.speed,
      power: r.power, hr: r.hr, cad: r.cad, temp: r.temp, balR: r.balR, balL: r.balL,
      dev: r.dev ? { left_efficiency: r.dev.left_efficiency, right_efficiency: r.dev.right_efficiency } : {} };
  });
  var a2 = {};
  Object.keys(a).forEach(function(k){ a2[k] = a[k]; });
  a2.p1 = null;
  a2.effLSeries = ds(a.effLSeries); a2.effRSeries = ds(a.effRSeries); a2.effAnySeries = ds(a.effAnySeries);
  return { key: key, name: name, size: size, modifiedTime: modifiedTime, ver: CACHE_VER,
    id: a.startT + "-" + Math.round(a.distance || 0), a: a2, recs: recsDs, p1: a.p1 || null };
}
function rideFromEntry(e){
  return { id: e.id, name: e.name, parsed: { records: e.recs, session: null, lapsRaw: [] }, a: e.a, cacheKey: e.key, p1: e.p1 || null };
}
function recomputeFtpFields(ride){
  /* FTP変更時: 保存済みの1秒パワー系列からゾーン・IF・TSSだけ計算し直す */
  var cfg = readConfig(), ftp = cfg.ftp || 63, a = ride.a, p1 = ride.p1 || a.p1;
  a.ftp = ftp;
  if(p1 && p1.length){
    var PZ = [[0,55],[55,75],[75,90],[90,105],[105,120],[120,150],[150,1e9]];
    var zones = [0,0,0,0,0,0,0];
    p1.forEach(function(w){
      var pct = w / ftp * 100;
      for(var zi = 0; zi < 7; zi++) if(pct >= PZ[zi][0] && pct < PZ[zi][1]){ zones[zi]++; break; }
    });
    a.powerZones = zones;
  }
  a.ifVal = (isNum(a.np) && ftp) ? a.np / ftp : null;
  a.tssVal = (a.ifVal !== null && a.timerTime) ? (a.timerTime / 3600) * a.ifVal * a.ifVal * 100 : null;
}

/* 同じ開始時刻のライドが複数ある場合（Driveに同名・別形式の重複など）は、
   ペダリング詳細のある版を1本だけ残す */
function rideScore(r){
  var sc = 0;
  if(r.a.forceL || r.a.forceR) sc += 4;
  if(r.a.avgEffAny !== null && r.a.avgEffAny !== undefined) sc += 2;
  if(r.a.hasGPS) sc += 1;
  sc += Math.min(1, ((r.recs ? r.recs.length : 0) / 10000));
  return sc;
}
function dedupeRides(){
  var byStart = {}, order = [];
  state.rides.forEach(function(r){
    var k = String(r.a.startT);
    if(!(k in byStart)){ byStart[k] = r; order.push(k); }
    else if(rideScore(r) > rideScore(byStart[k])) byStart[k] = r;
  });
  state.rides = order.map(function(k){ return byStart[k]; });
  state.rides.sort(function(x,y){ return y.a.startT - x.a.startT; });
}

/* 端末内データ（IndexedDB・キャッシュ）が容量不足時にブラウザに
   自動削除されないよう、永続化をリクエストする（PWAの標準作法）。
   許可はブラウザの判断で、ホーム画面追加や利用頻度で決まる。
   断られても動作は変わらず、消えた場合はDriveから読み直せる */
var _persistAsked = false;
function ensurePersistentStorage(){
  if(_persistAsked) return;
  _persistAsked = true;
  if(!navigator.storage || !navigator.storage.persist) { state._persisted = null; return; }
  var check = navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(false);
  check.then(function(already){
    if(already) return true;
    return navigator.storage.persist();
  }).then(function(granted){
    state._persisted = !!granted;
    updateStorageStatus();
  }).catch(function(){ state._persisted = null; });
}
function updateStorageStatus(){
  var el = document.getElementById("storageStatus");
  if(!el) return;
  var base;
  if(state._persisted === true) base = "端末内データの保護：永続化済みです。容量不足でもブラウザに自動削除されません。";
  else if(state._persisted === false) base = "端末内データの保護：未永続化です。容量不足のときにブラウザが消す場合があります（消えてもDriveから読み直せます）。ホーム画面に追加して使い続けると、永続化されやすくなります。";
  else base = "端末内データの保護：このブラウザでは確認できません。消えた場合はDriveから読み直せます。";
  el.textContent = base;
  if(navigator.storage && navigator.storage.estimate){
    navigator.storage.estimate().then(function(est){
      if(est && est.usage != null){
        el.textContent = base + " 現在の使用量は約" + Math.max(1, Math.round(est.usage / 1048576)) + "MBです。";
      }
    }).catch(function(){});
  }
}

function loadCacheIntoState(){
  return idbAll().then(function(entries){
    var valid = entries.filter(function(e){ return e && e.ver === CACHE_VER && e.a && e.recs; });
    state._ready = true;
    if(!valid.length){ renderAll(); return 0; }
    state.rides = valid.map(rideFromEntry);
    dedupeRides();
    renderAll();
    ensurePersistentStorage();
    setSync("ok", rideCountText(), "Driveから更新");
    return valid.length;
  }).catch(function(){ state._ready = true; renderAll(); return 0; });
}

/* ---------- ライド取り込み ---------- */
function addRide(name, arrayBuffer, meta){
  var parsed = parseFIT(arrayBuffer);
  var a = analyzeRide(parsed);
  if(!a.startT) throw new Error("日時が読めませんでした");
  var id = a.startT + "-" + Math.round(a.distance || 0);
  var key = meta && meta.key ? meta.key : ("local:" + name + ":" + (meta && meta.size ? meta.size : arrayBuffer.byteLength));
  var entry = makeCacheEntry(key, name, meta && meta.size ? meta.size : arrayBuffer.byteLength,
    meta && meta.modifiedTime ? meta.modifiedTime : "", parsed, a);
  idbPut(entry);
  var ride = rideFromEntry(entry);
  ride.parsed = parsed; /* 今回はフルデータで表示（次回以降はキャッシュの間引き版） */
  for(var i=0;i<state.rides.length;i++){
    if(state.rides[i].cacheKey === key || state.rides[i].id === id){ state.rides[i] = ride; state.rides.sort(function(x,y){ return y.a.startT - x.a.startT; }); return true; }
  }
  state.rides.push(ride);
  state.rides.sort(function(x,y){ return y.a.startT - x.a.startT; });
  return true;
}
function setSync(kind, msg, btnLabel){
  var bar = $("statusline");
  if(bar) bar.className = "statusline" + (kind ? " " + kind : "");
  $("syncMsg").textContent = msg;
  var ss = $("sheetStatus");
  if(ss) ss.textContent = msg;
}
/* ---------- 同期センター（シート） ---------- */
var _sheetReturnFocus = null;
function openSyncSheet(){
  var wrap = $("syncSheetWrap");
  if(!wrap || !wrap.classList.contains("hidden")) return;
  _sheetReturnFocus = document.activeElement;
  wrap.classList.remove("hidden");
  var first = $("sheetDrive");
  if(first) first.focus({ preventScroll: true });
}
function closeSyncSheet(){
  var wrap = $("syncSheetWrap");
  if(!wrap || wrap.classList.contains("hidden")) return;
  wrap.classList.add("hidden");
  if(_sheetReturnFocus && _sheetReturnFocus.focus) _sheetReturnFocus.focus({ preventScroll: true });
}
function setProgress(done, total){
  var p = $("progress");
  if(total <= 0){ p.style.display = "none"; return; }
  p.style.display = "block";
  p.firstElementChild.style.width = Math.round(done/total*100) + "%";
  if(done >= total) setTimeout(function(){ p.style.display = "none"; }, 600);
}

/* ---------- Google Drive ---------- */
/* iPhoneのホーム画面アプリではポップアップ式ログインが壊れるため、
   ページ遷移（リダイレクト）式でトークンを受け取る */
var TOKEN_KEY = "raidorogu-token";
function redirectUri(){ return location.origin + location.pathname; }
function storedToken(){
  try{
    var t = JSON.parse(localStorage.getItem(TOKEN_KEY) || "null");
    if(t && t.token && t.exp > Date.now() + 60000) return t.token;
  }catch(e){}
  return "";
}
function saveToken(token, expiresIn){
  try{ localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: token, exp: Date.now() + (parseInt(expiresIn, 10) || 3600) * 1000 })); }catch(e){}
}
function handleAuthReturn(){
  var h = location.hash.replace(/^#/, "");
  if(!h) return false;
  var params = {};
  h.split("&").forEach(function(pair){
    var i = pair.indexOf("="); if(i < 0) return;
    try{ params[pair.slice(0,i)] = decodeURIComponent(pair.slice(i+1)); }catch(e){ params[pair.slice(0,i)] = pair.slice(i+1); }
  });
  if(params.access_token){
    saveToken(params.access_token, params.expires_in);
    state.token = params.access_token;
    var cfg = readConfig();
    history.replaceState(null, "", redirectUri());
    if(cfg.cid) writeConfig(cfg);
    return true;
  }
  if(params.error){
    history.replaceState(null, "", redirectUri());
    if(params.error === "access_denied"){
      setSync("err", "このGoogleアカウントではログインが許可されませんでした。アプリを共有した人からテストユーザー登録を受けた場合は、登録済みか確認してもらってください。登録がない場合は、設定で自分のクライアントIDを作成してください", "設定する");
    } else if(params.error !== "interaction_required" && params.error !== "login_required"){
      setSync("err", "ログインできませんでした（" + params.error + "）", "もう一度");
    }
    return true;
  }
  return false;
}
function requestToken(cid, silent, done){
  var t = storedToken();
  if(t){ state.token = t; done(null); return; }
  if(silent){ done(new Error("自動ログインできませんでした")); return; }
  /* prompt=consent を付けると、許可済みでも毎回承認画面が出る。
     付けなければ、初回だけ承認し、次回からはGoogleのログイン状態が
     生きていれば承認画面なしで戻ってくる */
  var url = "https://accounts.google.com/o/oauth2/v2/auth" +
    "?client_id=" + encodeURIComponent(cid) +
    "&redirect_uri=" + encodeURIComponent(redirectUri()) +
    "&response_type=token" +
    "&scope=" + encodeURIComponent("https://www.googleapis.com/auth/drive");
  location.href = url;
}
function driveFetch(url){
  return fetch(url, { headers: { Authorization: "Bearer " + state.token } }).then(function(r){
    if(!r.ok){
      if(r.status === 404 || r.status === 403){
        throw new Error("フォルダが見つからないか、アクセスできません。設定で、自分のDriveフォルダが指定されているか確認してください");
      }
      throw new Error("Driveへの接続でエラー（" + r.status + "）");
    }
    return r;
  });
}
function loadFromDrive(silent){
  var cfg = readConfig();
  if(state.loading) return;
  if(!cfg.cid){
    if(!silent){ showView("settings"); toast("最初に1回だけ、Google連携の設定をしてください"); }
    setSync("", "Google Driveとつなぐと、開くたびに自動で読み込みます", "設定する");
    return;
  }
  state.loading = true;
  setSync("", "Google Driveから読み込んでいます…", "読み込み中");
  var go = function(){
    var q = encodeURIComponent("'" + cfg.folder + "' in parents and trashed = false");
    var url = "https://www.googleapis.com/drive/v3/files?q=" + q +
      "&fields=files(id,name,size,modifiedTime)&pageSize=1000&orderBy=name";
    driveFetch(url).then(function(r){ return r.json(); }).then(function(data){
      var files = (data.files || []).filter(function(f){ return /\.fit$/i.test(f.name); });
      if(!files.length){
        state.loading = false;
        setSync("err", "フォルダにFITファイルが見つかりませんでした", "もう一度");
        renderAll(); return;
      }
      /* 差分だけ読み込む: 端末内キャッシュと照合し、新規・変更分だけ取得する */
      return idbAll().then(function(entries){
        var byKey = {};
        entries.forEach(function(e){ byKey[e.key] = e; });
        var liveIds = {};
        var toFetch = files.filter(function(f){
          var key = "drive:" + f.id;
          liveIds[key] = true;
          var e = byKey[key];
          return !e || e.ver !== CACHE_VER || String(e.size) !== String(f.size) || e.modifiedTime !== f.modifiedTime;
        });
        /* Driveから消えたファイルは表示とキャッシュからも外す */
        entries.forEach(function(e){
          if(e.key.indexOf("drive:") === 0 && !liveIds[e.key]){
            idbDelete(e.key);
            state.rides = state.rides.filter(function(r){ return r.cacheKey !== e.key; });
          }
        });
        var done = 0, added = 0, failed = 0;
        if(!toFetch.length){
          state.loading = false;
          var now0 = new Date();
          setSync("ok", rideCountText() + "（" +
            now0.getHours() + ":" + ("0"+now0.getMinutes()).slice(-2) + " 確認・新しいライドはありません）", "更新");
          renderAll();
          return;
        }
        setProgress(0, toFetch.length);
        var chain = Promise.resolve();
        toFetch.forEach(function(f){
          chain = chain.then(function(){
            return driveFetch("https://www.googleapis.com/drive/v3/files/" + f.id + "?alt=media")
              .then(function(r){ return r.arrayBuffer(); })
              .then(function(buf){ if(addRide(f.name, buf, { key: "drive:" + f.id, size: f.size, modifiedTime: f.modifiedTime })) added++; })
              .catch(function(){ failed++; })
              .then(function(){
                done++; setProgress(done, toFetch.length);
                setSync("", "新しいライドを読み込み中… " + done + " / " + toFetch.length + " 本", "読み込み中");
                if(done % 5 === 0) renderAll();
              });
          });
        });
        return chain.then(function(){
          state.loading = false;
          var now = new Date();
          setSync("ok", rideCountText() + "（" +
            now.getHours() + ":" + ("0"+now.getMinutes()).slice(-2) + " 更新・差分 " + added + " 本）" +
            (failed ? "／読めなかったファイル " + failed + "件" : ""), "更新");
          renderAll();
          if(added) toast(added + "本のライドを読み込みました");
        });
      });
    }).catch(function(e){
      state.loading = false;
      setSync("err", e.message || "読み込めませんでした", "もう一度");
      renderAll();
    });
  };
  if(state.token) go();
  else requestToken(cfg.cid, silent, function(err){
    if(err){
      state.loading = false;
      setSync("", silent ? "タップするとDriveから自動で読み込みます" : (err.message || "ログインできませんでした"),
        silent ? "読み込む" : "もう一度");
      if(!silent) toast(err.message || "ログインできませんでした");
      return;
    }
    go();
  });
}

/* ---------- ファイル選択（手動） ---------- */
function loadFiles(fileList){
  var files = Array.prototype.slice.call(fileList);
  if(!files.length) return;
  var done = 0, added = 0, failed = 0;
  setProgress(0, files.length);
  var chain = Promise.resolve();
  files.forEach(function(f){
    chain = chain.then(function(){
      return f.arrayBuffer().then(function(buf){
        if(addRide(f.name, buf, { size: f.size })) added++;
      }).catch(function(){ failed++; }).then(function(){
        done++; setProgress(done, files.length); renderAll();
      });
    });
  });
  chain.then(function(){
    toast(added ? added + "本のライドを読み込みました" : (failed ? "FITファイルとして読めませんでした" : "すでに読み込み済みです"));
    if(state.rides.length) setSync("ok", rideCountText(), "Driveから更新");
  });
}

/* ---------- 集計 ---------- */
function sumKm(rides){ return rides.reduce(function(s,r){ return s + (r.a.distance||0); }, 0) / 1000; }
function ridesInMonth(y, m){
  return realRides().filter(function(r){
    var d = new Date(r.a.startT);
    return d.getFullYear() === y && d.getMonth() === m;
  });
}
function effortOf(a){
  /* がんばり度 1..5（パワー優先、なければ平均速度） */
  var v = null, th = null;
  if(a.avgPower){ v = a.avgPower; th = [90, 130, 170, 210]; }
  else if(a.avgSpeed){ v = a.avgSpeed * 3.6; th = [18, 23, 27, 31]; }
  if(v === null) return null;
  var lv = 1;
  th.forEach(function(t){ if(v >= t) lv++; });
  return { level: lv, label: ["", "ゆったり", "ほどほど", "しっかり", "かなり本気", "全力"][lv] };
}
function thumbSVG(recs){
  var pts = recs.filter(function(r){ return isNum(r.lat) && isNum(r.lon); });
  if(pts.length < 2) return '<svg viewBox="0 0 100 100" aria-hidden="true"><text x="50" y="55" text-anchor="middle" font-size="11" fill="#93a5b5">GPSなし</text></svg>';
  var step = Math.max(1, Math.floor(pts.length / 220));
  var sel = pts.filter(function(_, i){ return i % step === 0; });
  var lats = sel.map(function(r){ return r.lat; }), lons = sel.map(function(r){ return r.lon; });
  var mnLa = Math.min.apply(null, lats), mxLa = Math.max.apply(null, lats);
  var mnLo = Math.min.apply(null, lons), mxLo = Math.max.apply(null, lons);
  var kx = Math.cos((mnLa + mxLa) / 2 * Math.PI / 180);
  var w = Math.max((mxLo - mnLo) * kx, 1e-9), h = Math.max(mxLa - mnLa, 1e-9);
  var sc = Math.min(84 / w, 84 / h);
  var ox = (100 - w * sc) / 2, oy = (100 - h * sc) / 2;
  function P(r){ return [ox + (r.lon - mnLo) * kx * sc, 100 - (oy + (r.lat - mnLa) * sc)]; }
  var d = sel.map(function(r, i){ var p = P(r); return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join(" ");
  var s = P(sel[0]), e = P(sel[sel.length - 1]);
  return '<svg viewBox="0 0 100 100" aria-hidden="true">' +
    '<path d="' + d + '" fill="none" stroke="#0d6e69" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="' + s[0] + '" cy="' + s[1] + '" r="4.4" fill="#12806f" stroke="#fff" stroke-width="1.8"/>' +
    '<circle cx="' + e[0] + '" cy="' + e[1] + '" r="4.4" fill="#ff5a50" stroke="#fff" stroke-width="1.8"/></svg>';
}
function rideCardHTML(r, isLatest){
  var a = r.a;
  return '<button type="button" class="ride' + (isLatest ? ' latest' : '') + '" data-ride="' + esc(r.id) + '">' +
    '<span class="thumb">' + thumbSVG(r.parsed.records) + '</span>' +
    '<span class="body">' +
      '<span class="when">' + fmtWhen(a.startT) + (isLatest ? '<span class="badge">最新</span>' : '') + '</span>' +
      '<span class="dist num" style="display:block">' + fmtKm(a.distance) + ' <small>km</small></span>' +
      '<span class="meta">' +
        '<span>時間 <b class="num">' + fmtDur(a.timerTime) + '</b></span>' +
        '<span>平均 <b class="num">' + fmt1(a.avgSpeed ? a.avgSpeed * 3.6 : null) + ' km/h</b></span>' +
        '<span>のぼり <b class="num">' + fmtInt(a.ascent) + ' m</b></span>' +
      '</span>' +
    '</span><span class="chev" aria-hidden="true">›</span></button>';
}
function wireRideCards(root){
  Array.prototype.forEach.call(root.querySelectorAll("[data-ride]"), function(el){
    el.addEventListener("click", function(){ openDetail(el.getAttribute("data-ride")); });
  });
}
function emptyHTML(){
  return '<section><div class="card empty">' +
    '<img src="data:image/png;base64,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" alt="">' +
    '<h2>ライドを読み込みましょう</h2>' +
    '<p>Google Driveの「ライドログ」フォルダとつなぐと、<br>アプリを開くたびに全ライドを自動で読み込みます。<br>設定は最初の1回だけです。</p>' +
    '<button type="button" class="btn btn-main" id="emptyDrive">Google Driveとつなぐ</button>' +
    '<button type="button" class="btn btn-sub" id="emptyFile">FITファイルを選ぶ</button>' +
    '</div></section>';
}
function wireEmpty(root){
  var d = root.querySelector("#emptyDrive"), f = root.querySelector("#emptyFile");
  if(d) d.addEventListener("click", function(){
    if(readConfig().cid) loadFromDrive(false); else showView("settings");
  });
  if(f) f.addEventListener("click", function(){ $("fileInput").click(); });
}

/* ---------- ホーム ---------- */
function renderHero(){
  var now = new Date();
  $("heroDate").textContent = now.getFullYear() + "年" + (now.getMonth()+1) + "月" + now.getDate() +
    "日（" + DOW[now.getDay()] + "）";
  var reals = realRides();
  var thisMonth = reals.filter(function(r){ var d = new Date(r.a.startT); return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth(); });
  var yearRides = reals.filter(function(r){ return new Date(r.a.startT).getFullYear() === now.getFullYear(); });
  var monthKm = sumKm(thisMonth);
  var last = reals[0];
  var daysAgo = last ? Math.floor((now - new Date(last.a.startT).setHours(0,0,0,0)) / 86400000) : null;
  /* 今週ストリップ（月曜始まり）。走った日は珊瑚の点、今日は珊瑚の数字 */
  var monday = new Date(now); monday.setHours(0,0,0,0);
  monday.setDate(monday.getDate() - ((now.getDay() + 6) % 7));
  var rideDays = {};
  reals.forEach(function(r){ var d = new Date(r.a.startT); rideDays[d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate()] = true; });
  var weekCells = "";
  for(var i = 0; i < 7; i++){
    var wd = new Date(monday); wd.setDate(monday.getDate() + i);
    var isToday = wd.getDate() === now.getDate() && wd.getMonth() === now.getMonth() && wd.getFullYear() === now.getFullYear();
    var rode = !!rideDays[wd.getFullYear() + "-" + wd.getMonth() + "-" + wd.getDate()];
    weekCells += '<span class="wcell' + (isToday ? ' today' : '') + '">' +
      '<span class="wdow">' + DOW[wd.getDay()] + '</span>' +
      '<span class="wnum num">' + wd.getDate() + '</span>' +
      '<span class="wdot' + (rode ? ' rode' : '') + '" aria-hidden="true"></span></span>';
  }
  var weekStrip = '<div class="weekstrip" aria-label="今週の走行状況">' + weekCells + '</div>';
  if(!state._ready){
    $("heroStats").innerHTML =
      '<div class="hero-main"><div class="hero-big"><span class="lab">今月の走行距離</span>' +
      '<span class="val num">—</span><span class="sub">読み込み中</span></div>' +
      '<div class="hero-side"><div class="hside"><span class="lab">今年の合計</span><span class="val num">—</span></div>' +
      '<div class="hside"><span class="lab">前回のライド</span><span class="val num">—</span></div></div></div>' + weekStrip;
    return;
  }
  $("heroStats").innerHTML =
    '<div class="hero-main">' +
    '<button type="button" class="hero-big" id="heroMonth"><span class="lab">今月の走行距離</span>' +
      '<span class="val num">' + fmt1(monthKm) + '<small> km</small></span>' +
      '<span class="sub">' + thisMonth.length + '回のライド ›</span></button>' +
    '<div class="hero-side">' +
    '<button type="button" class="hside" id="heroYear"><span class="lab">今年の合計 ›</span>' +
      '<span class="val num">' + fmtInt(sumKm(yearRides)) + '<small> km</small></span>' +
      '<span class="sub">' + yearRides.length + '回</span></button>' +
    '<button type="button" class="hside" id="heroLast"><span class="lab">前回のライド ›</span>' +
      '<span class="val num">' + (last ? fmtKm(last.a.distance) : "—") + '<small> km</small></span>' +
      '<span class="sub">' + (last ? (daysAgo === 0 ? "今日" : daysAgo + "日前") : "まだありません") + '</span></button>' +
    '</div></div>' + weekStrip;
  $("heroMonth").addEventListener("click", function(){
    var n = new Date(); state.calCursor = { y: n.getFullYear(), m: n.getMonth() };
    showView("calendar"); window.scrollTo(0, 0);
  });
  $("heroYear").addEventListener("click", function(){ showView("summary"); window.scrollTo(0, 0); });
  $("heroLast").addEventListener("click", function(){ if(last) openDetail(last.id); });
}
function renderHome(){
  var root = $("view-home");
  if(!state._ready){
    root.innerHTML = '<section><div class="card empty"><h2>読み込み中…</h2><p>保存済みのライドを読み込んでいます。</p></div></section>';
    return;
  }
  if(!state.rides.length){ root.innerHTML = emptyHTML(); wireEmpty(root); return; }
  var now = new Date(), months = [];
  for(var i = 5; i >= 0; i--){
    var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({ label: (d.getMonth()+1) + "月", km: sumKm(ridesInMonth(d.getFullYear(), d.getMonth())), now: i === 0 });
  }
  var maxKm = Math.max.apply(null, months.map(function(m){ return m.km; }).concat([1]));
  var html = "";
  html += '<section><div class="sec-head"><h2>最近のライド</h2>' +
    '<button type="button" class="more" id="toRides">すべて見る ›</button></div>' +
    state.rides.slice(0, 3).map(function(r){ return rideCardHTML(r, r === realRides()[0]); }).join("") + '</section>';
  html += '<section><div class="sec-head"><h2>月ごとの距離</h2></div><div class="card"><div class="months">' +
    months.map(function(m){
      return '<div class="month' + (m.now ? " now" : "") + '">' +
        '<div class="km num">' + (m.km ? fmtInt(m.km) : "") + '</div>' +
        '<div class="bar" style="height:' + Math.max(3, m.km / maxKm * 96) + 'px"></div>' +
        '<div class="lab">' + m.label + '</div></div>';
    }).join("") + '</div>' +
    '<p class="cap" style="margin:12px 0 0;font-size:12px;color:var(--sub)">数字はその月の合計kmです。珊瑚色が今月です。</p></div></section>';
  /* 週間のがんばり（TSS） */
  var weeks = [];
  var monday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  for(var wi = 7; wi >= 0; wi--){
    var wStart = new Date(monday.getTime() - wi * 7 * 86400000);
    var wEnd = new Date(wStart.getTime() + 7 * 86400000);
    var tss = realRides().filter(function(r){
      var t = r.a.startT; return t >= wStart.getTime() && t < wEnd.getTime();
    }).reduce(function(sm, r){ return sm + (r.a.tssVal || 0); }, 0);
    weeks.push({ label: (wStart.getMonth()+1) + "/" + wStart.getDate(), tss: tss, now: wi === 0 });
  }
  var maxTss = Math.max.apply(null, weeks.map(function(w){ return w.tss; }).concat([1]));
  if(weeks.some(function(w){ return w.tss > 0; })){
    html += '<section><div class="sec-head"><h2>週間のがんばり</h2></div><div class="card"><div class="months tss">' +
      weeks.map(function(w){
        return '<div class="month' + (w.now ? " now" : "") + '">' +
          '<div class="km num">' + (w.tss ? fmtInt(w.tss) : "") + '</div>' +
          '<div class="bar" style="height:' + Math.max(3, w.tss / maxTss * 96) + 'px"></div>' +
          '<div class="lab">' + w.label + '</div></div>';
      }).join("") + '</div>' +
      '<p class="cap" style="margin:12px 0 0;font-size:12px;color:var(--sub)">数字はその週のがんばりの量（TSS）です。珊瑚色が今週です。週に300を超えるとかなりきつい週です。</p></div></section>';
  }
  /* 全期間の合計は「まとめ」に一本化（ホームと数字が分かれないように） */
  var realsH = realRides();
  var totalKm = sumKm(realsH);
  html += '<section><div class="sec-head"><h2>これまでの記録</h2>' +
    '<button type="button" class="more" id="toSummary">まとめで見る ›</button></div><div class="card">' +
    '<div class="kv"><span class="k">ライドの回数</span><span class="v num">' + realsH.length + ' <small>回</small></span></div>' +
    '<div class="kv"><span class="k">合計距離</span><span class="v num">' + fmt1(totalKm) + ' <small>km</small></span></div>' +
    '</div></section>';
  root.innerHTML = html;
  wireRideCards(root);
  $("toRides").addEventListener("click", function(){ showView("rides"); window.scrollTo(0, 0); });
  var ts = $("toSummary");
  if(ts) ts.addEventListener("click", function(){ showView("summary"); window.scrollTo(0, 0); });
}

/* ---------- ライド一覧 ---------- */
function renderRides(){
  var root = $("view-rides");
  if(!state.rides.length){ root.innerHTML = emptyHTML(); wireEmpty(root); state._ridesDirty = false; return; }
  var shown = Math.min(state.ridesShown || 30, state.rides.length);
  /* 年月ジャンプの選択肢 */
  var monthKeys = [], seen = {};
  state.rides.forEach(function(r){
    var d = new Date(r.a.startT), k = d.getFullYear() + "-" + d.getMonth();
    if(!seen[k]){ seen[k] = true; monthKeys.push({ k: k, label: d.getFullYear() + "年" + (d.getMonth()+1) + "月" }); }
  });
  var html = '<div class="jumpbar"><label for="ridesJump">年月へ移動</label>' +
    '<select id="ridesJump"><option value="">選んでください</option>' +
    monthKeys.map(function(mk){ return '<option value="' + mk.k + '">' + mk.label + '</option>'; }).join("") +
    '</select></div>';
  var lastKey = "";
  for(var i = 0; i < shown; i++){
    var r = state.rides[i];
    var d = new Date(r.a.startT), key = d.getFullYear() + "年" + (d.getMonth()+1) + "月";
    var mid = "m-" + d.getFullYear() + "-" + d.getMonth();
    if(key !== lastKey){
      if(lastKey) html += "</section>";
      var mRides = realRides().filter(function(x){ var xd = new Date(x.a.startT); return xd.getFullYear() === d.getFullYear() && xd.getMonth() === d.getMonth(); });
      html += '<section id="' + mid + '"><div class="sec-head"><h2>' + key + '</h2>' +
        '<span style="font-size:13px;color:var(--sub);font-weight:700" class="num">' +
        mRides.length + '回 ・ ' + fmt1(sumKm(mRides)) + ' km</span></div>';
      lastKey = key;
    }
    html += rideCardHTML(r, r === realRides()[0]);
  }
  html += "</section>";
  if(shown < state.rides.length){
    html += '<section><button type="button" class="btn btn-sub btn-block" id="ridesMore">もっと見る（残り' + (state.rides.length - shown) + '件）</button></section>';
  }
  root.innerHTML = html;
  state._ridesDirty = false;
  wireRideCards(root);
  var more = $("ridesMore");
  if(more) more.addEventListener("click", function(){
    state.ridesShown = shown + 30;
    renderRides();
    var btn = $("ridesMore");
    if(btn) btn.focus({ preventScroll: true });
  });
  var jump = $("ridesJump");
  if(jump) jump.addEventListener("change", function(){
    if(!jump.value) return;
    var parts = jump.value.split("-").map(Number);
    /* 対象月まで描画を広げてから移動する */
    var idx = 0;
    state.rides.forEach(function(r, ri){
      var d = new Date(r.a.startT);
      if(d.getFullYear() === parts[0] && d.getMonth() === parts[1] && ri + 1 > idx) idx = ri + 1;
    });
    if(idx > state.ridesShown) state.ridesShown = idx;
    renderRides();
    var el = $("m-" + parts[0] + "-" + parts[1]);
    if(el) el.scrollIntoView({ block: "start" });
  });
}


/* ---------- まとめ（全期間） ---------- */
function medianOf(arr){
  var v = arr.filter(function(x){ return x !== null && x !== undefined && isFinite(x); }).sort(function(a,b){ return a-b; });
  if(!v.length) return null;
  return v.length % 2 ? v[(v.length-1)/2] : (v[v.length/2-1]+v[v.length/2])/2;
}

/* 月別距離の折れ線（年ごとに比較） */
var MONTH_GREYS = ["#93a5b5","#aebccb","#c3cfdb","#d3dce5"];
var monthChartOff = {};
function monthlyChartHTML(years, ykeys){
  var W = 640, H = 320, padL = 52, padR = 14, padT = 14, padB = 38;
  var iw = W - padL - padR, ih = H - padT - padB;
  var series = ykeys.map(function(y, yi){
    var months = new Array(12).fill(0);
    years[y].forEach(function(r){ months[new Date(r.a.startT).getMonth()] += (r.a.distance||0)/1000; });
    var age = ykeys.length - 1 - yi;
    return { year: y, months: months, color: age === 0 ? "#0d6e69" : MONTH_GREYS[Math.min(age - 1, MONTH_GREYS.length - 1)] };
  });
  var maxV = 0;
  series.forEach(function(sr){ sr.months.forEach(function(v){ if(v > maxV) maxV = v; }); });
  maxV = Math.max(50, Math.ceil(maxV / 50) * 50);
  function X(m){ return padL + iw * m / 11; }
  function Y(v){ return padT + ih - ih * v / maxV; }
  var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="月別距離の折れ線グラフ">';
  for(var g = 0; g <= maxV; g += 50){
    svg += '<line x1="' + padL + '" y1="' + Y(g) + '" x2="' + (W-padR) + '" y2="' + Y(g) + '" style="stroke:var(--line)" stroke-width="1" opacity="0.7"/>' +
           '<text x="' + (padL-8) + '" y="' + (Y(g)+7) + '" text-anchor="end" font-size="20" style="fill:var(--sub)">' + g + '</text>';
  }
  for(var m = 0; m < 12; m++){
    svg += '<text x="' + X(m) + '" y="' + (H-10) + '" text-anchor="middle" font-size="20" style="fill:var(--sub)">' + (m+1) + '月</text>';
  }
  series.forEach(function(sr){
    if(monthChartOff[sr.year]) return;
    var isCur = sr.year === ykeys[ykeys.length-1];
    var pts = sr.months.map(function(v, m){ return X(m).toFixed(1) + "," + Y(v).toFixed(1); }).join(" ");
    svg += '<polyline points="' + pts + '" fill="none" stroke="' + sr.color + '" stroke-width="' + (isCur ? 4 : 2.5) + '" stroke-linejoin="round" stroke-linecap="round" opacity="' + (isCur ? 1 : 0.8) + '"/>';
    sr.months.forEach(function(v, m){
      if(v > 0){
        svg += '<circle cx="' + X(m).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="' + (isCur ? 5.5 : 4.5) + '" fill="' + sr.color + '"/>' +
          '<circle class="mhit" cx="' + X(m).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="17" fill="transparent" data-mread="' + sr.year + '年' + (m+1) + '月 ' + fmt1(v) + 'km"><title>' + sr.year + '年' + (m+1) + '月 ' + fmt1(v) + 'km</title></circle>';
      }
    });
  });
  svg += '</svg>';
  var legend = '<div class="mlegend">' + series.map(function(sr){
    var off = !!monthChartOff[sr.year];
    return '<button type="button" data-year="' + sr.year + '" aria-pressed="' + (off ? "false" : "true") + '"' + (off ? ' class="off"' : '') +
      '><span class="dot" style="background:' + sr.color + '"></span>' + sr.year + '年</button>';
  }).join("") + '</div>';
  return '<div class="mchart">' + svg + '<div class="mread" id="mread" aria-live="polite">点をタップすると、その月の距離が出ます</div>' + legend +
    '<p class="sum-note">年のボタンで表示・非表示を切り替えられます。</p></div>';
}

function renderSummary(){
  var root = $("view-summary");
  if(!state.rides.length){ root.innerHTML = emptyHTML(); wireEmpty(root); return; }
  var rides = state.rides.filter(function(r){ return (r.a.distance||0) >= 1000; });
  var asc = rides.slice().sort(function(x,y){ return x.a.startT - y.a.startT; });
  var totalKm = sumKm(rides);
  var totalH = rides.reduce(function(s,r){ return s + (r.a.timerTime||0); },0)/3600;
  var totalAsc = rides.reduce(function(s,r){ return s + (r.a.ascent||0); },0);
  var html = '<section><div class="sec-head"><h2>全期間のまとめ</h2></div>';
  /* 今年と昨年の同期間比較 */
  var nowD = new Date();
  function kmBetween(from, to){ return sumKm(rides.filter(function(r){ return r.a.startT >= from && r.a.startT < to; })); }
  var thisYearKm = kmBetween(new Date(nowD.getFullYear(),0,1).getTime(), nowD.getTime() + 86400000);
  var lastYearKm = kmBetween(new Date(nowD.getFullYear()-1,0,1).getTime(),
    new Date(nowD.getFullYear()-1, nowD.getMonth(), nowD.getDate()).getTime() + 86400000);
  var deltaKm = thisYearKm - lastYearKm;
  var deltaPct = lastYearKm > 0 ? deltaKm / lastYearKm * 100 : null;
  var deltaHTML = lastYearKm > 0
    ? '<span class="kpi-delta ' + (deltaKm >= 0 ? "up" : "down") + '">今年 ' + fmt1(thisYearKm) + 'km（昨年同期間比 ' +
      (deltaKm >= 0 ? "+" : "") + fmt1(deltaKm) + 'km' + (deltaPct !== null ? "・" + (deltaPct >= 0 ? "+" : "") + fmt1(deltaPct) + "%" : "") + '）</span>'
    : "";
  html += '<div class="card dash-card"><div class="hero-main">' +
    '<div class="hero-big"><span class="lab">総距離</span>' +
    '<span class="val num">' + fmtInt(totalKm) + '<small> km</small></span>' + deltaHTML + '</div>' +
    '<div class="hero-side">' +
    '<div class="hside"><span class="lab">走行時間</span><span class="val num">' + fmtInt(totalH) + '<small> 時間</small></span></div>' +
    '<div class="hside"><span class="lab">獲得標高</span><span class="val num">' + fmtInt(totalAsc) + '<small> m</small></span></div>' +
    '<div class="hside"><span class="lab">ライド</span><span class="val num">' + rides.length + '<small> 回</small></span></div>' +
    '</div></div></div>';
  /* 直近26週の活動ヒートマップ */
  var dayKm = {};
  rides.forEach(function(r){ var d = new Date(r.a.startT);
    var k = d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate();
    dayKm[k] = (dayKm[k] || 0) + (r.a.distance || 0) / 1000; });
  var heatMon = new Date(nowD); heatMon.setHours(0,0,0,0);
  heatMon.setDate(heatMon.getDate() - ((nowD.getDay() + 6) % 7) - 25 * 7);
  var heatCells = "";
  for(var hw = 0; hw < 26; hw++){
    for(var hd = 0; hd < 7; hd++){
      var hdate = new Date(heatMon); hdate.setDate(heatMon.getDate() + hw * 7 + hd);
      if(hdate > nowD){ heatCells += '<i style="visibility:hidden"></i>'; continue; }
      var hkm = dayKm[hdate.getFullYear() + "-" + hdate.getMonth() + "-" + hdate.getDate()] || 0;
      var lvl = hkm >= 60 ? "l3" : hkm >= 30 ? "l2" : hkm > 0 ? "l1" : "";
      heatCells += '<i class="' + lvl + '" title="' + (hdate.getMonth()+1) + "/" + hdate.getDate() + " " + fmt1(hkm) + 'km"></i>';
    }
  }
  html += '<div class="card dash-card"><h3 class="sum-h">直近26週の活動</h3>' +
    '<div class="heat" aria-label="直近26週の走行ヒートマップ">' + heatCells + '</div>' +
    '<div class="heat-legend">少 <i></i><i class="l1"></i><i class="l2"></i><i class="l3"></i> 多（60km以上）</div></div>';
  /* 年別 */
  var years = {};
  rides.forEach(function(r){ var y = new Date(r.a.startT).getFullYear(); (years[y] = years[y] || []).push(r); });
  var ykeys = Object.keys(years).sort();
  var maxKm = Math.max.apply(null, ykeys.map(function(y){ return sumKm(years[y]); }));
  html += '<div class="card dash-card"><h3 class="sum-h">月ごとの距離（年別）</h3>' + monthlyChartHTML(years, ykeys) + '</div>';
  html += '<div class="card dash-card"><h3 class="sum-h">年ごとの距離</h3>';
  ykeys.forEach(function(y){
    var km = sumKm(years[y]);
    html += '<div class="yrow"><span class="y">' + y + '</span><span class="bar"><span class="fill" style="width:' +
      Math.max(2, km/maxKm*100) + '%;' + (Number(y) === nowD.getFullYear() ? "background:var(--coral)" : "") + '"></span></span><span class="v num">' + years[y].length + '回・' + fmt1(km) + 'km</span></div>';
  });
  html += '</div>';
  /* マイルストーン */
  var cum = 0, miles = [];
  asc.forEach(function(r){ cum += (r.a.distance||0)/1000; while(cum >= (miles.length+1)*1000){ miles.push({km:(miles.length+1)*1000, d:new Date(r.a.startT)}); } });
  if(miles.length){
    html += '<div class="card dash-card"><h3 class="sum-h">累計の節目</h3><div class="miles">' + miles.map(function(m){
      return '<span class="mile">' + fmtInt(m.km) + 'km<br><small>' + m.d.getFullYear() + '/' + (m.d.getMonth()+1) + '/' + m.d.getDate() + '</small></span>';
    }).join("") + '</div></div>';
  }
  /* 記録 */
  function rec(label, r, val){
    if(!r) return "";
    var d = new Date(r.a.startT);
    return '<div class="rec-tile"><span class="k">' + label + '</span><span class="v num">' + val +
      ' <small>' + d.getFullYear() + '/' + (d.getMonth()+1) + '/' + d.getDate() + '</small></span></div>';
  }
  function bestBy(key, filter){
    var v = rides.filter(function(r){ return r.a[key] !== null && r.a[key] !== undefined && (!filter || filter(r)); });
    if(!v.length) return null;
    return v.reduce(function(m,r){ return r.a[key] > m.a[key] ? r : m; });
  }
  html += '<div class="card dash-card"><h3 class="sum-h">記録</h3><div class="rec-tiles">';
  html += rec("最長ライド", bestBy("distance"), fmtKm(bestBy("distance") ? bestBy("distance").a.distance : null) + " km");
  html += rec("最大のぼり", bestBy("ascent"), fmtInt(bestBy("ascent") ? bestBy("ascent").a.ascent : null) + " m");
  html += rec("最長走行時間", bestBy("timerTime"), fmtDur(bestBy("timerTime") ? bestBy("timerTime").a.timerTime : null));
  html += rec("最速の平均速度（20km以上）", bestBy("avgSpeed", function(r){ return r.a.distance >= 20000; }), fmt1(bestBy("avgSpeed", function(r){ return r.a.distance >= 20000; }) ? bestBy("avgSpeed", function(r){ return r.a.distance >= 20000; }).a.avgSpeed * 3.6 : null) + " km/h");
  html += rec("最大パワー", bestBy("maxPower"), fmtInt(bestBy("maxPower") ? bestBy("maxPower").a.maxPower : null) + " W");
  var f1 = rides.filter(function(r){ return r.a.fastest1km; });
  if(f1.length){
    var f1best = f1.reduce(function(m, r){ return r.a.fastest1km < m.a.fastest1km ? r : m; });
    html += rec("最速1km", f1best, fmtMinSec(f1best.a.fastest1km) + " <small>(" + fmt1(3600 / f1best.a.fastest1km) + " km/h)</small>");
  }
  /* 連続週 */
  var weekSet = {};
  rides.forEach(function(r){ var d = new Date(r.a.startT); var mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay()+6)%7)); weekSet[mon.getTime()] = true; });
  var wks = Object.keys(weekSet).map(Number).sort(function(a,b){ return a-b; });
  var bestStreak = 0, cur = 0;
  for(var i=0;i<wks.length;i++){ cur = (i && wks[i]-wks[i-1] === 7*86400000) ? cur+1 : 1; if(cur>bestStreak) bestStreak = cur; }
  html += '<div class="rec-tile"><span class="k">週連続ライド（最長）</span><span class="v num">' + bestStreak + ' <small>週</small></span></div>';
  html += '</div></div>';
  /* 定番コース */
  var courses = {};
  rides.forEach(function(r){
    var bucket = Math.round((r.a.distance/1000)/5)*5;
    var k = bucket;
    (courses[k] = courses[k] || []).push(r);
  });
  var ckeys = Object.keys(courses).sort(function(a,b){ return courses[b].length - courses[a].length; }).slice(0,5);
  html += '<div class="card dash-card"><h3 class="sum-h">よく走る距離帯</h3>';
  ckeys.forEach(function(k){
    var rs = courses[k];
    var avgSp = medianOf(rs.map(function(r){ return r.a.avgSpeed ? r.a.avgSpeed * 3.6 : null; }));
    html += '<div class="kv"><span class="k">約' + k + 'kmコース</span><span class="v num">' + rs.length + '回 <small>平均速度 ' + fmt1(avgSp) + ' km/h</small></span></div>';
  });
  /* 年ごとの調子 */
  html += '</div><div class="card dash-card"><h3 class="sum-h">年ごとの調子（中央値）</h3>';
  var oneSidedRides = rides.filter(function(r){ return r.a.oneSided; });
  if(oneSidedRides.length){
    var firstOne = oneSidedRides.slice().sort(function(x, y){ return x.a.startT - y.a.startT; })[0];
    var fd = new Date(firstOne.a.startT);
    html += '<p class="sum-note">片脚だけ記録されたライドが' + oneSidedRides.length + '本あります（最初の該当：' +
      fd.getFullYear() + '年' + (fd.getMonth()+1) + '月）。そのライドのパワーとNPは片脚分（およそ半分）なので、年ごとの比較ではこの点に注意してください。</p>';
  }
  html += '<div class="kv"><span class="k"></span><span class="v num"><small>NP / 平均心拍 / 平均速度</small></span></div>';
  ykeys.forEach(function(y){
    var rs = years[y];
    html += '<div class="kv"><span class="k">' + y + '年</span><span class="v num">' +
      fmtInt(medianOf(rs.map(function(r){ return r.a.np; }))) + ' W / ' +
      fmtInt(medianOf(rs.map(function(r){ return r.a.avgHr; }))) + ' bpm / ' +
      fmt1(medianOf(rs.map(function(r){ return r.a.avgSpeed ? r.a.avgSpeed * 3.6 : null; }))) + ' km/h</span></div>';
  });
  html += '</div><p class="sum-note">1km未満のテスト記録は集計から除いています。</p>';
  html += '</section>';
  root.innerHTML = html;
  Array.prototype.forEach.call(root.querySelectorAll(".mlegend button"), function(b){
    b.addEventListener("click", function(){
      var y = b.getAttribute("data-year");
      monthChartOff[y] = !monthChartOff[y];
      renderSummary();
    });
  });
  Array.prototype.forEach.call(root.querySelectorAll(".mhit"), function(c){
    c.addEventListener("click", function(){
      var rd = $("mread");
      if(rd) rd.textContent = c.getAttribute("data-mread");
    });
  });
}

/* ---------- カレンダー ---------- */
function renderCalendar(){
  var root = $("view-calendar");
  if(!state.calCursor){
    var base = state.rides.length ? new Date(state.rides[0].a.startT) : new Date();
    state.calCursor = { y: base.getFullYear(), m: base.getMonth() };
  }
  var y = state.calCursor.y, m = state.calCursor.m;
  var first = new Date(y, m, 1), days = new Date(y, m + 1, 0).getDate();
  var byDay = {};
  ridesInMonth(y, m).forEach(function(r){
    var d = new Date(r.a.startT).getDate();
    byDay[d] = (byDay[d] || 0) + (r.a.distance || 0) / 1000;
  });
  var today = new Date();
  var html = '<section><div class="cal-head"><h2>' + y + '年' + (m+1) + '月</h2>' +
    '<div class="cal-nav"><button type="button" id="calPrevY" aria-label="前の年">«</button>' +
    '<button type="button" id="calPrev" aria-label="前の月">‹</button>' +
    '<button type="button" class="cal-today" id="calToday">今月</button>' +
    '<button type="button" id="calNext" aria-label="次の月">›</button>' +
    '<button type="button" id="calNextY" aria-label="次の年">»</button></div></div>' +
    '<div class="card"><div class="cal-grid">' +
    DOW.map(function(d){ return '<div class="cal-dow">' + d + '</div>'; }).join("");
  for(var i = 0; i < first.getDay(); i++) html += '<span></span>';
  for(var day = 1; day <= days; day++){
    var km = byDay[day];
    var isToday = today.getFullYear() === y && today.getMonth() === m && today.getDate() === day;
    var sel = state.calSel === y + "-" + m + "-" + day;
    html += '<button type="button" class="cal-day' + (km ? " has" : "") + (isToday ? " today" : "") +
      (sel ? " sel" : "") + '" data-day="' + day + '"' + (km ? "" : " disabled") + '>' +
      '<span class="num">' + day + '</span>' +
      (km ? '<span class="km num">' + fmtInt(km) + 'km</span>' : '<span class="km">&nbsp;</span>') + '</button>';
  }
  html += '</div><p class="cap" style="margin:12px 0 0;font-size:12px;color:var(--sub)">走った日をタップすると、その日のライドが下に出ます。</p></div></section>';
  if(state.calSel){
    var parts = state.calSel.split("-").map(Number);
    var dayRides = state.rides.filter(function(r){
      var d = new Date(r.a.startT);
      return d.getFullYear() === parts[0] && d.getMonth() === parts[1] && d.getDate() === parts[2];
    });
    if(dayRides.length){
      html += '<section><div class="sec-head"><h2>' + (parts[1]+1) + '月' + parts[2] + '日のライド</h2></div>' +
        dayRides.map(function(r){ return rideCardHTML(r, false); }).join("") + '</section>';
    }
  }
  if(!state.rides.length) html += emptyHTML();
  root.innerHTML = html;
  wireRideCards(root); wireEmpty(root);
  $("calPrev").addEventListener("click", function(){
    var d = new Date(y, m - 1, 1); state.calCursor = { y: d.getFullYear(), m: d.getMonth() }; renderCalendar();
  });
  $("calNext").addEventListener("click", function(){
    var d = new Date(y, m + 1, 1); state.calCursor = { y: d.getFullYear(), m: d.getMonth() }; renderCalendar();
  });
  $("calPrevY").addEventListener("click", function(){ state.calCursor = { y: y - 1, m: m }; renderCalendar(); });
  $("calNextY").addEventListener("click", function(){ state.calCursor = { y: y + 1, m: m }; renderCalendar(); });
  $("calToday").addEventListener("click", function(){
    var n = new Date(); state.calCursor = { y: n.getFullYear(), m: n.getMonth() }; renderCalendar();
  });
  Array.prototype.forEach.call(root.querySelectorAll("[data-day]"), function(el){
    el.addEventListener("click", function(){
      state.calSel = y + "-" + m + "-" + el.getAttribute("data-day");
      renderCalendar();
    });
  });
}

/* ---------- チャート ---------- */
function bucketSeriesMax(recs, key, conv){
  var pts = recs.filter(function(r){ return isNum(r.dist) && isNum(r[key]); });
  if(pts.length < 2) return null;
  var maxD = pts[pts.length - 1].dist, N = 160, out = [];
  for(var i = 0; i < N; i++){
    var lo = maxD * i / N, hi = maxD * (i + 1) / N;
    var seg = pts.filter(function(r){ return r.dist >= lo && r.dist < hi; });
    if(!seg.length){ out.push(null); continue; }
    var v = Math.max.apply(null, seg.map(function(r){ return r[key]; }));
    out.push({ x: (lo + hi) / 2000, v: conv ? conv(v) : v });
  }
  return out;
}
function bucketSeries(recs, key, conv){
  var pts = recs.filter(function(r){ return isNum(r.dist) && isNum(r[key]); });
  if(pts.length < 2) return null;
  var maxD = pts[pts.length - 1].dist, N = 160, out = [];
  for(var i = 0; i < N; i++){
    var lo = maxD * i / N, hi = maxD * (i + 1) / N;
    var seg = pts.filter(function(r){ return r.dist >= lo && r.dist < hi; });
    if(!seg.length){ out.push(null); continue; }
    var v = seg.reduce(function(s,r){ return s + r[key]; }, 0) / seg.length;
    out.push({ x: (lo + hi) / 2000, v: conv ? conv(v) : v });
  }
  return out;
}
function chartScale(series, fill){
  var vals = series.filter(Boolean).map(function(p){ return p.v; });
  var mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals);
  var rawMx = mx;
  if(fill){ mn = Math.min(mn, mn - (mx - mn) * 0.15); }
  else { var pad = (mx - mn) * 0.12 || 1; mn -= pad; mx += pad; }
  var maxX = Math.max.apply(null, series.filter(Boolean).map(function(p){ return p.x; })) || 1;
  return { mn: mn, mx: mx, rawMx: rawMx, maxX: maxX };
}
function chartSVG(series, color, fill, unit, decimals){
  var vals = series.filter(Boolean).map(function(p){ return p.v; });
  if(!vals.length) return "";
  var W = 640, H = 230, padL = 8, padR = 8, padT = 34, padB = 38;
  var sc = chartScale(series, fill);
  function X(x){ return padL + x / sc.maxX * (W - padL - padR); }
  function Y(v){ return padT + (1 - (v - sc.mn) / (sc.mx - sc.mn)) * (H - padT - padB); }
  var d = "", started = false;
  series.forEach(function(p){
    if(!p){ started = false; return; }
    d += (started ? "L" : "M") + X(p.x).toFixed(1) + " " + Y(p.v).toFixed(1) + " ";
    started = true;
  });
  var area = "";
  if(fill){
    var first = series.filter(Boolean)[0], last = series.filter(Boolean).slice(-1)[0];
    area = '<path d="' + d + "L" + X(last.x).toFixed(1) + " " + (H - padB) + " L" + X(first.x).toFixed(1) + " " + (H - padB) +
      ' Z" fill="' + color + '" opacity="0.18"/>';
  }
  var ticks = [0, 0.25, 0.5, 0.75, 1].map(function(t){
    var x = sc.maxX * t;
    return '<text x="' + X(x) + '" y="' + (H - 10) + '" font-size="22" style="fill:var(--sub)" text-anchor="middle">' +
      (Math.round(x * 10) / 10) + (t === 1 ? " km" : "") + '</text>' +
      '<line x1="' + X(x) + '" y1="' + padT + '" x2="' + X(x) + '" y2="' + (H - padB) + '" style="stroke:var(--line)" opacity="0.7"/>';
  }).join("");
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" data-chart="1" data-unit="' + esc(unit) + '" data-dec="' + decimals +
    '" data-mn="' + sc.mn + '" data-mx="' + sc.mx + '" data-maxx="' + sc.maxX +
    '" tabindex="0" role="slider" aria-label="' + esc(unit) + 'のグラフ。左右キーで地点を動かせます" aria-valuemin="0" aria-valuemax="' + Math.round(sc.maxX * 10) / 10 + '" aria-valuenow="0">' +
    ticks + area +
    '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round"/>' +
    '<line class="cursor" x1="-10" y1="' + padT + '" x2="-10" y2="' + (H - padB) + '" stroke="' + color + '" stroke-width="1.8" stroke-dasharray="4 4"/>' +
    '<circle class="cdot" cx="-10" cy="-10" r="7" fill="' + color + '" stroke="#fff" stroke-width="2.4"/>' +
    '<text x="' + (W - padR) + '" y="24" font-size="24" font-weight="700" style="fill:var(--sub)" text-anchor="end">最大 ' +
      sc.rawMx.toFixed(decimals) + " " + esc(unit) + '</text></svg>';
}
function wireChart(box, series, onScrub){
  var svg = box.querySelector("svg[data-chart]");
  if(!svg) return;
  var out = box.querySelector(".scrub");
  var unit = svg.getAttribute("data-unit"), dec = +svg.getAttribute("data-dec");
  var mn = parseFloat(svg.getAttribute("data-mn")), mx = parseFloat(svg.getAttribute("data-mx"));
  var maxX = parseFloat(svg.getAttribute("data-maxx")) || 1;
  var curIdx = 0;
  function showIdx(idx){
    idx = Math.max(0, Math.min(series.length - 1, idx));
    var p = series[idx];
    while(!p && idx < series.length - 1) p = series[++idx];
    while(!p && idx > 0) p = series[--idx];
    if(!p) return;
    curIdx = idx;
    var vb = svg.viewBox.baseVal;
    var x = 8 + p.x / maxX * (vb.width - 16);
    var y = 34 + (1 - (p.v - mn) / (mx - mn)) * (vb.height - 72);
    var line = svg.querySelector(".cursor"), dot = svg.querySelector(".cdot");
    line.setAttribute("x1", x); line.setAttribute("x2", x);
    dot.setAttribute("cx", x); dot.setAttribute("cy", y);
    svg.setAttribute("aria-valuenow", Math.round(p.x * 10) / 10);
    svg.setAttribute("aria-valuetext", fmt1(p.x) + " km地点 " + p.v.toFixed(dec) + " " + unit);
    if(out) out.textContent = fmt1(p.x) + " km 地点　" + p.v.toFixed(dec) + " " + unit;
    if(onScrub) onScrub(p.x);
  }
  function handle(ev){
    var rect = svg.getBoundingClientRect();
    var cx = (ev.touches ? ev.touches[0].clientX : ev.clientX);
    var ratio = Math.min(1, Math.max(0, (cx - rect.left) / rect.width));
    showIdx(Math.round(ratio * (series.length - 1)));
  }
  svg.addEventListener("pointermove", handle);
  svg.addEventListener("pointerdown", handle);
  svg.addEventListener("keydown", function(ev){
    if(ev.key === "ArrowRight"){ showIdx(curIdx + 4); ev.preventDefault(); }
    else if(ev.key === "ArrowLeft"){ showIdx(curIdx - 4); ev.preventDefault(); }
    else if(ev.key === "Home"){ showIdx(0); ev.preventDefault(); }
    else if(ev.key === "End"){ showIdx(series.length - 1); ev.preventDefault(); }
  });
}

/* ---------- ライド詳細 ---------- */
var detailMap = null, detailMarker = null;
function openDetail(id){
  state.detailId = id;
  state._returnScroll = window.scrollY || 0;
  /* 先に画面を表示してから描画する。隠れたままだと地図の大きさが
     0として計算され、fitBoundsが最大ズームになってしまう */
  showView("detail");
  renderDetail();
  window.scrollTo(0, 0);
}

/* ---------- 詳細ダッシュボード用ヘルパー ---------- */
var PZ_LABELS = ["ゆっくり", "ほどほど", "しっかり", "きつい", "かなりきつい", "全力", "スプリント"];
var PZ_COLORS = ["#7fd1c8", "#35b5ac", "#12806f", "#c47a05", "#e07b2a", "#ff5a50", "#d63a30"];
var HZ_LABELS = ["ゆっくり", "ほどほど", "しっかり", "きつい", "全力"];
var HZ_COLORS = ["#7fb8d9", "#1f7ac0", "#6d4fc2", "#b83a6b", "#a31e4e"];
function fmtMinSec(sec){
  if(!sec) return "0分";
  var m = Math.round(sec / 60);
  if(m < 60) return m + "分";
  return Math.floor(m / 60) + "時間" + (m % 60 ? (m % 60) + "分" : "");
}
function zoneBarsHTML(zones, labels, colors){
  var total = zones.reduce(function(x, y){ return x + y; }, 0);
  if(!total) return "";
  var bar = '<div class="zonebar">' + zones.map(function(z, i){
    return z ? '<span style="flex:' + z + ';background:' + colors[i] + '"></span>' : "";
  }).join("") + '</div>';
  var rows = zones.map(function(z, i){
    if(!z) return "";
    var pct = Math.round(z / total * 100);
    return '<div class="zonerow"><span class="zdot" style="background:' + colors[i] + '"></span>' +
      '<span class="zlab">' + labels[i] + '</span>' +
      '<span class="ztime num">' + fmtMinSec(z) + '</span>' +
      '<span class="zpct num">' + pct + '%</span></div>';
  }).join("");
  return bar + rows;
}
function ifWord(v){
  if(v === null || v === undefined) return null;
  if(v < 0.75) return "かるい";
  if(v < 0.85) return "ほどほど";
  if(v < 0.95) return "しっかり";
  if(v < 1.05) return "きつい";
  return "かなりきつい";
}
function tssWord(v){
  if(v === null || v === undefined) return null;
  if(v < 50) return "かるい";
  if(v < 100) return "ほどほど";
  if(v < 200) return "しっかり";
  if(v < 300) return "きつい";
  return "かなりきつい";
}
function forceSVG(force, maxMag, color, label){
  /* 12点の力ベクトル: 0°=上、時計回り。接線方向（進む向き）と半径方向（外向き）を合成 */
  var cx = 60, cy = 60, R = 34;
  var s = '<svg viewBox="0 0 120 120" class="force-svg" role="img" aria-label="' + label + 'の力の向き">';
  s += '<circle cx="' + cx + '" cy="' + cy + '" r="' + R + '" fill="none" stroke="var(--line)" stroke-width="1.5" stroke-dasharray="3 3"/>';
  s += '<circle cx="' + cx + '" cy="' + cy + '" r="3" fill="var(--sub)"/>';
  s += '<text x="' + cx + '" y="12" text-anchor="middle" font-size="9" fill="var(--sub)">上</text>';
  s += '<text x="112" y="' + (cy + 3) + '" text-anchor="middle" font-size="9" fill="var(--sub)">前</text>';
  s += '<text x="' + cx + '" y="116" text-anchor="middle" font-size="9" fill="var(--sub)">下</text>';
  s += '<text x="8" y="' + (cy + 3) + '" text-anchor="middle" font-size="9" fill="var(--sub)">後</text>';
  for(var i = 0; i < 12; i++){
    var ang = i * 30 * Math.PI / 180;
    var rx = Math.sin(ang), ry = -Math.cos(ang); /* 半径方向（外向き） */
    var tx = Math.cos(ang), ty = Math.sin(ang);  /* 接線方向（進む向き） */
    var t = force.t[i] || 0, r = (force.r[i] || 0) * 8; /* 半径は目盛りが小さいので拡大 */
    var vx = tx * t + rx * r, vy = ty * t + ry * r;
    var mag = Math.sqrt(vx * vx + vy * vy);
    if(mag < 1) continue;
    var len = Math.min(26, mag / maxMag * 26);
    var ux = vx / mag, uy = vy / mag;
    var x1 = cx + rx * R, y1 = cy + ry * R;
    var x2 = x1 + ux * len, y2 = y1 + uy * len;
    s += '<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="' + color + '" stroke-width="2.4" stroke-linecap="round"/>';
    s += '<circle cx="' + x2.toFixed(1) + '" cy="' + y2.toFixed(1) + '" r="2.2" fill="' + color + '"/>';
  }
  s += '</svg>';
  return s;
}

function renderDetail(){
  var root = $("view-detail");
  var r = state.rides.filter(function(x){ return x.id === state.detailId; })[0];
  if(!r){ root.innerHTML = ""; return; }
  var a = r.a, recs = r.parsed.records;
  var eff = effortOf(a);
  var html = '<div class="backbar"><button type="button" id="backBtn" aria-label="戻る">‹</button>' +
    '<div><div class="when">' + fmtWhen(a.startT) + ' スタート</div>' +
    '<h2>' + fmtKm(a.distance) + ' km のライド</h2></div></div>';
  html += '<div id="map"></div>';
  html += '<div class="bigstats">' +
    bstat("#0d6e69", "走った距離", fmtKm(a.distance), "km", "") +
    bstat("#1f7ac0", "走った時間", fmtDur(a.timerTime), "", "休憩をのぞいた時間") +
    bstat("#c47a05", "平均の速さ", fmt1(a.avgSpeed ? a.avgSpeed * 3.6 : null), "km/h",
        "最高 " + fmt1(a.maxSpeed ? a.maxSpeed * 3.6 : null) + " km/h" +
        ((a.maxSpeedRaw && a.maxSpeed && (a.maxSpeedRaw - a.maxSpeed) * 3.6 >= 5)
          ? "（瞬間最大 " + fmt1(a.maxSpeedRaw * 3.6) + " は1秒の跳ねのため除く）" : "")) +
    bstat("#6d4fc2", "のぼった高さ", fmtInt(a.ascent), "m", "坂を全部あわせた高さ") +
    '</div>';

  /* 高さのグラフ */
  var altSeries = bucketSeries(recs, "alt", null);
  if(altSeries){
    html += '<section style="margin-top:6px"><div class="card mini"><h3>コースの高さ</h3>' +
      '<p class="cap">横が進んだ距離、縦が高さです。グラフをなぞると、地図の丸がその場所へ動きます。</p>' +
      '<div class="chartbox" id="altChart">' + chartSVG(altSeries, "#6d4fc2", true, "m", 0) +
      '<div class="scrub" aria-live="polite">グラフをなぞってみてください</div></div></div></section>';
  }

  /* がんばり度 */
  html += '<section><div class="card mini"><h3>がんばり度</h3>';
  if(a.np || a.tssVal){
    html += '<div class="effort">' + [1,2,3,4,5].map(function(i){
        return '<i class="' + (eff && i <= eff.level ? "on" : "") + '"></i>'; }).join("") + '</div>' +
      '<p class="cap" style="margin:0 0 8px;font-size:14px"><b style="color:var(--ink)">' +
      (tssWord(a.tssVal) || (eff ? eff.label : "")) + '</b> ライドでした</p>' +
      kv("実質の平均パワー（NP）", a.np ? fmtInt(a.np) + " <small>W</small>" : null) +
      kv("きつさ（IF）", a.ifVal ? (Math.round(a.ifVal * 100) / 100).toFixed(2) + " <small>（" + ifWord(a.ifVal) + "）</small>" : null) +
      kv("がんばりの量（TSS）", a.tssVal ? fmtInt(a.tssVal) + " <small>（" + tssWord(a.tssVal) + "）</small>" : null) +
      kv("平均パワー", a.avgPower ? fmtInt(a.avgPower) + " <small>W</small>" : null) +
      kv("最大パワー", a.maxPower ? fmtInt(a.maxPower) + " <small>W</small>" : null) +
      kv("平均ケイデンス", a.avgCad ? fmtInt(a.avgCad) + " <small>rpm（1分間の回転数）</small>" : null) +
      kv("平均心拍", a.avgHr ? fmtInt(a.avgHr) + " <small>bpm</small>" : null) +
      '<p class="cap" style="margin:8px 0 0">NPは坂や信号待ちの影響をならした「実質の平均」です。IFはFTP（' + a.ftp + 'W）に対するきつさ、TSSはきつさ×時間の合計です。</p>' +
      (a.oneSided ? '<p class="cap" style="margin:8px 0 0;color:var(--err)">このライドは' + (a.oneSided === 'left' ? '左' : '右') + 'のパワーが記録されていないため、パワー・NP・TSSは' + (a.oneSided === 'left' ? '右' : '左') + '脚分だけの値です。センサーが直ると数値が変わります。</p>' : '') +
      (a.dupSides ? '<p class="cap" style="margin:8px 0 0">このライドのパワーは片側の値を両側に写した記録のため、今のFTP（' + a.ftp + 'W）基準のIF・TSSは他のライドと比べられません。</p>' : '');
  } else if(eff){
    html += '<div class="effort">' + [1,2,3,4,5].map(function(i){
        return '<i class="' + (i <= eff.level ? "on" : "") + '"></i>'; }).join("") + '</div>' +
      '<p class="cap" style="margin:0;font-size:14px"><b style="color:var(--ink)">' + eff.label + '</b> ペースでした</p>';
  } else {
    html += '<p class="cap">パワーも速度も記録されていませんでした。</p>';
  }
  html += '</div></section>';

  /* 力の配分 */
  if(a.powerZones || a.hrZones){
    html += '<section><div class="grid2">';
    if(a.powerZones){
      html += '<div class="card mini"><h3>パワーの配分</h3>' +
        '<p class="cap">どの強さでどれくらい走ったかです（FTP ' + a.ftp + 'W 基準）。</p>' +
        zoneBarsHTML(a.powerZones, PZ_LABELS, PZ_COLORS) + '</div>';
    }
    if(a.hrZones){
      html += '<div class="card mini"><h3>心拍の配分</h3>' +
        '<p class="cap">心臓のきつさの配分です（最大心拍基準）。</p>' +
        zoneBarsHTML(a.hrZones, HZ_LABELS, HZ_COLORS) + '</div>';
    }
    html += '</div></section>';
  }

  /* ベストパワー */
  if(a.bestPower && a.bestPower.length){
    var bpMax = Math.max.apply(null, a.bestPower.map(function(b){ return b.watts; }).concat([1]));
    html += '<section><div class="card mini"><h3>ベストパワー</h3>' +
      '<p class="cap">その時間だけ出し続けられた一番大きなパワーです。</p>' +
      a.bestPower.map(function(b){
        return '<div class="mmp"><span class="mlab">' + b.label + '</span>' +
          '<span class="mbar"><i style="width:' + Math.max(2, b.watts / bpMax * 100) + '%"></i></span>' +
          '<span class="mval num">' + fmtInt(b.watts) + ' W</span></div>';
      }).join("") + '</div></section>';
  }

  /* ペダリング */
  if((a.avgBalR !== null && a.avgBalR !== undefined) || a.forceL || a.forceR || a.avgEffL || a.avgEffR){
    html += '<section><div class="card mini"><h3>ペダリング</h3>';
    if(a.avgBalR !== null && a.avgBalR !== undefined){
      var right = Math.round(a.avgBalR), left = 100 - right;
      html += '<p class="cap">ペダルを踏む力の左右の割合です。50：50に近いほど均等です。</p>' +
        '<div class="balcap"><span class="bl">左 ' + left + '%</span><span class="br">右 ' + right + '%</span></div>' +
        '<div class="balbar" role="img" aria-label="左' + left + '%、右' + right + '%">' +
        (left > 0 ? '<span class="l" style="flex:' + left + '"></span>' : '') +
        (right > 0 ? '<span class="r" style="flex:' + right + '"></span>' : '') + '</div>' +
        (a.oneSided ? '<p class="cap" style="color:var(--err)">このライドは' + (a.oneSided === 'left' ? '右' : '左') + '脚だけが記録されています。' + (a.oneSided === 'left' ? '左' : '右') + 'センサーの電池や接続を確認してみてください。</p>' : '') +
        (a.dupSides ? '<p class="cap">このライドは左右がまったく同じ値で記録されています。片側の値を両側に写した記録の可能性があり、50：50は実測ではありません。</p>' : '');
    }
    if(a.avgEffL || a.avgEffR){
      html += '<p class="cap" style="margin-top:12px">ペダリング効率は、踏んだ力のうち「進む向き」に使えた割合です。高いほど無駄が少ない踏み方です。</p>';
      if(a.avgEffL) html += '<div class="effrow"><span class="elab">左</span><span class="ebar"><i style="width:' + Math.min(100, a.avgEffL) + '%;background:#1f7ac0"></i></span><span class="eval num">' + fmt1(a.avgEffL) + '%</span></div>';
      if(a.avgEffR) html += '<div class="effrow"><span class="elab">右</span><span class="ebar"><i style="width:' + Math.min(100, a.avgEffR) + '%;background:#ff5a50"></i></span><span class="eval num">' + fmt1(a.avgEffR) + '%</span></div>';
    }
    if(a.forceL || a.forceR){
      var maxMag = 1;
      [a.forceL, a.forceR].forEach(function(f){
        if(!f) return;
        for(var i = 0; i < 12; i++){
          var m = Math.sqrt((f.t[i]||0)*(f.t[i]||0) + Math.pow((f.r[i]||0)*8, 2));
          if(m > maxMag) maxMag = m;
        }
      });
      html += '<p class="cap" style="margin-top:12px">力の向きです。円はペダルの回転（上が12時、前が3時）で、矢印が長く「進む向き」を向くほど効率のよい踏み方です。外向きの力は小さいため、見やすくするために拡大して描いています。</p>' +
        '<div class="force-wrap">' +
        (a.forceL ? '<div class="force-side">' + forceSVG(a.forceL, maxMag, "#1f7ac0", "左") + '<div class="force-lab">左</div></div>' : "") +
        (a.forceR ? '<div class="force-side">' + forceSVG(a.forceR, maxMag, "#ff5a50", "右") + '<div class="force-lab">右</div></div>' : "") +
        '</div>';
      if(!a.forceL && a.forceR) html += '<p class="cap">左の力は記録されていませんでした。</p>';
      if(a.forceL && !a.forceR) html += '<p class="cap">右の力は記録されていませんでした。</p>';
    }
    html += '</div></section>';
  }

  /* 推移グラフ */
  var metrics = [
    { key: "speed", label: "速さ", unit: "km/h", color: "#c47a05", dec: 1, conv: function(v){ return v * 3.6; } },
    { key: "power", label: "パワー", unit: "W", color: "#ff5a50", dec: 0, conv: null },
    { key: "hr", label: "心拍", unit: "bpm", color: "#b83a6b", dec: 0, conv: null },
    { key: "cad", label: "ケイデンス", unit: "rpm", color: "#1f7ac0", dec: 0, conv: null },
    { key: "eff", label: "ペダリング効率", unit: "%", color: "#12806f", dec: 0, conv: null }
  ].filter(function(mt){
    if(mt.key === "eff") return !!(a.effLSeries || a.effRSeries || a.effAnySeries);
    return recs.some(function(x){ return isNum(x[mt.key]); });
  });
  if(metrics.length){
    if(!metrics.some(function(mt){ return mt.key === state.chartMetric; })) state.chartMetric = metrics[0].key;
    html += '<section><div class="card mini"><h3>走っている間の変化</h3>' +
      '<p class="cap">見たいものを選んでください。グラフはなぞれます。</p>' +
      '<div class="chips">' + metrics.map(function(mt){
        var on = mt.key === state.chartMetric;
        return '<button type="button" class="chip' + (on ? " on" : "") +
          '" data-metric="' + mt.key + '" aria-pressed="' + (on ? "true" : "false") + '">' + mt.label + '</button>';
      }).join("") + '</div><div class="chartbox" id="metricChart"></div></div></section>';
  }

  /* その他の記録（上の4指標と重複しないものだけ） */
  html += '<section><div class="card mini"><h3>その他の記録</h3>' +
    kv("スタート", fmtWhen(a.startT)) +
    kv("くだり", fmtInt(a.descent) + " <small>m</small>") +
    (a.fastest1km ? kv("最速1km", fmtMinSec(a.fastest1km) + " <small>(" + fmt1(3600 / a.fastest1km) + " km/h)</small>") : "") +
    (a.maxCad ? kv("最大ケイデンス", fmtInt(a.maxCad) + " <small>rpm</small>") : "") +
    (a.calories ? kv("消費カロリー", fmtInt(a.calories) + " <small>kcal</small>") : "") +
    ((a.avgTemp !== null && a.avgTemp !== undefined) ? kv("平均気温", fmt1(a.avgTemp) + " <small>℃</small>") : "") +
    '</div></section>';

  root.innerHTML = html;
  $("backBtn").addEventListener("click", function(){ showView(state._prevView || "home", { restoreScroll: true }); });

  /* 地図 */
  var mapEl = $("map");
  var gps = recs.filter(function(x){ return isNum(x.lat) && isNum(x.lon); });
  if(detailMap){ try{ detailMap.remove(); }catch(e){} detailMap = null; detailMarker = null; }
  if(window.L && gps.length >= 2){
    var step = Math.max(1, Math.floor(gps.length / 900));
    var latlngs = gps.filter(function(_, i){ return i % step === 0; })
      .map(function(x){ return [x.lat, x.lon]; });
    detailMap = L.map(mapEl, { scrollWheelZoom: false });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      maxZoom: 19
    }).addTo(detailMap);
    var line = L.polyline(latlngs, { color: "#0d6e69", weight: 5, opacity: .9 }).addTo(detailMap);
    L.circleMarker(latlngs[0], { radius: 8, color: "#fff", weight: 2.5, fillColor: "#12806f", fillOpacity: 1 })
      .addTo(detailMap).bindTooltip("スタート");
    L.circleMarker(latlngs[latlngs.length - 1], { radius: 8, color: "#fff", weight: 2.5, fillColor: "#ff5a50", fillOpacity: 1 })
      .addTo(detailMap).bindTooltip("ゴール");
    detailMarker = L.circleMarker(latlngs[0], { radius: 9, color: "#fff", weight: 3, fillColor: "#c47a05", fillOpacity: 1 }).addTo(detailMap);
    var userMovedMap = false;
    mapEl.addEventListener("touchstart", function(){ userMovedMap = true; }, { passive: true });
    mapEl.addEventListener("mousedown", function(){ userMovedMap = true; });
    function fitWholeRoute(){
      if(!detailMap || userMovedMap) return;
      detailMap.invalidateSize();
      detailMap.fitBounds(line.getBounds(), { padding: [24, 24] });
    }
    detailMap.fitBounds(line.getBounds(), { padding: [24, 24] });
    /* レイアウト確定後にもう一度全体表示に合わせる（開いた直後は
       画面サイズが未確定のことがあるため） */
    requestAnimationFrame(fitWholeRoute);
    setTimeout(fitWholeRoute, 200);
    setTimeout(fitWholeRoute, 700);
  } else {
    mapEl.innerHTML = '<div class="fallback">' + thumbSVG(recs) + '</div>';
  }

  function moveMarker(km){
    if(!detailMap || !detailMarker) return;
    var target = km * 1000, best = null, bd = Infinity;
    gps.forEach(function(x){
      if(!isNum(x.dist)) return;
      var d = Math.abs(x.dist - target);
      if(d < bd){ bd = d; best = x; }
    });
    if(best) detailMarker.setLatLng([best.lat, best.lon]);
  }
  if(altSeries) wireChart($("altChart"), altSeries, moveMarker);

  function drawMetric(){
    var box = $("metricChart"); if(!box) return;
    var mt = metrics.filter(function(x){ return x.key === state.chartMetric; })[0];
    var series;
    if(mt.key === "eff"){
      var srcSeries = a.effAnySeries || a.effRSeries || a.effLSeries;
      var sideKey = a.effAnySeries ? null : (a.effRSeries ? "right_power" : "left_power");
      /* 踏んでいない間の効率0を混ぜるとグラフが0に張り付くため、その脚が
         踏んでいる間だけを残す */
      var effRecs = recs.map(function(r, i){
        var v = srcSeries ? srcSeries[i] : null;
        var pw = sideKey ? (r.dev ? r.dev[sideKey] : null) : r.power;
        if(isNum(pw) && pw <= 0) v = null;
        return { t: r.t, dist: r.dist, lat: r.lat, lon: r.lon, eff: v };
      });
      series = bucketSeries(effRecs, "eff", null);
    } else if (mt.key === "speed") {
      var sm = smoothedSpeedSeries(recs);
      var smRecs = recs.map(function (r, i) { return { t: r.t, dist: r.dist, lat: r.lat, lon: r.lon, speed: sm[i] }; });
      series = bucketSeriesMax(smRecs, "speed", mt.conv);
    } else {
      series = bucketSeries(recs, mt.key, mt.conv);
    }
    box.innerHTML = chartSVG(series, mt.color, false, mt.unit, mt.dec) +
      '<div class="scrub" aria-live="polite">グラフをなぞってみてください</div>';
    wireChart(box, series, moveMarker);
  }
  drawMetric();
  Array.prototype.forEach.call(root.querySelectorAll("[data-metric]"), function(el){
    el.addEventListener("click", function(){
      state.chartMetric = el.getAttribute("data-metric");
      Array.prototype.forEach.call(root.querySelectorAll("[data-metric]"), function(x){
        x.classList.toggle("on", x === el);
        x.setAttribute("aria-pressed", x === el ? "true" : "false");
      });
      drawMetric();
    });
  });
}
function bstat(color, lab, val, unit, note){
  return '<div class="bstat"><div class="lab"><span class="dotc" style="background:' + color + '"></span>' + lab + '</div>' +
    '<div class="val num">' + val + (unit ? ' <small>' + unit + '</small>' : '') + '</div>' +
    (note ? '<div class="note">' + note + '</div>' : '') + '</div>';
}
function kv(k, v){
  if(v === null || v === undefined) return "";
  return '<div class="kv"><span class="k">' + k + '</span><span class="v num">' + v + '</span></div>';
}

/* ---------- 設定 ---------- */
function renderSettings(){
  var cfg = readConfig();
  var origin = location.origin;
  $("view-settings").innerHTML =
  /* 日常の設定（設定済みの人が触る場所を先頭に） */
  '<section><div class="sec-head"><h2>日常の設定</h2></div>' +
  '<div class="card">' +
    '<div class="field"><label for="ftpInput">FTP（W）</label>' +
      '<input id="ftpInput" type="number" inputmode="numeric" min="1" value="' + cfg.ftp + '">' +
      '<div class="hint">1時間出し続けられるパワーの目安です。CA600の設定値（63W）を初期値にしています。がんばり度やパワーの配分の基準になります。</div></div>' +
    '<div class="field"><label for="maxHrInput">最大心拍（bpm）</label>' +
      '<input id="maxHrInput" type="number" inputmode="numeric" min="1" value="' + cfg.maxHr + '">' +
      '<div class="hint">心拍の配分の基準です。CA600の設定値（190）を初期値にしています。</div></div>' +
    '<div class="field"><label for="folderInput">読み込むフォルダ</label>' +
      '<input id="folderInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + esc(cfg.folder) + '">' +
      '<div class="hint">DriveのフォルダURLをそのまま貼っても大丈夫です。初期値は「ライドログ」フォルダです。</div></div>' +
    '<div class="field"><label for="cidInput">GoogleクライアントID</label>' +
      '<input id="cidInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="xxxx.apps.googleusercontent.com" value="' + esc(cfg.cid) + '">' +
      '<div class="hint">初期値として設定済みです。通常はこのまま「保存して読み込む」を押してください。別のクライアントIDを使う場合だけ書き換えてください。</div></div>' +
    '<button type="button" class="btn btn-main btn-block" id="saveCfg">保存して読み込む</button>' +
    '<div class="notice" style="margin-top:16px">読み込みは表示のためだけに使い、Driveの中身は変わりません。CA600やPCからの取り込みのときだけ、新しいライドのファイルが保存されます。クライアントIDは初期値として入っているので、端末が変わっても貼り直しは不要です。Googleログインだけ、各端末で1回ずつ行ってください。</div>' +
    '<div class="notice" style="margin-top:12px">初期値のクライアントIDとフォルダは、このアプリの所有者のものです。所有者から「テストユーザーに登録した」と連絡があった場合は、クライアントIDは初期値のままで大丈夫です。読み込むフォルダだけ、自分のDriveフォルダに変えてください。登録がない場合は、下の「初回セットアップガイド」で自分のクライアントIDを作成し、自分のDriveフォルダを設定してください。詳しくはリポジトリの使い方ガイド（GUIDE.md）を見てください。</div>' +
  '</div></section>' +

  '<section><div class="sec-head"><h2>端末内の保存データ</h2></div>' +
  '<div class="card"><p style="margin:0 0 10px;font-size:14px;line-height:1.8">読み込んだライドはこの端末に保存され、次回からは開いた瞬間に表示されます。Driveの確認は、新しいファイルと変わったファイルだけを読み込む差分方式です。表示がおかしいときは、下のボタンで保存データを消して読み直してください（Driveのファイルは消えません）。</p>' +
  '<p id="storageStatus" style="margin:0 0 14px;font-size:13px;line-height:1.8;color:var(--sub)">端末内データの保護：確認中…</p>' +
  '<button type="button" class="btn btn-sub btn-block" id="clearCache">保存データを消して読み直す</button></div></section>' +

  '<section><div class="sec-head"><h2>同期</h2></div>' +
  '<div class="card"><p style="margin:0 0 14px;font-size:14px;line-height:1.8">Driveの更新、CA600からの取り込み、PCモード、FITファイルの読み込みは、同期センターにまとめてあります。画面上部の状態行をタップしても開けます。</p>' +
  '<button type="button" class="btn btn-sub btn-block" id="openSyncSheet">同期センターを開く</button></div></section>' +

  /* 初回セットアップガイド（折りたたみ） */
  '<details class="guide"><summary>初回セットアップガイド</summary>' +
  '<section><div class="sec-head"><h2>1. ブラウザで開く</h2></div>' +
  '<div class="card">' +
    '<p style="margin:0 0 12px;line-height:1.8;font-size:14px">一度設定すれば、アプリを開くたびにDriveの「ライドログ」フォルダにあるFITファイルを全部読み込みます。</p>' +
    '<p style="margin:0;line-height:1.8;font-size:14px">設定は、<b>iPhoneではSafari</b>、<b>AndroidではChrome</b>でこのページを開いて行ってください。他のアプリの中のブラウザで開くと、ホーム画面への追加やログインがうまくいかないことがあります。設定が終わるまでは、同じブラウザのタブで進めてください。</p>' +
  '</div></section>' +

  '<section><div class="sec-head"><h2>2. クライアントID（初期値が入っています）</h2></div>' +
  '<div class="card"><ol class="steps">' +
    '<li>パソコンかスマホのブラウザで <b>Google Cloud Console</b>（console.cloud.google.com）を開き、Googleアカウントでログインします。</li>' +
    '<li>新しいプロジェクトを作ります（名前は「ライドログ」など何でもOK）。</li>' +
    '<li>「APIとサービス」→「ライブラリ」で <b>Google Drive API</b> を検索して<b>有効化</b>します。</li>' +
    '<li>「APIとサービス」→「OAuth同意画面」で、User Typeは「外部」、アプリ名と自分のメールアドレスを入れて保存します。テストユーザーに自分のGoogleアカウントを追加してください。あわせて「データアクセス（スコープ）」で <b>drive</b>（Google Driveの読み書き。CA600からのアップロードに使います）を追加してください。</li>' +
    '<li>「認証情報」→「認証情報を作成」→「OAuthクライアントID」→ 種類は「ウェブアプリケーション」。</li>' +
    '<li>「承認済みのJavaScript生成元」に、下のアドレスを追加します。<br><code>' + esc(origin) + '</code></li>' +
    '<li>「承認済みのリダイレクトURI」に、下のアドレスを追加します。<br><code>' + esc(origin + location.pathname) + '</code></li>' +
    '<li>作成すると表示される<b>クライアントID</b>をコピーして、上の「日常の設定」の欄に貼ってください。</li>' +
  '</ol></div></section>' +

  '<section><div class="sec-head"><h2>3. 「未確認アプリ」の警告が出たら</h2></div>' +
  '<div class="card"><p style="margin:0;line-height:1.8;font-size:14px">保存してログインするとき、Googleから「このアプリは確認されていません」という警告が出ることがあります。これは自分で作ったクライアントIDのためで、異常ではありません。画面左下の<b>「詳細」</b>をタップし、<b>「安全でないページに移動」</b>（アプリ名が表示される場合もあります）を選んで進んでください。</p></div></section>' +

  '<section><div class="sec-head"><h2>4. すぐエラーになるときは少し待つ</h2></div>' +
  '<div class="card"><p style="margin:0;line-height:1.8;font-size:14px">JavaScript生成元を登録した直後は、Google側に反映されるまで<b>数分かかることがあります</b>。生成元に関するエラーが出たら、登録したアドレスが上の表示と完全に同じか確認し、数分待ってからもう一度「保存して読み込む」を押してください。</p></div></section>' +

  '<section><div class="sec-head"><h2>5. 読み込めたらホーム画面に追加する</h2></div>' +
  '<div class="card">' +
    '<p style="margin:0 0 12px;line-height:1.8;font-size:14px"><b>先にホーム画面でライドが読み込まれることを確認してから</b>、ホーム画面に追加してください。確認前に追加すると、設定が終わっていないアイコンができてしまいます。</p>' +
    '<ol class="steps">' +
    '<li><b>iPhone（Safari）</b>：共有ボタン →「ホーム画面に追加」</li>' +
    '<li><b>Android（Chrome）</b>：右上の「︙」→「アプリをインストール」または「ホーム画面に追加」</li>' +
    '</ol>' +
    '<p style="font-size:13px;color:var(--sub);line-height:1.7;margin:10px 0 0">追加すると、アイコンから全画面で起動するアプリとして使えます。</p>' +
  '</div></section>' +

  '<section><div class="sec-head"><h2>6. iPhoneのアイコンからログインできないとき</h2></div>' +
  '<div class="card"><p style="margin:0;line-height:1.8;font-size:14px">iPhoneでホーム画面のアイコンから起動したとき、Googleログインが進まない・戻ってしまう場合は、<b>Safariのタブでこのページを開いて</b>「読み込む」を押してください。Safari側でログインできれば、そのまま通常どおり使えます。</p></div></section>' +
  '</details>' +

  '<p class="verfoot">ライドログ ' + APP_VERSION + '</p>';

  $("saveCfg").addEventListener("click", function(){
    var cid = $("cidInput").value.trim();
    var folder = extractFolderId($("folderInput").value) || DEFAULT_FOLDER;
    if(!cid){ toast("クライアントIDを入れてください"); return; }
    var ftp = parseInt($("ftpInput").value, 10), maxHr = parseInt($("maxHrInput").value, 10);
    writeConfig({ cid: cid, folder: folder, ftp: ftp > 0 ? ftp : 63, maxHr: maxHr > 0 ? maxHr : 190 });
    state.rides.forEach(function(r){ recomputeFtpFields(r); });
    state.token = null;
    toast("保存しました。Driveから読み込みます");
    showView("home");
    loadFromDrive(false);
  });
  $("openSyncSheet").addEventListener("click", openSyncSheet);
  ensurePersistentStorage();
  updateStorageStatus();
  $("clearCache").addEventListener("click", function(){
    if(!window.confirm("この端末に保存したライド表示データを消して、Driveから読み直します。Driveのファイルは消えません。よろしいですか？")) return;
    idbAll().then(function(entries){
      var chain = Promise.resolve();
      entries.forEach(function(e){ chain = chain.then(function(){ return idbDelete(e.key); }); });
      return chain;
    }).then(function(){
      state.rides = [];
      toast("保存データを消しました。Driveから読み直します");
      showView("home");
      loadFromDrive(false);
    });
  });
}

/* ---------- 画面切り替え ---------- */
function showView(view, opts){
  opts = opts || {};
  if(view !== "detail") state._prevView = view;
  state.view = view;
  ["home","rides","calendar","summary","detail","settings","pc"].forEach(function(v){
    $("view-" + v).classList.toggle("hidden", v !== view);
  });
  var hero = document.querySelector("header.hero");
  if(hero) hero.classList.toggle("compact", view !== "home");
  var currentTab = view === "detail" ? (state._prevView || "home") : (view === "pc" ? "settings" : view);
  var tabIndex = 0;
  Array.prototype.forEach.call(document.querySelectorAll("nav.tabs button"), function(b, i){
    var on = b.getAttribute("data-view") === currentTab;
    if(on) tabIndex = i;
    b.classList.toggle("on", on);
    if(on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  var ind = $("tabInd");
  if(ind) ind.style.transform = "translateX(calc(" + tabIndex + " * (100% + 2px)))";
  if(view === "rides" && state._ridesDirty) renderRides();
  if(view === "calendar") renderCalendar();
  if(view === "summary") renderSummary();
  if(view === "settings") renderSettings();
  if(view === "pc" && typeof renderPcMode === "function") renderPcMode();
  if(opts.restoreScroll){
    window.scrollTo(0, state._returnScroll || 0);
  } else if(!opts.keepScroll){
    var h = $("view-" + view).querySelector("h2");
    if(h){ h.setAttribute("tabindex", "-1"); h.focus({ preventScroll: true }); }
  }
}
function renderAll(){
  dedupeRides();
  renderHero(); renderHome();
  state._ridesDirty = true;
  if(state.view === "rides") renderRides();
  if(state.view === "calendar") renderCalendar();
  if(state.view === "summary") renderSummary();
  if(state.view === "detail") renderDetail();
}

/* ---------- 起動 ---------- */
document.addEventListener("DOMContentLoaded", function(){
  Array.prototype.forEach.call(document.querySelectorAll("nav.tabs button"), function(b){
    b.addEventListener("click", function(){ showView(b.getAttribute("data-view")); window.scrollTo(0,0); });
  });
  function syncAction(){
    if(!readConfig().cid){ showView("settings"); return; }
    loadFromDrive(false);
  }
  $("syncOpen").addEventListener("click", function(ev){ ev.stopPropagation(); openSyncSheet(); });
  $("statusline").addEventListener("click", openSyncSheet);
  $("sheetClose").addEventListener("click", closeSyncSheet);
  $("sheetBackdrop").addEventListener("click", closeSyncSheet);
  document.addEventListener("keydown", function(ev){
    if(ev.key === "Escape") closeSyncSheet();
  });
  $("sheetDrive").addEventListener("click", function(){ closeSyncSheet(); syncAction(); });
  $("sheetPc").addEventListener("click", function(){ closeSyncSheet(); showView("pc"); window.scrollTo(0, 0); });
  $("sheetFiles").addEventListener("click", function(){ closeSyncSheet(); $("fileInput").click(); });
  $("fileInput").addEventListener("change", function(ev){
    loadFiles(ev.target.files);
    ev.target.value = "";
  });
  var cameBack = handleAuthReturn();
  renderAll();
  loadCacheIntoState();
  /* 設定済みなら、開いた瞬間にDriveから自動読み込み */
  if(readConfig().cid){
    if(cameBack || storedToken()) loadFromDrive(true);
    else setSync("", "「同期」からDriveを読み込めます", "同期");
  }
});
