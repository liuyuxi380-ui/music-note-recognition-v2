/* audio.js — 解码、单声道混音、示例音频合成 */
(function (global) {
  'use strict';

  function sharedContext() {
    if (!global.__actx) {
      var Ctor = global.AudioContext || global.webkitAudioContext;
      if (!Ctor) throw new Error('当前浏览器不支持 Web Audio API');
      global.__actx = new Ctor({ latencyHint: 'interactive' });
    }
    return global.__actx;
  }

  // 解码文件 → { mono: Float32Array, sampleRate, duration }
  function decodeFile(file) {
    var ctx = sharedContext();
    return file.arrayBuffer().then(function (buf) {
      return new Promise(function (resolve, reject) {
        ctx.decodeAudioData(
          buf,
          function (ab) { resolve(toMono(ab)); },
          function (e) { reject(new Error('音频解码失败：' + (e && e.message ? e.message : '格式可能不受支持'))); }
        );
      });
    });
  }

  function toMono(audioBuffer) {
    var ch = audioBuffer.numberOfChannels;
    var len = audioBuffer.length;
    var mono = new Float32Array(len);
    for (var c = 0; c < ch; c++) {
      var data = audioBuffer.getChannelData(c);
      for (var i = 0; i < len; i++) mono[i] += data[i];
    }
    if (ch > 1) {
      for (var j = 0; j < len; j++) mono[j] /= ch;
    }
    return { mono: mono, sampleRate: audioBuffer.sampleRate, duration: audioBuffer.duration };
  }

  // 合成一段示例：C–Am–F–G 各 1.2 秒，含琶音式起音，用于无文件时自测算法
  function synthesizeDemo(sampleRate) {
    sampleRate = sampleRate || 44100;
    var chords = [
      [48, 52, 55, 60],   // C  major (C3 E3 G3 C4)
      [45, 48, 52, 57],   // A  minor (A2 C3 E3 A3)
      [41, 45, 48, 53],   // F  major (F2 A2 C3 F3)
      [43, 47, 50, 55]    // G  major (G2 B2 D3 G3)
    ];
    var per = 1.2;
    var total = Math.ceil(sampleRate * per * chords.length);
    var out = new Float32Array(total);
    var freq = function (m) { return 440 * Math.pow(2, (m - 69) / 12); };

    for (var ci = 0; ci < chords.length; ci++) {
      var start = Math.floor(ci * per * sampleRate);
      var chord = chords[ci];
      for (var ni = 0; ni < chord.length; ni++) {
        var noteStart = start + Math.floor(ni * 0.035 * sampleRate); // 轻微琶音
        var f = freq(chord[ni]);
        var amp = 0.16 / (1 + ni * 0.18);
        var durSamples = Math.floor((per - ni * 0.035 - 0.06) * sampleRate);
        for (var s = 0; s < durSamples; s++) {
          var t = s / sampleRate;
          var tEnd = durSamples / sampleRate;
          // 升余弦起音 + 指数衰减 + 末端淡出，避免爆音宽带瞬态干扰识别
          var atk = t < 0.012 ? 0.5 - 0.5 * Math.cos(Math.PI * t / 0.012) : 1;
          var rel = (tEnd - t) < 0.05 ? 0.5 - 0.5 * Math.cos(Math.PI * (tEnd - t) / 0.05) : 1;
          var env = atk * rel * Math.exp(-t * 1.3);
          // 带少量谐波的类钢琴音色
          var v = Math.sin(2 * Math.PI * f * t)
                + 0.42 * Math.sin(2 * Math.PI * 2 * f * t)
                + 0.2 * Math.sin(2 * Math.PI * 3 * f * t)
                + 0.09 * Math.sin(2 * Math.PI * 4 * f * t);
          var idx = noteStart + s;
          if (idx < total) out[idx] += amp * env * v * 0.5;
        }
      }
    }
    // 峰值归一化到 0.8
    var peak = 0;
    for (var i = 0; i < total; i++) if (Math.abs(out[i]) > peak) peak = Math.abs(out[i]);
    if (peak > 0) {
      var g = 0.8 / peak;
      for (var j = 0; j < total; j++) out[j] *= g;
    }
    return { mono: out, sampleRate: sampleRate, duration: total / sampleRate };
  }

  // 单声道 PCM → WAV Blob（用于下载示例音频）
  function monoToWavBlob(mono, sampleRate) {
    var len = mono.length;
    var buffer = new ArrayBuffer(44 + len * 2);
    var view = new DataView(buffer);
    function wstr(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
    wstr(0, 'RIFF');
    view.setUint32(4, 36 + len * 2, true);
    wstr(8, 'WAVE');
    wstr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    wstr(36, 'data');
    view.setUint32(40, len * 2, true);
    var off = 44;
    for (var i = 0; i < len; i++, off += 2) {
      var s = Math.max(-1, Math.min(1, mono[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  global.NoteAudio = {
    decodeFile: decodeFile,
    synthesizeDemo: synthesizeDemo,
    monoToWavBlob: monoToWavBlob,
    sharedContext: sharedContext
  };
})(typeof window !== 'undefined' ? window : this);
