/* analysis.js — 恒定Q频带谱、自适应谐波包络的多基频估计、音符切分、和弦与调性识别 */
(function (global) {
  'use strict';

  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function freqToMidi(f) { return 69 + 12 * Math.log2(f / 440); }
  function midiToName(m) {
    m = Math.round(m);
    return NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  }

  // 谐波幅度衰减指数：由标定阶段按实际音色自动确定
  var HARM_ALPHA = 0.9;
  function harmWeight(k) { return Math.pow(k, -HARM_ALPHA); }

  /* ---------- 恒定 Q 频带表：每个半音对应一段 FFT bin ---------- */

  function buildBands(fftSize, sampleRate, pitchMin, extMax) {
    var halfN = fftSize / 2;
    var nBins = extMax - pitchMin + 1;
    var lo = new Int32Array(nBins);
    var hi = new Int32Array(nBins);
    var taper = [];
    for (var i = 0; i < nBins; i++) {
      var f = midiToFreq(pitchMin + i);
      var klo = f * Math.pow(2, -1 / 24) * fftSize / sampleRate;
      var khi = f * Math.pow(2, 1 / 24) * fftSize / sampleRate;
      var a = Math.max(0, Math.floor(klo));
      var b = Math.min(halfN - 1, Math.ceil(khi));
      if (b < a) b = a;
      lo[i] = a; hi[i] = b;
      var w = new Float32Array(b - a + 1);
      var n = b - a + 1;
      for (var j = 0; j < n; j++) {
        var t = n <= 2 ? 1 : 0.5 - 0.5 * Math.cos(2 * Math.PI * (j + 0.5) / n);
        w[j] = 0.35 + 0.65 * t;
      }
      taper.push(w);
    }
    return {
      lo: lo, hi: hi, taper: taper, nBins: nBins,
      pitchMin: pitchMin, extMax: extMax, halfN: halfN,
      fftSize: fftSize, sampleRate: sampleRate
    };
  }

  function bandMax(residual, bands, idx) {
    var lo = bands.lo[idx], hi = bands.hi[idx], best = 0;
    for (var k = lo; k <= hi; k++) { var v = residual[k]; if (v > best) best = v; }
    return best;
  }

  function bandSubtract(residual, bands, idx, amount) {
    var lo = bands.lo[idx], hi = bands.hi[idx], tap = bands.taper[idx];
    for (var k = lo; k <= hi; k++) {
      var v = residual[k] - amount * tap[k - lo];
      residual[k] = v > 0 ? v : 0;
    }
  }

  /* ---------- 联合最小二乘拟合（谐波能量在各候选间分摊） ---------- */

  var _W = new Float32Array(0);
  var _nz = new Int32Array(0);
  var _nzCnt = new Int32Array(0);
  var _nzOff = new Int32Array(0);
  var _g = new Float32Array(0);
  var _exc = new Float32Array(0);
  var _oth = new Float32Array(0);
  var _gOut = new Float32Array(0);

  // needError 仅在标定兜底路径使用；正常检测跳过残差统计以省时
  function jointFit(frameVals, bands, cands, sweeps, needError, excessK) {
    var maxIdx = bands.nBins - 1;
    var nB = bands.nBins;
    var nC = cands.length;
    if (_W.length < nC * nB) _W = new Float32Array(nC * nB);
    if (_g.length < nC) {
      _g = new Float32Array(nC); _exc = new Float32Array(nC); _oth = new Float32Array(nC);
      _gOut = new Float32Array(nC);
    }
    if (_nz.length < nC * 17) _nz = new Int32Array(nC * 17);
    if (_nzOff.length < nC + 1) { _nzOff = new Int32Array(nC + 1); _nzCnt = new Int32Array(nC + 1); }
    var g = _g;
    var i, l, s, k, q;

    // 稠密权重矩阵（便于 O(1) 查询）+ 稀疏索引（便于快速遍历）
    var nzPos = 0;
    for (i = 0; i < nC; i++) {
      var row = i * nB;
      for (l = 0; l < nB; l++) _W[row + l] = 0;
      _nzOff[i] = nzPos;
      var cnt = 0;
      for (k = 1; k <= 16; k++) {
        var pos = Math.round(cands[i] + 12 * Math.log2(k));
        if (pos > maxIdx) break;
        var w = harmWeight(k);
        if (w > _W[row + pos]) {
          _W[row + pos] = w;
          _nz[nzPos++] = pos;
          cnt++;
        }
      }
      _nzCnt[i] = cnt;
      g[i] = 0;
    }
    _nzOff[nC] = nzPos;

    // 初始增益
    for (i = 0; i < nC; i++) {
      var num = 0, den = 0, off = _nzOff[i], cn = _nzCnt[i], row0 = i * nB;
      for (q = 0; q < cn; q++) {
        l = _nz[off + q];
        var ww = _W[row0 + l];
        num += ww * frameVals[l];
        den += ww * ww;
      }
      g[i] = den > 0 ? num / den : 0;
    }
    // Gauss-Seidel 迭代：逐个候选扣除其他候选的贡献后重估增益
    for (s = 0; s < sweeps; s++) {
      for (i = 0; i < nC; i++) {
        var rowI = i * nB, offI = _nzOff[i], cnI = _nzCnt[i];
        var n2 = 0, d2 = 0;
        for (q = 0; q < cnI; q++) {
          l = _nz[offI + q];
          var wi = _W[rowI + l];
          var other = 0;
          for (var j = 0; j < nC; j++) {
            if (j !== i) other += g[j] * _W[j * nB + l];
          }
          var target = frameVals[l] - other;
          if (target < 0) target = 0;
          n2 += wi * target;
          d2 += wi * wi;
        }
        g[i] = d2 > 0 && n2 / d2 > 0 ? n2 / d2 : 0;
      }
    }

    var errRatio = 0;
    if (needError) {
      var err = 0, energy = 0;
      for (l = 0; l < nB; l++) {
        var pred = 0;
        for (i = 0; i < nC; i++) pred += g[i] * _W[i * nB + l];
        var d = frameVals[l] - pred;
        err += d * d;
        energy += frameVals[l] * frameVals[l];
      }
      errRatio = energy > 0 ? err / energy : err;
    }

    // 基频存在性校验（单趟，避免级联误杀）：
    // 若某候选的基频频带已被其他候选的谐波解释掉，判为谐波幻影（如有 C3 时虚报 C5）
    for (i = 0; i < nC; i++) {
      if (g[i] <= 0) { _exc[i] = 1; _oth[i] = 0; continue; }
      var f0 = cands[i];
      if (f0 > maxIdx) { _exc[i] = 1; _oth[i] = 0; continue; }
      var otherF0 = 0;
      for (var j2 = 0; j2 < nC; j2++) {
        if (j2 !== i) otherF0 += g[j2] * _W[j2 * nB + f0];
      }
      _oth[i] = otherF0;
      _exc[i] = frameVals[f0] - otherF0;
    }
    var ek = excessK || 0.45;
    for (i = 0; i < nC; i++) {
      if (g[i] > 0 && (_exc[i] < ek * g[i] || _exc[i] < ek * 0.78 * _oth[i])) g[i] = 0;
    }

    for (i = 0; i < nC; i++) _gOut[i] = g[i];
    return { gains: _gOut, error: errRatio };
  }

  /* ---------- 单帧多基频估计（迭代谐波谱减 + 联合拟合） ---------- */

  function detectFramePitches(smoothMag, frameVals, bands, opts) {
    var nBins = bands.nBins;
    var pLo = Math.max(0, opts.pitchMin - bands.pitchMin);
    var pHi = Math.min(opts.pitchMax - bands.pitchMin, nBins - 1);
    var maxIdx = nBins - 1;
    var residual = opts.scratch;
    residual.set(smoothMag);

    // 峰值只在候选音域内统计：基础频带表更宽，若把范围外的强低频计入，
    // 绝对能量门限会被抬高，反而压掉真实音符
    var peak = 0;
    for (var i = pLo; i <= pHi; i++) if (frameVals[i] > peak) peak = frameVals[i];
    if (peak <= 0) return { pitches: [], error: 1 };

    var maxPoly = opts.maxPoly;
    var relThreshold = opts.relThreshold;
    var absFloor = peak * opts.absFloorK;
    var chosen = [];
    var firstSal = 0;

    for (var iter = 0; iter < maxPoly; iter++) {
      var bestIdx = -1, bestSal = 0, bestCount = 0;
      for (var p = pLo; p <= pHi; p++) {
        var num = 0, wsum = 0, cnt = 0;
        for (var k = 1; k <= 16; k++) {
          var pos = Math.round(p + 12 * Math.log2(k));
          if (pos > maxIdx) break;
          num += harmWeight(k) * bandMax(residual, bands, pos);
          wsum += harmWeight(k);
          cnt++;
        }
        if (cnt < 2) continue;
        if (cnt < 4 && p < pHi - 8) continue; // 中低音区需足够谐波支撑
        var sal = num / wsum;
        if (sal > bestSal) { bestSal = sal; bestIdx = p; bestCount = cnt; }
      }
      if (bestIdx < 0) break;
      if (iter === 0) firstSal = bestSal;
      if (bestSal < firstSal * relThreshold) break;
      if (bestSal < absFloor) break;

      var est = estimateGain(residual, bands, bestIdx, maxIdx);
      if (est.gain <= 0) break;
      chosen.push(bestIdx);
      subtractPitch(residual, bands, bestIdx, est.gain, maxIdx);
      if (chosen.length >= maxPoly) break;
    }

    if (!chosen.length) return { pitches: [], error: 1 };

    // 候选扩展：八度叠置必须显式参与拟合，否则会被低八度音的谐波吞掉
    var candSet = {};
    for (var c = 0; c < chosen.length; c++) candSet[chosen[c]] = true;
    var baseList = chosen.slice();
    var deltas = opts.octaveExpand === false ? [] : [12, 24, -12];
    for (var bi = 0; bi < baseList.length; bi++) {
      for (var di = 0; di < deltas.length; di++) {
        var t = baseList[bi] + deltas[di];
        if (t >= pLo && t <= pHi) candSet[t] = true;
      }
    }
    var cands = Object.keys(candSet).map(Number).sort(function (a, b) { return a - b; });
    var fit = jointFit(frameVals, bands, cands, 4, opts.needError, opts.excessK);

    var maxGain = 0;
    for (var gi = 0; gi < cands.length; gi++) if (fit.gains[gi] > maxGain) maxGain = fit.gains[gi];
    var gainFloor = Math.max(maxGain * (opts.gainFloorK || 0.10), peak * 0.010);

    var out = [];
    for (var cj = 0; cj < cands.length; cj++) {
      var gv = fit.gains[cj];
      if (gv >= gainFloor) {
        out.push({ midi: bands.pitchMin + cands[cj], gain: gv });
      }
    }
    var maxAmp = 0;
    out.forEach(function (x) { if (x.gain > maxAmp) maxAmp = x.gain; });
    return {
      error: fit.error,
      pitches: out.map(function (x) {
        return { midi: x.midi, amp: maxAmp > 0 ? x.gain / maxAmp : 0, raw: x.gain };
      })
    };
  }

  function estimateGain(residual, bands, idx, maxIdx) {
    var num = 0, den = 0;
    for (var k = 1; k <= 16; k++) {
      var pos = Math.round(idx + 12 * Math.log2(k));
      if (pos > maxIdx) break;
      var w = harmWeight(k);
      num += w * bandMax(residual, bands, pos);
      den += w * w;
    }
    return { gain: den > 0 ? num / den : 0 };
  }

  function subtractPitch(residual, bands, idx, gain, maxIdx) {
    for (var k = 1; k <= 16; k++) {
      var pos = Math.round(idx + 12 * Math.log2(k));
      if (pos > maxIdx) break;
      bandSubtract(residual, bands, pos, gain * harmWeight(k));
    }
  }

  /* ---------- 谐波包络标定 ---------- */

  var ALPHA_CANDIDATES = [0.45, 0.6, 0.75, 0.9, 1.1, 1.35, 1.6];

  // 直接测量音色的谐波衰减：在“近似单音”的帧上取 X[k·f0] / X[f0] 的比值，最小二乘拟合衰减指数
  function measureAlpha(samples, bands, optsBase) {
    var maxIdx = bands.nBins - 1;
    var sumLK = 0, sumLKLR = 0, used = 0;
    var saved = HARM_ALPHA;
    HARM_ALPHA = 1.0;
    var scratch = optsBase.scratch;

    for (var s = 0; s < samples.length; s++) {
      var vals = samples[s].vals;
      scratch.set(samples[s].mag);
      // 找最强基频
      var bestP = -1, bestSal = 0;
      var pLo = Math.max(0, optsBase.pitchMin - bands.pitchMin);
      var pHi = Math.min(optsBase.pitchMax - bands.pitchMin, maxIdx);
      for (var p = pLo; p <= pHi; p++) {
        var num = 0, wsum = 0, cnt = 0;
        for (var k = 1; k <= 12; k++) {
          var pos = Math.round(p + 12 * Math.log2(k));
          if (pos > maxIdx) break;
          num += harmWeight(k) * vals[pos];
          wsum += harmWeight(k);
          cnt++;
        }
        if (cnt < 3) continue;
        var sal = num / wsum;
        if (sal > bestSal) { bestSal = sal; bestP = p; }
      }
      if (bestP < 0 || vals[bestP] <= 0) continue;

      // 减去该基频后，若剩余显著度很低则视为近似单音帧
      var est = estimateGain(scratch, bands, bestP, maxIdx);
      subtractPitch(scratch, bands, bestP, est.gain, maxIdx);
      var secondSal = 0;
      for (var p2 = pLo; p2 <= pHi; p2++) {
        var n2 = 0, w2 = 0, c2 = 0;
        for (var kk = 1; kk <= 12; kk++) {
          var pos2 = Math.round(p2 + 12 * Math.log2(kk));
          if (pos2 > maxIdx) break;
          n2 += harmWeight(kk) * bandMax(scratch, bands, pos2);
          w2 += harmWeight(kk);
          c2++;
        }
        if (c2 < 3) continue;
        var sa = n2 / w2;
        if (sa > secondSal) secondSal = sa;
      }
      if (secondSal > bestSal * 0.30) continue; // 复音帧，跳过以免污染测量

      for (var h = 2; h <= 6; h++) {
        var hi = Math.round(bestP + 12 * Math.log2(h));
        if (hi > maxIdx) break;
        var ratio = vals[hi] / vals[bestP];
        if (ratio <= 0.005 || ratio > 1.5) continue;
        var lk = Math.log(h), lr = Math.log(ratio);
        sumLK += lk * lk;
        sumLKLR += lk * lr;
        used++;
      }
    }
    HARM_ALPHA = saved;
    if (used < 6 || sumLK <= 0) return null;
    var alpha = -sumLKLR / sumLK;
    if (!isFinite(alpha)) return null;
    return Math.max(0.5, Math.min(1.9, alpha));
  }

  function calibrateAlpha(samples, bands, optsBase) {
    if (!samples.length) return 0.9;
    var measured = measureAlpha(samples, bands, optsBase);
    if (measured != null) { HARM_ALPHA = measured; return measured; }

    // 兜底：网格搜索最小化拟合残差
    var bestAlpha = 0.9, bestErr = Infinity;
    var savedAlpha = HARM_ALPHA;
    var errOpts = {
      pitchMin: optsBase.pitchMin, pitchMax: optsBase.pitchMax, maxPoly: optsBase.maxPoly,
      relThreshold: optsBase.relThreshold, absFloorK: optsBase.absFloorK,
      scratch: optsBase.scratch, needError: true
    };
    for (var a = 0; a < ALPHA_CANDIDATES.length; a++) {
      HARM_ALPHA = ALPHA_CANDIDATES[a];
      var total = 0;
      for (var s = 0; s < samples.length; s++) {
        var r = detectFramePitches(samples[s].mag, samples[s].vals, bands, errOpts);
        total += r.error;
      }
      if (total < bestErr) { bestErr = total; bestAlpha = ALPHA_CANDIDATES[a]; }
    }
    HARM_ALPHA = bestAlpha;
    return bestAlpha;
  }

  /* ---------- 音符级谐波幻影后处理 ---------- */

  // 若高音 U 的时间几乎完全被低音 L 覆盖，且 U 的强度不超过 L 第 k 次谐波的预期幅度，
  // 则 U 很可能是 L 的谐波幻影（如单音旋律被误报出高八度音）
  function removeHarmonicPhantoms(notes, harmAlpha) {
    if (notes.length < 2) return notes;
    var HARM_INTERVALS = [
      { d: 12, k: 2 }, { d: 19, k: 3 }, { d: 24, k: 4 }, { d: 28, k: 5 }, { d: 31, k: 6 }
    ];
    var idxByPitch = {};
    notes.forEach(function (n, i) { (idxByPitch[n.midi] = idxByPitch[n.midi] || []).push(i); });
    var dropped = new Uint8Array(notes.length);

    for (var i = 0; i < notes.length; i++) {
      var u = notes[i];
      if (dropped[i]) continue;
      for (var hi = 0; hi < HARM_INTERVALS.length && !dropped[i]; hi++) {
        var iv = HARM_INTERVALS[hi];
        var lowers = idxByPitch[u.midi - iv.d];
        if (!lowers) continue;
        for (var q = 0; q < lowers.length; q++) {
          var j = lowers[q];
          if (dropped[j] || j === i) continue;
          var l = notes[j];
          var ov = Math.min(u.end, l.end) - Math.max(u.start, l.start);
          if (ov <= 0) continue;
          var cover = ov / Math.max(0.001, u.end - u.start);
          if (cover < 0.82) continue;
          if (u.amp <= l.amp * Math.pow(iv.k, -harmAlpha) * 1.0) { dropped[i] = 1; break; }
        }
      }
    }
    return notes.filter(function (n, i) { return !dropped[i]; });
  }

  /* ---------- 单旋律后处理（人声主旋律模式） ---------- */

  // 主唱是单声部：桥接同音高的短暂断口（换气/咬字），并让重叠音符互斥
  function enforceMonophony(notes, hopSec) {
    if (!notes.length) return notes;
    var bridgeGap = Math.max(0.10, hopSec * 4);

    // 1. 同音高断口桥接
    notes.sort(function (a, b) { return a.midi - b.midi || a.start - b.start; });
    var merged = [];
    var i = 0;
    while (i < notes.length) {
      var cur = {
        midi: notes[i].midi, name: notes[i].name, pitchClass: notes[i].pitchClass,
        start: notes[i].start, end: notes[i].end,
        ampSum: notes[i].amp * (notes[i].end - notes[i].start),
        ampW: Math.max(1e-6, notes[i].end - notes[i].start)
      };
      var j = i + 1;
      while (j < notes.length && notes[j].midi === cur.midi && notes[j].start - cur.end <= bridgeGap) {
        var w = Math.max(1e-6, notes[j].end - notes[j].start);
        cur.end = notes[j].end;
        cur.ampSum += notes[j].amp * w;
        cur.ampW += w;
        j++;
      }
      cur.amp = cur.ampSum / cur.ampW;
      merged.push(cur);
      i = j;
    }

    // 2. 重叠互斥：同一时刻只保留更强的那条（强度 = 幅度 × 时长）
    merged.sort(function (a, b) { return a.start - b.start; });
    var strength = function (n) { return n.amp * Math.max(0.05, n.end - n.start); };
    var kept = [];
    for (var k = 0; k < merged.length; k++) {
      var n = merged[k];
      var conflicted = false;
      for (var q = 0; q < kept.length; q++) {
        var o = kept[q];
        var ov = Math.min(n.end, o.end) - Math.max(n.start, o.start);
        if (ov <= 0) continue;
        // 重叠超过较短音符的一半才视为冲突，避免正常衔接被误伤
        if (ov < 0.5 * Math.min(n.end - n.start, o.end - o.start)) continue;
        conflicted = true;
        if (strength(n) > strength(o)) { kept.splice(q, 1); q--; }
        else break;
      }
      if (!conflicted) kept.push(n);
    }

    // 3. 剔除孤立短音（咬字、辅音造成的碎音）
    var minKeep = Math.max(0.11, hopSec * 3);
    kept = kept.filter(function (n) { return n.end - n.start >= minKeep; });
    kept.sort(function (a, b) { return a.start - b.start || a.midi - b.midi; });
    return kept;
  }

  /* ---------- 倒谱基频估计（对频谱包络不敏感） ---------- */

  // 实倒谱 c = IDFT(log|X|)。对数幅度谱是实偶序列，其 DFT 即为实倒谱。
  // 声道共振峰（缓慢变化的频谱包络）集中在低倒频率区，基频周期表现为独立峰值，
  // 因此倒谱不受"哪个谐波被共振峰抬得最高"影响——这正是人声八度误判的根源。
  function cepstrumPitch(mono, off, fft, re, im, logspec, sampleRate, qMin, qMax) {
    var N = fft.size, half = N / 2, i;
    fft.transformSignal(mono, off, re, im);
    for (i = 0; i <= half; i++) {
      logspec[i] = Math.log(Math.sqrt(re[i] * re[i] + im[i] * im[i]) + 1e-9);
    }
    re[0] = logspec[0]; im[0] = 0;
    for (i = 1; i < half; i++) {
      re[i] = logspec[i]; re[N - i] = logspec[i];
      im[i] = 0; im[N - i] = 0;
    }
    re[half] = logspec[half]; im[half] = 0;
    fft.transformInPlace(re, im);

    var lo = Math.max(2, Math.floor(qMin));
    var hi = Math.min(half - 2, Math.ceil(qMax));
    if (hi <= lo + 2) return null;

    var bestQ = -1, bestV = -Infinity, sum = 0, cnt = 0, minV = Infinity;
    for (i = lo; i <= hi; i++) {
      var v = re[i] / N;
      sum += v; cnt++;
      if (v > bestV) { bestV = v; bestQ = i; }
      if (v < minV) minV = v;
    }
    if (bestQ < 0 || bestQ <= lo || bestQ >= hi) return null;

    // 抛物线插值，取得亚采样精度的倒频率
    var y0 = re[bestQ - 1] / N, y1 = bestV, y2 = re[bestQ + 1] / N;
    var denom = y0 - 2 * y1 + y2;
    var delta = denom !== 0 ? 0.5 * (y0 - y2) / denom : 0;
    if (delta > 1) delta = 1;
    if (delta < -1) delta = -1;
    var q = bestQ + delta;
    if (q <= 0) return null;

    var mean = sum / cnt;
    var conf = (bestV - mean) / Math.max(1e-9, bestV - minV);
    return { midi: freqToMidi(sampleRate / q), conf: conf };
  }

  // 把倒谱基频作为先验叠加到谐波显著度上：与倒谱结果一致的候选获得加成
  function applyCepstralPrior(salRow, width, pitchMin, cp, weight) {
    var rel = cp.midi - pitchMin;
    var conf = cp.conf > 1 ? 1 : cp.conf;
    var sigma = 0.85;
    var lo = Math.max(0, Math.floor(rel - 3));
    var hi = Math.min(width - 1, Math.ceil(rel + 3));
    for (var p = lo; p <= hi; p++) {
      var d = p - rel;
      salRow[p] *= 1 + weight * conf * Math.exp(-(d * d) / (2 * sigma * sigma));
    }
  }

  /* ---------- 人声主旋律：显著度矩阵 + Viterbi 最优旋律线 ---------- */

  // 逐帧计算音域内每个半音的谐波显著度（不做谱减，保留完整证据供全局最优搜索）
  //
  // 次谐波惩罚：人声的共振峰会把某个高次谐波抬到比基频还强，导致 2f0、3f0 被误判为基频
  // （表现为整条旋律高一个八度或高一个八度加五度）。判据是——若候选音高下方 12/19/24 个半音处
  // 存在与它相当的成分，那它更可能是某个更低音的谐波，而不是基频本身，据此下调其显著度。
  function computeSalience(frameVals, nBins, width, salRow, alphaW, subPenaltyK, widen, pitchOffset) {
    var best = 0;
    var SUBS = [12, 19, 24];
    var wd = widen || 0;
    var pOff = pitchOffset || 0;
    for (var p = 0; p < width; p++) {
      var num = 0, wsum = 0, cnt = 0;
      for (var k = 1; k <= 14; k++) {
        var pos = pOff + p + Math.round(12 * Math.log2(k));
        if (pos >= nBins) break;
        var w = alphaW(k);
        // 邻域取最大值：真实歌唱的颤音会让峰在 ±0.6 半音内摆动，
        // 若严格按 ±0.5 半音频带取值会漏掉部分能量，导致整段音符被判为休止
        var xv = frameVals[pos];
        for (var q = 1; q <= wd; q++) {
          if (pos - q >= 0 && frameVals[pos - q] > xv) xv = frameVals[pos - q];
          if (pos + q < nBins && frameVals[pos + q] > xv) xv = frameVals[pos + q];
        }
        num += w * xv;
        wsum += w;
        cnt++;
      }
      var sal = cnt >= 2 ? num / wsum : 0;
      if (sal > 0 && subPenaltyK > 0) {
        var own = frameVals[pOff + p];
        if (own > 0) {
          var pen = 0;
          for (var d = 0; d < SUBS.length; d++) {
            var si = pOff + p - SUBS[d];
            if (si < 0) continue;
            var r = frameVals[si] / own;
            pen += r > 1 ? 1 : r;
          }
          sal = sal / (1 + subPenaltyK * pen);
        }
      }
      salRow[p] = sal;
      if (sal > best) best = sal;
    }
    return best;
  }

  // 音高轨迹整音：把声调滑移压回成一个音符。
  //
  // 离散半音轨迹上的滑音表现为一串短平台（如 69×3, 70×2, 71×2, 72×2, 73×2, 74×4, 75×6），
  // 而不是"平台 + 过渡帧"。若直接按平台建音符，一个粤语音节会被切成六七个碎片。
  // 两步处理：① 单调趋近的短平台并入其后继平台；② 相差 ≤1 半音的相邻平台合并，标签取较长者。
  function snapGlides(track, nFrames, restIdx, maxSpan, minShortFrames) {
    var f = 0;
    while (f < nFrames) {
      if (track[f] >= restIdx) { f++; continue; }
      var g = f;
      while (g + 1 < nFrames && track[g + 1] < restIdx) g++;

      function plateaus() {
        var out = [], i = f;
        while (i <= g) {
          var j = i;
          while (j + 1 <= g && track[j + 1] === track[i]) j++;
          out.push({ p: track[i], s: i, e: j });
          i = j + 1;
        }
        return out;
      }

      // ① 短平台并入后继（要求单调、总跨度受限），并记录该平台由滑音构成
      var pl = plateaus();
      var res = [];
      var pending = [];
      var k, q, r;
      for (k = 0; k < pl.length; k++) {
        var lenK = pl[k].e - pl[k].s + 1;
        if (lenK < minShortFrames && k < pl.length - 1) { pending.push(pl[k]); continue; }
        var cur = pl[k];
        if (pending.length) {
          var first = pending[0];
          var lo = Math.min(first.p, cur.p), hi = Math.max(first.p, cur.p);
          var ok = (hi - lo) <= maxSpan;
          var prevP = first.p, dir = 0;
          for (q = 0; q < pending.length && ok; q++) {
            var pv = pending[q].p;
            if (pv < lo || pv > hi) { ok = false; break; }
            var d = pv > prevP ? 1 : (pv < prevP ? -1 : 0);
            if (d !== 0 && dir !== 0 && d !== dir) ok = false;
            if (d !== 0) dir = d;
            prevP = pv;
          }
          if (ok) {
            for (r = first.s; r < cur.s; r++) track[r] = cur.p;
            cur = {
              p: cur.p, s: first.s, e: cur.e, glided: true,
              dir: dir !== 0 ? dir : (cur.p > first.p ? 1 : -1)
            };
          }
          pending = [];
        }
        res.push(cur);
      }
      // 末尾残留的短平台（后面没有锚点）：并入前一个平台
      if (pending.length && res.length) {
        var lastA = res[res.length - 1];
        var tail = pending[pending.length - 1];
        var lo2 = Math.min(pending[0].p, lastA.p), hi2 = Math.max(pending[0].p, lastA.p);
        if ((hi2 - lo2) <= maxSpan) {
          for (r = pending[0].s; r <= tail.e; r++) track[r] = lastA.p;
          lastA.e = tail.e;
        }
        pending = [];
      }

      // ② 仅当滑音沿原方向延续到相邻 1 半音内的平台时才合并。
      //    不能无条件合并相差 1 半音的相邻平台——那会把连唱的两个真实音符粘成一个。
      var guard = 0;
      while (guard++ < 100) {
        var merged = false;
        for (var m = 1; m < res.length; m++) {
          var A = res[m - 1], B = res[m];
          if (!A.glided || B.p === A.p) continue;
          if (Math.abs(B.p - A.p) > 1) continue;
          if ((B.p - A.p) * A.dir <= 0) continue;
          for (r = A.s; r <= B.e; r++) track[r] = B.p;
          res.splice(m - 1, 2, { p: B.p, s: A.s, e: B.e, glided: true, dir: A.dir });
          merged = true;
          break;
        }
        if (!merged) break;
      }
      f = g + 1;
    }
    return track;
  }

  // 吸收滑音与颤音造成的碎片：歌唱的音头滑音会被跟成“低 1–3 个半音的短片段”，
  // 颤音也会让轨迹在相邻半音间短暂跳变。这些片段并入相邻音符，而不是当成独立音符输出。
  function absorbFragments(notes, fragLen, gapTol, semitoneTol, relLen) {
    var dur = function (n) { return n.end - n.start; };
    while (notes.length > 1) {
      var idx = -1, best = Infinity;
      for (var i = 0; i < notes.length; i++) {
        var d = dur(notes[i]);
        if (d < best) { best = d; idx = i; }
      }
      if (idx < 0) break;
      var n = notes[idx];
      var pick = null;
      var nb = [notes[idx + 1], notes[idx - 1]];   // 优先并入后继（滑音出现在音头）
      for (var c = 0; c < 2; c++) {
        var o = nb[c];
        if (!o) continue;
        if (Math.abs(o.midi - n.midi) > semitoneTol) continue;
        if (dur(n) >= fragLen && dur(n) >= relLen * dur(o)) continue;
        var gap = Math.max(o.start, n.start) - Math.min(o.end, n.end);
        if (gap > gapTol) continue;
        pick = o;
        break;
      }
      if (!pick) break;
      var wN = Math.max(1e-6, dur(n)), wO = Math.max(1e-6, dur(pick));
      pick.start = Math.min(pick.start, n.start);
      pick.end = Math.max(pick.end, n.end);
      pick.amp = (pick.amp * wO + n.amp * wN) / (wO + wN);
      notes.splice(idx, 1);
    }
    notes.sort(function (a, b) { return a.start - b.start; });
    return notes;
  }

  // Viterbi：在“旋律应连续、跳进有代价、休止是合法状态”的先验下搜索全局最优音高轨迹。
  // 逐帧取最大值会被伴奏抢走，全局搜索才能锁住真正的主旋律线。
  function viterbiTrack(salMat, salMax, voicedFlag, rms, gate, nFrames, width) {
    var REST = width;
    var N = width + 1;
    // 逐帧归一化后，本帧最强候选的发射代价恒为 0；是否标音由浊音判定决定，
    // 不再因为“整体响度低于全曲峰值”而把弱音（如 /a/ 元音，基频被共振峰压低）误判为休止
    var REST_EMIT = 0.72;
    var prev = new Float32Array(N);
    var cur = new Float32Array(N);
    var back = new Int32Array(nFrames * N);
    var f, s, a;

    function emit(fr, st) {
      if (!voicedFlag[fr]) return st === REST ? 0.02 : 1.0;
      if (st === REST) return REST_EMIT;
      var v = salMat[fr * width + st];
      return 1 - (v > 1 ? 1 : (v < 0 ? 0 : v));
    }
    function trans(a2, b2) {
      if (a2 === REST || b2 === REST) return 0.12;
      if (a2 === b2) return 0;
      var d = Math.abs(a2 - b2);
      if (d === 12 || d === 24) return 1.80;           // 八度跳变多为误判，重罚
      if (d === 1) return 0.24;                        // 级进代价必须够低：粤语等声调语言的音高本身就在滑动
      if (d === 2) return 0.32;                        // 但又不能低到让逐帧半音抖动随意翻轨
      if (d <= 4) return 0.38 + 0.06 * d;
      return Math.min(1.6, 0.56 + 0.06 * d);
    }

    for (s = 0; s < N; s++) prev[s] = emit(0, s);
    for (f = 1; f < nFrames; f++) {
      for (s = 0; s < N; s++) {
        var bestCost = Infinity, bestPrev = 0;
        for (a = 0; a < N; a++) {
          var c = prev[a] + trans(a, s);
          if (c < bestCost) { bestCost = c; bestPrev = a; }
        }
        cur[s] = bestCost + emit(f, s);
        back[f * N + s] = bestPrev;
      }
      for (s = 0; s < N; s++) prev[s] = cur[s];
    }
    var bestEnd = 0, bestVal = Infinity;
    for (s = 0; s < N; s++) if (prev[s] < bestVal) { bestVal = prev[s]; bestEnd = s; }

    var track = new Int32Array(nFrames);
    var st2 = bestEnd;
    for (f = nFrames - 1; f >= 0; f--) {
      track[f] = st2;
      st2 = back[f * N + st2];
    }
    // 5 帧中值滤波：消除颤音造成的相邻半音抖动
    var med = new Int32Array(nFrames);
    var buf = [];
    for (f = 0; f < nFrames; f++) {
      buf.length = 0;
      for (var d2 = -2; d2 <= 2; d2++) {
        var fi = f + d2;
        if (fi >= 0 && fi < nFrames) buf.push(track[fi]);
      }
      buf.sort(function (x, y) { return x - y; });
      med[f] = buf[buf.length >> 1];
    }
    return med;
  }

  // 塌缩短促经过音：A-B-A 形态中，若 B 很短且与 A 相差不超过 2 个半音，
  // B 多为颤音残留或咬字碎片，删掉 B 并把两个 A 连成一个音符。
  function collapsePassingTones(notes, maxLen, maxStep) {
    if (notes.length < 3) return notes;
    var changed = true, guard = 0;
    while (changed && guard++ < 500) {
      changed = false;
      for (var i = 1; i < notes.length - 1; i++) {
        var a = notes[i - 1], b = notes[i], c = notes[i + 1];
        if (a.midi !== c.midi) continue;
        if (b.end - b.start > maxLen) continue;
        if (Math.abs(b.midi - a.midi) > maxStep) continue;
        if (b.start - a.end > 0.06 || c.start - b.end > 0.06) continue;
        var wa = a.end - a.start, wb = b.end - b.start, wc = c.end - c.start;
        a.end = c.end;
        a.amp = (a.amp * wa + b.amp * wb + c.amp * wc) / (wa + wb + wc);
        notes.splice(i, 2);
        changed = true;
        break;
      }
    }
    return notes;
  }

  // 剔除孤立八度离群音：与前后邻居都相差约一个八度、且本身很短的音符，
  // 几乎必然是倒谱/频带在那几帧上掉到了次谐波或倍频上
  function removeOctaveOutliers(notes, maxLen, minJump) {
    var changed = true, guard = 0;
    while (changed && guard++ < 200) {
      changed = false;
      for (var i = 1; i < notes.length - 1; i++) {
        var a = notes[i - 1], b = notes[i], c = notes[i + 1];
        if (b.end - b.start > maxLen) continue;
        if (Math.abs(b.midi - a.midi) >= minJump && Math.abs(b.midi - c.midi) >= minJump) {
          notes.splice(i, 1);
          if (a.end <= c.start) a.end = c.start;   // 补上被删掉的时段，避免出现假休止
          changed = true;
          break;
        }
      }
    }
    return notes;
  }

  // 合并相邻同音高音符（中间只有很短间隙）
  function mergeSamePitch(notes, gapTol) {
    if (notes.length < 2) return notes;
    notes.sort(function (a, b) { return a.start - b.start; });
    var out = [notes[0]];
    for (var i = 1; i < notes.length; i++) {
      var last = out[out.length - 1], cur = notes[i];
      if (cur.midi === last.midi && cur.start - last.end <= gapTol) {
        var wa = Math.max(1e-6, last.end - last.start), wb = Math.max(1e-6, cur.end - cur.start);
        last.end = Math.max(last.end, cur.end);
        last.amp = (last.amp * wa + cur.amp * wb) / (wa + wb);
      } else {
        out.push(cur);
      }
    }
    return out;
  }

  /* ---------- 主流程 ---------- */

  function analyze(mono, sampleRate, opts, onProgress) {
    opts = opts || {};
    var fftSize = opts.fftSize || 16384;
    var hop = opts.hop || 2048;
    var pitchMin = opts.pitchMin != null ? opts.pitchMin : 33;
    var pitchMax = opts.pitchMax != null ? opts.pitchMax : 96;
    var maxPoly = opts.maxPoly || 8;
    var sens = opts.sensitivity != null ? opts.sensitivity : 0.55;
    var minDur = opts.minDuration != null ? opts.minDuration : 0.09;
    var nyquist = sampleRate / 2;
    var hopSec = hop / sampleRate;

    // 频带表覆盖一个宽基础音域，用户设定与自动推断都是它的子区间。
    // 若按用户下限构建，自动音域就无法向下修正（男声低音会被预设挡在外面）。
    var baseMin = Math.min(pitchMin, 33);
    var baseMax = Math.max(pitchMax, 88);
    var extMax = Math.min(127, baseMax + 36);
    while (extMax > baseMin && midiToFreq(extMax) * Math.pow(2, 1 / 24) > nyquist * 0.97) extMax--;
    var bands = buildBands(fftSize, sampleRate, baseMin, extMax);
    var nBins = bands.nBins;
    var halfN = fftSize / 2;

    var fft = new global.FFT(fftSize);
    var smooth = new Float32Array(halfN);
    var scratch = new Float32Array(halfN);
    var frameVals = new Float32Array(nBins);

    var nFrames = Math.max(1, Math.floor((mono.length - fftSize) / hop) + 1);
    var frames = new Float32Array(nFrames * nBins);
    var times = new Float32Array(nFrames);
    var rms = new Float32Array(nFrames);

    var width = pitchMax - pitchMin + 1;
    var activity = new Float32Array(nFrames * width);
    var ampStore = new Float32Array(nFrames * width);

    var relThreshold = 0.30 - 0.24 * sens;
    var absFloorK = 0.045 - 0.033 * sens;
    // 人声主旋律模式：只跟一条单声部旋律线，收紧一切会产生附加音符的环节
    var vocalMode = !!opts.vocalMode;
    var autoDetectedRange = null;
    var subPenaltyK = vocalMode ? (opts.subHarmonicPenalty != null ? opts.subHarmonicPenalty : 1.0) : 0;
    if (vocalMode) {
      maxPoly = 1;
      absFloorK = Math.max(absFloorK, 0.03);
    }
    var detectOpts = {
      pitchMin: pitchMin, pitchMax: pitchMax, maxPoly: maxPoly,
      relThreshold: relThreshold, absFloorK: absFloorK, scratch: scratch,
      octaveExpand: !vocalMode,
      excessK: vocalMode ? 0.62 : 0.45,
      gainFloorK: vocalMode ? 0.18 : 0.10
    };

    var frameIdx = 0, maxRms = 0;

    function computeFrame(f) {
      var off = f * hop;
      var mag = fft.magnitude(mono, off);
      smooth[0] = mag[0];
      for (var i = 1; i < halfN - 1; i++) smooth[i] = (mag[i - 1] + mag[i] * 2 + mag[i + 1]) / 4;
      smooth[halfN - 1] = mag[halfN - 1];
      for (var b = 0; b < nBins; b++) {
        var lo = bands.lo[b], hi = bands.hi[b], best = 0;
        for (var k = lo; k <= hi; k++) { var v = smooth[k]; if (v > best) best = v; }
        frameVals[b] = best;
        frames[f * nBins + b] = best;
      }
    }

    function passEnergy() {
      var end = Math.min(nFrames, frameIdx + 400);
      for (; frameIdx < end; frameIdx++) {
        var off = frameIdx * hop;
        var sum = 0;
        for (var s = 0; s < fftSize; s++) {
          var v = off + s < mono.length ? mono[off + s] : 0;
          sum += v * v;
        }
        rms[frameIdx] = Math.sqrt(sum / fftSize);
        times[frameIdx] = (off + fftSize / 2) / sampleRate;
        if (rms[frameIdx] > maxRms) maxRms = rms[frameIdx];
      }
      if (onProgress) onProgress(frameIdx / nFrames * 0.12);
      if (frameIdx < nFrames) return new Promise(function (r) { setTimeout(r, 0); }).then(passEnergy);
      return null;
    }

    var gate = 0;
    var harmAlpha = opts.harmAlpha || 0.9;

    // 标定：取能量最高的若干帧，选出最能解释实际频谱的谐波衰减指数
    function applyGate() {
      gate = maxRms * (opts.gateK != null ? opts.gateK : 0.04);
      // 纯相对门限在「整段都是静音」时会失效：底噪内部照样有起伏，
      // 单独分析前 30 秒静音片段时 87% 的帧会通过门限，输出 34 个假音符。
      // 叠加绝对下限后静音段降为 0 个，而真实歌唱段不受影响。
      //
      // 取值 2e-4 是实测扫描出来的窗口，不能随意调大：
      //   下限    静音段假音符   x0.003 极弱真实歌唱
      //   关闭        34                92
      //   1e-4         1                97
      //   2e-4         0                86   ← 唯一同时满足「不误杀 + 无假阳性」
      //   5e-4         0                38   ← 已开始误杀
      //   1e-3         0                 0   ← 完全误杀
      // 注意裕度很窄：纯静音 maxRMS≈1.2e-4，极弱真实歌唱 maxRMS≈8e-4，仅差约 6.7 倍。
      // 约相当于 -74 dBFS，正常录音的歌唱段远高于此，但极低电平录音仍可能被误判，
      // 此时可通过 gateAbsFloor: 0 关闭绝对下限（回到纯相对门限行为）。
      var absFloor = opts.gateAbsFloor != null ? opts.gateAbsFloor : 2e-4;
      if (absFloor > 0 && gate < absFloor) gate = absFloor;
      return null;
    }

    function passCalibrate() {
      // 人声模式：音域已由倒谱自动推断，标定必须在该范围内进行，
      // 否则会把“范围外的真基频”当成谐波来测量，得到错误的衰减指数
      if (vocalMode) { detectOpts.pitchMin = effMin; detectOpts.pitchMax = effMax; }
      var order = [];
      for (var f = 0; f < nFrames; f++) if (rms[f] >= gate) order.push(f);
      if (!order.length) return null;
      order.sort(function (a, b) { return rms[b] - rms[a]; });
      var picks = [];
      var stride = Math.max(1, Math.floor(order.length / 20));
      for (var i = 0; i < order.length && picks.length < 20; i += stride) picks.push(order[i]);
      var samples = picks.map(function (f) {
        computeFrame(f);
        return { mag: new Float32Array(smooth), vals: new Float32Array(frameVals) };
      });
      HARM_ALPHA = 0.9;
      harmAlpha = calibrateAlpha(samples, bands, detectOpts);
      if (vocalMode) {
        // 人声共振峰使谐波幅度不服从幂律，标定值偏高会加剧“高八度误判”，此处收敛到可靠区间
        // 带伴奏时标定还容易被镲片等高频能量污染而偏高，偏高的 α 会削弱低次谐波权重、
        // 加剧“高八度误判”，故收紧到 [0.5, 1.0]
        if (harmAlpha > 1.0) { harmAlpha = 1.0; HARM_ALPHA = 1.0; }
        if (harmAlpha < 0.5) { harmAlpha = 0.5; HARM_ALPHA = 0.5; }
      }
      if (onProgress) onProgress(0.15);
      return null;
    }

    // 人声模式：只算显著度矩阵，把音高决策交给全局 Viterbi
    var voicedFlag = vocalMode ? new Uint8Array(nFrames) : null;
    var frameMax = vocalMode ? new Float32Array(nFrames) : null;
    var cepConf = vocalMode ? new Float32Array(nFrames) : null;
    var cepMidi = vocalMode ? new Float32Array(nFrames) : null;
    var salMat = null;
    var salMax = 0, salIdx = 0, cepIdx = 0;
    // 自动音域：先用宽范围倒谱扫一遍，统计实际出现的音高分布，再收窄候选范围。
    // 手选预设若把真实音域切掉（例如用女声预设分析男声），准确率会断崖式下跌，故改为自动推断。
    var effMin = pitchMin, effMax = pitchMax, effWidth = width;
    // 倒谱扫描范围固定为宽区间，与用户预设解耦：
    // 否则不同预设会得到不同的扫描窗，导致标定出的谐波包络不一致、结果不稳定。
    // 预设只在倒谱样本不足（如全程清唱无浊音）时作为兜底范围。
    var autoMidiMin = 33, autoMidiMax = 88;
    var autoQMin = sampleRate / midiToFreq(autoMidiMax + 0.5);
    var autoQMax = sampleRate / midiToFreq(autoMidiMin - 0.5);
    var cepWeight = vocalMode ? (opts.cepstralWeight != null ? opts.cepstralWeight : 2.0) : 0;
    // 人声模式默认加宽 1 个频带以容忍颤音；乐器模式保持精确取值
    var widenBands = vocalMode ? (opts.widenBands != null ? opts.widenBands : 1) : 0;
    var cepRe = vocalMode ? new Float32Array(fftSize) : null;
    var cepIm = vocalMode ? new Float32Array(fftSize) : null;
    var cepLog = vocalMode ? new Float32Array(halfN + 1) : null;
    var cepQMin = vocalMode ? sampleRate / midiToFreq(pitchMax + 0.5) : 0;
    var cepQMax = vocalMode ? sampleRate / midiToFreq(pitchMin - 0.5) : 0;
    // 第一趟：全曲倒谱基频（不依赖频带表，对共振峰免疫）
    function passCepstrum() {
      var end = Math.min(nFrames, cepIdx + 200);
      for (; cepIdx < end; cepIdx++) {
        var f = cepIdx;
        if (rms[f] < gate) continue;
        var cp = cepstrumPitch(mono, f * hop, fft, cepRe, cepIm, cepLog, sampleRate, autoQMin, autoQMax);
        // -1 表示倒谱不可用（与“倒谱可用但不显著”区分开，后者必须判为清音）
        if (cp) { cepMidi[f] = cp.midi; cepConf[f] = cp.conf; }
        else cepConf[f] = -1;
      }
      if (onProgress) onProgress(0.15 + cepIdx / nFrames * 0.35);
      if (cepIdx < nFrames) return new Promise(function (r) { setTimeout(r, 0); }).then(passCepstrum);
      return null;
    }

    // 依据倒谱音高分布收窄候选范围（保留 3 个半音余量，且不少于 10 个半音宽）
    function deriveRange() {
      var vals = [];
      for (var f = 0; f < nFrames; f++) if (cepConf[f] > 0.35) vals.push(cepMidi[f]);
      if (vals.length < 8) return null;
      vals.sort(function (a, b) { return a - b; });
      // 不能用简单分位数：少量离群帧（伴奏泛音、噪声）会把范围拉到 40 多个半音，
      // 范围一宽又放进更多离群音，形成恶性循环。改用“最密集的 24 半音窗口”锚定，
      // 因为单人歌唱的实际音域几乎不超过两个八度。
      var hist = {};
      for (var vi = 0; vi < vals.length; vi++) {
        var hk = Math.round(vals[vi]);
        hist[hk] = (hist[hk] || 0) + 1;
      }
      var bestStart = null, bestCount = -1;
      for (var st0 in hist) {
        var s0 = +st0, cnt0 = 0;
        for (var d0 = 0; d0 < 24; d0++) cnt0 += hist[s0 + d0] || 0;
        if (cnt0 > bestCount) { bestCount = cnt0; bestStart = s0; }
      }
      var inner = vals.filter(function (v) { return v >= bestStart - 2 && v <= bestStart + 26; });
      inner.sort(function (a2, b2) { return a2 - b2; });
      var lo = inner.length ? inner[Math.floor(inner.length * 0.01)] : vals[Math.floor(vals.length * 0.05)];
      var hi = inner.length ? inner[Math.min(inner.length - 1, Math.floor(inner.length * 0.99))] : vals[Math.floor(vals.length * 0.95)];
      var a = Math.max(bands.pitchMin, Math.round(lo) - 3);
      var b = Math.min(bands.extMax, Math.round(hi) + 3);
      if (b - a > 30) b = a + 30;          // 硬上限：两个半八度
      // 与用户设定的音域求交。此前音域预设对人声模式完全无效：
      // cepQMin/cepQMax 定义后从未被使用（passCepstrum 用的是固定宽区间的 autoQMin/autoQMax），
      // deriveRange 又整体覆盖 effMin/effMax，实测五种预设（含极窄的 D4–A4）输出 100% 相同。
      // 求交后 UI 承诺的「缩小音域以减少误检」才真正生效。
      // 保护：交集过窄（<6 半音）或用户设定与实测音域几乎不重叠时，
      // 说明预设选错（如用男声预设分析女声），此时保留自动推断结果，避免整段误杀。
      var ua = Math.max(a, pitchMin), ub = Math.min(b, pitchMax);
      var overlap = ub - ua + 1;
      if (opts.respectUserRange !== false && overlap >= 6) {
        var autoWidth = b - a + 1;
        if (overlap >= autoWidth * 0.35) { a = ua; b = ub; }
      }
      if (b - a >= 6) {
        effMin = a; effMax = b; effWidth = b - a + 1;
        autoDetectedRange = { min: a, max: b, samples: vals.length };
      }
      return null;
    }

    function passSalience() {
      if (!salMat) salMat = new Float32Array(nFrames * effWidth);
      var pOff = effMin - bands.pitchMin;
      var end = Math.min(nFrames, salIdx + 300);
      for (; salIdx < end; salIdx++) {
        var f = salIdx;
        if (rms[f] < gate) continue;
        computeFrame(f);
        var row = salMat.subarray(f * effWidth, (f + 1) * effWidth);
        computeSalience(frameVals, nBins, effWidth, row, harmWeight, subPenaltyK, widenBands, pOff);
        if (cepConf[f] > 0.30) applyCepstralPrior(row, effWidth, effMin, { midi: cepMidi[f], conf: cepConf[f] }, cepWeight);

        var fMax = 0;
        for (var p = 0; p < effWidth; p++) if (row[p] > fMax) fMax = row[p];
        frameMax[f] = fMax;
        if (fMax > salMax) salMax = fMax;
      }
      if (onProgress) onProgress(0.50 + salIdx / nFrames * 0.50);
      if (salIdx < nFrames) return new Promise(function (r) { setTimeout(r, 0); }).then(passSalience);
      // 第二趟：已知全曲峰值后统一归一化，并据此判浊音
      for (var f2 = 0; f2 < nFrames; f2++) {
        if (rms[f2] < gate || frameMax[f2] <= 0) { voicedFlag[f2] = 0; continue; }
        // 浊音判定以倒谱峰为准：辅音（噪声型）没有周期性，倒谱峰不显著，必须判为清音，
        // 否则音节之间的辅音会被当成有声段，把相邻两个音节并成一个音符。
        // 仅在倒谱完全不可用时才回退到显著度判据。
        voicedFlag[f2] = (cepConf[f2] >= 0
          ? (cepConf[f2] > 0.30 ? 1 : 0)
          : (frameMax[f2] > salMax * 0.40 ? 1 : 0));
        if (!voicedFlag[f2]) continue;
        var row2 = salMat.subarray(f2 * effWidth, (f2 + 1) * effWidth);
        var fm = frameMax[f2];
        for (var p3 = 0; p3 < effWidth; p3++) row2[p3] /= fm;
      }
      return null;
    }

    // 音符构造：先找出轨迹中的“稳定段”（音高连续不变的片段），再把段间的过渡帧
    // （声调滑移、音头滑音、颤音摆动）按音高距离归属到相邻稳定段。
    //
    // 早期实现要求“同一音高连续 ≥3 帧”才算音符，这在声调语言上会整体失效：
    // 粤语六声的音高在音节内持续滑动（阴上 35、阳平 21 的跨度达 7 个半音），
    // 每个音高只停留 1–2 帧，永远凑不满最短帧数，结果整句被判为漏检。
    var debugTrackRef = null;
    function buildVocalNotes() {
      var track = viterbiTrack(salMat, salMax, voicedFlag, rms, gate, nFrames, effWidth);
      if (opts.debugTrack) debugTrackRef = track;
      // 滑音归整：把“单调趋近某个稳定音高”的过渡帧整体吸附到该音高。
      // 声调语言的音高在音节内持续滑动，逐帧都不同，若不先归整就无法构成一个音符。
      snapGlides(track, nFrames, effWidth, 8, Math.max(4, Math.round(0.16 / hopSec)));

      var minStable = Math.max(2, Math.round(0.07 / hopSec));
      var minF = Math.max(2, Math.round(minDur / hopSec));
      var totalDur2 = mono.length / sampleRate;
      var f, i;

      // 1) 提取稳定段
      var plats = [];
      f = 0;
      while (f < nFrames) {
        var pi = track[f];
        if (pi >= effWidth) { f++; continue; }
        var runEnd = f;
        while (runEnd + 1 < nFrames && track[runEnd + 1] === pi) runEnd++;
        if (runEnd - f + 1 >= minStable) plats.push({ p: pi, s: f, e: runEnd });
        f = runEnd + 1;
      }
      if (!plats.length) return [];

      // 2) 过渡帧按音高距离归属（等距时归入后一个稳定段——音头滑音属于目标音）
      var startF = new Int32Array(plats.length);
      var endF = new Int32Array(plats.length);
      for (i = 0; i < plats.length; i++) { startF[i] = plats[i].s; endF[i] = plats[i].e; }
      for (i = 0; i < plats.length - 1; i++) {
        var a = plats[i], b = plats[i + 1];
        for (var g = a.e + 1; g < b.s; g++) {
          var pv = track[g];
          if (pv >= effWidth) continue;             // 中间的休止帧不并入
          var da = Math.abs(pv - a.p), db = Math.abs(pv - b.p);
          if (db <= da) { if (g < startF[i + 1]) startF[i + 1] = g; }
          else { if (g > endF[i]) endF[i] = g; }
        }
      }
      // 首尾向非休止帧外扩
      while (startF[0] > 0 && track[startF[0] - 1] < effWidth) startF[0]--;
      var last = plats.length - 1;
      while (endF[last] + 1 < nFrames && track[endF[last] + 1] < effWidth) endF[last]++;

      // 3) 生成音符
      var out = [];
      for (i = 0; i < plats.length; i++) {
        var lenF = endF[i] - startF[i] + 1;
        if (lenF < minF) continue;
        // salMat 存的是逐帧归一化后的相对显著度，必须乘回该帧原始峰值 frameMax 才能还原响度；
        // 否则所有音符的 amp 都是同一个常数，力度会整体饱和（实测 257 个音符里 128 个都是 124）
        var sum = 0, cnt = 0;
        for (var k = startF[i]; k <= endF[i]; k++) {
          var sv = salMat[k * effWidth + plats[i].p];
          if (sv > 0) { sum += sv * frameMax[k]; cnt++; }
        }
        // 音高标签取该段内倒谱连续音高的中位数，而不是整数半音频带的众数。
        // 歌手实际音高常落在两个半音之间（如 65.4），频带能量在相邻两格间来回摆动，
        // 直接取整数频带会产生大量 ±1 半音抖动（实测一首歌里占相邻音程的 51%）。
        var trackLabel = effMin + plats[i].p;
        var midi = trackLabel;
        var cs = [];
        // 只取音符尾部 40%：声调语言的音高身份在尾音（粤语阴上35 升调、阳平21 降调都靠尾音定调），
        // 音头则是滑音。取整段中位数会把尾音平均掉，导致声调识别退步。
        var spanF = endF[i] - startF[i] + 1;
        var tailFrom = endF[i] - Math.max(2, Math.floor(spanF * 0.4)) + 1;
        for (var ci = Math.max(startF[i], tailFrom); ci <= endF[i]; ci++) {
          if (cepConf[ci] > 0.30) cs.push(cepMidi[ci]);
        }
        if (cs.length >= 3) {
          cs.sort(function (x, y) { return x - y; });
          var med = cs[cs.length >> 1];
          // 一致性守卫：尾音能量下降时倒谱峰会掉到 f0/2（次谐波），
          // 实测把正确的 E4(64) 标成 E3(52)，全曲产生 13 处偏低八度错误
          // （E3 在 Viterbi 轨迹里只出现 3 次，最终输出却有 12 次）。
          // Viterbi 已用全局平滑约束锁定轨迹，此处只允许倒谱在小范围内微调，
          // 超出容差即判为次谐波污染，保留轨迹标签。
          var rounded = Math.round(med);
          var labelGuard = opts.labelGuard != null ? opts.labelGuard : 2;
          if (rounded >= effMin && rounded <= effMax &&
              Math.abs(rounded - trackLabel) <= labelGuard) {
            midi = rounded;
          } else if (rounded >= effMin && rounded <= effMax) {
            // 差异过大：检查是否恰好差一个八度（次谐波/倍频的典型特征）。
            // 若是，用 ±12 校正后落在容差内则采纳，否则一律信任轨迹。
            var oct = rounded - trackLabel > 0 ? 12 : -12;
            if (Math.abs(rounded - oct - trackLabel) <= labelGuard) midi = rounded - oct;
          }
        }
        var onset = Math.max(0, times[startF[i]] - hopSec / 2);
        var offset = Math.min(totalDur2, times[endF[i]] + hopSec / 2);
        out.push({
          midi: midi,
          name: midiToName(midi),
          start: onset,
          end: offset,
          duration: Math.max(0.02, offset - onset),
          amp: salMax > 0 ? (cnt ? sum / cnt : 0) / salMax : 0,
          pitchClass: ((midi % 12) + 12) % 12
        });
      }
      // 4) 剔除孤立的八度离群音（比前后邻居都差约一个八度的短音）
      out = removeOctaveOutliers(out, 0.45, 10);
      // 5) 重标音高后，相邻同音高音符合并（抖动碎片在此收拢）
      out = mergeSamePitch(out, 0.12);
      // 6) 仍存在的短碎片（颤音残留、辅音突发）并入相邻音
      out = absorbFragments(out, Math.max(0.20, hopSec * 4.5), 0.10, 2, 0.45);
      // 7) 塌缩 A-B-A 经过音碎片
      out = collapsePassingTones(out, Math.max(0.22, hopSec * 5), 2);
      out = mergeSamePitch(out, 0.12);
      // 8) 能量谷二次切分：拆开「一句唱词里多个字被并成一个音符」
      //    逐帧 RMS 用的是整个分析窗（16384 样本 ≈ 341ms），而 hop 仅 42.7ms，
      //    100ms 量级的字间隙被强烈平滑掉——实测帧级能量只能检出 29% 长音符内的谷，
      //    40ms 细窗可检出 91%。故此处独立计算细窗包络做二次切分。
      //    必须放在 mergeSamePitch 之后，否则切出的同音高段会被立刻合并回去。
      if (opts.energySplit !== false) out = splitByEnergyValleys(out, minDur);
      out.sort(function (x, y) { return x.start - y.start; });
      return out;
    }

    /* 细窗能量包络 + 按能量谷切分长音符。
     * 切分判据（三重条件，缺一不切，避免把颤音/渐弱切碎）：
     *   1. 谷底低于该音符峰值的 valleyRatio（默认 0.38）
     *   2. 谷宽 < 160ms（真实字间隙的量级；长于它是乐句呼吸或渐弱，不是字界）
     *   3. 谷两侧能量均回升到谷底的 1.9 倍以上（确认是「隙」而非单向衰减）
     */
    function splitByEnergyValleys(list, minDurSec) {
      var ENV_WIN = Math.max(64, Math.round(0.040 * sampleRate));
      var ENV_HOP = Math.max(1, Math.round(ENV_WIN / 4));
      var envLen = Math.max(0, Math.floor((mono.length - ENV_WIN) / ENV_HOP) + 1);
      if (!envLen) return list;
      var env = new Float32Array(envLen);
      var envT = new Float64Array(envLen);
      for (var e = 0; e < envLen; e++) {
        var es = e * ENV_HOP, ess = 0;
        for (var ei = 0; ei < ENV_WIN; ei++) { var ev = mono[es + ei]; ess += ev * ev; }
        env[e] = Math.sqrt(ess / ENV_WIN);
        envT[e] = (es + ENV_WIN / 2) / sampleRate;
      }
      var toIdx = function (t) {
        return Math.max(0, Math.min(envLen - 1, Math.round((t * sampleRate - ENV_WIN / 2) / ENV_HOP)));
      };
      var valleyRatio = opts.valleyRatio != null ? opts.valleyRatio : 0.38;
      var minSeg = Math.max(minDurSec || 0.09, 0.12);
      var res = [];
      for (var i = 0; i < list.length; i++) {
        var n = list[i];
        // 只处理明显长于一拍的音符；短音符本身已是单字量级，无需切
        if (n.end - n.start < 0.55) { res.push(n); continue; }
        var a = toIdx(n.start), b = toIdx(n.end);
        if (b - a < 6) { res.push(n); continue; }
        var peak = 0;
        for (var k = a; k <= b; k++) if (env[k] > peak) peak = env[k];
        if (peak <= 0) { res.push(n); continue; }
        var thr = peak * valleyRatio;
        var cuts = [], kk = a + 2;
        while (kk < b - 2) {
          if (env[kk] < thr) {
            var vs = kk, vmin = env[kk], vpos = kk;
            while (kk < b && env[kk] < thr) { if (env[kk] < vmin) { vmin = env[kk]; vpos = kk; } kk++; }
            var ve = kk - 1, lw = 0, rw = 0;
            for (var q = Math.max(a, vs - 4); q < vs; q++) if (env[q] > lw) lw = env[q];
            for (var q2 = ve + 1; q2 <= Math.min(b, ve + 5); q2++) if (env[q2] > rw) rw = env[q2];
            var vwidth = (ve - vs + 1) * ENV_HOP / sampleRate;
            var vdepth = vmin / peak;
            // 窄谷 = 字间隙；宽谷但近乎静音(<0.08) = 乐句呼吸停顿，同样必须切开。
            // 实测 53.98-55.09s 的音符内含 380ms、深度 0.009 的呼吸谷，
            // 若只按「谷宽<160ms」判定会漏切，得到一个跨越换气的假长音。
            // 宽且不深的谷（渐弱收尾、持续音）仍不切，避免把拖腔切碎。
            var isGap = vwidth < 0.16 || vdepth < 0.08;
            if (isGap && lw > vmin * 1.9 && rw > vmin * 1.9) cuts.push({ vs: vs, ve: ve });
          } else { kk++; }
        }
        if (!cuts.length) { res.push(n); continue; }
        // 段边界收缩到能量谷两侧，保留真实的字间隙。
        // 不能让相邻段首尾相接：间隙≈0 时导出量化会把它们判为
        // 「同一音符被网格取整拆开」而立即合并，切分成果在 MIDI 中全部丢失
        // （实测开头三个 D4 字，量化后仍合成 1 个 1.23s 的音符）。
        var raw = [], curStart = a;
        for (var c = 0; c < cuts.length; c++) {
          if (cuts[c].vs - 1 >= curStart) raw.push([curStart, cuts[c].vs - 1]);
          curStart = cuts[c].ve + 1;
        }
        if (b >= curStart) raw.push([curStart, b]);
        // 先按能量谷收集候选段（时间边界收缩到谷两侧），再统一处理过短段。
        // 过短段的归属方向很重要：
        //   · 首段过短 → 必须向后并入下一段。旧写法在 segs 为空时直接 continue，
        //     会把这一段整段丢弃（实测 124.44s 处首段 0.11s 被丢掉，音高信息凭空消失）。
        //   · 其余过短段 → 并入前一段。
        //   · 末段过短 → 并入前一段。此时谷其实位于音符末尾，是「音符边界」而非
        //     「字与字的间隙」，合并是正确行为（实测 106.82s 处 270ms 的谷一直延伸到
        //     音符结束，尾段长度为负，本就不该切出独立音符）。
        var cand = [];
        for (var s = 0; s < raw.length; s++) {
          var s0 = raw[s][0], s1 = raw[s][1];
          if (s1 < s0) continue;
          var halfEnv = ENV_HOP / sampleRate / 2;
          var t0 = (s === 0) ? n.start : Math.max(n.start, envT[s0] - halfEnv);
          var t1 = (s === raw.length - 1) ? n.end : Math.min(n.end, envT[s1] + halfEnv);
          if (t1 <= t0) continue;
          cand.push({ s0: s0, s1: s1, t0: t0, t1: t1 });
        }
        var segs = [];
        for (var s2 = 0; s2 < cand.length; s2++) {
          var cd = cand[s2];
          if (cd.t1 - cd.t0 >= minSeg) { segs.push(cd); continue; }
          if (segs.length) {
            var pv = segs[segs.length - 1];
            pv.s1 = cd.s1;
            pv.t1 = (s2 === cand.length - 1) ? n.end : Math.max(pv.t1, cd.t1);
          } else if (s2 + 1 < cand.length) {
            // 首段过短：向后并入下一段，保证这段音高不丢失
            cand[s2 + 1].s0 = cd.s0;
            cand[s2 + 1].t0 = cd.t0;
          } else {
            segs.push(cd);   // 全曲仅此一段：保留，不能丢
          }
        }
        if (segs.length < 2) { res.push(n); continue; }
        // 力度按各段实际能量比例重新分配，避免切分后所有音符力度雷同
        var totE = 0;
        for (var z = a; z <= b; z++) totE += env[z];
        var avgE = totE / (b - a + 1);
        for (var g = 0; g < segs.length; g++) {
          var sg = segs[g], segE = 0;
          for (var z2 = sg.s0; z2 <= sg.s1; z2++) segE += env[z2];
          segE /= (sg.s1 - sg.s0 + 1);
          res.push({
            midi: n.midi,
            name: n.name,
            start: sg.t0,
            end: sg.t1,
            duration: Math.max(0.02, sg.t1 - sg.t0),
            amp: avgE > 0 ? Math.max(0.05, Math.min(1, n.amp * (segE / avgE))) : n.amp,
            pitchClass: n.pitchClass
          });
        }
      }
      return res;
    }

    var detectIdx = 0;
    function passDetect() {
      var end = Math.min(nFrames, detectIdx + 40);
      for (; detectIdx < end; detectIdx++) {
        var f = detectIdx;
        if (rms[f] < gate) continue;
        computeFrame(f);
        var res = detectFramePitches(smooth, frameVals, bands, detectOpts);
        for (var j = 0; j < res.pitches.length; j++) {
          var slot = f * width + (res.pitches[j].midi - pitchMin);
          if (slot >= 0 && slot < activity.length) {
            activity[slot] = 1;
            ampStore[slot] = res.pitches[j].amp;
          }
        }
      }
      if (onProgress) onProgress(0.15 + detectIdx / nFrames * 0.85);
      if (detectIdx < nFrames) return new Promise(function (r) { setTimeout(r, 0); }).then(passDetect);
      return null;
    }

    return Promise.resolve()
      .then(passEnergy)
      .then(applyGate)
      .then(vocalMode ? passCepstrum : null)
      .then(vocalMode ? deriveRange : null)
      .then(passCalibrate)
      .then(vocalMode ? passSalience : passDetect)
      .then(function () {
        var notes = [];
        var totalDur = mono.length / sampleRate;
        var smoothedAct = null;

        if (vocalMode) {
          notes = buildVocalNotes();
        } else {
        // 时域中值平滑（5 帧窗口，3/5 多数通过），抑制起音瞬态造成的假音高
        smoothedAct = new Float32Array(activity.length);
        for (var p = 0; p < width; p++) {
          for (var f = 0; f < nFrames; f++) {
            var votes = 0, seen = 0;
            for (var d = -2; d <= 2; d++) {
              var fi = f + d;
              if (fi < 0 || fi >= nFrames) continue;
              seen++;
              if (activity[fi * width + p]) votes++;
            }
            if (votes >= 3 || (seen < 5 && votes >= Math.ceil(seen * 0.6))) smoothedAct[f * width + p] = 1;
          }
        }

        var gapFrames = Math.max(1, Math.round(0.055 / hopSec));
        var minFrames = Math.max(3, Math.round(minDur / hopSec));

        for (var pi = 0; pi < width; pi++) {
          var midi = pitchMin + pi;
          var f2 = 0;
          while (f2 < nFrames) {
            if (!smoothedAct[f2 * width + pi]) { f2++; continue; }
            var startF = f2, lastOn = f2, run = f2 + 1, gap = 0;
            while (run < nFrames) {
              if (smoothedAct[run * width + pi]) { lastOn = run; gap = 0; }
              else { gap++; if (gap > gapFrames) break; }
              run++;
            }
            if (lastOn - startF + 1 >= minFrames) {
              var ampSum = 0, ampCnt = 0;
              for (var k2 = startF; k2 <= lastOn; k2++) {
                var v = ampStore[k2 * width + pi];
                if (smoothedAct[k2 * width + pi] && v > 0) { ampSum += v; ampCnt++; }
              }
              var onset = Math.max(0, times[startF] - hopSec / 2);
              var offset = Math.min(totalDur, times[lastOn] + hopSec / 2);
              notes.push({
                midi: midi,
                name: midiToName(midi),
                start: onset,
                end: offset,
                duration: Math.max(0.02, offset - onset),
                amp: ampCnt ? ampSum / ampCnt : 0,
                pitchClass: ((midi % 12) + 12) % 12
              });
            }
            f2 = lastOn + 1;
          }
        }
        notes.sort(function (a, b) { return a.start - b.start || a.midi - b.midi; });
        notes = removeHarmonicPhantoms(notes, harmAlpha);
        }
        notes.sort(function (a, b) { return a.start - b.start || a.midi - b.midi; });

        var ampMaxAll = 0;
        notes.forEach(function (n) { if (n.amp > ampMaxAll) ampMaxAll = n.amp; });
        notes.forEach(function (n, i) {
          var rel = ampMaxAll > 0 ? n.amp / ampMaxAll : 0;
          n.velocity = Math.max(24, Math.min(127, Math.round(32 + 92 * Math.sqrt(rel))));
          n.confidence = Math.max(0.05, Math.min(1, 0.35 + 0.65 * rel + 0.12 * Math.min(1, n.duration / 0.4)));
          n.id = i + 1;
        });

        return {
          notes: notes,
          chords: vocalMode ? [] : detectChords(smoothedAct, ampStore, pitchMin, width, nFrames, times, hopSec),
          key: detectKey(notes),
          tempo: estimateTempo(rms, nFrames, hopSec),
          duration: totalDur,
          sampleRate: sampleRate,
          spec: {
            pitchMin: bands.pitchMin, pitchMax: bands.extMax, nBins: nBins,
            nFrames: nFrames, times: times, frames: frames, rms: rms,
            hop: hop, fftSize: fftSize, hopSec: hopSec
          },
          debug: opts.debugTrack ? { track: debugTrackRef, effMin: effMin, effMax: effMax, voiced: voicedFlag, hopSec: hopSec, salMat: salMat, effWidth: effWidth } : null,
          params: {
            pitchMin: pitchMin, pitchMax: pitchMax, fftSize: fftSize, hop: hop,
            hopSec: hopSec, maxPoly: maxPoly, sensitivity: sens,
            minDuration: minDur, harmAlpha: harmAlpha, vocalMode: vocalMode,
            effectivePitchMin: vocalMode ? effMin : pitchMin,
            effectivePitchMax: vocalMode ? effMax : pitchMax,
            autoRange: autoDetectedRange
          }
        };
      });
  }

  /* ---------- 和弦识别 ---------- */

  var CHORD_TYPES = [
    { suffix: '', iv: [0, 4, 7] },
    { suffix: 'm', iv: [0, 3, 7] },
    { suffix: 'dim', iv: [0, 3, 6] },
    { suffix: 'aug', iv: [0, 4, 8] },
    { suffix: 'sus2', iv: [0, 2, 7] },
    { suffix: 'sus4', iv: [0, 5, 7] },
    { suffix: '5', iv: [0, 7] },
    { suffix: 'maj7', iv: [0, 4, 7, 11] },
    { suffix: '7', iv: [0, 4, 7, 10] },
    { suffix: 'm7', iv: [0, 3, 7, 10] },
    { suffix: 'm7b5', iv: [0, 3, 6, 10] },
    { suffix: 'dim7', iv: [0, 3, 6, 9] },
    { suffix: '6', iv: [0, 4, 7, 9] },
    { suffix: 'm6', iv: [0, 3, 7, 9] },
    { suffix: 'add9', iv: [0, 4, 7, 2] },
    { suffix: 'maj9', iv: [0, 4, 7, 11, 2] },
    { suffix: '9', iv: [0, 4, 7, 10, 2] },
    { suffix: 'm9', iv: [0, 3, 7, 10, 2] }
  ];

  function buildChordTemplates() {
    var out = [];
    for (var root = 0; root < 12; root++) {
      for (var t = 0; t < CHORD_TYPES.length; t++) {
        var vec = new Float32Array(12);
        var iv = CHORD_TYPES[t].iv;
        for (var i = 0; i < iv.length; i++) {
          var pc = (root + iv[i]) % 12;
          var w = i === 0 ? 1.3 : (iv[i] === 7 ? 1.05 : 0.9);
          if (w > vec[pc]) vec[pc] = w;
        }
        out.push({ root: root, type: CHORD_TYPES[t], vec: vec });
      }
    }
    return out;
  }

  var CHORD_TEMPLATES = buildChordTemplates();

  function detectChords(activity, ampStore, pitchMin, width, nFrames, times, hopSec) {
    var winFrames = Math.max(2, Math.round(0.24 / hopSec));
    var pcEnergy = new Float32Array(12);
    var labels = new Array(nFrames);

    for (var f = 0; f < nFrames; f++) {
      for (var d = 0; d < 12; d++) pcEnergy[d] = 0;
      var lo = Math.max(0, f - (winFrames >> 1));
      var hi = Math.min(nFrames - 1, lo + winFrames - 1);
      var total = 0;
      for (var g = lo; g <= hi; g++) {
        for (var p = 0; p < width; p++) {
          if (!activity[g * width + p]) continue;
          var amp = ampStore[g * width + p] || 0.3;
          pcEnergy[((pitchMin + p) % 12 + 12) % 12] += amp;
          total += amp;
        }
      }
      // 至少要有 3 个不同音级、且窗口中心帧确有 2 个以上同时发声，才认定为和弦
      if (total <= 0) continue;
      var distinct = 0;
      for (var dp = 0; dp < 12; dp++) if (pcEnergy[dp] > 0) distinct++;
      var centerCnt = 0;
      for (var cp = 0; cp < width; cp++) if (activity[f * width + cp]) centerCnt++;
      if (distinct < 3 || centerCnt < 2) continue;
      var best = null, bestSim = 0;
      for (var t = 0; t < CHORD_TEMPLATES.length; t++) {
        var tpl = CHORD_TEMPLATES[t];
        var dot = 0, na = 0, nb = 0;
        for (var q = 0; q < 12; q++) {
          dot += pcEnergy[q] * tpl.vec[q];
          na += pcEnergy[q] * pcEnergy[q];
          nb += tpl.vec[q] * tpl.vec[q];
        }
        var sim = (na > 0 && nb > 0) ? dot / Math.sqrt(na * nb) : 0;
        if (sim > bestSim) { bestSim = sim; best = tpl; }
      }
      if (best && bestSim >= 0.78) labels[f] = { name: NOTE_NAMES[best.root] + best.type.suffix };
    }

    var segs = [], cur = null;
    for (var i = 0; i < nFrames; i++) {
      var lb = labels[i];
      if (lb && cur && lb.name === cur.name) { cur.endFrame = i; continue; }
      if (cur) segs.push(cur);
      cur = lb ? { name: lb.name, startFrame: i, endFrame: i } : null;
    }
    if (cur) segs.push(cur);

    return segs.map(function (s) {
      return {
        name: s.name,
        start: Math.max(0, times[s.startFrame] - hopSec / 2),
        end: times[s.endFrame] + hopSec / 2
      };
    }).filter(function (s) { return s.end - s.start >= 0.15; });
  }

  /* ---------- 调性与速度 ---------- */

  var MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function detectKey(notes) {
    if (!notes.length) return null;
    var hist = new Float32Array(12);
    notes.forEach(function (n) { hist[n.pitchClass] += n.duration * (0.5 + n.confidence); });
    function corr(profile, rot) {
      var a = 0, b = 0, c = 0;
      for (var i = 0; i < 12; i++) {
        var x = hist[(i + rot) % 12], y = profile[i];
        a += x * y; b += x * x; c += y * y;
      }
      return (b > 0 && c > 0) ? a / Math.sqrt(b * c) : 0;
    }
    var best = null;
    for (var r = 0; r < 12; r++) {
      var maj = corr(MAJOR_PROFILE, r);
      if (!best || maj > best.score) best = { score: maj, name: NOTE_NAMES[r] + ' 大调' };
      var min = corr(MINOR_PROFILE, r);
      if (min > best.score) best = { score: min, name: NOTE_NAMES[r] + ' 小调' };
    }
    if (!best) return null;
    return { name: best.name, score: best.score, weak: best.score <= 0.62 };
  }

  function estimateTempo(rms, nFrames, hopSec) {
    if (nFrames < 64) return 120;
    var env = new Float32Array(nFrames);
    for (var i = 1; i < nFrames; i++) {
      var d = rms[i] - rms[i - 1];
      env[i] = d > 0 ? d : 0;
    }
    var mean = 0;
    for (var j = 0; j < nFrames; j++) mean += env[j];
    mean /= nFrames;
    for (var k = 0; k < nFrames; k++) env[k] -= mean;

    var bestLag = 0, bestVal = -Infinity;
    var minLag = Math.max(1, Math.round(60 / (200 * hopSec)));
    var maxLag = Math.min(Math.round(60 / (50 * hopSec)), Math.floor(nFrames / 2));
    for (var lag = minLag; lag <= maxLag; lag++) {
      var s = 0;
      for (var m = 0; m + lag < nFrames; m++) s += env[m] * env[m + lag];
      s /= (nFrames - lag);
      if (s > bestVal) { bestVal = s; bestLag = lag; }
    }
    if (!bestLag || bestVal <= 0) return 120;
    var bpm = 60 / (bestLag * hopSec);
    while (bpm < 68) bpm *= 2;
    while (bpm > 180) bpm /= 2;
    return Math.round(bpm);
  }

  global.NoteAnalysis = {
    analyze: analyze,
    buildBands: buildBands,
    midiToName: midiToName,
    midiToFreq: midiToFreq,
    freqToMidi: freqToMidi,
    NOTE_NAMES: NOTE_NAMES,
    setHarmAlpha: function (a) { HARM_ALPHA = a; }
  };
})(typeof window !== 'undefined' ? window : this);
