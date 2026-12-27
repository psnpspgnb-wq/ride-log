"use strict";
/* CA600 USB同期（WebUSB + MTP）— Android Chrome用。
   iPhoneなどWebUSB非対応の環境ではボタン自体を表示しない。 */
(function(){
  var logEl = null;
  function slog(msg){
    if(!logEl) logEl = document.getElementById("usbLog");
    if(logEl){
      logEl.textContent += msg + "\n";
      logEl.scrollTop = logEl.scrollHeight;
    }
    var pcLog = document.getElementById("pcUsbLog");
    if(pcLog){
      pcLog.textContent += msg + "\n";
      pcLog.scrollTop = pcLog.scrollHeight;
    }
  }
  function setUsbStatus(msg, kind){
    var el = document.getElementById("usbStatus");
    if(el){ el.textContent = msg; el.className = "usb-status" + (kind ? " " + kind : ""); }
    var pcEl = document.getElementById("pcStatus");
    if(pcEl){ pcEl.textContent = msg; pcEl.className = "usb-status" + (kind ? " " + kind : ""); }
    /* 同期シートが閉じていても状態が分かるよう、状態行とシートにも反映する */
    var sm = document.getElementById("syncMsg");
    if(sm) sm.textContent = msg;
    var ss = document.getElementById("sheetStatus");
    if(ss) ss.textContent = msg;
    var bar = document.getElementById("statusline");
    if(bar) bar.className = "statusline" + (kind ? " " + kind : "");
  }

  /* 同期の進捗バー（状態行の下とシート内）。total<=0で隠す */
  function setUsbProgress(done, total){
    if(typeof setProgress === "function") setProgress(done, total);
    var bar = document.getElementById("sheetProgress");
    if(!bar) return;
    if(total <= 0){ bar.style.display = "none"; return; }
    bar.style.display = "block";
    bar.firstElementChild.style.width = Math.round(done / total * 100) + "%";
    if(done >= total) setTimeout(function(){ bar.style.display = "none"; }, 1200);
  }

  /* 取り込み済み記録: 詳細入り変換版がDriveにあると確認済みのライド名。
     次回からDrive確認も機器からの読み取りもせず、新しいライドだけを処理する */
  var SYNCED_KEY = "ridelog.ca600Synced.v1";
  function loadSyncedRecord(){
    try{ return JSON.parse(localStorage.getItem(SYNCED_KEY) || "{}") || {}; }
    catch(e){ return {}; }
  }
  function markSynced(record, fitName){
    record[fitName] = 1;
    try{ localStorage.setItem(SYNCED_KEY, JSON.stringify(record)); }catch(e){}
  }

  /* ---------- MTP ---------- */
  var MTP = {
    device: null, epIn: 0, epOut: 0, txn: 0, session: 1, buf: new Uint8Array(0),
    concat: function(a, b){ var c = new Uint8Array(a.length + b.length); c.set(a, 0); c.set(b, a.length); return c; },
    /* GetDeviceInfo(0x1001)とOpenSession(0x1002)は仕様上トランザクションID 0を使う。
       セッション開始後の操作は1から振る。 */
    send: function(code, params){
      var self = this;
      var len = 12 + params.length * 4;
      var pkt = new DataView(new ArrayBuffer(len));
      var txnId = (code === 0x1001 || code === 0x1002) ? 0 : ++this.txn;
      pkt.setUint32(0, len, true);
      pkt.setUint16(4, 1, true); /* Command */
      pkt.setUint16(6, code, true);
      pkt.setUint32(8, txnId, true);
      params.forEach(function(p, i){ pkt.setUint32(12 + i * 4, p >>> 0, true); });
      this.curTxn = txnId;
      return this.device.transferOut(this.epOut, pkt.buffer).then(function(r){
        if(r.status !== "ok") throw new Error("USB送信エラー（" + r.status + "）");
      }).catch(function(err){
        slog("送信エラー、詰まりを解除して再試行: " + (err && err.message ? err.message : err));
        return self.device.clearHalt("out", self.epOut).catch(function(){}).then(function(){
          return self.device.transferOut(self.epOut, pkt.buffer);
        }).then(function(r){
          if(r.status !== "ok") throw new Error("USB送信エラー（" + r.status + "）");
        });
      });
    },
    readChunk: function(retry){
      var self = this;
      return this.device.transferIn(this.epIn, 65536).then(function(r){
        if(r.status === "stall" && !retry){
          slog("受信の詰まりを解除して再試行");
          return self.device.clearHalt("in", self.epIn).catch(function(){}).then(function(){ return self.readChunk(true); });
        }
        if(r.status !== "ok") throw new Error("USB受信エラー（" + r.status + "）");
        return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      }).catch(function(err){
        if(!retry){
          slog("受信エラー、詰まりを解除して再試行: " + (err && err.message ? err.message : err));
          return self.device.clearHalt("in", self.epIn).catch(function(){}).then(function(){ return self.readChunk(true); });
        }
        throw err;
      });
    },
    /* コンテナを1つ読む。データ長が0xFFFFFFFF（ストリーミング）の場合は、
       応答コンテナが現れるまでをデータとして集める。 */
    transact: function(code, params){
      var self = this;
      slog("操作 0x" + code.toString(16) + " を送信");
      return this.send(code, params).then(function(){
        var dataParts = [], streaming = false;
        function finish(rcode, rparams){
          if(rcode !== 0x2001){
            var msg = rcode === 0x201E
              ? "CA600が他のアプリで開かれています。ファイルアプリを閉じて、CA600を抜き差ししてからもう一度試してください"
              : "CA600エラー（コード 0x" + rcode.toString(16) + "）";
            var e = new Error(msg);
            e.rcode = rcode; e.rparams = rparams;
            throw e;
          }
          if(!dataParts.length) return null;
          var total = 0;
          dataParts.forEach(function(p){ total += p.length; });
          var out = new Uint8Array(total), off = 0;
          dataParts.forEach(function(p){ out.set(p, off); off += p.length; });
          return out;
        }
        function handleContainer(c){
          var dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
          var type = dv.getUint16(4, true);
          var rcode = dv.getUint16(6, true);
          if(type === 2){ dataParts.push(c.slice(12)); return null; } /* Data */
          if(type === 4){ return null; } /* Event: skip */
          var rparams = [];
          for(var i = 12; i + 4 <= c.length; i += 4) rparams.push(dv.getUint32(i, true));
          return finish(rcode, rparams);
        }
        function step(){
          /* バッファ内の完成コンテナを処理する */
          while(self.buf.length >= 12){
            var dv = new DataView(self.buf.buffer, self.buf.byteOffset, self.buf.byteLength);
            var total = dv.getUint32(0, true);
            if(total === 0xFFFFFFFF){ streaming = true; break; }
            if(total < 12) throw new Error("CA600の応答が壊れています");
            if(self.buf.length < total) break;
            var c = self.buf.slice(0, total);
            self.buf = self.buf.slice(total);
            var done = handleContainer(c);
            if(done !== null || c[4] === 3) return Promise.resolve(done);
          }
          if(streaming && self.buf.length > 12){
            /* データと応答が同じ転送に続いていた場合の保険 */
            var bdv = new DataView(self.buf.buffer, self.buf.byteOffset, self.buf.byteLength);
            for(var i = 12; i + 12 <= self.buf.length; i++){
              if(bdv.getUint16(i + 4, true) === 3 && bdv.getUint32(i, true) === self.buf.length - i &&
                 bdv.getUint32(i + 8, true) === self.curTxn){
                dataParts.push(self.buf.slice(12, i));
                var resp = self.buf.slice(i);
                self.buf = new Uint8Array(0);
                return Promise.resolve(handleContainer(resp));
              }
            }
          }
          return self.readChunk().then(function(chunk){
            if(streaming){
              /* ストリーミング中: この転送が応答コンテナで始まればデータ終了 */
              if(chunk.length >= 12){
                var cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                var clen = cdv.getUint32(0, true);
                if(cdv.getUint16(4, true) === 3 && clen >= 12 && clen <= chunk.length &&
                   cdv.getUint32(8, true) === self.curTxn){
                  dataParts.push(self.buf.slice(12));
                  self.buf = chunk.slice(clen);
                  return handleContainer(chunk.slice(0, clen));
                }
              }
              self.buf = self.concat(self.buf, chunk);
              return step();
            }
            self.buf = self.concat(self.buf, chunk);
            return step();
          });
        }
        return step();
      });
    },
    open: function(device){
      var self = this;
      this.device = device;
      return device.open().then(function(){
        if(device.configuration === null) return device.selectConfiguration(1);
      }).then(function(){
        /* CA600のMTP口はベンダー固有クラス(255)のため、クラス6に限らず
           バルクIN/OUTの対を持つ口を選ぶ（クラス6を優先） */
        var iface = null, fallback = null;
        device.configuration.interfaces.forEach(function(i){
          i.alternates.forEach(function(a){
            var hasIn = false, hasOut = false;
            a.endpoints.forEach(function(e){
              if(e.type === "bulk" && e.direction === "in") hasIn = true;
              if(e.type === "bulk" && e.direction === "out") hasOut = true;
            });
            if(hasIn && hasOut){
              if(a.interfaceClass === 6 && !iface) iface = { num: i.interfaceNumber, alt: a };
              else if(!fallback) fallback = { num: i.interfaceNumber, alt: a };
            }
          });
        });
        if(!iface) iface = fallback;
        if(!iface){
          var found = [];
          device.configuration.interfaces.forEach(function(i){
            i.alternates.forEach(function(a){ found.push("class" + a.interfaceClass + "/sub" + a.interfaceSubclass + "/proto" + a.interfaceProtocol); });
          });
          throw new Error("CA600の通信口が見つかりません（見つかった口: " + found.join(", ") + "）");
        }
        /* MTPの口にはバルクIN/OUTと割り込みINがある。バルクだけを選ぶ
           （割り込み口を選ぶとデータが読めない） */
        iface.alt.endpoints.forEach(function(e){
          if(e.type !== "bulk") return;
          if(e.direction === "in") self.epIn = e.endpointNumber;
          if(e.direction === "out") self.epOut = e.endpointNumber;
        });
        if(!self.epIn || !self.epOut) throw new Error("CA600の通信口が見つかりません");
        /* Android側が口を掴んでいると開けないため、リセットと再試行で開く */
        slog("通信口 " + iface.num + " を開きます（IN=" + self.epIn + " OUT=" + self.epOut + "）");
        function tryClaim(n){
          return device.claimInterface(iface.num).then(function(){
            slog("通信口を開きました");
            return device.clearHalt("in", self.epIn).catch(function(){}).then(function(){
              return device.clearHalt("out", self.epOut).catch(function(){});
            });
          }).catch(function(err){
            slog("開けませんでした（" + n + "回目）: " + (err && err.message ? err.message : err));
            if(n >= 3) throw new Error("CA600を開けませんでした。ファイルアプリを閉じて、CA600を抜き差ししてからもう一度試してください");
            return device.reset().catch(function(){}).then(function(){
              return new Promise(function(r){ setTimeout(r, 600); });
            }).then(function(){
              return device.selectConfiguration(1).catch(function(){});
            }).then(function(){ return tryClaim(n + 1); });
          });
        }
        return device.selectAlternateInterface(iface.num, iface.alt.alternateSetting).catch(function(){}).then(function(){
          return tryClaim(1);
        }).then(function(){
          /* 前の利用者（Androidのファイル機能）のセッション残りを消す */
          return device.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x66, value: 0, index: iface.num }).catch(function(e){
            slog("リセット要求は送れませんでした: " + (e && e.message ? e.message : e));
          });
        }).then(function(){
          return new Promise(function(r){ setTimeout(r, 400); });
        });
      }).then(function(){
        return self.transact(0x1001, []); /* GetDeviceInfo */
      }).then(function(){
        return self.transact(0x1002, [self.session]); /* OpenSession */
      }).catch(function(err){
        /* 前のセッションが残っていたら閉じて開き直す */
        if(err && err.rcode === 0x201E){
          return self.transact(0x1003, []).catch(function(){}).then(function(){
            self.txn = 0;
            return self.transact(0x1002, [self.session]);
          });
        }
        throw err;
      });
    },
    close: function(){
      var self = this;
      return this.transact(0x1003, []).catch(function(){}).then(function(){
        return self.device.close().catch(function(){});
      });
    },
    storageId: function(){
      return this.transact(0x1004, []).then(function(data){
        var dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        var n = dv.getUint32(0, true);
        if(!n) throw new Error("保存先が見つかりません");
        return dv.getUint32(4, true);
      });
    },
    handles: function(storageId, parent){
      return this.transact(0x1007, [storageId, 0, parent]).then(function(data){
        var dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        var n = dv.getUint32(0, true), out = [];
        for(var i = 0; i < n; i++) out.push(dv.getUint32(4 + i * 4, true));
        return out;
      });
    },
    objectInfo: function(handle){
      return this.transact(0x1008, [handle]).then(function(data){
        var dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        var format = dv.getUint16(4, true);
        var size = dv.getUint32(8, true);
        var parent = dv.getUint32(38, true);
        var off = 52;
        var name = "";
        if(data.length > off){
          var chars = data[off]; off += 1;
          for(var i = 0; i < chars; i++){
            var c = dv.getUint16(off + i * 2, true);
            if(c) name += String.fromCharCode(c);
          }
        }
        return { handle: handle, format: format, size: size, parent: parent, name: name };
      });
    },
    getObject: function(handle){
      return this.transact(0x1009, [handle]);
    }
  };

  function listDir(storageId, parent){
    return MTP.handles(storageId, parent).then(function(hs){
      var infos = [];
      var chain = Promise.resolve();
      hs.forEach(function(h){
        chain = chain.then(function(){ return MTP.objectInfo(h); }).then(function(info){ infos.push(info); });
      });
      return chain.then(function(){ return infos; });
    });
  }

  function findRideFiles(storageId){
    return listDir(storageId, 0xFFFFFFFF).then(function(root){
      slog("ルート: " + root.map(function(i){ return i.name; }).join(", "));
      var pioneer = root.filter(function(i){ return i.format === 0x3001 && /pioneer/i.test(i.name); })[0];
      if(!pioneer) throw new Error("Pioneerフォルダが見つかりません");
      return listDir(storageId, pioneer.handle);
    }).then(function(dirs){
      slog("Pioneer内: " + dirs.map(function(i){ return i.name; }).join(", "));
      var logfit = dirs.filter(function(i){ return i.format === 0x3001 && /logfit/i.test(i.name); })[0];
      var log = dirs.filter(function(i){ return i.format === 0x3001 && /^log$/i.test(i.name); })[0];
      var out = { fits: [], dbs: [] };
      var chain = Promise.resolve();
      if(logfit) chain = chain.then(function(){ return listDir(storageId, logfit.handle); }).then(function(fs){ out.fits = fs; });
      if(log) chain = chain.then(function(){ return listDir(storageId, log.handle); }).then(function(fs){ out.dbs = fs; });
      return chain.then(function(){ return out; });
    });
  }

  /* ---------- Driveアップロード ---------- */
  function authError(status){
    /* 古い許可（読み取り専用など）のトークンが残っていると403になる。
       破棄して、再ログインへ案内する */
    try{ localStorage.removeItem(TOKEN_KEY); }catch(e){}
    state.token = "";
    var e = new Error("Googleの許可が古いため、再ログインが必要です（" + status + "）。ログイン画面へ進みます");
    e.auth = true;
    return e;
  }
  function driveListNames(folderId){
    var q = encodeURIComponent("'" + folderId + "' in parents and trashed = false");
    var files = {};
    function page(pageToken){
      var url = "https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(id,name,size),nextPageToken&pageSize=1000" +
        (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");
      return fetch(url, { headers: { Authorization: "Bearer " + state.token } }).then(function(r){
        if(r.status === 401 || r.status === 403) throw authError(r.status);
        if(!r.ok) throw new Error("Drive一覧の取得でエラー（" + r.status + "）");
        return r.json();
      }).then(function(d){
        (d.files || []).forEach(function(f){ files[f.name] = f; });
        return d.nextPageToken ? page(d.nextPageToken) : files;
      });
    }
    return page(null);
  }
  /* DriveにあるFITが、ペダリング詳細（開発者フィールド）入りの変換版かどうか。
     先頭4KBだけ読んで判定する。CA600純正FITには詳細が入っていないため、
     その場合は変換版で置き換える */
  function driveHasPedalingDetail(fileId){
    return fetch("https://www.googleapis.com/drive/v3/files/" + fileId + "?alt=media", {
      headers: { Authorization: "Bearer " + state.token, Range: "bytes=0-4095" }
    }).then(function(r){
      if(r.status === 401 || r.status === 403) throw authError(r.status);
      if(!r.ok) throw new Error("Driveファイル確認でエラー（" + r.status + "）");
      return r.arrayBuffer();
    }).then(function(buf){
      var u8 = new Uint8Array(buf), s = "";
      for(var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return s.indexOf("left_efficiency") >= 0;
    });
  }
  function driveUpdate(fileId, bytes){
    return fetch("https://www.googleapis.com/upload/drive/v3/files/" + fileId + "?uploadType=media", {
      method: "PATCH",
      headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/octet-stream" },
      body: new Blob([bytes])
    }).then(function(r){
      if(r.status === 401 || r.status === 403) throw authError(r.status);
      if(!r.ok) throw new Error("置き換えでエラー（" + r.status + "）");
      return r.json();
    });
  }
  function driveUpload(folderId, name, bytes){
    var boundary = "raidorogu" + Date.now();
    var meta = JSON.stringify({ name: name, parents: [folderId] });
    var head = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta +
      "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n";
    var tail = "\r\n--" + boundary + "--";
    var body = new Blob([head, bytes, tail]);
    return fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
      method: "POST",
      headers: { Authorization: "Bearer " + state.token, "Content-Type": "multipart/related; boundary=" + boundary },
      body: body
    }).then(function(r){
      if(r.status === 401 || r.status === 403) throw authError(r.status);
      if(!r.ok) throw new Error("アップロードでエラー（" + r.status + "）");
      return r.json();
    });
  }

  /* ---------- 同期 ---------- */
  var syncing = false;
  function syncFromCa600(device){
    if(syncing) return;
    syncing = true;
    var cfg = readConfig();
    var btn = document.getElementById("usbSyncBtn");
    if(btn) btn.disabled = true;
    setUsbProgress(0, 0);
    setUsbStatus("CA600と通信しています…（ケーブルを抜かないでください）");
    slog("--- 同期開始 ---");
    MTP.open(device).then(function(){
      slog("接続OK");
      setUsbStatus("CA600のファイル一覧を確認しています…（ケーブルを抜かないでください）");
      return MTP.storageId();
    }).then(function(sid){
      return findRideFiles(sid);
    }).then(function(files){
      var fits = files.fits.filter(function(f){ return /\.fit$/i.test(f.name); });
      var dbs = files.dbs.filter(function(f){ return /\.db$/i.test(f.name); });
      slog("FITファイル: " + fits.length + "件 / ログ(.db): " + dbs.length + "件");
      if(!fits.length && !dbs.length){ setUsbStatus("CA600にライドの記録が見つかりませんでした。取り外して大丈夫です", "err"); return null; }
      setUsbStatus("Driveと照合しています…（ケーブルを抜かないでください）");
      return driveListNames(cfg.folder).then(function(existing){
        var record = loadSyncedRecord();
        var todo = [], skipped = 0;
        var dbNames = {};
        dbs.forEach(function(f){ dbNames[f.name.replace(/\.db$/i, ".fit")] = true; });
        /* .dbがあるライドは詳細入り変換版を優先し、純正FITは使わない */
        fits.forEach(function(f){
          if(dbNames[f.name]) return;
          if(!existing[f.name]) todo.push({ name: f.name, handle: f.handle, db: false });
          else skipped++;
        });
        dbs.forEach(function(f){
          var fitName = f.name.replace(/\.db$/i, ".fit");
          if(!existing[fitName]) todo.push({ name: fitName, handle: f.handle, db: true, src: f.name });
          else if(record[fitName]) skipped++;   /* 確認済み: Drive確認も読み取りもしない */
          else todo.push({ name: fitName, handle: f.handle, db: true, src: f.name, updateId: existing[fitName].id });
        });
        /* 新しい順に処理する（途中で止まっても最新が先に入る） */
        todo.sort(function(a, b){ return a.name < b.name ? 1 : (a.name > b.name ? -1 : 0); });
        var nNew = todo.filter(function(f){ return !f.updateId; }).length;
        slog("新しいライド: " + nNew + "件 / 詳細化チェック: " + (todo.length - nNew) + "件 / 取り込み済みで省略: " + skipped + "件");
        if(!todo.length){
          setUsbStatus("新しいライドはありませんでした。取り外して大丈夫です", "ok");
          toast("新しいライドはありませんでした");
          return null;
        }
        setUsbProgress(0, todo.length);
        var chain = Promise.resolve(), done = 0, failed = 0, checked = 0;
        todo.forEach(function(f, idx){
          chain = chain.then(function(){
            if(!f.updateId) return false;
            /* 既にあるFITが詳細入りの変換版なら何もしない。
               CA600純正FIT（詳細なし）なら、変換版で置き換える */
            setUsbStatus("同期中 " + (idx + 1) + "/" + todo.length + "件：Driveの既存ファイルを確認中…（ケーブルを抜かないでください）");
            return driveHasPedalingDetail(f.updateId).then(function(has){
              if(has){ slog(f.name + " は詳細入りのためスキップ"); markSynced(record, f.name); }
              return has;
            });
          }).then(function(skip){
            if(skip){ checked++; setUsbProgress(idx + 1, todo.length); return null; }
            setUsbStatus("同期中 " + (idx + 1) + "/" + todo.length + "件：" + (f.db ? "読み取り・変換中…" : "読み取り中…") + "（ケーブルを抜かないでください）");
            return MTP.getObject(f.handle).then(function(bytes){
              slog((f.src || f.name) + " 取得 " + bytes.length + "バイト");
              if(!f.db) return bytes;
              return window.DbToFit.convertDb(bytes).then(function(fitBytes){
                slog(f.name + " へ変換 " + fitBytes.length + "バイト");
                return fitBytes;
              });
            }).then(function(bytes){
              setUsbStatus("同期中 " + (idx + 1) + "/" + todo.length + "件：Driveへアップロード中…（ケーブルを抜かないでください）");
              return f.updateId ? driveUpdate(f.updateId, bytes) : driveUpload(cfg.folder, f.name, bytes);
            }).then(function(){
              done++;
              if(f.db) markSynced(record, f.name);
              slog(f.name + (f.updateId ? " 詳細版に置き換え完了" : " アップロード完了"));
              setUsbProgress(idx + 1, todo.length);
            });
          }).catch(function(err){
            failed++;
            slog(f.name + " で失敗: " + (err && err.message ? err.message : err));
            setUsbProgress(idx + 1, todo.length);
          });
        });
        return chain.then(function(){
          var msg;
          if(done > 0) msg = "完了：" + done + "件のライドを取り込みました。ケーブルを取り外して大丈夫です";
          else if(failed > 0) msg = "取り込みに失敗しました（" + failed + "件）。ケーブルを取り外して大丈夫です。次回つないだときに再試行します";
          else msg = "新しいライドはありませんでした。ケーブルを取り外して大丈夫です";
          if(failed > 0 && done > 0) msg += "（失敗" + failed + "件は次回再試行します）";
          setUsbStatus(msg, failed && !done ? "err" : "ok");
          toast(done > 0 ? done + "件のライドを取り込みました" : msg);
          if(done > 0) loadFromDrive(true);
        });
      });
    }).catch(function(err){
      slog("エラー: " + (err && err.message ? err.message : err));
      var winHint = /Windows/.test(navigator.userAgent || "") && !(err && err.auth)
        ? " Windows標準ドライバでは直接接続できない場合があります。PCモードの「フォルダから取り込む」を使ってください。" : "";
      setUsbStatus("同期できませんでした：" + (err && err.message ? err.message : "不明なエラー") + "。ケーブルを取り外して大丈夫です" + winHint, "err");
      setUsbProgress(0, 0);
      if(err && err.auth){
        /* 再ログインへ。戻ってきたら、つながっているCA600で自動で再開する */
        setTimeout(function(){ requestToken(cfg.cid, false, function(){}); }, 1200);
      }
    }).then(function(){
      return MTP.close().catch(function(){});
    }).then(function(){
      syncing = false;
      if(btn) btn.disabled = false;
    });
  }

  function ensureTokenThenSync(device){
    var cfg = readConfig();
    if(!cfg.cid){ showView("settings"); toast("最初にGoogle連携の設定をしてください"); return; }
    if(storedToken()){ state.token = storedToken(); syncFromCa600(device); return; }
    setUsbStatus("先にGoogleログインが必要です。ログイン後にこの画面へ戻ります");
    requestToken(cfg.cid, false, function(){});
  }

  function initUsb(){
    var btn = document.getElementById("usbSyncBtn");
    var card = document.getElementById("sheetUsb");
    if(!btn || !card) return;
    if(!navigator.usb){ card.style.display = "none"; return; }
    card.style.display = "block";
    btn.addEventListener("click", function(){
      navigator.usb.requestDevice({ filters: [{}] }).then(function(device){
        slog("機器: " + (device.productName || "?") + " / " + (device.manufacturerName || "?") + " VID=" + device.vendorId.toString(16) + " PID=" + device.productId.toString(16) + " class=" + device.deviceClass);
        ensureTokenThenSync(device);
      }).catch(function(err){
        slog("機器選択: " + (err ? err.name + " " + err.message : "?"));
        if(err && err.name === "NotFoundError") setUsbStatus("機器が見つかりませんでした。ケーブルの抜き差しと、ファイルアプリを閉じたか確認してください", "err");
        else if(err) setUsbStatus("機器を選べませんでした", "err");
      });
    });
    /* 許可済みの機器がつながったら自動で同期 */
    navigator.usb.addEventListener("connect", function(ev){
      slog("USB接続を検知");
      ensureTokenThenSync(ev.device);
    });
    slog("USB同期の版: v31（差分取り込み・進捗表示）");
    navigator.usb.getDevices().then(function(devices){
      slog("許可済み機器: " + devices.length + "件");
      if(!devices.length) return;
      setUsbStatus("CA600をつなぐと自動で同期します");
      /* ログインから戻った直後など、既につながっている場合はそのまま同期する */
      if(storedToken()) ensureTokenThenSync(devices[0]);
    }).catch(function(){});
  }

  /* PCモード（app-5.js）からも同じ同期を使えるように公開する */
  window.Ca600Usb = {
    connect: function(){
      return navigator.usb.requestDevice({ filters: [{}] }).then(function(device){
        slog("機器: " + (device.productName || "?") + " / " + (device.manufacturerName || "?") + " VID=" + device.vendorId.toString(16) + " PID=" + device.productId.toString(16) + " class=" + device.deviceClass);
        ensureTokenThenSync(device);
      });
    },
    sync: ensureTokenThenSync
  };

  document.addEventListener("DOMContentLoaded", initUsb);
})();
