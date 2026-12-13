"use strict";
/* CA600 USB同期（WebUSB + MTP）— Android Chrome用。
   iPhoneなどWebUSB非対応の環境ではボタン自体を表示しない。 */
(function(){
  var logEl = null;
  function slog(msg){
    if(!logEl) logEl = document.getElementById("usbLog");
    if(logEl){
      logEl.style.display = "block";
      logEl.textContent += msg + "\n";
      logEl.scrollTop = logEl.scrollHeight;
    }
  }
  function setUsbStatus(msg, kind){
    var el = document.getElementById("usbStatus");
    if(el){ el.textContent = msg; el.className = "usb-status" + (kind ? " " + kind : ""); }
  }

  /* ---------- MTP ---------- */
  var MTP = {
    device: null, epIn: 0, epOut: 0, txn: 0, session: 1, buf: new Uint8Array(0),
    concat: function(a, b){ var c = new Uint8Array(a.length + b.length); c.set(a, 0); c.set(b, a.length); return c; },
    send: function(code, params){
      var self = this;
      var len = 12 + params.length * 4;
      var pkt = new DataView(new ArrayBuffer(len));
      pkt.setUint32(0, len, true);
      pkt.setUint16(4, 1, true); /* Command */
      pkt.setUint16(6, code, true);
      pkt.setUint32(8, ++this.txn, true);
      params.forEach(function(p, i){ pkt.setUint32(12 + i * 4, p >>> 0, true); });
      return this.device.transferOut(this.epOut, pkt.buffer).then(function(r){
        if(r.status !== "ok") throw new Error("USB送信エラー");
      });
    },
    readMore: function(){
      var self = this;
      return this.device.transferIn(this.epIn, 262144).then(function(r){
        if(r.status !== "ok") throw new Error("USB受信エラー");
        var chunk = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
        self.buf = self.concat(self.buf, chunk);
      });
    },
    readContainer: function(){
      var self = this;
      function step(){
        if(self.buf.length >= 12){
          var dv = new DataView(self.buf.buffer, self.buf.byteOffset, self.buf.byteLength);
          var total = dv.getUint32(0, true);
          if(total >= 12 && self.buf.length >= total){
            var container = self.buf.slice(0, total);
            self.buf = self.buf.slice(total);
            return Promise.resolve(container);
          }
        }
        return self.readMore().then(step);
      }
      return step();
    },
    transact: function(code, params){
      var self = this;
      return this.send(code, params).then(function(){
        var data = null;
        function next(){
          return self.readContainer().then(function(c){
            var dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
            var type = dv.getUint16(4, true);
            var rcode = dv.getUint16(6, true);
            if(type === 2){ data = c.slice(12); return next(); } /* Data */
            if(type === 4){ return next(); } /* Event: skip */
            /* Response */
            if(rcode !== 0x2001) throw new Error("CA600エラー（コード 0x" + rcode.toString(16) + "）");
            return data;
          });
        }
        return next();
      });
    },
    open: function(device){
      var self = this;
      this.device = device;
      return device.open().then(function(){
        if(device.configuration === null) return device.selectConfiguration(1);
      }).then(function(){
        var iface = null;
        device.configuration.interfaces.forEach(function(i){
          i.alternates.forEach(function(a){
            if(a.interfaceClass === 6 && !iface) iface = { num: i.interfaceNumber, alt: a };
          });
        });
        if(!iface) throw new Error("CA600の通信口が見つかりません");
        iface.alt.endpoints.forEach(function(e){
          if(e.direction === "in") self.epIn = e.endpointNumber;
          if(e.direction === "out") self.epOut = e.endpointNumber;
        });
        return device.claimInterface(iface.num);
      }).then(function(){
        return self.transact(0x1001, []); /* GetDeviceInfo */
      }).then(function(){
        return self.transact(0x1002, [self.session]); /* OpenSession */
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

  function findLogFit(storageId){
    return listDir(storageId, 0xFFFFFFFF).then(function(root){
      slog("ルート: " + root.map(function(i){ return i.name; }).join(", "));
      var pioneer = root.filter(function(i){ return i.format === 0x3001 && /pioneer/i.test(i.name); })[0];
      if(!pioneer) throw new Error("Pioneerフォルダが見つかりません");
      return listDir(storageId, pioneer.handle);
    }).then(function(dirs){
      slog("Pioneer内: " + dirs.map(function(i){ return i.name; }).join(", "));
      var logfit = dirs.filter(function(i){ return i.format === 0x3001 && /logfit/i.test(i.name); })[0];
      if(!logfit) throw new Error("LogFitフォルダが見つかりません。CA600でFITファイルを作成してください");
      return listDir(storageId, logfit.handle);
    });
  }

  /* ---------- Driveアップロード ---------- */
  function driveListNames(folderId){
    var q = encodeURIComponent("'" + folderId + "' in parents and trashed = false");
    var url = "https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(name)&pageSize=1000";
    return fetch(url, { headers: { Authorization: "Bearer " + state.token } }).then(function(r){
      if(!r.ok) throw new Error("Drive一覧の取得でエラー（" + r.status + "）");
      return r.json();
    }).then(function(d){
      var names = {};
      (d.files || []).forEach(function(f){ names[f.name] = true; });
      return names;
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
    setUsbStatus("CA600と通信しています…");
    slog("--- 同期開始 ---");
    MTP.open(device).then(function(){
      slog("接続OK");
      return MTP.storageId();
    }).then(function(sid){
      return findLogFit(sid);
    }).then(function(files){
      var fits = files.filter(function(f){ return /\.fit$/i.test(f.name); });
      slog("FITファイル: " + fits.length + "件");
      if(!fits.length){ setUsbStatus("CA600にFITファイルがありません。CA600の履歴からFITファイルを作成してください", "err"); return null; }
      return driveListNames(cfg.folder).then(function(existing){
        var todo = fits.filter(function(f){ return !existing[f.name]; });
        slog("未アップロード: " + todo.length + "件");
        if(!todo.length){ setUsbStatus("新しいライドはありませんでした", "ok"); return null; }
        var chain = Promise.resolve(), done = 0;
        todo.forEach(function(f){
          chain = chain.then(function(){
            setUsbStatus("アップロード中… " + (done + 1) + " / " + todo.length + "（" + f.name + "）");
            return MTP.getObject(f.handle);
          }).then(function(bytes){
            slog(f.name + " 取得 " + bytes.length + "バイト");
            return driveUpload(cfg.folder, f.name, bytes);
          }).then(function(){
            done++; slog(f.name + " アップロード完了");
          });
        });
        return chain.then(function(){
          setUsbStatus(done + "件のライドをDriveにアップロードしました", "ok");
          loadFromDrive(true);
        });
      });
    }).catch(function(err){
      slog("エラー: " + (err && err.message ? err.message : err));
      setUsbStatus("同期できませんでした：" + (err && err.message ? err.message : "不明なエラー"), "err");
    }).then(function(){
      return MTP.close().catch(function(){});
    }).then(function(){ syncing = false; });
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
    var card = document.getElementById("usbCard");
    if(!btn || !card) return;
    if(!navigator.usb){ card.style.display = "none"; return; }
    card.style.display = "block";
    btn.addEventListener("click", function(){
      navigator.usb.requestDevice({ filters: [{ classCode: 6 }] }).then(function(device){
        slog("機器: " + (device.productName || device.vendorId));
        ensureTokenThenSync(device);
      }).catch(function(err){
        if(err && err.name !== "NotFoundError") setUsbStatus("機器を選べませんでした", "err");
      });
    });
    /* 許可済みの機器がつながったら自動で同期 */
    navigator.usb.addEventListener("connect", function(ev){
      slog("USB接続を検知");
      ensureTokenThenSync(ev.device);
    });
    navigator.usb.getDevices().then(function(devices){
      if(devices.length) setUsbStatus("CA600をつなぐと自動で同期します");
    }).catch(function(){});
  }

  document.addEventListener("DOMContentLoaded", initUsb);
})();
