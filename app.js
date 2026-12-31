(function () {
  'use strict';

  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) { c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function view(buf) { return new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer, buf instanceof ArrayBuffer ? 0 : buf.byteOffset, buf.byteLength); }
  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }

  function decodeName(bytes, flags) {
    if ((flags & 0x800) !== 0) { return new TextDecoder('utf-8').decode(bytes); }
    var s = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      s += String.fromCharCode(b < 128 ? b : b);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { return s; }
  }

  function parseZip(buf) {
    if (!(buf instanceof ArrayBuffer)) { buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
    var dv = view(buf);
    var len = buf.byteLength;
    var scanLen = Math.min(len, 65557);
    var eocd = -1;
    for (var i = len - 22; i >= len - scanLen; i--) {
      if (i < 0) { break; }
      if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) { throw new Error('Not a ZIP file: no end-of-central-directory record found.'); }
    var total = u16(dv, eocd + 10);
    var cdSize = u32(dv, eocd + 12);
    var cdOffset = u32(dv, eocd + 16);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
      throw new Error('ZIP64 archives are not supported by this tool.');
    }
    if (cdOffset + cdSize > len) { throw new Error('Corrupt ZIP file: central directory runs past the end of the file.'); }
    var entries = [];
    var p = cdOffset;
    for (var n = 0; n < total; n++) {
      if (p + 46 > len || u32(dv, p) !== 0x02014b50) { throw new Error('Corrupt ZIP file: bad central directory entry ' + (n + 1) + '.'); }
      var flags = u16(dv, p + 8);
      var method = u16(dv, p + 10);
      var crc = u32(dv, p + 16);
      var compSize = u32(dv, p + 20);
      var size = u32(dv, p + 24);
      var nameLen = u16(dv, p + 28);
      var extraLen = u16(dv, p + 30);
      var commentLen = u16(dv, p + 32);
      var localOffset = u32(dv, p + 42);
      if (compSize === 0xFFFFFFFF || size === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
        throw new Error('ZIP64 archives are not supported by this tool.');
      }
      if ((flags & 0x1) !== 0) { throw new Error('Encrypted ZIP entries are not supported.'); }
      var nameBytes = new Uint8Array(buf, p + 46, nameLen);
      var name = decodeName(nameBytes, flags);
      entries.push({
        name: name, flags: flags, method: method, crc: crc,
        compressedSize: compSize, size: size, localOffset: localOffset,
        isDir: name.endsWith('/')
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  function inflate(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('This browser cannot decompress ZIP files (DecompressionStream unavailable).'));
    }
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  function extractEntry(buf, entry) {
    if (entry.isDir) { return Promise.resolve(new Uint8Array(0)); }
    var dv = view(buf);
    var o = entry.localOffset;
    if (o + 30 > buf.byteLength || u32(dv, o) !== 0x04034b50) {
      return Promise.reject(new Error('Corrupt ZIP file: bad local header for "' + entry.name + '".'));
    }
    var nameLen = u16(dv, o + 26);
    var extraLen = u16(dv, o + 28);
    var start = o + 30 + nameLen + extraLen;
    var end = start + entry.compressedSize;
    if (end > buf.byteLength) {
      return Promise.reject(new Error('Corrupt ZIP file: data for "' + entry.name + '" runs past the end of the file.'));
    }
    var raw = new Uint8Array(buf, start, entry.compressedSize);
    var work;
    if (entry.method === 0) { work = Promise.resolve(new Uint8Array(raw)); }
    else if (entry.method === 8) { work = inflate(raw); }
    else {
      return Promise.reject(new Error('Unsupported ZIP compression method ' + entry.method + ' for "' + entry.name + '". Only Store and Deflate ZIP files are supported.'));
    }
    return work.then(function (data) {
      if (data.length !== entry.size) {
        throw new Error('Size mismatch for "' + entry.name + '": expected ' + entry.size + ' bytes, got ' + data.length + '.');
      }
      if (crc32(data) !== entry.crc) {
        throw new Error('CRC check failed for "' + entry.name + '": the file inside the ZIP is corrupt.');
      }
      return data;
    });
  }

  function dosDateTime(d) {
    var year = Math.max(1980, Math.min(2107, d.getFullYear()));
    var date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    return { date: date, time: time };
  }

  function createZip(items) {
    var enc = new TextEncoder();
    var parts = [];
    var centrals = [];
    var offset = 0;
    var stamp = dosDateTime(new Date());
    function push(bytes) { parts.push(bytes); offset += bytes.length; }
    items.forEach(function (item) {
      var nameBytes = enc.encode(item.name);
      var data = item.data instanceof Uint8Array ? item.data : new Uint8Array(item.data);
      if (!item.name) { throw new Error('A file has an empty name.'); }
      if (nameBytes.length > 0xFFFF) { throw new Error('File name too long: ' + item.name); }
      if (data.length >= 0xFFFFFFFF) { throw new Error('File too large for a plain ZIP: ' + item.name); }
      var nonAscii = false;
      for (var i = 0; i < nameBytes.length; i++) { if (nameBytes[i] > 127) { nonAscii = true; break; } }
      var flags = nonAscii ? 0x800 : 0;
      var crc = crc32(data);
      var local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, flags, true);
      local.setUint16(8, 0, true);
      local.setUint16(10, stamp.time, true);
      local.setUint16(12, stamp.date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      var localOffset = offset;
      push(new Uint8Array(local.buffer));
      push(nameBytes);
      push(data);
      var cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, (3 << 8) | 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, flags, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, stamp.time, true);
      cen.setUint16(14, stamp.date, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(38, 0x81A40000, true);
      cen.setUint32(42, localOffset, true);
      centrals.push({ header: new Uint8Array(cen.buffer), nameBytes: nameBytes });
    });
    var cdOffset = offset;
    var cdSize = 0;
    centrals.forEach(function (c) { push(c.header); push(c.nameBytes); cdSize += c.header.length + c.nameBytes.length; });
    if (items.length >= 0xFFFF || cdOffset >= 0xFFFFFFFF || cdSize >= 0xFFFFFFFF) {
      throw new Error('Too many or too large files for a plain ZIP.');
    }
    var eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, items.length, true);
    eocd.setUint16(10, items.length, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, cdOffset, true);
    push(new Uint8Array(eocd.buffer));
    var out = new Uint8Array(offset);
    var pos = 0;
    parts.forEach(function (b) { out.set(b, pos); pos += b.length; });
    return out;
  }

  function leafName(p) {
    var parts = String(p).split(/[\\/]+/).filter(function (s) { return s.length > 0; });
    return parts.length ? parts[parts.length - 1] : String(p);
  }

  function dedupeNames(names) {
    var seen = {};
    return names.map(function (name) {
      if (!Object.prototype.hasOwnProperty.call(seen, name)) { seen[name] = 1; return name; }
      var idx = name.lastIndexOf('.');
      var base = idx > 0 ? name.slice(0, idx) : name;
      var ext = idx > 0 ? name.slice(idx) : '';
      var n = seen[name] + 1;
      var candidate = base + ' (' + n + ')' + ext;
      while (Object.prototype.hasOwnProperty.call(seen, candidate)) { n += 1; candidate = base + ' (' + n + ')' + ext; }
      seen[name] = n;
      seen[candidate] = 1;
      return candidate;
    });
  }

  function validateOutputName(name) {
    var n = String(name == null ? '' : name).trim();
    if (!n) { return { ok: false, error: 'Give the ZIP file a name.' }; }
    if (n.length > 80) { return { ok: false, error: 'ZIP file name is too long (80 characters maximum).' }; }
    if (/[\\/<>:"|?*\x00-\x1f]/.test(n)) { return { ok: false, error: 'ZIP file name cannot contain / \\ : * ? " < > | characters.' }; }
    if (!/\.zip$/i.test(n)) { return { ok: false, error: 'ZIP file name must end with .zip.' }; }
    if (/^\.zip$/i.test(n)) { return { ok: false, error: 'ZIP file name needs letters before .zip.' }; }
    return { ok: true, name: n };
  }

  function formatSize(n) {
    if (n < 1024) { return n + ' B'; }
    if (n < 1024 * 1024) { return (n / 1024).toFixed(1) + ' KB'; }
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  window.ZipToolLib = {
    crc32: crc32, parseZip: parseZip, extractEntry: extractEntry, createZip: createZip,
    leafName: leafName, dedupeNames: dedupeNames, validateOutputName: validateOutputName,
    formatSize: formatSize
  };

  function downloadBytes(bytes, filename, type) {
    var blob = new Blob([bytes], { type: type || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var openZip = document.getElementById('openZip');
  if (!openZip) { return; }
  var statusEl = document.getElementById('status');
  var entryList = document.getElementById('entryList');
  var extractAllBtn = document.getElementById('extractAllBtn');
  var createFiles = document.getElementById('createFiles');
  var pickedList = document.getElementById('pickedList');
  var outputName = document.getElementById('outputName');
  var createBtn = document.getElementById('createBtn');
  var clearPickedBtn = document.getElementById('clearPickedBtn');

  var currentBuf = null;
  var currentEntries = [];
  var picked = [];

  function setStatus(msg, isError) {
    statusEl.textContent = msg;
    statusEl.style.color = isError ? '#b91c1c' : '';
  }

  function renderEntries() {
    entryList.innerHTML = '';
    var fileEntries = currentEntries.filter(function (e) { return !e.isDir; });
    var taken = {};
    fileEntries.forEach(function (e) {
      var leaf = leafName(e.name);
      taken[leaf] = (taken[leaf] || 0) + 1;
    });
    var deduped = dedupeNames(fileEntries.map(function (e) { return leafName(e.name); }));
    var fi = 0;
    currentEntries.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'entry-row';
      var nameEl = document.createElement('span');
      nameEl.className = 'entry-name';
      nameEl.textContent = entry.isDir ? entry.name : entry.name + '  ->  ' + deduped[fi];
      var sizeEl = document.createElement('span');
      sizeEl.className = 'entry-size';
      sizeEl.textContent = entry.isDir ? 'folder' : formatSize(entry.size);
      row.appendChild(nameEl);
      row.appendChild(sizeEl);
      if (!entry.isDir) {
        var idx = fi;
        var srcEntry = entry;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'extract-one';
        btn.textContent = 'Extract';
        btn.addEventListener('click', function () {
          extractAllBtn.disabled = true;
          extractEntry(currentBuf, srcEntry).then(function (data) {
            downloadBytes(data, deduped[idx]);
            setStatus('Extracted ' + deduped[idx] + ' (' + formatSize(data.length) + '). Check your downloads folder.');
          }).catch(function (err) {
            setStatus('Error: ' + err.message, true);
          }).then(function () { extractAllBtn.disabled = currentEntries.length === 0; });
        });
        row.appendChild(btn);
        fi += 1;
      }
      entryList.appendChild(row);
    });
    extractAllBtn.disabled = fileEntries.length === 0;
  }

  openZip.addEventListener('change', function () {
    var f = openZip.files && openZip.files[0];
    entryList.innerHTML = '';
    currentBuf = null;
    currentEntries = [];
    extractAllBtn.disabled = true;
    if (!f) { return; }
    setStatus('Reading ' + f.name + '…');
    f.arrayBuffer().then(function (buf) {
      var entries = parseZip(buf);
      currentBuf = buf;
      currentEntries = entries;
      renderEntries();
      var files = entries.filter(function (e) { return !e.isDir; }).length;
      setStatus('Loaded ' + f.name + ': ' + entries.length + ' entries, ' + files + ' files. Folders are flattened on extract; duplicate names get a (2), (3) suffix.');
    }).catch(function (err) {
      setStatus('Error: ' + err.message, true);
    });
  });

  extractAllBtn.addEventListener('click', function () {
    if (!currentBuf || !currentEntries.length) { return; }
    extractAllBtn.disabled = true;
    var fileEntries = currentEntries.filter(function (e) { return !e.isDir; });
    var deduped = dedupeNames(fileEntries.map(function (e) { return leafName(e.name); }));
    var chain = Promise.resolve();
    fileEntries.forEach(function (entry, i) {
      chain = chain.then(function () {
        return extractEntry(currentBuf, entry).then(function (data) {
          downloadBytes(data, deduped[i]);
          setStatus('Extracting ' + (i + 1) + ' of ' + fileEntries.length + ': ' + deduped[i] + '…');
          return sleep(400);
        });
      });
    });
    chain.then(function () {
      setStatus('Done: extracted ' + fileEntries.length + ' files. Check your downloads folder. If your browser blocks multiple downloads, use the Extract button on each file instead.');
    }).catch(function (err) {
      setStatus('Error: ' + err.message + ' Files before the error were already downloaded.', true);
    }).then(function () { extractAllBtn.disabled = false; });
  });

  function renderPicked() {
    pickedList.innerHTML = '';
    picked.forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'entry-row';
      var n = document.createElement('span');
      n.className = 'entry-name';
      n.textContent = f.name;
      var s = document.createElement('span');
      s.className = 'entry-size';
      s.textContent = formatSize(f.size);
      row.appendChild(n);
      row.appendChild(s);
      pickedList.appendChild(row);
    });
    createBtn.disabled = picked.length === 0;
    clearPickedBtn.disabled = picked.length === 0;
  }

  createFiles.addEventListener('change', function () {
    picked = createFiles.files ? Array.prototype.slice.call(createFiles.files) : [];
    renderPicked();
    if (picked.length) {
      setStatus(picked.length + ' file(s) picked. They stay on this device until you create the ZIP.');
    }
  });

  clearPickedBtn.addEventListener('click', function () {
    picked = [];
    createFiles.value = '';
    renderPicked();
    setStatus('Picked files cleared.');
  });

  createBtn.addEventListener('click', function () {
    var v = validateOutputName(outputName.value);
    if (!v.ok) { setStatus('Error: ' + v.error, true); return; }
    if (!picked.length) { setStatus('Error: Pick at least one file first.', true); return; }
    createBtn.disabled = true;
    setStatus('Creating ZIP…');
    var reads = picked.map(function (f) {
      return f.arrayBuffer().then(function (ab) { return { name: f.name, data: new Uint8Array(ab) }; });
    });
    Promise.all(reads).then(function (items) {
      var deduped = dedupeNames(items.map(function (it) { return it.name; }));
      var named = items.map(function (it, i) { return { name: deduped[i], data: it.data }; });
      var zip = createZip(named);
      downloadBytes(zip, v.name, 'application/zip');
      setStatus('Created ' + v.name + ' (' + formatSize(zip.length) + ') from ' + named.length + ' file(s). Check your downloads folder.');
    }).catch(function (err) {
      setStatus('Error: ' + err.message, true);
    }).then(function () { createBtn.disabled = picked.length === 0; });
  });

  renderPicked();
})();
