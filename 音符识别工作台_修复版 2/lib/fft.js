/* fft.js — 实数 FFT（radix-2 迭代）与 Hann 窗 */
(function (global) {
  'use strict';

  function nextPow2(n) {
    var p = 1;
    while (p < n) p <<= 1;
    return p;
  }

  function FFT(size) {
    if ((size & (size - 1)) !== 0) throw new Error('FFT size must be power of 2');
    this.size = size;
    this.cos = new Float32Array(size / 2);
    this.sin = new Float32Array(size / 2);
    for (var i = 0; i < size / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / size);
      this.sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
    this._re = new Float32Array(size);
    this._im = new Float32Array(size);
    this._mag = new Float32Array(size / 2);
    this._window = new Float32Array(size);
    for (var j = 0; j < size; j++) {
      this._window[j] = 0.5 * (1 - Math.cos((2 * Math.PI * j) / (size - 1)));
    }
  }

  // 就地对 re/im 做复数 FFT（radix-2，DIT）
  FFT.prototype.transformInPlace = function (re, im) {
    var n = this.size;
    var i, j, bit, len, half, step, k;
    for (i = 1, j = 0; i < n; i++) {
      bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        var tr = re[i]; re[i] = re[j]; re[j] = tr;
        var ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (len = 2; len <= n; len <<= 1) {
      half = len >> 1;
      step = n / len;
      for (i = 0; i < n; i += len) {
        for (k = 0; k < half; k++) {
          var ci = this.cos[k * step], si = this.sin[k * step];
          var a = i + k, b = i + k + half;
          var vr = re[b] * ci + im[b] * si;
          var vi = -re[b] * si + im[b] * ci;
          re[b] = re[a] - vr;
          im[b] = im[a] - vi;
          re[a] += vr;
          im[a] += vi;
        }
      }
    }
  };

  // 对输入信号加 Hann 窗后做 FFT，结果写入调用方提供的 re/im
  FFT.prototype.transformSignal = function (input, offset, re, im) {
    var n = this.size, w = this._window, i;
    for (i = 0; i < n; i++) {
      var idx = offset + i;
      re[i] = (idx < input.length ? input[idx] : 0) * w[i];
      im[i] = 0;
    }
    this.transformInPlace(re, im);
  };

  // 返回幅度谱（长度 size/2），已加 Hann 窗并做幅值补偿
  FFT.prototype.magnitude = function (input, offset) {
    var n = this.size;
    var re = this._re, im = this._im;
    this.transformSignal(input, offset, re, im);
    var mag = this._mag;
    var scale = 2 / (n * 0.5); // Hann 窗相干增益 0.5
    for (var i = 0; i < n / 2; i++) {
      mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]) * scale;
    }
    return mag;
  };

  global.FFT = FFT;
  global.nextPow2 = nextPow2;
})(typeof window !== 'undefined' ? window : this);
