/*
 * ToneChat audio layer (prototype)
 *
 * Playback: Web Audio oscillators, one tone per symbol, with short fades to limit clicks.
 * Capture:  getUserMedia microphone audio, analysed in real time with the Goertzel algorithm.
 *           Only a rolling window of about one symbol (~80 ms) is held in memory, and it is
 *           overwritten continuously. Nothing is recorded or stored.
 *
 * Detection pipeline:
 *   1. search:  every hop, measure the SYNC tone over the last symbol-length window.
 *   2. refine:  once the SYNC tone is detected, sample it every few samples and pick the
 *               earliest window that is fully inside the preamble (onset estimate).
 *   3. data:    at each symbol boundary, pick the strongest of the 16 data tones.
 *               Symbols go to the protocol parser, which checks framing and CRC.
 */
(function () {
  'use strict';

  var NS = (window.ToneChat = window.ToneChat || {});
  var P = NS.Protocol;

  var TONE_LEVEL = 0.5;
  var EDGE_S = 0.005;
  var START_LEAD_S = 0.08;
  var SYNC_THRESHOLD = 0.012;   // minimum Goertzel amplitude for the SYNC tone (0..1 scale)
  var DATA_THRESHOLD = 0.010;   // minimum amplitude for a data tone
  var DATA_RATIO = 1.5;         // strongest tone must beat the runner-up by this factor
  var HOP_DIVISOR = 32;         // search every symbol/32 (about 2.5 ms)
  var REFINE_STEP = 8;          // samples between refinement measurements
  var PLATEAU = 0.97;           // fraction of peak amplitude that counts as "fully inside"

  var ctx = null;

  function makeError(code) {
    var err = new Error(code);
    err.code = code;
    return err;
  }

  function isSupported() {
    return !!(
      (window.AudioContext || window.webkitAudioContext) &&
      navigator.mediaDevices &&
      navigator.mediaDevices.getUserMedia &&
      window.TextEncoder &&
      window.TextDecoder
    );
  }

  /* Must be called synchronously inside a user gesture (for example, the Connect click). */
  function getContext() {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) {
        return null;
      }
      ctx = new AC();
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx.resume();
    }
    return ctx;
  }

  function coefficientsFor(freqs, sampleRate) {
    return freqs.map(function (f) {
      return 2 * Math.cos((2 * Math.PI * f) / sampleRate);
    });
  }

  /*
   * Goertzel amplitude for each coefficient over a circular buffer.
   * `start` is the index of the oldest sample; the buffer length is the window length.
   */
  function analyse(ring, start, coeffs, out) {
    var len = ring.length;
    for (var f = 0; f < coeffs.length; f++) {
      var c = coeffs[f];
      var s1 = 0;
      var s2 = 0;
      var idx = start;
      for (var j = 0; j < len; j++) {
        var s0 = ring[idx] + c * s1 - s2;
        s2 = s1;
        s1 = s0;
        idx++;
        if (idx === len) {
          idx = 0;
        }
      }
      var power = s1 * s1 + s2 * s2 - c * s1 * s2;
      out[f] = (2 * Math.sqrt(power > 0 ? power : 0)) / len;
    }
    return out;
  }

  /* Plays a list of symbols (SYNC or 0..15). Resolves when playback has finished. */
  function playSymbols(symbols) {
    return new Promise(function (resolve, reject) {
      var context = getContext();
      if (!context) {
        reject(makeError('unsupported'));
        return;
      }
      if (context.state === 'suspended') {
        reject(makeError('suspended'));
        return;
      }
      var dur = P.SYMBOL_MS / 1000;
      var start = context.currentTime + START_LEAD_S;

      for (var i = 0; i < symbols.length; i++) {
        var t = start + i * dur;
        var osc = context.createOscillator();
        var gain = context.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(P.symbolFrequency(symbols[i]), t);
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(TONE_LEVEL, t + EDGE_S);
        gain.gain.setValueAtTime(TONE_LEVEL, t + dur - EDGE_S);
        gain.gain.linearRampToValueAtTime(0, t + dur);
        osc.connect(gain);
        gain.connect(context.destination);
        osc.start(t);
        osc.stop(t + dur + 0.01);
      }

      var waitMs = (start + symbols.length * dur - context.currentTime) * 1000 + 80;
      setTimeout(resolve, Math.max(0, waitMs));
    });
  }

  function createListener(options) {
    var onFrame = options.onFrame || function () {};
    var onDecodeError = options.onDecodeError || function () {};

    var stream = null;
    var source = null;
    var processor = null;
    var mute = null;
    var running = false;
    var paused = false;

    var sr = 0;
    var T = 0;
    var hop = 1;
    var ring = null;
    var w = 0;
    var filled = 0;
    var n = 0;
    var syncCoeffs = null;
    var dataCoeffs = null;
    var scratch1 = null;
    var scratch16 = null;
    var refBuf = null;
    var refCount = 0;
    var refStart = 0;
    var state = 'search';
    var nextBoundary = 0;
    var parser = P.createParser();

    function resetDetector() {
      state = 'search';
      filled = 0;
      w = 0;
      n = 0;
      refCount = 0;
      parser.reset();
    }

    function syncAmplitude() {
      return analyse(ring, w, syncCoeffs, scratch1)[0];
    }

    function recordRefine(amp) {
      refBuf[refCount] = amp;
      refCount++;
    }

    function finishRefine() {
      var max = 0;
      for (var k = 0; k < refCount; k++) {
        if (refBuf[k] > max) {
          max = refBuf[k];
        }
      }
      var idx = 0;
      while (idx < refCount - 1 && refBuf[idx] < PLATEAU * max) {
        idx++;
      }
      var windowEnd = refStart + idx * REFINE_STEP;
      var onset = windowEnd - (T - 1);
      state = 'data';
      nextBoundary = onset + (P.PREAMBLE_SYMBOLS + 1) * T - 1;
      parser.reset();
    }

    function abortFrame(reason) {
      resetDetector();
      onDecodeError(reason);
    }

    function decodeSymbol() {
      analyse(ring, w, dataCoeffs, scratch16);
      var best = -1;
      var bestAmp = 0;
      var second = 0;
      for (var k = 0; k < scratch16.length; k++) {
        var a = scratch16[k];
        if (a > bestAmp) {
          second = bestAmp;
          bestAmp = a;
          best = k;
        } else if (a > second) {
          second = a;
        }
      }
      if (bestAmp < DATA_THRESHOLD || bestAmp < DATA_RATIO * second) {
        abortFrame('symbol');
        return;
      }
      var res = parser.pushSymbol(best);
      if (!res) {
        return;
      }
      if (res.error) {
        abortFrame(res.error);
        return;
      }
      resetDetector();
      onFrame(res.frame);
    }

    function processSample(x) {
      ring[w] = x;
      w = (w + 1) % T;
      if (filled < T) {
        filled++;
      }
      var idx = n;
      n++;
      if (filled < T) {
        return;
      }

      if (state === 'search') {
        if (idx % hop === 0) {
          var a = syncAmplitude();
          if (a >= SYNC_THRESHOLD) {
            state = 'refine';
            refStart = idx;
            refCount = 0;
            recordRefine(a);
          }
        }
      } else if (state === 'refine') {
        if ((idx - refStart) % REFINE_STEP === 0) {
          recordRefine(syncAmplitude());
        }
        if (idx - refStart >= T) {
          finishRefine();
        }
      } else if (state === 'data' && idx === nextBoundary) {
        nextBoundary += T;
        decodeSymbol();
      }
    }

    function onAudio(event) {
      if (paused) {
        return;
      }
      var input = event.inputBuffer.getChannelData(0);
      for (var i = 0; i < input.length; i++) {
        processSample(input[i]);
      }
    }

    async function start() {
      if (running) {
        return;
      }
      if (!window.isSecureContext) {
        throw makeError('insecure');
      }
      if (!isSupported()) {
        throw makeError('unsupported');
      }
      var context = getContext();
      if (!context) {
        throw makeError('unsupported');
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          }
        });
      } catch (err) {
        var denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        throw makeError(denied ? 'denied' : 'nomic');
      }

      if (context.state === 'suspended' && typeof context.resume === 'function') {
        try {
          await context.resume();
        } catch (e) {
          // Playback may still work; capture will report problems if it does not.
        }
      }

      sr = context.sampleRate;
      T = Math.round((sr * P.SYMBOL_MS) / 1000);
      hop = Math.max(1, Math.floor(T / HOP_DIVISOR));
      ring = new Float32Array(T);
      scratch1 = new Float64Array(1);
      scratch16 = new Float64Array(P.dataFrequencies().length);
      refBuf = new Float64Array(Math.floor(T / REFINE_STEP) + 2);
      syncCoeffs = coefficientsFor([P.SYNC_FREQ], sr);
      dataCoeffs = coefficientsFor(P.dataFrequencies(), sr);

      source = context.createMediaStreamSource(stream);
      processor = context.createScriptProcessor(4096, 1, 1);
      mute = context.createGain();
      mute.gain.value = 0;
      processor.onaudioprocess = onAudio;
      source.connect(processor);
      processor.connect(mute);
      mute.connect(context.destination);

      resetDetector();
      paused = false;
      running = true;
    }

    function stop() {
      running = false;
      paused = false;
      if (processor) {
        processor.onaudioprocess = null;
        try {
          processor.disconnect();
        } catch (e) {
          // Already disconnected.
        }
      }
      if (source) {
        try {
          source.disconnect();
        } catch (e) {
          // Already disconnected.
        }
      }
      if (mute) {
        try {
          mute.disconnect();
        } catch (e) {
          // Already disconnected.
        }
      }
      if (stream) {
        stream.getTracks().forEach(function (track) {
          track.stop();
        });
      }
      processor = null;
      source = null;
      mute = null;
      stream = null;
    }

    return {
      start: start,
      stop: stop,
      pause: function () {
        paused = true;
      },
      resume: function () {
        if (running) {
          resetDetector();
        }
        paused = false;
      },
      isRunning: function () {
        return running;
      }
    };
  }

  NS.Audio = {
    isSupported: isSupported,
    getContext: getContext,
    playSymbols: playSymbols,
    createListener: createListener
  };
})();
