/* roll.js — 钢琴卷帘 / 频谱视图渲染（Canvas） */
(function (global) {
  'use strict';

  var NOTE_NAMES = global.NoteAnalysis.NOTE_NAMES;

  // 12 个音级的配色（同一调性体系内的协调色板）
  var PC_COLORS = [
    '#e8635a', '#ef8b46', '#e9b23c', '#c9cc4a', '#7fc96a', '#46c08d',
    '#3cbaa8', '#3fa9c9', '#4d7fd6', '#6f63cf', '#a35fc4', '#d4579b'
  ];

  function PianoRoll(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.notes = [];
    this.chords = [];
    this.spec = null;
    this.showSpectrum = false;
    this.pxPerSec = 90;
    this.offsetSec = 0;
    this.midiTop = 96;
    this.pxPerRow = 14;
    this.gutterW = 58;
    this.rulerH = 30;
    this.chordH = 30;
    this.duration = 0;
    this.playhead = -1;
    this.hover = null;
    this.onSeek = null;
    this.tempo = 120;
    this._drag = null;
    this._bind();
    this._resize();
  }

  PianoRoll.prototype._resize = function () {
    var dpr = global.devicePixelRatio || 1;
    var rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = rect.width;
    this.h = rect.height;
    this.draw();
  };

  PianoRoll.prototype.setData = function (result) {
    this.notes = result.notes;
    this.chords = result.chords || [];
    this.spec = result.spec;
    this.duration = result.duration;
    this.tempo = result.tempo || 120;
    this.fitView();
    this.draw();
  };

  PianoRoll.prototype.fitView = function () {
    var lo = 127, hi = 0;
    this.notes.forEach(function (n) {
      if (n.midi < lo) lo = n.midi;
      if (n.midi > hi) hi = n.midi;
    });
    if (lo > hi) { lo = this.spec ? this.spec.pitchMin : 48; hi = this.spec ? this.spec.pitchMax : 84; }
    lo = Math.max(0, lo - 3);
    hi = Math.min(127, hi + 3);
    this.midiTop = hi + 1;
    this.midiBottom = lo;
    var rows = hi + 1 - lo;
    var usableH = Math.max(80, this.h - this.rulerH - this.chordH);
    this.pxPerRow = Math.max(5, Math.min(26, usableH / rows));
    var usableW = Math.max(80, this.w - this.gutterW);
    this.pxPerSec = this.duration > 0 ? usableW / this.duration : 90;
    this.offsetSec = 0;
  };

  PianoRoll.prototype._bind = function () {
    var self = this;
    global.addEventListener('resize', function () { self._resize(); });

    this.canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var rect = self.canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left - self.gutterW;
      var my = e.clientY - rect.top - self.rulerH - self.chordH;
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        // 纵向缩放
        var tRow = self.midiTop - my / self.pxPerRow;
        var factorY = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        self.pxPerRow = Math.max(4, Math.min(48, self.pxPerRow * factorY));
        self.midiTop = tRow + my / self.pxPerRow;
      } else {
        var tSec = self.offsetSec + mx / self.pxPerSec;
        var factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        self.pxPerSec = Math.max(6, Math.min(2400, self.pxPerSec * factor));
        self.offsetSec = Math.max(-0.5, tSec - mx / self.pxPerSec);
      }
      self.draw();
    }, { passive: false });

    this.canvas.addEventListener('mousedown', function (e) {
      var rect = self.canvas.getBoundingClientRect();
      var x = e.clientX - rect.left, y = e.clientY - rect.top;
      if (x < self.gutterW || y < self.rulerH) {
        if (self.onSeek) {
          var t = self.offsetSec + (x - self.gutterW) / self.pxPerSec;
          if (y < self.rulerH && t >= 0) self.onSeek(t);
          return;
        }
      }
      self._drag = { x: e.clientX, y: e.clientY, off: self.offsetSec, top: self.midiTop };
      self.canvas.style.cursor = 'grabbing';
    });

    global.addEventListener('mousemove', function (e) {
      if (self._drag) {
        var dx = e.clientX - self._drag.x;
        var dy = e.clientY - self._drag.y;
        self.offsetSec = self._drag.off - dx / self.pxPerSec;
        self.midiTop = self._drag.top + dy / self.pxPerRow;
        self.draw();
        return;
      }
      self._updateHover(e);
    });

    global.addEventListener('mouseup', function () {
      self._drag = null;
      self.canvas.style.cursor = 'crosshair';
    });

    this.canvas.addEventListener('click', function (e) {
      var rect = self.canvas.getBoundingClientRect();
      var x = e.clientX - rect.left, y = e.clientY - rect.top;
      if (self.hover && self.onSeek) { self.onSeek(self.hover.note.start); return; }
      if (x > self.gutterW && y > self.rulerH && self.onSeek) {
        self.onSeek(self.offsetSec + (x - self.gutterW) / self.pxPerSec);
      }
    });

    this.canvas.addEventListener('mouseleave', function () {
      self.hover = null;
      self.draw();
      var tip = document.getElementById('rollTip');
      if (tip) tip.style.display = 'none';
    });
  };

  PianoRoll.prototype._updateHover = function (e) {
    var rect = this.canvas.getBoundingClientRect();
    var x = e.clientX - rect.left, y = e.clientY - rect.top;
    var t = this.offsetSec + (x - this.gutterW) / this.pxPerSec;
    var midi = Math.floor(this.midiTop - (y - this.rulerH - this.chordH) / this.pxPerRow);
    var found = null;
    for (var i = 0; i < this.notes.length; i++) {
      var n = this.notes[i];
      if (n.midi === midi && t >= n.start && t <= n.end) { found = n; break; }
    }
    var tip = document.getElementById('rollTip');
    var changed = (found && this.hover && found.id !== this.hover.note.id) || (!!found !== !!this.hover);
    this.hover = found ? { note: found } : null;
    if (tip) {
      if (found) {
        tip.style.display = 'block';
        tip.style.left = Math.min(rect.right - 210, e.clientX + 14) + 'px';
        tip.style.top = (e.clientY - 62) + 'px';
        tip.innerHTML =
          '<b>' + found.name + '</b> <span class="dim">MIDI ' + found.midi +
          ' · ' + Math.round(global.NoteAnalysis.midiToFreq(found.midi)) + ' Hz</span><br>' +
          '<span class="dim">' + found.start.toFixed(2) + 's → ' + found.end.toFixed(2) +
          's（' + (found.end - found.start).toFixed(2) + 's）</span><br>' +
          '<span class="dim">力度 ' + found.velocity + ' · 置信度 ' + (found.confidence * 100).toFixed(0) + '%</span>';
      } else {
        tip.style.display = 'none';
      }
    }
    if (changed) this.draw();
  };

  PianoRoll.prototype.xOf = function (sec) { return this.gutterW + (sec - this.offsetSec) * this.pxPerSec; };
  PianoRoll.prototype.yOf = function (midi) { return this.rulerH + this.chordH + (this.midiTop - midi - 1) * this.pxPerRow; };

  PianoRoll.prototype.draw = function () {
    var ctx = this.ctx;
    if (!this.w) return;
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.fillStyle = '#0c1015';
    ctx.fillRect(0, 0, this.w, this.h);

    var top = this.rulerH + this.chordH;
    var left = this.gutterW;
    var viewH = this.h - top;
    var viewW = this.w - left;

    var midiHi = Math.ceil(this.midiTop);
    var midiLo = Math.floor(this.midiTop - viewH / this.pxPerRow) - 1;

    // 行背景（黑键行加深）+ 八度分隔
    for (var m = midiLo; m <= midiHi; m++) {
      var y = this.yOf(m);
      if (y + this.pxPerRow < top || y > this.h) continue;
      var pc = ((m % 12) + 12) % 12;
      var isBlack = [1, 3, 6, 8, 10].indexOf(pc) >= 0;
      ctx.fillStyle = isBlack ? '#11161d' : '#161c25';
      ctx.fillRect(left, y, viewW, this.pxPerRow - 0.5);
      if (pc === 0) {
        ctx.fillStyle = 'rgba(240,180,41,0.16)';
        ctx.fillRect(left, y + this.pxPerRow - 1.2, viewW, 1.2);
      }
    }

    // 频谱热力图
    if (this.showSpectrum && this.spec && this.spec.frames) this._drawSpectrum(left, top, viewW, viewH, midiLo, midiHi);

    // 时间网格
    var beat = 60 / this.tempo;
    var stepSec = this._gridStep(beat);
    var t0 = Math.max(0, Math.floor(this.offsetSec / stepSec) * stepSec);
    var tEnd = this.offsetSec + viewW / this.pxPerSec;
    ctx.lineWidth = 1;
    for (var t = t0; t <= tEnd; t += stepSec) {
      var x = Math.round(this.xOf(t)) + 0.5;
      if (x < left) continue;
      var isBar = Math.abs(t / (beat * 4) - Math.round(t / (beat * 4))) < 1e-6;
      ctx.strokeStyle = isBar ? 'rgba(139,149,165,0.30)' : 'rgba(139,149,165,0.12)';
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, this.h);
      ctx.stroke();
    }

    // 和弦轨
    this._drawChordLane(left, top);

    // 音符
    if (!this.showSpectrum) {
      for (var i = 0; i < this.notes.length; i++) {
        var n = this.notes[i];
        if (n.end < this.offsetSec || n.start > tEnd) continue;
        if (n.midi < midiLo - 1 || n.midi > midiHi + 1) continue;
        var nx = Math.max(left, this.xOf(n.start));
        var nw = Math.max(2.5, this.xOf(n.end) - nx);
        var ny = this.yOf(n.midi);
        var nh = Math.max(3, this.pxPerRow - 1.5);
        var col = PC_COLORS[n.pitchClass];
        var isHover = this.hover && this.hover.note.id === n.id;
        ctx.globalAlpha = 0.30 + 0.68 * Math.min(1, n.confidence);
        ctx.fillStyle = col;
        this._roundRect(nx, ny + 0.75, nw, nh, Math.min(3, nh / 2.5));
        ctx.fill();
        ctx.globalAlpha = 1;
        if (isHover || n.confidence > 0.75) {
          ctx.strokeStyle = isHover ? '#ffffff' : 'rgba(255,255,255,0.32)';
          ctx.lineWidth = isHover ? 1.8 : 0.8;
          this._roundRect(nx, ny + 0.75, nw, nh, Math.min(3, nh / 2.5));
          ctx.stroke();
        }
        if (nw > 26 && nh > 9) {
          ctx.fillStyle = 'rgba(12,16,21,0.88)';
          ctx.font = '600 ' + Math.min(11, nh - 3) + 'px "IBM Plex Mono", monospace';
          ctx.textBaseline = 'middle';
          ctx.fillText(n.name, nx + 5, ny + 0.75 + nh / 2);
        }
      }
    }

    this._drawGutter(midiLo, midiHi, top);
    this._drawRuler(t0, tEnd, stepSec, beat);

    // 播放头
    if (this.playhead >= 0) {
      var px = this.xOf(this.playhead);
      if (px >= left && px <= this.w) {
        ctx.strokeStyle = '#f0b429';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, this.h);
        ctx.stroke();
      }
    }
  };

  PianoRoll.prototype._gridStep = function (beat) {
    var candidates = [beat / 4, beat / 2, beat, beat * 2, beat * 4, beat * 8, 1, 2, 5, 10, 30, 60];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] * this.pxPerSec > 56) return candidates[i];
    }
    return 120;
  };

  PianoRoll.prototype._drawSpectrum = function (left, top, viewW, viewH, midiLo, midiHi) {
    var sp = this.spec;
    var ctx = this.ctx;
    var tStart = this.offsetSec, tEnd = this.offsetSec + viewW / this.pxPerSec;
    var f0 = Math.max(0, Math.floor(tStart / sp.hopSec));
    var f1 = Math.min(sp.nFrames - 1, Math.ceil(tEnd / sp.hopSec));
    var bins = sp.nBins;
    var maxVal = 0;
    for (var f = f0; f <= f1; f++) {
      for (var b = 0; b < bins; b++) {
        var v = sp.frames[f * bins + b];
        if (v > maxVal) maxVal = v;
      }
    }
    if (maxVal <= 0) return;
    var logMax = Math.log(1 + maxVal * 60);
    for (var fi = f0; fi <= f1; fi++) {
      var x = this.xOf(fi * sp.hopSec);
      var wpx = Math.max(1, sp.hopSec * this.pxPerSec + 0.6);
      for (var m = midiLo; m <= midiHi; m++) {
        var bi = m - sp.pitchMin;
        if (bi < 0 || bi >= bins) continue;
        var val = sp.frames[fi * bins + bi];
        if (val <= 0) continue;
        var norm = Math.log(1 + val * 60) / logMax;
        if (norm < 0.04) continue;
        var y = this.yOf(m);
        ctx.fillStyle = 'rgba(' + Math.round(63 + 192 * norm) + ',' + Math.round(120 + 100 * (1 - norm)) + ',' + Math.round(180 - 90 * norm) + ',' + (0.15 + 0.75 * norm) + ')';
        ctx.fillRect(x, y, wpx, this.pxPerRow);
      }
    }
  };

  PianoRoll.prototype._drawChordLane = function (left, top) {
    var ctx = this.ctx;
    var y = this.rulerH;
    ctx.fillStyle = '#131922';
    ctx.fillRect(left, y, this.w - left, this.chordH);
    ctx.strokeStyle = 'rgba(139,149,165,0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y + this.chordH + 0.5);
    ctx.lineTo(this.w, y + this.chordH + 0.5);
    ctx.stroke();

    var tEnd = this.offsetSec + (this.w - left) / this.pxPerSec;
    for (var i = 0; i < this.chords.length; i++) {
      var c = this.chords[i];
      if (c.end < this.offsetSec || c.start > tEnd) continue;
      var x = Math.max(left, this.xOf(c.start));
      var w = Math.max(2, this.xOf(c.end) - x);
      ctx.fillStyle = 'rgba(53,196,181,0.22)';
      ctx.fillRect(x, y + 4, w, this.chordH - 8);
      ctx.strokeStyle = 'rgba(53,196,181,0.62)';
      ctx.strokeRect(x + 0.5, y + 4.5, w - 1, this.chordH - 9);
      if (w > 30) {
        ctx.fillStyle = '#7fd8cb';
        ctx.font = '600 12px "IBM Plex Mono", monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(c.name, x + 6, y + this.chordH / 2);
      }
    }
    ctx.fillStyle = '#5f6b7c';
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText('和弦', 8, y + this.chordH / 2);
  };

  PianoRoll.prototype._drawGutter = function (midiLo, midiHi, top) {
    var ctx = this.ctx;
    ctx.fillStyle = '#10151c';
    ctx.fillRect(0, top, this.gutterW, this.h - top);
    ctx.strokeStyle = 'rgba(139,149,165,0.25)';
    ctx.beginPath();
    ctx.moveTo(this.gutterW + 0.5, top);
    ctx.lineTo(this.gutterW + 0.5, this.h);
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (var m = midiLo; m <= midiHi; m++) {
      var y = this.yOf(m);
      if (y < top || y > this.h) continue;
      var pc = ((m % 12) + 12) % 12;
      var isBlack = [1, 3, 6, 8, 10].indexOf(pc) >= 0;
      if (this.pxPerRow >= 11 || pc === 0) {
        ctx.fillStyle = pc === 0 ? '#f0b429' : (isBlack ? '#5f6b7c' : '#a8b2c1');
        ctx.font = (pc === 0 ? '600 ' : '') + '10px "IBM Plex Mono", monospace';
        ctx.fillText(NOTE_NAMES[pc] + (Math.floor(m / 12) - 1), this.gutterW - 7, y + this.pxPerRow / 2);
      }
    }
    ctx.textAlign = 'left';
  };

  PianoRoll.prototype._drawRuler = function (t0, tEnd, stepSec, beat) {
    var ctx = this.ctx;
    ctx.fillStyle = '#10151c';
    ctx.fillRect(0, 0, this.w, this.rulerH);
    ctx.strokeStyle = 'rgba(139,149,165,0.25)';
    ctx.beginPath();
    ctx.moveTo(0, this.rulerH + 0.5);
    ctx.lineTo(this.w, this.rulerH + 0.5);
    ctx.stroke();
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (var t = t0; t <= tEnd; t += stepSec) {
      var x = this.xOf(t);
      if (x < this.gutterW) continue;
      ctx.fillStyle = '#8b95a5';
      ctx.fillText(this._fmtTime(t), x + 4, this.rulerH / 2);
      ctx.strokeStyle = 'rgba(139,149,165,0.35)';
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, this.rulerH - 7);
      ctx.lineTo(Math.round(x) + 0.5, this.rulerH);
      ctx.stroke();
    }
    ctx.fillStyle = '#5f6b7c';
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.fillText('时间', 8, this.rulerH / 2);
  };

  PianoRoll.prototype._fmtTime = function (t) {
    if (t >= 60) {
      var m = Math.floor(t / 60), s = t - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    }
    return t.toFixed(t % 1 === 0 ? 0 : 1) + 's';
  };

  PianoRoll.prototype._roundRect = function (x, y, w, h, r) {
    var ctx = this.ctx;
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };

  PianoRoll.prototype.setPlayhead = function (sec) {
    this.playhead = sec;
    this.draw();
  };

  // 让播放头始终可见
  PianoRoll.prototype.followPlayhead = function (sec) {
    var left = this.gutterW;
    var viewW = this.w - left;
    var x = this.xOf(sec);
    if (x < left + 20 || x > this.w - 20) {
      this.offsetSec = Math.max(0, sec - viewW / this.pxPerSec * 0.25);
    }
    this.setPlayhead(sec);
  };

  PianoRoll.prototype.highlightNote = function (id) {
    for (var i = 0; i < this.notes.length; i++) {
      if (this.notes[i].id === id) {
        this.hover = { note: this.notes[i] };
        break;
      }
    }
    this.draw();
  };

  global.PianoRoll = PianoRoll;
})(typeof window !== 'undefined' ? window : this);
