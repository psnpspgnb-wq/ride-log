
"use strict";
    var FIT_EPOCH_OFFSET = 631065600; /* 1989-12-31 UTC → Unix epoch の差（秒） */

    var BASE_TYPES = {
      0:  { size: 1, kind: 'uint',   invalid: 0xFF },               /* enum */
      1:  { size: 1, kind: 'sint',   invalid: 0x7F },               /* sint8 */
      2:  { size: 1, kind: 'uint',   invalid: 0xFF },               /* uint8 */
      3:  { size: 2, kind: 'sint',   invalid: 0x7FFF },             /* sint16 */
      4:  { size: 2, kind: 'uint',   invalid: 0xFFFF },             /* uint16 */
      5:  { size: 4, kind: 'sint',   invalid: 0x7FFFFFFF },         /* sint32 */
      6:  { size: 4, kind: 'uint',   invalid: 0xFFFFFFFF },         /* uint32 */
      7:  { size: 1, kind: 'string', invalid: 0 },                  /* string */
      8:  { size: 4, kind: 'float',  invalid: 0xFFFFFFFF },         /* float32 */
      9:  { size: 8, kind: 'float',  invalid: -1 },                 /* float64 */
      10: { size: 1, kind: 'uint',   invalid: 0 },                  /* uint8z */
      11: { size: 2, kind: 'uint',   invalid: 0 },                  /* uint16z */
      12: { size: 4, kind: 'uint',   invalid: 0 },                  /* uint32z */
      13: { size: 1, kind: 'uint',   invalid: 0xFF },               /* byte */
      14: { size: 8, kind: 'sint64', invalid: 0 },                  /* sint64 */
      15: { size: 8, kind: 'uint64', invalid: 0 },                  /* uint64 */
      16: { size: 8, kind: 'uint64', invalid: 0 }                   /* uint64z */
    };

    /* 既知フィールドのプロファイル: [名前, スケール, オフセット] / 'date' / 'sc'(semicircles) */
    var FIELD_PROFILES = {
      20: { /* record */
        253: ['timestamp', 'date'], 0: ['position_lat', 'sc'], 1: ['position_long', 'sc'],
        2: ['altitude', 5, 500], 3: ['heart_rate'], 4: ['cadence'], 5: ['distance', 100],
        6: ['speed', 1000], 7: ['power'], 13: ['temperature'],
        30: ['left_right_balance'], 33: ['left_torque_effectiveness', 2],
        34: ['right_torque_effectiveness', 2], 35: ['left_pedal_smoothness', 2],
        36: ['right_pedal_smoothness', 2], 37: ['combined_pedal_smoothness', 2],
        73: ['enhanced_speed', 1000], 78: ['enhanced_altitude', 5, 500]
      },
      19: { /* lap */
        253: ['timestamp', 'date'], 2: ['start_time', 'date'],
        7: ['total_elapsed_time', 1000], 8: ['total_timer_time', 1000],
        9: ['total_distance', 100], 11: ['total_calories'],
        13: ['avg_speed', 1000], 14: ['max_speed', 1000],
        15: ['avg_heart_rate'], 16: ['max_heart_rate'],
        17: ['avg_cadence'], 18: ['max_cadence'],
        19: ['avg_power'], 20: ['max_power'],
        21: ['total_ascent'], 22: ['total_descent'],
        33: ['normalized_power'], 36: ['left_right_balance']
      },
      18: { /* session */
        253: ['timestamp', 'date'], 2: ['start_time', 'date'],
        7: ['total_elapsed_time', 1000], 8: ['total_timer_time', 1000],
        9: ['total_distance', 100], 11: ['total_calories'],
        14: ['avg_speed', 1000], 15: ['max_speed', 1000],
        16: ['avg_heart_rate'], 17: ['max_heart_rate'],
        18: ['avg_cadence'], 19: ['max_cadence'],
        20: ['avg_power'], 21: ['max_power'],
        22: ['total_ascent'], 23: ['total_descent'],
        34: ['normalized_power'], 35: ['training_stress_score', 10],
        36: ['intensity_factor', 1000], 37: ['left_right_balance'],
        41: ['avg_left_torque_effectiveness', 2], 42: ['avg_right_torque_effectiveness', 2],
        43: ['avg_left_pedal_smoothness', 2], 44: ['avg_right_pedal_smoothness', 2],
        45: ['avg_combined_pedal_smoothness', 2]
      },
      0: { 0: ['type'], 1: ['manufacturer'], 2: ['product'], 3: ['serial_number'], 4: ['time_created', 'date'], 5: ['number'] },
      206: { 0: ['developer_data_index'], 1: ['field_definition_number'], 2: ['fit_base_type_id'], 3: ['field_name'], 8: ['units'], 10: ['native_field_num'], 14: ['native_message_num'] },
      207: { 0: ['developer_data_index'], 3: ['application_id'], 4: ['manufacturer_id'], 5: ['developer_data_id'] }
    };

    function fitCRC(bytes, start, end) {
      var table = [0x0000,0xCC01,0xD801,0x1400,0xF001,0x3C00,0x2800,0xE401,
                   0xA001,0x6C00,0x7800,0xB401,0x5000,0x9C01,0x8801,0x4400];
      var crc = 0;
      for (var i = start; i < end; i++) {
        var b = bytes[i];
        var tmp = table[crc & 0xF];
        crc = (crc >> 4) & 0x0FFF;
        crc = crc ^ tmp ^ table[b & 0xF];
        tmp = table[crc & 0xF];
        crc = (crc >> 4) & 0x0FFF;
        crc = crc ^ tmp ^ table[(b >> 4) & 0xF];
      }
      return crc;
    }

    function readRawValue(dv, u8, pos, baseId, size, little) {
      var info = BASE_TYPES[baseId];
      if (!info) return { value: null, pos: pos + size };
      if (info.kind === 'string') {
        var bytes = [];
        for (var i = 0; i < size; i++) {
          var c = u8[pos + i];
          if (c === 0) break;
          bytes.push(c);
        }
        var str = '';
        try { str = new TextDecoder('utf-8').decode(new Uint8Array(bytes)); }
        catch (e) { for (var j = 0; j < bytes.length; j++) str += String.fromCharCode(bytes[j]); }
        return { value: str, pos: pos + size };
      }
      var count = Math.max(1, Math.floor(size / info.size));
      var vals = [];
      for (var k = 0; k < count; k++) {
        var p = pos + k * info.size;
        var v = null;
        try {
          if (info.kind === 'uint') {
            if (info.size === 1) v = dv.getUint8(p);
            else if (info.size === 2) v = dv.getUint16(p, little);
            else v = dv.getUint32(p, little);
            if (v === info.invalid) v = null;
          } else if (info.kind === 'sint') {
            if (info.size === 1) v = dv.getInt8(p);
            else if (info.size === 2) v = dv.getInt16(p, little);
            else v = dv.getInt32(p, little);
            if (v === info.invalid) v = null;
          } else if (info.kind === 'float') {
            if (info.size === 4) {
              if (dv.getUint32(p, little) === 0xFFFFFFFF) v = null;
              else v = dv.getFloat32(p, little);
            } else {
              v = dv.getFloat64(p, little);
              if (isNaN(v)) v = null;
            }
          } else if (info.kind === 'sint64') {
            var b64 = dv.getBigInt64(p, little);
            v = (b64 === 0x7FFFFFFFFFFFFFFFn) ? null : Number(b64);
          } else if (info.kind === 'uint64') {
            var u64 = dv.getBigUint64(p, little);
            v = (u64 === 0xFFFFFFFFFFFFFFFFn) ? null : Number(u64);
          }
        } catch (e) { v = null; }
        vals.push(v);
      }
      if (count === 1) return { value: vals[0], pos: pos + size };
      var hasAny = vals.some(function (x) { return x !== null; });
      return { value: hasAny ? vals : null, pos: pos + size };
    }

    function applyProfile(globalNum, fieldNum, value) {
      if (value === null || value === undefined) return null;
      var prof = FIELD_PROFILES[globalNum];
      var entry = prof ? prof[fieldNum] : null;
      if (!entry) return value;
      var conv = function (v) {
        if (v === null) return null;
        if (entry[1] === 'date') return (v + FIT_EPOCH_OFFSET) * 1000;
        if (entry[1] === 'sc') return v * (180 / 2147483648);
        if (typeof entry[1] === 'number') return v / entry[1] - (entry[2] || 0);
        return v;
      };
      return Array.isArray(value) ? value.map(conv) : conv(value);
    }

    function parseFIT(arrayBuffer) {
      var dv = new DataView(arrayBuffer);
      var u8 = new Uint8Array(arrayBuffer);
      if (arrayBuffer.byteLength < 12) throw new Error('ファイルが小さすぎてFIT形式として読めません。');
      var headerSize = u8[0];
      if (headerSize !== 12 && headerSize !== 14) throw new Error('FITヘッダーの形式が想定と異なります。');
      var sig = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
      if (sig !== '.FIT') throw new Error('FITファイルではありません（「.FIT」の署名が見つかりません）。サイコンからFIT形式で書き出したファイルを選んでください。');
      var dataSize = dv.getUint32(4, true);
      var dataEnd = headerSize + dataSize;
      if (dataEnd > arrayBuffer.byteLength) dataEnd = arrayBuffer.byteLength;

      var defs = {};            /* localType -> definition */
      var messages = {};        /* globalNum -> [ {fields, devRaw} ] */
      var lastTimestamp = null; /* 圧縮タイムスタンプ用（FIT秒） */
      var pos = headerSize;

      function pushMessage(globalNum, msg) {
        if (!messages[globalNum]) messages[globalNum] = [];
        messages[globalNum].push(msg);
      }

      while (pos < dataEnd) {
        var header = u8[pos]; pos++;
        if (header & 0x80) {
          /* 圧縮タイムスタンプヘッダー付きデータメッセージ */
          var localC = (header >> 5) & 0x03;
          var offset5 = header & 0x1F;
          var defC = defs[localC];
          if (!defC) break;
          var resC = readDataMessage(dv, u8, pos, defC);
          pos = resC.pos;
          if (lastTimestamp !== null) {
            var delta = (offset5 - (lastTimestamp & 0x1F) + 32) % 32;
            lastTimestamp = lastTimestamp + delta;
            if (resC.msg.fields[253] === undefined || resC.msg.fields[253] === null) {
              resC.msg.fields[253] = (lastTimestamp + FIT_EPOCH_OFFSET) * 1000;
            }
          }
          pushMessage(defC.globalNum, resC.msg);
        } else if (header & 0x40) {
          /* 定義メッセージ */
          var localD = header & 0x0F;
          var hasDev = (header & 0x20) !== 0;
          pos++; /* reserved */
          var arch = u8[pos]; pos++;
          var little = arch === 0;
          var globalNum = dv.getUint16(pos, little); pos += 2;
          var numFields = u8[pos]; pos++;
          var fields = [];
          for (var i = 0; i < numFields; i++) {
            fields.push({ num: u8[pos], size: u8[pos + 1], base: u8[pos + 2] & 0x1F });
            pos += 3;
          }
          var devFields = [];
          if (hasDev) {
            var numDev = u8[pos]; pos++;
            for (var d = 0; d < numDev; d++) {
              devFields.push({ num: u8[pos], size: u8[pos + 1], devIdx: u8[pos + 2] });
              pos += 3;
            }
          }
          defs[localD] = { globalNum: globalNum, little: little, fields: fields, devFields: devFields };
        } else {
          /* 通常データメッセージ */
          var localN = header & 0x0F;
          var defN = defs[localN];
          if (!defN) break;
          var resN = readDataMessage(dv, u8, pos, defN);
          pos = resN.pos;
          if (defN.globalNum === 20 || defN.fields.some(function (f) { return f.num === 253; })) {
            var rawTs = resN.msg.rawTimestamp;
            if (typeof rawTs === 'number') lastTimestamp = rawTs;
          }
          pushMessage(defN.globalNum, resN.msg);
        }
      }

      function readDataMessage(dv2, u82, startPos, def) {
        var p = startPos;
        var msg = { fields: {}, devRaw: [], rawTimestamp: null };
        for (var i = 0; i < def.fields.length; i++) {
          var f = def.fields[i];
          var r = readRawValue(dv2, u82, p, f.base, f.size, def.little);
          p = r.pos;
          if (f.num === 253 && typeof r.value === 'number') msg.rawTimestamp = r.value;
          msg.fields[f.num] = applyProfile(def.globalNum, f.num, r.value);
        }
        for (var j = 0; j < def.devFields.length; j++) {
          var df = def.devFields[j];
          var bytes = new Uint8Array(arrayBuffer.slice(p, p + df.size));
          msg.devRaw.push({ devIdx: df.devIdx, num: df.num, size: df.size, bytes: bytes });
          p += df.size;
        }
        return { msg: msg, pos: p };
      }

      /* 開発者フィールドの名前解決（field_description: global 206） */
      var devDesc = {};
      (messages[206] || []).forEach(function (m) {
        var f = m.fields;
        var idx = f[0], num = f[1];
        if (typeof idx === 'number' && typeof num === 'number') {
          devDesc[idx + ':' + num] = {
            base: (typeof f[2] === 'number') ? (f[2] & 0x1F) : 13,
            name: (typeof f[3] === 'string' && f[3]) ? f[3] : ('dev_' + idx + '_' + num),
            units: (typeof f[8] === 'string') ? f[8] : ''
          };
        }
      });

      function decodeDev(msg) {
        var out = {};
        msg.devRaw.forEach(function (dr) {
          var desc = devDesc[dr.devIdx + ':' + dr.num];
          var base = desc ? desc.base : 13;
          var name = desc ? desc.name : ('dev_' + dr.devIdx + '_' + dr.num);
          var sub = new DataView(dr.bytes.buffer, dr.bytes.byteOffset, dr.bytes.byteLength);
          var r = readRawValue(sub, dr.bytes, 0, base, dr.size, true);
          out[name] = r.value;
        });
        return out;
      }

      /* record の正規化 */
      var records = [];
      (messages[20] || []).forEach(function (m) {
        var f = m.fields;
        var rec = {
          t: (typeof f[253] === 'number') ? f[253] : null,
          lat: (typeof f[0] === 'number') ? f[0] : null,
          lon: (typeof f[1] === 'number') ? f[1] : null,
          alt: (typeof f[78] === 'number') ? f[78] : ((typeof f[2] === 'number') ? f[2] : null),
          hr: (typeof f[3] === 'number') ? f[3] : null,
          cad: (typeof f[4] === 'number') ? f[4] : null,
          dist: (typeof f[5] === 'number') ? f[5] : null,
          speed: (typeof f[73] === 'number') ? f[73] : ((typeof f[6] === 'number') ? f[6] : null),
          power: (typeof f[7] === 'number' && f[7] < 2000) ? f[7] : null, /* 2000W以上はセンサー異常値（65534等）として除外 */
          temp: (typeof f[13] === 'number') ? f[13] : null,
          leftTE: (typeof f[33] === 'number') ? f[33] : null,
          rightTE: (typeof f[34] === 'number') ? f[34] : null,
          leftPS: (typeof f[35] === 'number') ? f[35] : null,
          rightPS: (typeof f[36] === 'number') ? f[36] : null,
          combPS: (typeof f[37] === 'number') ? f[37] : null,
          balL: null, balR: null,
          dev: decodeDev(m)
        };
        if (typeof f[30] === 'number') {
          var bv = f[30] & 0xFF;
          var masked = bv & 0x7F;
          rec.balR = (bv & 0x80) ? masked : (100 - masked);
          rec.balL = 100 - rec.balR;
        }
        records.push(rec);
      });
      records.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });

      var sessions = (messages[18] || []).map(function (m) { return m.fields; });
      var lapsRaw = (messages[19] || []).map(function (m) { return m.fields; });

      return {
        records: records,
        session: sessions.length ? sessions[0] : null,
        lapsRaw: lapsRaw,
        messageCounts: Object.keys(messages).map(function (k) { return { global: +k, count: messages[k].length }; })
      };
    }
    