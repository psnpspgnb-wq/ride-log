"use strict";
/* PCモード（v25）— パソコンのChrome/EdgeからCA600のログを取り込む。
   - USB直接接続: WebUSB+MTP（app-3.jsの同期をそのまま使う）。Macはドライバ不要。
     Windowsは標準のMTPドライバが機器を掴むため直接接続できないことがある。
   - フォルダから取り込み: Windows標準ドライバのまま使える経路。
     エクスプローラー（または補助スクリプト）で最新ログを指定フォルダへコピーし、
     この画面で .db→FIT変換してDriveへ保存する。
   - 取り込みは「未取り込みの最新ファイルだけ」が基本。DriveにあるFITは自動で飛ばす。 */
(function(){

  /* ---------- 純粋な判定ロジック（テスト可能） ---------- */
  function isDb(name){ return /\.db$/i.test(name); }
  function isFit(name){ return /\.fit$/i.test(name); }
  function fitNameOf(name){ return name.replace(/\.db$/i, ".fit"); }

  /* files: [{name, getBytes():Promise<Uint8Array>}]
     existing: DriveにあるFIT名 -> {id} の辞書
     mode: "all"（未取り込み全部）/ "latest1" / "latest5"
     戻り値: [{name(FIT名), src, db, updateId?, file}] 新しい順 */
  function selectCandidates(files, existing, mode){
    /* 同じライドの .db と .fit が両方ある場合は、ペダリング詳細入りの .db を優先する。
       (.fitを先に採用すると、Driveの既存FITを詳細版へ置き換える機会を逃すため) */
    var byFit = {};
    files.forEach(function(f){
      if(!isDb(f.name) && !isFit(f.name)) return;
      var fitName = isDb(f.name) ? fitNameOf(f.name) : f.name;
      var cur = byFit[fitName];
      if(!cur || (isDb(f.name) && !isDb(cur.name))) byFit[fitName] = f;
    });
    /* CA600のファイル名は LOG_YYYY_MM_DD_... なので名前の降順 = 新しい順。
       件数の絞り込みはライド単位で行う (.db+.fitのペアで枠を消費しない) */
    var names = Object.keys(byFit).sort(function(a, b){ return a < b ? 1 : (a > b ? -1 : 0); });
    if(mode === "latest1") names = names.slice(0, 1);
    else if(mode === "latest5") names = names.slice(0, 5);
    var todo = [];
    names.forEach(function(fitName){
      var f = byFit[fitName];
      if(isFit(f.name)){
        if(!existing[fitName]) todo.push({ name: fitName, src: f.name, db: false, file: f });
      } else {
        if(!existing[fitName]) todo.push({ name: fitName, src: f.name, db: true, file: f });
        else todo.push({ name: fitName, src: f.name, db: true, file: f, updateId: existing[fitName].id });
      }
    });
    return todo;
  }

  /* deps: {driveList, hasDetail, convertDb, save(todo,bytes), log, progress} */
  function processFiles(files, deps, mode){
    return deps.driveList().then(function(existing){
      var todo = selectCandidates(files, existing, mode);
      var done = 0, skipped = 0, failed = 0;
      var chain = Promise.resolve();
      todo.forEach(function(t){
        chain = chain.then(function(){
          if(!t.updateId) return false;
          return deps.hasDetail(t.updateId).then(function(has){
            if(has){ skipped++; deps.log(t.name + " は詳細入りのためスキップ"); }
            return has;
          });
        }).then(function(skip){
          if(skip) return null;
          deps.progress(t, done + skipped + failed + 1, todo.length);
          return t.file.getBytes().then(function(bytes){
            if(!t.db) return bytes;
            return deps.convertDb(bytes).then(function(fitBytes){
              deps.log(t.src + " → " + t.name + " へ変換（" + fitBytes.length + "バイト）");
              return fitBytes;
            });
          }).then(function(bytes){
            return deps.save(t, bytes);
          }).then(function(){
            done++; deps.log(t.name + (t.updateId ? " 詳細版に置き換え完了" : " 保存完了"));
          });
        }).catch(function(err){
          failed++;
          deps.log(t.name + " で失敗: " + (err && err.message ? err.message : err));
          if(err && err.auth) throw err;
        });
      });
      return chain.then(function(){ return { todo: todo.length, done: done, skipped: skipped, failed: failed }; });
    });
  }

  if(typeof module !== "undefined" && module.exports){
    module.exports = { selectCandidates: selectCandidates, processFiles: processFiles, fitNameOf: fitNameOf, isDb: isDb, isFit: isFit };
  }
  if(typeof window === "undefined") return;

  /* ---------- ここからブラウザ用 ---------- */
  var isWin = /Windows/.test(navigator.userAgent || "");
  var isMac = /Macintosh|Mac OS X/.test(navigator.userAgent || "");
  var dirHandle = null;
  var importing = false;

  function plog(msg){
    var el = document.getElementById("pcLog");
    if(el){ el.textContent += msg + "\n"; el.scrollTop = el.scrollHeight; }
  }
  function setPcStatus(msg, kind){
    var el = document.getElementById("pcStatus");
    if(el){ el.textContent = msg; el.className = "usb-status" + (kind ? " " + kind : ""); }
  }

  /* ---------- Drive（app-3.jsと同じ方式） ---------- */
  function authError(status){
    try{ localStorage.removeItem(TOKEN_KEY); }catch(e){}
    state.token = "";
    var e = new Error("Googleの許可が古いため、再ログインが必要です（" + status + "）");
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
    return fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
      method: "POST",
      headers: { Authorization: "Bearer " + state.token, "Content-Type": "multipart/related; boundary=" + boundary },
      body: new Blob([head, bytes, tail])
    }).then(function(r){
      if(r.status === 401 || r.status === 403) throw authError(r.status);
      if(!r.ok) throw new Error("アップロードでエラー（" + r.status + "）");
      return r.json();
    });
  }

  function ensureTokenPc(){
    var cfg = readConfig();
    if(!cfg.cid){ showView("settings"); toast("最初にGoogle連携の設定をしてください"); return false; }
    var t = storedToken();
    if(t){ state.token = t; return true; }
    setPcStatus("先にGoogleログインが必要です。ログイン後にPCモードへ戻ります");
    try{ sessionStorage.setItem("rl-pc-open", "1"); }catch(e){}
    requestToken(cfg.cid, false, function(){});
    return false;
  }

  /* ---------- 取り込みフォルダの記憶（IndexedDB） ---------- */
  function pcDb(){
    return new Promise(function(res, rej){
      var req = indexedDB.open("raidorogu-pc", 1);
      req.onupgradeneeded = function(){ req.result.createObjectStore("handles"); };
      req.onsuccess = function(){ res(req.result); };
      req.onerror = function(){ rej(req.error); };
    });
  }
  function saveDirHandle(h){
    return pcDb().then(function(db){ return new Promise(function(res){
      var tx = db.transaction("handles", "readwrite");
      tx.objectStore("handles").put(h, "importDir");
      tx.oncomplete = function(){ res(true); };
      tx.onerror = function(){ res(false); };
    });}).catch(function(){ return false; });
  }
  function loadDirHandle(){
    return pcDb().then(function(db){ return new Promise(function(res){
      var req = db.transaction("handles", "readonly").objectStore("handles").get("importDir");
      req.onsuccess = function(){ res(req.result || null); };
      req.onerror = function(){ res(null); };
    });}).catch(function(){ return null; });
  }

  function collectFromDir(handle, depth){
    var out = [];
    function walk(h, d){
      var it = h.values();
      function step(){
        return it.next().then(function(r){
          if(r.done) return null;
          var entry = r.value;
          var p;
          if(entry.kind === "file" && (isDb(entry.name) || isFit(entry.name))){
            out.push({
              name: entry.name,
              getBytes: function(){ return entry.getFile().then(function(f){ return f.arrayBuffer(); }).then(function(b){ return new Uint8Array(b); }); }
            });
            p = Promise.resolve();
          } else if(entry.kind === "directory" && d < 2 && /^(log|logfit|pioneer)$/i.test(entry.name)){
            p = walk(entry, d + 1);
          } else p = Promise.resolve();
          return p.then(step);
        });
      }
      return step();
    }
    return walk(handle, depth || 0).then(function(){ return out; });
  }

  function runImport(files){
    if(importing) return;
    if(!files.length){ setPcStatus("取り込める .db / .fit ファイルが見つかりませんでした", "err"); return; }
    if(!ensureTokenPc()) return;
    importing = true;
    var cfg = readConfig();
    var mode = (document.getElementById("pcModeSel") || {}).value || "all";
    var saveToFolder = !!(document.getElementById("pcSaveToFolder") || {}).checked;
    setPcStatus("Driveの既存ファイルを確認しています…");
    plog("--- 取り込み開始（候補 " + files.length + "件） ---");
    var deps = {
      driveList: function(){ return driveListNames(cfg.folder); },
      hasDetail: driveHasPedalingDetail,
      convertDb: function(bytes){ return window.DbToFit.convertDb(bytes); },
      save: function(t, bytes){
        if(saveToFolder && dirHandle){
          return dirHandle.getFileHandle(t.name, { create: true }).then(function(fh){
            return fh.createWritable();
          }).then(function(w){
            return w.write(bytes).then(function(){ return w.close(); });
          });
        }
        return t.updateId ? driveUpdate(t.updateId, bytes) : driveUpload(cfg.folder, t.name, bytes);
      },
      log: plog,
      progress: function(t, n, total){
        setPcStatus((t.db ? "変換して保存中… " : "保存中… ") + n + " / " + total + "（" + t.name + "）");
      }
    };
    processFiles(files, deps, mode).then(function(r){
      importing = false;
      if(r.todo === 0) setPcStatus("新しいライドはありませんでした（Driveに取り込み済み）", "ok");
      else setPcStatus(r.done + "件を保存しました" + (r.skipped ? "（詳細入りでスキップ " + r.skipped + "件）" : "") + (r.failed ? "（失敗 " + r.failed + "件）" : ""), r.failed ? "err" : "ok");
      plog("--- 完了: 保存 " + r.done + " / スキップ " + r.skipped + " / 失敗 " + r.failed + " ---");
      if(r.done) loadFromDrive(true);
    }).catch(function(err){
      importing = false;
      plog("エラー: " + (err && err.message ? err.message : err));
      setPcStatus("取り込めませんでした：" + (err && err.message ? err.message : "不明なエラー"), "err");
      if(err && err.auth){
        try{ sessionStorage.setItem("rl-pc-open", "1"); }catch(e){}
        setTimeout(function(){ requestToken(cfg.cid, false, function(){}); }, 1200);
      }
    });
  }

  /* ---------- Windows補助スクリプト ---------- */
  function psScriptText(){
    return [
      "# CA600の最新ログ(.db)を、このスクリプトと同じ場所の ca600-import フォルダへコピーします",
      "# 使い方: CA600をUSBでつないで、ca600-copy.bat をダブルクリック",
      "# このスクリプトはコピーだけを行い、外部へ送信することはありません",
      "param([int]$Count = 5)",
      "$ErrorActionPreference = 'Stop'",
      "$dest = Join-Path $PSScriptRoot 'ca600-import'",
      "New-Item -ItemType Directory -Force $dest | Out-Null",
      "$shell = New-Object -ComObject Shell.Application",
      "$pc = $shell.Namespace(0x11)",
      "function Find-Folder($parent, $name) { foreach ($i in $parent.Items()) { if ($i.IsFolder -and $i.Name -eq $name) { return $i.GetFolder } } return $null }",
      "function Find-LogFolder($root) {",
      "  $pioneer = Find-Folder $root 'Pioneer'",
      "  if ($pioneer) { $log = Find-Folder $pioneer 'Log'; if ($log) { return $log } }",
      "  $log = Find-Folder $root 'Log'",
      "  if ($log) { return $log }",
      "  return $null",
      "}",
      "# 名前がCA600/Pioneerらしい機器を優先し、なければ Pioneer\\Log を持つ機器を探す",
      "# (エクスプローラーでの表示名が想定と違っても見つけられるようにするため)",
      "$log = $null",
      "$items = @($pc.Items())",
      "$ordered = @($items | Where-Object { $_.Name -match 'CA600|Pioneer' }) + @($items | Where-Object { $_.Name -notmatch 'CA600|Pioneer' })",
      "foreach ($dev in $ordered) {",
      "  try {",
      "    if (-not $dev.IsFolder) { continue }",
      "    $candidate = Find-LogFolder $dev.GetFolder",
      "    if ($candidate) { $log = $candidate; break }",
      "  } catch { continue }",
      "}",
      "if (-not $log) { Write-Host 'CA600が見つかりません。USB接続と、エクスプローラーでCA600が見えているか確認してください。'; pause; exit 1 }",
      "$files = @($log.Items() | Where-Object { -not $_.IsFolder -and $_.Name -match '\\.db$' } | Sort-Object Name -Descending | Select-Object -First $Count)",
      "if ($files.Count -eq 0) { Write-Host 'ログ(.db)が見つかりませんでした。'; pause; exit 1 }",
      "$destFolder = $shell.Namespace($dest)",
      "$incomplete = @()",
      "foreach ($f in $files) {",
      "  $target = Join-Path $dest $f.Name",
      "  if (Test-Path $target) { Remove-Item $target -Force }",
      "  $srcSize = 0",
      "  try { $srcSize = [int64]$f.Size } catch { $srcSize = 0 }",
      "  Write-Host ('コピー: ' + $f.Name)",
      "  $destFolder.CopyHere($f, 16)",
      "  # CopyHereは非同期なので、コピー完了まで待ってから次へ進む",
      "  $done = $false",
      "  $stable = 0",
      "  $lastSize = -1",
      "  $deadline = (Get-Date).AddSeconds(120)",
      "  while ((Get-Date) -lt $deadline) {",
      "    if (Test-Path $target) {",
      "      $size = (Get-Item $target).Length",
      "      if ($srcSize -gt 0) {",
      "        if ($size -eq $srcSize) { $done = $true; break }",
      "      } elseif ($size -gt 0 -and $size -eq $lastSize) {",
      "        $stable = $stable + 1",
      "        if ($stable -ge 3) { $done = $true; break }",
      "      } else { $stable = 0 }",
      "      $lastSize = $size",
      "    }",
      "    Start-Sleep -Milliseconds 500",
      "  }",
      "  if (-not $done) { $incomplete += $f.Name }",
      "}",
      "if ($incomplete.Count -gt 0) {",
      "  Write-Host ('コピーが終わっていないファイルがあります: ' + ($incomplete -join ', '))",
      "  Write-Host 'ケーブルを確認して、もう一度このスクリプトを実行してください。'",
      "  pause; exit 1",
      "}",
      "Write-Host '完了。ライドログのPCモードで「最新ファイルを取り込む」を押してください。'",
      "pause",
      ""
    ].join("\r\n");
  }
  function downloadText(name, text){
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /* ---------- 画面 ---------- */
  function renderPcMode(){
    var el = document.getElementById("view-pc");
    if(!el) return;
    var hasUsb = !!navigator.usb;
    var hasFs = !!window.showDirectoryPicker;
    var osNote = isWin
      ? "Windowsでは標準のMTPドライバがCA600を掴むため、USB直接接続はできないことがあります。その場合は右（下）の「フォルダから取り込む」を使ってください。ドライバの付け替えは不要です。"
      : (isMac
        ? "Macではドライバ不要でUSB直接接続が使えます。Android File TransferやOpenMTPが動いていたら閉じてください。Safariは非対応のためChromeかEdgeで開いてください。"
        : "ChromeかEdgeで開いてください（Safari・FirefoxはUSB接続に非対応です）。");
    el.innerHTML =
    '<section><div class="sec-head"><h2>PCモード：パソコンから取り込む</h2></div>' +
    '<div class="card"><p style="margin:0;line-height:1.8;font-size:14px">パソコンにCA600をつないで、最新ログをFITに変換してDriveの「ライドログ」フォルダへ保存します。取り込んだライドはiPhoneでもそのまま見られます。Driveに既にあるライドは自動で飛ばすので、最新ファイルだけが取り込まれます。</p>' +
    '<p class="pc-usb-status usb-status" id="pcStatus" role="status" style="margin:10px 0 0;font-size:13px"></p></div></section>' +

    '<div class="pc-grid' + (isWin ? " win" : "") + '">' +
    '<section><div class="sec-head"><h2>' + (isWin ? "方法2：USB直接接続" : "方法1：USB直接接続") + '</h2></div><div class="card">' +
      '<p style="margin:0 0 12px;line-height:1.8;font-size:14px">' + esc(osNote) + '</p>' +
      (hasUsb
        ? '<button type="button" class="btn btn-main btn-block" id="pcUsbBtn">CA600を接続して取り込む</button>' +
          '<p style="font-size:13px;color:var(--sub);line-height:1.7;margin:10px 0 0">初回だけ機器の選択が出ます。2回目からは、この画面を開いた状態でつなぐだけで自動で同期します。</p>'
        : '<p style="margin:0;line-height:1.8;font-size:14px">このブラウザはUSB接続に対応していません。ChromeかEdgeで開くか、方法2を使ってください。</p>') +
      '<details class="logbox"><summary>同期ログを見る</summary><pre id="pcUsbLog" style="white-space:pre-wrap;font-size:11px;max-height:160px;overflow:auto;margin:8px 0 0;opacity:.85"></pre></details>' +
    '</div></section>' +

    '<section><div class="sec-head"><h2>' + (isWin ? "方法1：フォルダから取り込む" : "方法2：フォルダから取り込む") + '</h2></div><div class="card">' +
      '<p style="margin:0 0 12px;line-height:1.8;font-size:14px">Windows標準ドライバのまま使える方法です。エクスプローラーでCA600の <b>Pioneer\\Log</b> から最新ログ（.db）を指定フォルダへコピーするか、下の補助スクリプトで自動コピーしてから取り込みます。</p>' +
      '<div class="field"><label for="pcModeSel">取り込む範囲</label>' +
      '<select id="pcModeSel">' +
      '<option value="all">未取り込みの全部</option>' +
      '<option value="latest5">最新5件だけ</option>' +
      '<option value="latest1">最新1件だけ</option></select>' +
      '<div class="hint">取り込み済みのライドは自動で飛ばします。</div></div>' +
      (hasFs
        ? '<p style="margin:0 0 10px;font-size:14px">取り込みフォルダ：<b id="pcDirName">未選択</b></p>' +
          '<button type="button" class="btn btn-sub btn-block" id="pcPickDir">取り込みフォルダを選ぶ</button>' +
          '<button type="button" class="btn btn-main btn-block" id="pcImportDir" style="margin-top:10px">最新ファイルを取り込む</button>' +
          '<label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px;font-size:13px;line-height:1.6"><input type="checkbox" id="pcSaveToFolder" style="margin-top:3px"><span>Driveへアップロードせず、取り込みフォルダにFITを保存する（Google Driveデスクトップの同期フォルダを使う場合）</span></label>'
        : '<p style="margin:0 0 10px;line-height:1.8;font-size:14px">このブラウザはフォルダ選択に対応していません。下のファイル選択かドラッグ＆ドロップを使ってください。</p>') +
      '<div class="dropzone" id="pcDrop" style="margin-top:14px">.db / .fit ファイルをここにドロップ<br><span style="font-size:12px;color:var(--sub)">または</span><br><button type="button" class="btn btn-sub" id="pcPickFiles" style="margin-top:8px">ファイルを選ぶ</button></div>' +
      '<input type="file" id="pcFileInput" multiple accept=".db,.fit" class="hidden">' +
      '<details class="logbox"><summary>取り込みログを見る</summary><pre id="pcLog" style="white-space:pre-wrap;font-size:11px;max-height:200px;overflow:auto;margin:8px 0 0;opacity:.85"></pre></details>' +
    '</div></section>' +
    '</div>' +

    (isWin
      ? '<section><div class="sec-head"><h2>Windows補助スクリプト</h2></div><div class="card">'
      : '<details class="guide"><summary>Windows補助スクリプト</summary><section><div class="card">') +
    '<p style="margin:0 0 12px;line-height:1.8;font-size:14px">CA600をつないで実行すると、最新のログ（.db）5件を、スクリプトと同じ場所の <b>ca600-import</b> フォルダへ自動でコピーします。初回だけ、このPCモードでそのフォルダを「取り込みフォルダ」に選んでください。次回からは「スクリプト実行 → 最新ファイルを取り込む」の2手で終わります。</p>' +
    '<button type="button" class="btn btn-sub btn-block" id="pcDlBat">ca600-copy.bat をダウンロード</button>' +
    '<button type="button" class="btn btn-sub btn-block" id="pcDlPs1" style="margin-top:10px">ca600-copy.ps1 をダウンロード</button>' +
    '<p style="font-size:13px;color:var(--sub);line-height:1.7;margin:10px 0 0">2つのファイルを同じフォルダに置いて、.batをダブルクリックしてください。Windowsの警告が出たら「詳細情報」→「実行」を選んでください（中身はこのページで生成した、コピーだけのスクリプトです）。</p>' +
    '</div></section>' + (isWin ? "" : "</details>") +

    '<section><div class="card"><button type="button" class="btn btn-sub btn-block" id="pcBack">ホームに戻る</button></div></section>';

    document.getElementById("pcBack").addEventListener("click", function(){ showView("home"); window.scrollTo(0, 0); });
    var usbBtn = document.getElementById("pcUsbBtn");
    if(usbBtn) usbBtn.addEventListener("click", function(){
      if(window.Ca600Usb && window.Ca600Usb.connect){
        window.Ca600Usb.connect().catch(function(err){
          setPcStatus("機器を選べませんでした。ケーブルと、CA600の電源を確認してください", "err");
          plog("機器選択: " + (err ? err.name + " " + err.message : "?"));
        });
      } else setPcStatus("USB同期の準備ができていません。ページを再読み込みしてください", "err");
    });

    if(hasFs){
      var dirNameEl = document.getElementById("pcDirName");
      loadDirHandle().then(function(h){
        if(h){ dirHandle = h; dirNameEl.textContent = h.name; }
      });
      document.getElementById("pcPickDir").addEventListener("click", function(){
        window.showDirectoryPicker({ mode: "readwrite" }).then(function(h){
          dirHandle = h;
          dirNameEl.textContent = h.name;
          saveDirHandle(h);
          setPcStatus("取り込みフォルダを設定しました：「" + h.name + "」", "ok");
        }).catch(function(){});
      });
      document.getElementById("pcImportDir").addEventListener("click", function(){
        if(!dirHandle){ setPcStatus("先に取り込みフォルダを選んでください", "err"); return; }
        dirHandle.requestPermission({ mode: "readwrite" }).then(function(p){
          if(p !== "granted"){ setPcStatus("フォルダへのアクセスが許可されませんでした", "err"); return null; }
          return collectFromDir(dirHandle, 0);
        }).then(function(files){
          if(files) runImport(files);
        }).catch(function(err){
          setPcStatus("フォルダを読めませんでした：" + (err && err.message ? err.message : err), "err");
        });
      });
    }

    var drop = document.getElementById("pcDrop");
    var fileInput = document.getElementById("pcFileInput");
    document.getElementById("pcPickFiles").addEventListener("click", function(){ fileInput.click(); });
    fileInput.addEventListener("change", function(){
      var files = Array.prototype.map.call(fileInput.files, function(f){
        return { name: f.name, getBytes: function(){ return f.arrayBuffer().then(function(b){ return new Uint8Array(b); }); } };
      });
      fileInput.value = "";
      runImport(files);
    });
    ["dragenter", "dragover"].forEach(function(ev){
      drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.add("over"); });
    });
    ["dragleave", "drop"].forEach(function(ev){
      drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.remove("over"); });
    });
    drop.addEventListener("drop", function(e){
      var items = e.dataTransfer && e.dataTransfer.items;
      var files = [];
      var jobs = [];
      if(items){
        Array.prototype.forEach.call(items, function(it){
          if(it.kind !== "file") return;
          if(it.getAsFileSystemHandle){
            jobs.push(it.getAsFileSystemHandle().then(function(h){
              if(!h) return null;
              if(h.kind === "directory"){
                dirHandle = h;
                var dn = document.getElementById("pcDirName");
                if(dn) dn.textContent = h.name;
                saveDirHandle(h);
                return collectFromDir(h, 0).then(function(fs){ files = files.concat(fs); });
              }
              if(isDb(h.name) || isFit(h.name)){
                files.push({ name: h.name, getBytes: function(){ return h.getFile().then(function(f){ return f.arrayBuffer(); }).then(function(b){ return new Uint8Array(b); }); } });
              }
              return null;
            }).catch(function(){}));
          } else {
            var f = it.getAsFile();
            if(f) files.push({ name: f.name, getBytes: function(){ return f.arrayBuffer().then(function(b){ return new Uint8Array(b); }); } });
          }
        });
      }
      Promise.all(jobs).then(function(){ runImport(files); });
    });

    document.getElementById("pcDlPs1").addEventListener("click", function(){
      /* Windows PowerShell 5.1はBOMなしUTF-8をANSIとして読み、日本語が文字化けする。
         .ps1にはUTF-8 BOMを付けて保存する */
      downloadText("ca600-copy.ps1", "\ufeff" + psScriptText());
    });
    document.getElementById("pcDlBat").addEventListener("click", function(){
      downloadText("ca600-copy.bat", "@echo off\r\npowershell -ExecutionPolicy Bypass -File \"%~dp0ca600-copy.ps1\"\r\n");
    });
  }

  window.renderPcMode = renderPcMode;
  window.PcMode = { render: renderPcMode, _test: { selectCandidates: selectCandidates, processFiles: processFiles } };

  document.addEventListener("DOMContentLoaded", function(){
    var openPc = false;
    try{
      if(/[?&]pc=1/.test(location.search)) openPc = true;
      if(sessionStorage.getItem("rl-pc-open")){ openPc = true; sessionStorage.removeItem("rl-pc-open"); }
    }catch(e){}
    if(openPc && typeof showView === "function") showView("pc");
  });
})();
