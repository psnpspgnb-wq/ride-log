"use strict";
/* CA600の.db（SQLite）→ FIT変換。
   変換仕様は実物のPioneer FIT（LOG_2026_12_12）と照合済み。 */
(function(){
  var FIT_EPOCH = 631065600;
  var CRC_TABLE = [0x0000,0xCC01,0xD801,0x1400,0xF001,0x3C00,0x2800,0xE401,0xA001,0x6C00,0x7800,0xB401,0x5000,0x9C01,0x8801,0x4400];
  function fitCrc(bytes, start, len){
    var crc = 0;
    for(var i = start; i < start + len; i++){
      var b = bytes[i];
      var tmp = CRC_TABLE[crc & 0xF];
      crc = (crc >> 4) & 0x0FFF;
      crc = crc ^ tmp ^ CRC_TABLE[b & 0xF];
      tmp = CRC_TABLE[crc & 0xF];
      crc = (crc >> 4) & 0x0FFF;
      crc = crc ^ tmp ^ CRC_TABLE[(b >> 4) & 0xF];
    }
    return crc;
  }

  function ByteWriter(){
    this.bytes = [];
  }
  ByteWriter.prototype.u8 = function(v){ this.bytes.push(v & 0xFF); };
  ByteWriter.prototype.u16 = function(v){ this.bytes.push(v & 0xFF, (v >> 8) & 0xFF); };
  ByteWriter.prototype.u32 = function(v){ this.bytes.push(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF); };
  ByteWriter.prototype.i32 = ByteWriter.prototype.u32;
  ByteWriter.prototype.s8 = ByteWriter.prototype.u8;
  ByteWriter.prototype.str = function(s){
    for(var i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xFF);
    this.bytes.push(0);
  };
  ByteWriter.prototype.def = function(local, globalNum, fields, devFields){
    this.u8(0x40 | local | (devFields && devFields.length ? 0x20 : 0));
    this.u8(0); /* reserved */
    this.u8(0); /* little endian */
    this.u16(globalNum);
    this.u8(fields.length);
    var self = this;
    fields.forEach(function(f){ self.u8(f[0]); self.u8(f[1]); self.u8(f[2]); });
    if(devFields && devFields.length){
      this.u8(devFields.length);
      devFields.forEach(function(f){ self.u8(f[0]); self.u8(f[1]); self.u8(0); /* developer_data_index 0 */ });
    }
  };
  ByteWriter.prototype.hdr = function(local){ this.u8(local); };

  function decodeTangential(b){
    if(!b || b.length < 11) return null;
    var out = [], bits = "";
    for(var i = 0; i < 11; i++){ var s2 = b[i].toString(2); while(s2.length < 8) s2 = "0" + s2; bits += s2; }
    for(var k = 0; k < 12; k++){
      var v = parseInt(bits.slice(k * 7, k * 7 + 7), 2);
      out.push(v >= 64 ? v - 128 : v);
    }
    return out;
  }
  function decodeRadial(b){
    if(!b || b.length < 6) return null;
    var out = [];
    for(var i = 0; i < 6; i++){
      var hi = (b[i] >> 4) & 0xF, lo = b[i] & 0xF;
      out.push(hi >= 8 ? hi - 16 : hi);
      out.push(lo >= 8 ? lo - 16 : lo);
    }
    return out;
  }

  /* rows: [id, gottimeMs, temp10, altMm, distM, lat1e7, lon1e7, speed100, accMm,
            lpower, rpower, lEff, rEff, hr, cadence, wotimeMs,
            lTangential, lRadial, rTangential, rRadial] */
  function convertRows(rows){
    if(!rows.length) throw new Error("記録がありません");
    var recs = [];
    var prevAlt = null, prevDist = null;
    var ascent = 0, descent = 0;
    var maxSpeed = 0, maxHr = 0, maxCad = 0, maxPow = 0;
    var sumSpeed = 0, sumHr = 0, nHr = 0, sumCad = 0, nCad = 0, sumCadPed = 0, nCadPed = 0, sumPow = 0, nPow = 0;
    var startLat = null, startLon = null, endLat = null, endLon = null;
    rows.forEach(function(r){
      var ts = Math.floor(r[1] / 1000) - FIT_EPOCH;
      var lat = (r[5] == null) ? 0x7FFFFFFF : Math.round(r[5] / 1e7 * Math.pow(2, 31) / 180);
      var lon = (r[6] == null) ? 0x7FFFFFFF : Math.round(r[6] / 1e7 * Math.pow(2, 31) / 180);
      var altM = (r[3] == null) ? null : r[3] / 1000;
      var alt = (altM == null) ? 0xFFFF : Math.max(0, Math.min(0xFFFE, Math.round((altM + 500) * 5)));
      var dist = (r[4] == null) ? 0xFFFFFFFF : Math.round(r[4] * 100);
      var temp = (r[2] == null) ? 0x7F : Math.round(r[2] / 10);
      var hr = (r[13] == null || r[13] === 0) ? 0xFF : Math.min(254, r[13]);
      var cad = (r[14] == null) ? 0xFF : Math.min(254, r[14]);
      var spd = (r[7] == null) ? 0xFFFF : Math.round(r[7] * 10); /* 1/100 m/s -> mm/s */
      var gpsAcc = (r[8] == null) ? 0xFF : Math.min(254, Math.round(r[8] / 1000));
      var lp = r[9] || 0, rp = r[10] || 0;
      var pow = (r[9] == null && r[10] == null) ? 0xFFFF : Math.min(0xFFFE, lp + rp);
      var bal = 0x80;
      if(lp + rp > 0) bal = 0x80 | Math.round(rp / (lp + rp) * 100);
      var grade = 0;
      if(altM != null && prevAlt != null && r[4] != null && prevDist != null){
        var dd = r[4] - prevDist;
        if(dd > 0){
          grade = Math.max(-32767, Math.min(32767, Math.round((altM - prevAlt) / dd * 10000)));
          if(altM > prevAlt) ascent += altM - prevAlt; else descent += prevAlt - altM;
        }
      }
      if(altM != null){ prevAlt = altM; }
      if(r[4] != null){ prevDist = r[4]; }
      if(r[7] != null){ sumSpeed += r[7] / 100; if(r[7] / 100 > maxSpeed) maxSpeed = r[7] / 100; }
      if(hr !== 0xFF){ sumHr += hr; nHr++; if(hr > maxHr) maxHr = hr; }
      if(cad !== 0xFF){ sumCad += cad; nCad++; if(cad > maxCad) maxCad = cad; if(cad > 0){ sumCadPed += cad; nCadPed++; } }
      if(pow !== 0xFFFF){ sumPow += pow; nPow++; if(pow > maxPow) maxPow = pow; }
      if(lat !== 0x7FFFFFFF){
        if(startLat == null){ startLat = lat; startLon = lon; }
        endLat = lat; endLon = lon;
      }
      recs.push({ ts: ts, lat: lat, lon: lon, alt: alt, dist: dist, temp: temp, hr: hr, cad: cad, spd: spd, gpsAcc: gpsAcc, pow: pow, bal: bal, grade: grade,
        effL: (r[11] == null ? 0xFF : Math.min(254, r[11])), effR: (r[12] == null ? 0xFF : Math.min(254, r[12])),
        powL: (r[9] == null ? 0xFFFF : Math.min(0xFFFE, r[9])), powR: (r[10] == null ? 0xFFFF : Math.min(0xFFFE, r[10])),
        tanL: decodeTangential(r[16]), radL: decodeRadial(r[17]),
        tanR: decodeTangential(r[18]), radR: decodeRadial(r[19]) });
    });
    var startTs = recs[0].ts, endTs = recs[recs.length - 1].ts;
    var elapsed = (rows[rows.length - 1][1] - rows[0][1]) / 1000;
    var timer = elapsed;
    var maxWo = 0;
    rows.forEach(function(r){ if(r[15] != null && r[15] > maxWo) maxWo = r[15]; });
    if(maxWo > 0) timer = maxWo / 1000;
    var totalDist = rows[rows.length - 1][4] || 0;
    var avgSpeed = recs.length ? sumSpeed / recs.length : 0;

    var w = new ByteWriter();
    /* file_id (0) */
    w.def(0, 0, [[0,1,2],[1,2,4],[2,2,4],[3,4,6],[4,4,6],[8,18,7]]);
    w.hdr(0); w.u8(4); w.u16(255); w.u16(0); w.u32(20261214); w.u32(startTs); w.str("PIONEER SGX-CA600");
    /* event (21): start */
    w.def(1, 21, [[253,4,6],[0,1,2],[1,1,2]]);
    w.hdr(1); w.u32(startTs); w.u8(0); w.u8(0);
    /* 開発者フィールド定義（ペダリング効率・左右パワー・12点の力） */
    w.def(6, 207, [[0,1,2],[3,1,2],[4,2,4]]);
    w.hdr(6); w.u8(0); w.u8(0); w.u16(100);
    var devDefs = [
      [0, 2, "left_efficiency", "%"], [1, 2, "right_efficiency", "%"],
      [2, 4, "left_power", "W"], [3, 4, "right_power", "W"],
      [4, 1, "left_tangential", ""], [5, 1, "left_radial", ""],
      [6, 1, "right_tangential", ""], [7, 1, "right_radial", ""]
    ];
    w.def(7, 206, [[0,1,2],[1,1,2],[2,1,2],[3,20,7],[8,4,7]]);
    devDefs.forEach(function(d){
      w.hdr(7); w.u8(0); w.u8(d[0]); w.u8(d[1]);
      var nm = d[2]; for(var i = 0; i < 20; i++) w.u8(i < nm.length ? nm.charCodeAt(i) : 0);
      var un = d[3]; for(var j = 0; j < 4; j++) w.u8(j < un.length ? un.charCodeAt(j) : 0);
    });
    /* record (20) */
    w.def(2, 20, [[253,4,6],[0,4,5],[1,4,5],[2,2,4],[31,1,2],[5,4,6],[13,1,1],[3,1,2],[4,1,2],[6,2,4],[9,2,3],[7,2,4],[30,1,2]],
      [[0,1],[1,1],[2,2],[3,2],[4,12],[5,12],[6,12],[7,12]]);
    function writeVec(v){
      for(var i = 0; i < 12; i++) w.s8(v ? v[i] : 0x7F);
    }
    recs.forEach(function(r){
      w.hdr(2);
      w.u32(r.ts); w.i32(r.lat); w.i32(r.lon); w.u16(r.alt); w.u8(r.gpsAcc);
      w.u32(r.dist); w.s8(r.temp); w.u8(r.hr); w.u8(r.cad); w.u16(r.spd);
      w.u16(r.grade & 0xFFFF); w.u16(r.pow); w.u8(r.bal);
      w.u8(r.effL); w.u8(r.effR); w.u16(r.powL); w.u16(r.powR);
      writeVec(r.tanL); writeVec(r.radL); writeVec(r.tanR); writeVec(r.radR);
    });
    /* event: stop_all */
    w.hdr(1); w.u32(endTs); w.u8(0); w.u8(4);
    /* lap (19) */
    w.def(3, 19, [[253,4,6],[2,4,6],[7,4,6],[8,4,6],[9,4,6],[13,2,4],[14,2,4],[15,1,2],[16,1,2],[17,1,2],[18,1,2],[19,2,4],[20,2,4],[21,2,4],[22,2,4],[3,4,5],[4,4,5],[5,4,5],[6,4,5]]);
    w.hdr(3);
    w.u32(endTs); w.u32(startTs);
    w.u32(Math.round(elapsed * 1000)); w.u32(Math.round(timer * 1000));
    w.u32(Math.round(totalDist * 100));
    w.u16(Math.round(avgSpeed * 1000)); w.u16(Math.round(maxSpeed * 1000));
    w.u8(nHr ? Math.round(sumHr / nHr) : 0xFF); w.u8(maxHr || 0xFF);
    w.u8(nCadPed ? Math.floor(sumCadPed / nCadPed) : 0xFF); w.u8(maxCad || 0xFF);
    w.u16(nPow ? Math.round(sumPow / nPow) : 0xFFFF); w.u16(maxPow || 0xFFFF);
    w.u16(Math.round(ascent)); w.u16(Math.round(descent));
    w.i32(startLat == null ? 0x7FFFFFFF : startLat); w.i32(startLon == null ? 0x7FFFFFFF : startLon);
    w.i32(endLat == null ? 0x7FFFFFFF : endLat); w.i32(endLon == null ? 0x7FFFFFFF : endLon);
    /* session (18) */
    w.def(4, 18, [[253,4,6],[2,4,6],[7,4,6],[8,4,6],[9,4,6],[14,2,4],[15,2,4],[16,1,2],[17,1,2],[18,1,2],[19,1,2],[20,2,4],[21,2,4],[22,2,4],[23,2,4],[5,1,2],[6,1,2],[25,2,4],[26,2,4],[3,4,5],[4,4,5],[38,4,5],[39,4,5]]);
    w.hdr(4);
    w.u32(endTs); w.u32(startTs);
    w.u32(Math.round(elapsed * 1000)); w.u32(Math.round(timer * 1000));
    w.u32(Math.round(totalDist * 100));
    w.u16(Math.round(avgSpeed * 1000)); w.u16(Math.round(maxSpeed * 1000));
    w.u8(nHr ? Math.round(sumHr / nHr) : 0xFF); w.u8(maxHr || 0xFF);
    w.u8(nCadPed ? Math.floor(sumCadPed / nCadPed) : 0xFF); w.u8(maxCad || 0xFF);
    w.u16(nPow ? Math.round(sumPow / nPow) : 0xFFFF); w.u16(maxPow || 0xFFFF);
    w.u16(Math.round(ascent)); w.u16(Math.round(descent));
    w.u8(2); w.u8(0); /* sport cycling, sub_sport generic */
    w.u16(1); w.u16(0); /* num_laps, first_lap_index */
    w.i32(startLat == null ? 0x7FFFFFFF : startLat); w.i32(startLon == null ? 0x7FFFFFFF : startLon);
    w.i32(endLat == null ? 0x7FFFFFFF : endLat); w.i32(endLon == null ? 0x7FFFFFFF : endLon);
    /* activity (34) */
    w.def(5, 34, [[253,4,6],[0,4,6],[1,2,4],[2,1,2],[3,1,2],[4,1,2]]);
    w.hdr(5);
    w.u32(endTs); w.u32(Math.round(timer * 1000)); w.u16(1); w.u8(0); w.u8(26); w.u8(1);

    var body = new Uint8Array(w.bytes);
    var header = new Uint8Array(14);
    header[0] = 14; header[1] = 32; /* protocol 2.0 */
    header[2] = 0x0A; header[3] = 0x08; /* profile 2058 */
    header[4] = body.length & 0xFF; header[5] = (body.length >> 8) & 0xFF;
    header[6] = (body.length >> 16) & 0xFF; header[7] = (body.length >> 24) & 0xFF;
    header[8] = 0x2E; header[9] = 0x46; header[10] = 0x49; header[11] = 0x54; /* .FIT */
    var hcrc = fitCrc(header, 0, 12);
    header[12] = hcrc & 0xFF; header[13] = (hcrc >> 8) & 0xFF;
    var out = new Uint8Array(14 + body.length + 2);
    out.set(header, 0); out.set(body, 14);
    var crc = fitCrc(out, 0, 14 + body.length);
    out[14 + body.length] = crc & 0xFF; out[15 + body.length] = (crc >> 8) & 0xFF;
    return out;
  }

  /* SQLite（.db）→ 行データ → FIT。sql.jsは初回だけ読み込む */
  var sqlReady = null;
  function loadSql(){
    if(sqlReady) return sqlReady;
    sqlReady = new Promise(function(resolve, reject){
      var sc = document.createElement("script");
      sc.src = "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.js";
      sc.onload = function(){
        window.initSqlJs({ locateFile: function(f){ return "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/" + f; } })
          .then(resolve, reject);
      };
      sc.onerror = function(){ reject(new Error("変換プログラムの読み込みに失敗しました")); };
      document.head.appendChild(sc);
    });
    return sqlReady;
  }
  function convertDb(bytes){
    return loadSql().then(function(SQL){
      var db = new SQL.Database(bytes);
      try{
        var res = db.exec(
          "SELECT c._id, c.gottime, c.temperature, c.altitude, c.wodistance," +
          " g.latitude, g.longitude, g.speed_gps, g.accuracy," +
          " p.lpower, p.rpower, p.l_efficiency, p.r_efficiency," +
          " h.heartrate, cd.cadence, c.wotime," +
          " p.l_tangential, p.l_radial, p.r_tangential, p.r_radial" +
          " FROM cycleprimarydata c" +
          " LEFT JOIN gpsdata g ON g.record_id = c._id" +
          " LEFT JOIN pedalingsensor p ON p.record_id = c._id" +
          " LEFT JOIN antheartrate h ON h.record_id = c._id" +
          " LEFT JOIN antcadence cd ON cd.record_id = c._id" +
          " ORDER BY c._id"
        );
        if(!res.length || !res[0].values.length) throw new Error("ライドの記録が読み取れませんでした");
        return convertRows(res[0].values);
      } finally {
        db.close();
      }
    });
  }

  var api = { convertRows: convertRows, convertDb: convertDb };
  if(typeof module !== "undefined" && module.exports) module.exports = api;
  if(typeof window !== "undefined") window.DbToFit = api;
})();
