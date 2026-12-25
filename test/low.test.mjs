/**
 * Schlaffe Basssaiten unter 60 Hz und Ruhe der Anzeige beim Ausklingen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PitchDetector } from '../js/pitch.js';
import { Tracker } from '../js/tracker.js';
import { pluck, truePitch } from '../tools/sim/guitar.mjs';
import { run, newPipeline, SR, WINDOW, STEP_MS } from '../tools/sim/bench.mjs';
import { INTERFERENCE, interference, interferenceSignal } from '../tools/sim/interference.mjs';

const STANDARD = [55, 440];
const DROP_D = [49, 440];
const cents = (a, b) => 1200 * Math.log2(a / b);

test('Schlaffe Basssaiten werden bis zum unteren Ende des Tonumfangs angezeigt', () => {
  for (const [range, freqs] of [[STANDARD, [55.2, 58, 59.9, 60.1, 65]], [DROP_D, [49.2, 55, 61]]]) {
    for (const freq of freqs) {
      const r = run(() => newPipeline({ range }), { freq, level: -40, seed: 3 });
      assert.ok(r.latency !== null && r.latency <= 300, `${freq} Hz: Reaktion ${r.latency} ms`);
      assert.equal(r.wrong, 0, `${freq} Hz: ${r.wrong} % falsche Töne`);
      assert.ok(r.coverage >= 50, `${freq} Hz: nur ${r.coverage} % der Klingdauer`);
    }
  }
});

test('Unter 60 Hz wird nur gesucht, wenn der Tonumfang es verlangt', () => {
  const tone = Float32Array.from({ length: 8192 }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 52 * i) / SR));
  const detector = new PitchDetector(SR);
  assert.equal(detector.detect(tone).freq, null, 'chromatisch');
  detector.setRange(DROP_D);
  assert.ok(Math.abs(cents(detector.detect(tone).freq, 52)) < 1, 'Drop D');
  detector.setRange([174, 587]);
  assert.equal(detector.detect(tone).freq, null, 'Ukulele');
  detector.setRange(null);
  assert.equal(detector.detect(tone).freq, null, 'wieder chromatisch');
});

test('Zwei Saiten zugleich: keine gemeinsame tiefere Periode als Ton melden', () => {
  // Der erste halbe Puffer A2, der zweite D3: 49 Hz wäre eine gemeinsame Periode
  const detector = new PitchDetector(SR);
  detector.setRange(DROP_D);
  const mixed = Float32Array.from({ length: 4096 }, (_, i) => {
    const f = i < 2048 ? 110 : 146.83;
    return [1, 0.6, 0.4, 0.3].reduce((s, a, h) => s + 0.1 * a * Math.sin((2 * Math.PI * f * (h + 1) * i) / SR), 0);
  });
  const { freq } = detector.detect(mixed);
  assert.ok(Math.abs(cents(freq, 146.83)) < 20, `erkannt: ${freq}`);
});

test('Drop D: Umgebungsgeräusche lösen auch mit dem tieferen Tonumfang (fast) keine Anzeige aus', () => {
  for (const [name, make] of INTERFERENCE.filter(([n]) => n === 'Sprechen Mann' || n === 'Klopfen')) {
    const r = interference(() => newPipeline({ range: DROP_D }), interferenceSignal(make, -45));
    assert.ok(r.share <= 8, `${name}: ${r.share.toFixed(1)} % der Zeit angezeigt`);
  }
});

test('Ausklingen: der Marker wandert nicht, solange der Ton als sicher gilt', () => {
  // Seed 101 (D3) zeigte bis Version 1.3 kurz vor dem Verklingen 10 Cent zu viel
  for (const seed of [67, 84, 101, 118]) {
    const string = { freq: 146.83, level: -45, seed, sampleRate: SR, seconds: 4, pluckAt: 0.5 };
    const signal = pluck(string);
    const detector = new PitchDetector(SR);
    const tracker = new Tracker({ range: STANDARD });
    let worst = 0;
    let sure = 0;
    for (let end = WINDOW; end <= signal.length; end += (SR * STEP_MS) / 1000) {
      const out = tracker.update(detector.detect(signal.subarray(end - WINDOW, end)), (end / SR) * 1000);
      const t = end / SR - 0.5;
      if (t < 0.8 || out.freq === null || out.stale || out.weak) continue; // „sehr leise“: Marker ist blass
      sure++;
      worst = Math.max(worst, Math.abs(cents(out.freq, truePitch(string, t))));
    }
    assert.ok(sure >= 30, `Seed ${seed}: nur ${sure} sichere Messungen`);
    assert.ok(worst <= 2.5, `Seed ${seed}: bis ${worst.toFixed(1)} Cent daneben`);
  }
});
