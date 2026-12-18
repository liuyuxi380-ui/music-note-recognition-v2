/* app.js — 界面状态、交互、播放同步、导出 */
(function (global) {
  'use strict';

  var A = global.NoteAnalysis;
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    audio: null,          // { mono, sampleRate, duration }
    fileName: '',
    fileUrl: null,
    result: null,
    busy: false
  };

  var roll = new global.PianoRoll($('roll'));
  var player = $('player');

  /* ---------- 工具 ---------- */

  function toast(msg, isErr) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.className = 'toast'; }, 3200);
  }

  function fmtTime(s) { return (s || 0).toFixed(2); }

  function setBusy(busy, title, text) {
    state.busy = busy;
    var ov = $('overlay');
    if (busy) {
      ov.classList.remove('hidden');
      $('ovTitle').textContent = title || '正在分析…';
      $('ovText').textContent = text || '';
      $('ovProgress').style.display = 'block';
      $('ovSteps').style.display = 'none';
      $('ovBar').style.width = '0%';
      $('ovLabel').textContent = '准备中…';
    } else {
      ov.classList.add('hidden');
      $('ovProgress').style.display = 'none';
      $('ovSteps').style.display = 'flex';
    }
  }

  /* ---------- 音域下拉 ---------- */

  (function initPitchSelects() {
    var minSel = $('pitchMin'), maxSel = $('pitchMax');
    for (var m = 21; m <= 108; m++) {
      var o1 = document.createElement('option');
      o1.value = m; o1.textContent = A.midiToName(m) + ' (' + m + ')';
      minSel.appendChild(o1);
      var o2 = document.createElement('option');
      o2.value = m; o2.textContent = A.midiToName(m) + ' (' + m + ')';
      maxSel.appendChild(o2);
    }
    minSel.value = 33;   // A1
    maxSel.value = 96;   // C7
  })();

  /* ---------- 音源载入 ---------- */

  function showChip(name, sub) {
    $('fileChip').innerHTML =
      '<div class="file-chip">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="#35c4b5" stroke-width="1.7" stroke-linecap="round" style="width:18px;height:18px;flex:none">' +
      '<path d="M9 18V5l10-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="16" cy="16" r="3"></circle></svg>' +
      '<div class="meta"><div class="name">' + escapeHtml(name) + '</div><div class="sub mono">' + sub + '</div></div></div>';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function loadAudio(audio, name, url) {
    state.audio = audio;
    state.fileName = name;
    if (state.fileUrl && state.fileUrl !== url) URL.revokeObjectURL(state.fileUrl);
    state.fileUrl = url;
    player.src = url;
    showChip(name, audio.duration.toFixed(2) + ' s · ' + audio.sampleRate + ' Hz · 单声道混音');
    $('btnAnalyze').disabled = false;
    $('tDur').textContent = fmtTime(audio.duration);
    setBusy(false);
    $('ovTitle').textContent = '音频已就绪';
    $('ovText').textContent = '「' + name + '」共 ' + audio.duration.toFixed(2) + ' 秒。确认左侧参数后点击「开始分析」。';
    $('overlay').classList.remove('hidden');
    // 分析按钮文案提示长音频耗时
    if (audio.duration > 180) {
      toast('音频较长（' + Math.round(audio.duration) + ' 秒），标准档预计需要十几秒到半分钟');
    }
  }

  $('drop').addEventListener('click', function () { $('file').click(); });
  $('file').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) handleFile(f);
  });
  ['dragenter', 'dragover'].forEach(function (ev) {
    $('drop').addEventListener(ev, function (e) { e.preventDefault(); $('drop').classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    $('drop').addEventListener(ev, function (e) { e.preventDefault(); $('drop').classList.remove('over'); });
  });
  $('drop').addEventListener('drop', function (e) {
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  function handleFile(file) {
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|m4a|aac|ogg|oga|flac|webm|opus)$/i.test(file.name)) {
      toast('看起来不是音频文件，仍会尝试解码', true);
    }
    setBusy(true, '正在解码音频…', '');
    global.NoteAudio.decodeFile(file).then(function (audio) {
      loadAudio(audio, file.name, URL.createObjectURL(file));
    }).catch(function (err) {
      setBusy(false);
      $('ovTitle').textContent = '解码失败';
      $('ovText').textContent = err.message || '无法解码该文件';
      $('overlay').classList.remove('hidden');
      toast(err.message || '解码失败', true);
    });
  }

  $('btnDemo').addEventListener('click', function () {
    var audio = global.NoteAudio.synthesizeDemo(44100);
    var blob = global.NoteAudio.monoToWavBlob(audio.mono, audio.sampleRate);
    loadAudio(audio, '内置示例 · C–Am–F–G 琶音和弦', URL.createObjectURL(blob));
  });

  /* ---------- 识别模式 ---------- */

  var VOCAL_RANGES = {
    general: { min: 41, max: 84 },   // F2  – C6
    male: { min: 43, max: 69 },      // G2  – A4
    female: { min: 55, max: 81 },    // G3  – A5
    wide: { min: 36, max: 84 }       // C2  – C6
  };
  var savedRange = null;
  var savedPoly = null;

  function isVocalMode() { return $('mode').value === 'vocal'; }

  function applyMode() {
    var vocal = isVocalMode();
    $('vocalRangeField').style.display = vocal ? '' : 'none';
    $('polyField').style.opacity = vocal ? '0.45' : '1';
    $('poly').disabled = vocal;
    if (vocal) {
      $('modeHint').textContent = '只跟踪一条主唱旋律线：自动收窄到人声音域、锁定单声部，并用 Viterbi 全局搜索保证旋律连贯。和弦轨在此模式下不输出。';
      if (!savedRange) savedRange = { min: $('pitchMin').value, max: $('pitchMax').value };
      if (savedPoly === null) savedPoly = $('poly').value;
      applyVocalRange();
      $('poly').value = 1;
      $('vPoly').textContent = '1（锁定）';
    } else {
      $('modeHint').textContent = '同时跟踪多个声部，输出所有并发音符与和弦标签。';
      if (savedRange) { $('pitchMin').value = savedRange.min; $('pitchMax').value = savedRange.max; savedRange = null; }
      if (savedPoly !== null) { $('poly').value = savedPoly; savedPoly = null; }
      $('poly').disabled = false;
      $('vPoly').textContent = $('poly').value;
    }
  }

  function applyVocalRange() {
    var r = VOCAL_RANGES[$('vocalRange').value] || VOCAL_RANGES.general;
    $('pitchMin').value = r.min;
    $('pitchMax').value = r.max;
  }

  $('mode').addEventListener('change', applyMode);
  $('vocalRange').addEventListener('change', function () { if (isVocalMode()) applyVocalRange(); });

  /* ---------- 参数显示 ---------- */

  var SENS_LABEL = ['极保守', '保守', '偏低', '中', '偏高', '激进', '极激进'];
  $('sens').addEventListener('input', function () {
    var v = +this.value / 100;
    $('vSens').textContent = SENS_LABEL[Math.min(SENS_LABEL.length - 1, Math.floor(v * SENS_LABEL.length))];
  });
  $('poly').addEventListener('input', function () { $('vPoly').textContent = this.value; });
  $('minDur').addEventListener('input', function () { $('vDur').textContent = this.value + ' ms'; });

  /* ---------- 分析 ---------- */

  var QUALITY = {
    fast: { fftSize: 8192, hop: 2048 },
    std: { fftSize: 16384, hop: 2048 },
    fine: { fftSize: 32768, hop: 1024 }
  };

  $('btnAnalyze').addEventListener('click', function () {
    if (!state.audio || state.busy) return;
    var q = QUALITY[$('quality').value] || QUALITY.std;
    var pitchMin = +$('pitchMin').value, pitchMax = +$('pitchMax').value;
    if (pitchMax - pitchMin < 6) { toast('音域范围太窄，请至少跨越 6 个半音', true); return; }

    var vocal = isVocalMode();
    var opts = {
      fftSize: q.fftSize,
      hop: q.hop,
      pitchMin: pitchMin,
      pitchMax: pitchMax,
      maxPoly: vocal ? 1 : +$('poly').value,
      sensitivity: +$('sens').value / 100,
      minDuration: +$('minDur').value / 1000,
      vocalMode: vocal
    };

    setBusy(true, '正在分析音频…', '逐帧估计多基频，长音频请耐心等待。');
    var t0 = performance.now();

    A.analyze(state.audio.mono, state.audio.sampleRate, opts, function (p) {
      var pct = Math.round(p * 100);
      $('ovBar').style.width = pct + '%';
      $('ovLabel').textContent = '频谱分析与多基频估计 · ' + pct + '%';
    }).then(function (result) {
      var ms = performance.now() - t0;
      state.result = result;
      renderResult(result, ms);
      setBusy(false);
    }).catch(function (err) {
      console.error(err);
      setBusy(false);
      $('ovTitle').textContent = '分析失败';
      $('ovText').textContent = (err && err.message) || '未知错误';
      $('overlay').classList.remove('hidden');
      toast('分析失败：' + ((err && err.message) || '未知错误'), true);
    });
  });

  /* ---------- 渲染结果 ---------- */

  function renderResult(r, ms) {
    roll.setData(r);
    updateStats(r, ms);
    renderTable(r.notes);
    var on = r.notes.length > 0;
    ['btnMidi', 'btnCsv', 'btnJson', 'btnPlay', 'btnZoomIn', 'btnZoomOut', 'btnFit'].forEach(function (id) {
      $(id).disabled = !on;
    });
    if (!on) {
      $('overlay').classList.remove('hidden');
      $('ovTitle').textContent = '没有检测到音符';
      $('ovText').textContent = '试试提高「识别灵敏度」、放宽音域范围，或降低「最短音符时长」。若音频以打击乐或纯噪声为主，本算法可能无法给出稳定的音高。';
      $('ovSteps').style.display = 'none';
      $('ovProgress').style.display = 'none';
    } else {
      toast((r.params.vocalMode ? '人声主旋律模式 · ' : '') + '分析完成 · ' + r.notes.length +
        ' 个音符 · 耗时 ' + (ms / 1000).toFixed(1) + ' s · 自适应谐波包络 α=' + r.params.harmAlpha.toFixed(2));
    }
  }

  function updateStats(r, ms) {
    $('sNotes').innerHTML = r.notes.length + '<small>个</small>';
    if (r.notes.length) {
      var lo = 127, hi = 0;
      r.notes.forEach(function (n) { if (n.midi < lo) lo = n.midi; if (n.midi > hi) hi = n.midi; });
      $('sRange').innerHTML = escapeHtml(A.midiToName(lo)) + '<small>–</small>' + escapeHtml(A.midiToName(hi));
      var sum = 0;
      r.notes.forEach(function (n) { sum += n.confidence; });
      $('sConf').innerHTML = Math.round(sum / r.notes.length * 100) + '<small>%</small>';
    } else {
      $('sRange').textContent = '—';
      $('sConf').textContent = '—';
    }
    var ri = $('rangeInfo');
    if (r.params.vocalMode && r.params.autoRange) {
      ri.style.display = 'block';
      ri.textContent = '本次自动推断音域：' + A.midiToName(r.params.effectivePitchMin) + ' – ' +
        A.midiToName(r.params.effectivePitchMax) + '（依据 ' + r.params.autoRange.samples + ' 个浊音帧）';
    } else {
      ri.style.display = 'none';
    }
    $('sKey').innerHTML = r.key ? escapeHtml(r.key.name) + (r.key.weak ? '<small> 弱</small>' : '') : '—';
    $('sTempo').innerHTML = r.tempo + '<small>BPM</small>';
    $('sChords').innerHTML = r.params.vocalMode
      ? '—<small>人声模式不适用</small>'
      : (r.chords || []).length + '<small>段</small>';
  }

  function renderTable(notes) {
    var tb = $('tbody');
    if (!notes.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="9">未检测到音符</td></tr>';
      return;
    }
    var colors = [
      '#e8635a', '#ef8b46', '#e9b23c', '#c9cc4a', '#7fc96a', '#46c08d',
      '#3cbaa8', '#3fa9c9', '#4d7fd6', '#6f63cf', '#a35fc4', '#d4579b'
    ];
    var html = '';
    var limit = Math.min(notes.length, 1500);
    for (var i = 0; i < limit; i++) {
      var n = notes[i];
      var pct = Math.round(n.confidence * 100);
      html += '<tr data-start="' + n.start.toFixed(3) + '" data-id="' + n.id + '">' +
        '<td class="mono" style="color:var(--dim)">' + n.id + '</td>' +
        '<td class="note-name"><span class="swatch" style="background:' + colors[n.pitchClass] + '"></span>' + escapeHtml(n.name) + '</td>' +
        '<td class="mono">' + n.midi + '</td>' +
        '<td class="mono" style="color:var(--muted)">' + Math.round(A.midiToFreq(n.midi)) + ' Hz</td>' +
        '<td class="mono">' + fmtTime(n.start) + '</td>' +
        '<td class="mono">' + fmtTime(n.end) + '</td>' +
        '<td class="mono" style="color:var(--muted)">' + fmtTime(n.end - n.start) + '</td>' +
        '<td class="mono">' + n.velocity + '</td>' +
        '<td><span class="bar"><i style="width:' + pct + '%"></i></span><span class="mono" style="color:var(--muted)">' + pct + '%</span></td>' +
        '</tr>';
    }
    if (notes.length > limit) {
      html += '<tr class="empty-row"><td colspan="9">仅显示前 ' + limit + ' 条，完整数据请导出 CSV / JSON</td></tr>';
    }
    tb.innerHTML = html;
  }

  $('tbody').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-start]');
    if (!tr) return;
    var t = parseFloat(tr.getAttribute('data-start'));
    seekTo(Math.max(0, t - 0.05));
    Array.prototype.forEach.call($('tbody').querySelectorAll('tr'), function (x) { x.classList.remove('active'); });
    tr.classList.add('active');
    roll.highlightNote(parseInt(tr.getAttribute('data-id'), 10));
  });

  /* ---------- 播放 ---------- */

  function seekTo(t) {
    if (!player.src) return;
    player.currentTime = Math.max(0, t);
    roll.setPlayhead(t);
    $('tCur').textContent = fmtTime(t);
  }

  roll.onSeek = function (t) { seekTo(t); };

  $('btnPlay').addEventListener('click', function () {
    if (!player.src) return;
    if (player.paused) player.play(); else player.pause();
  });

  player.addEventListener('play', function () {
    $('playLabel').textContent = '暂停';
    $('icoPlay').innerHTML = '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>';
  });
  player.addEventListener('pause', function () {
    $('playLabel').textContent = '播放';
    $('icoPlay').innerHTML = '<polygon points="6 4 20 12 6 20 6 4"></polygon>';
  });
  player.addEventListener('ended', function () { player.pause(); });

  var rafId = null;
  function tick() {
    if (!player.paused && state.result) {
      var t = player.currentTime;
      $('tCur').textContent = fmtTime(t);
      if ($('chkFollow').checked) roll.followPlayhead(t); else roll.setPlayhead(t);
      highlightRowAt(t);
    }
    rafId = requestAnimationFrame(tick);
  }
  tick();

  var lastRow = null;
  function highlightRowAt(t) {
    var rows = $('tbody').querySelectorAll('tr[data-start]');
    var found = null;
    for (var i = 0; i < rows.length; i++) {
      if (parseFloat(rows[i].getAttribute('data-start')) <= t) found = rows[i]; else break;
    }
    if (found !== lastRow) {
      if (lastRow) lastRow.classList.remove('active');
      if (found) {
        found.classList.add('active');
        var wrap = document.querySelector('.table-wrap');
        var r = found.getBoundingClientRect(), w = wrap.getBoundingClientRect();
        if (r.top < w.top || r.bottom > w.bottom) {
          wrap.scrollTop += (r.top - w.top) - wrap.clientHeight / 2 + r.height / 2;
        }
      }
      lastRow = found;
    }
  }

  /* ---------- 视图控制 ---------- */

  $('chkSpectrum').addEventListener('change', function () {
    roll.showSpectrum = this.checked;
    roll.draw();
  });
  $('btnZoomIn').addEventListener('click', function () { zoomBy(1.4); });
  $('btnZoomOut').addEventListener('click', function () { zoomBy(1 / 1.4); });
  $('btnFit').addEventListener('click', function () { roll.fitView(); roll.draw(); });

  function zoomBy(f) {
    var center = roll.offsetSec + (roll.w - roll.gutterW) / roll.pxPerSec / 2;
    roll.pxPerSec = Math.max(6, Math.min(2400, roll.pxPerSec * f));
    roll.offsetSec = Math.max(-0.5, center - (roll.w - roll.gutterW) / roll.pxPerSec / 2);
    roll.draw();
  }

  /* ---------- 导出 ---------- */

  function baseName() {
    var n = state.fileName || '音频';
    return n.replace(/\.[^.]+$/, '').slice(0, 60);
  }

  function meta() {
    var r = state.result;
    return {
      fileName: state.fileName,
      mode: r.params.vocalMode ? '人声主旋律（Viterbi 单声部）' : '多音 / 和弦',
      duration: r.duration,
      sampleRate: r.sampleRate,
      tempo: r.tempo,
      key: r.key ? r.key.name : null,
      noteCount: r.notes.length,
      params: r.params
    };
  }

  $('btnMidi').addEventListener('click', function () {
    var r = state.result;
    if (!r || !r.notes.length) return;
    var sub = parseInt($('quantize').value, 10) || 0;
    var trimEl = $('trimSilence'), snapEl = $('notationSnap');
    var exportOpt = {
      trimSilence: trimEl ? !!trimEl.checked : true,
      notationSnap: snapEl ? !!snapEl.checked : true
    };
    var blob = global.MidiExport.notesToMidi(r.notes, r.tempo, baseName(), sub, exportOpt);
    global.MidiExport.download(blob, baseName() + '_音符.mid');
    // 提示的音符数要与实际写入文件的一致，须走与 notesToMidi 完全相同的处理顺序
    var preview = r.notes;
    if (exportOpt.trimSilence) preview = global.MidiExport.trimLeadingSilence(preview);
    if (sub > 0) preview = global.MidiExport.adaptiveQuantizeNotes(preview, r.tempo, sub);
    if (exportOpt.notationSnap) {
      preview = global.MidiExport.snapToNotation(preview, r.tempo, sub);
      preview = global.MidiExport.resolveOverlaps(preview, r.tempo);
    }
    toast('已导出 MIDI · ' + preview.length + ' 个音符 · ' + r.tempo + ' BPM · ' +
      (sub > 0 ? ('自适应量化，精度下限 1/' + (sub * 4)) : '未量化（时值为原始实数，打谱软件可能显示为 32/64 分音符与连音）') +
      (exportOpt.trimSilence ? ' · 已裁掉开头静音' : '') +
      (exportOpt.notationSnap && sub > 0 ? ' · 已对齐标准记谱时值' : ''));
  });

  $('btnCsv').addEventListener('click', function () {
    var r = state.result;
    if (!r || !r.notes.length) return;
    var blob = global.MidiExport.notesToCsv(r.notes, r.chords, meta());
    global.MidiExport.download(blob, baseName() + '_音符.csv');
    toast('已导出 CSV');
  });

  $('btnJson').addEventListener('click', function () {
    var r = state.result;
    if (!r || !r.notes.length) return;
    var blob = global.MidiExport.notesToJson(r, meta());
    global.MidiExport.download(blob, baseName() + '_音符.json');
    toast('已导出 JSON');
  });

  /* ---------- 尺寸自适应 ---------- */

  if (global.ResizeObserver) {
    new global.ResizeObserver(function () { roll._resize(); }).observe(document.querySelector('.canvas-wrap'));
  }
  global.addEventListener('resize', function () { roll._resize(); });

  // 键盘快捷键
  global.addEventListener('keydown', function (e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); if (!player.paused) player.pause(); else if (player.src) player.play(); }
    if (e.code === 'ArrowLeft') { e.preventDefault(); seekTo(player.currentTime - (e.shiftKey ? 1 : 0.2)); }
    if (e.code === 'ArrowRight') { e.preventDefault(); seekTo(player.currentTime + (e.shiftKey ? 1 : 0.2)); }
    if (e.key === 'f' || e.key === 'F') { roll.fitView(); roll.draw(); }
  });

  // 首次交互后解锁 AudioContext（部分浏览器策略）
  document.addEventListener('click', function once() {
    try {
      var ctx = global.NoteAudio.sharedContext();
      if (ctx.state === 'suspended') ctx.resume();
    } catch (e) { /* 忽略 */ }
    document.removeEventListener('click', once);
  });
})(typeof window !== 'undefined' ? window : this);
