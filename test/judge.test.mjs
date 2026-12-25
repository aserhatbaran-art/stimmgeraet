/**
 * Bewertung der Messwerte: „Gestimmt“, Häkchen und die Zuordnung zur Saite.
 * Die Saitentöne laufen durch Erkennung und Tracker wie in der App.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TuningJudge, assignString } from '../js/judge.js';
import { PitchDetector } from '../js/pitch.js';
import { Tracker } from '../js/tracker.js';
import { TUNINGS, midiToFreq } from '../js/tunings.js';
import { pluck } from '../tools/sim/guitar.mjs';
import { SR, WINDOW, STEP_MS } from '../tools/sim/bench.mjs';

const GUITAR = TUNINGS.guitar[0].strings; // E2 A2 D3 G3 H3 E4
const RANGE = [55, 440];
const shift = (freq, cents) => freq * 2 ** (cents / 1200);

/** Ein Anschlag durch Erkennung und Tracker; liefert die Ausgabe je Takt. */
const measure = (o) => analyse(pluck({ sampleRate: SR, seconds: 3, pluckAt: 0.5, ...o }));

function analyse(signal) {
  const detector = new PitchDetector(SR);
  detector.setRange(RANGE);
  const tracker = new Tracker({ range: RANGE });
  const out = [];
  for (let end = WINDOW; end <= signal.length; end += (SR * STEP_MS) / 1000) {
    out.push(tracker.update(detector.detect(signal.subarray(end - WINDOW, end)), (end / SR) * 1000));
  }
  return out;
}

/** Spielt Messungen in die Bewertung ein, wie es app.js tut. Liefert die Zahl der Bestätigungen. */
function play(judge, results, target, start = 0) {
  let confirmations = 0;
  results.forEach((r, i) => {
    if (r.freq === null) judge.silence();
    else if (judge.update({ key: 0, cents: 1200 * Math.log2(r.freq / target), ...r }, start + i * STEP_MS)) confirmations++;
  });
  return confirmations;
}

/** Gleichbleibende Messungen ohne Signalverarbeitung. */
function feed(judge, cents, ms, { key = 0, age = 1000, weak = false, stale = false, now = 0 } = {}) {
  let confirmed = false;
  for (let t = 0; t <= ms; t += STEP_MS) confirmed = judge.update({ key, cents, age: age + t, weak, stale }, now + t) || confirmed;
  return confirmed;
}

test('4–6 Cent zu tiefe Saiten gelten trotz hohem Anschlag nicht als gestimmt', () => {
  for (const midi of [40, 50, 64]) {
    const target = midiToFreq(midi);
    for (const cents of [-4, -5, -6]) {
      for (const glide of [4, 8, 15]) {
        const judge = new TuningJudge();
        play(judge, measure({ freq: shift(target, cents), level: -45, glide, seconds: 2, seed: midi - cents }), target);
        assert.equal(judge.tuned.size, 0, `MIDI ${midi}, ${cents} Cent, Anschlag +${glide} Cent`);
      }
    }
  }
});

test('Auch schnelles Wiederanzupfen (alle 0,5–0,8 s) bestätigt keine 5–6 Cent zu tiefe Saite', () => {
  const plucks = 5;
  for (const midi of [40, 50, 64]) {
    const target = midiToFreq(midi);
    for (const [gap, cents] of [[0.5, -5], [0.6, -6], [0.8, -5]]) {
      // Jeder Anschlag beendet den vorigen (der Finger dämpft die Saite); der Pegel steigt dabei nur um 3–6 dB
      const freq = shift(target, cents);
      const seconds = 0.5 + plucks * gap;
      const signal = pluck({ freq, level: -200, sampleRate: SR, seconds, pluckAt: 0.5, seed: midi });
      for (let k = 0; k < plucks; k++) {
        const start = Math.round((0.5 + k * gap) * SR);
        const tone = pluck({ freq, level: -45, noise: -140, room: -140, sampleRate: SR, seconds: gap, pluckAt: 0, seed: midi + k });
        for (let i = 0; i < tone.length && start + i < signal.length; i++) signal[start + i] += tone[i];
      }
      const judge = new TuningJudge();
      play(judge, analyse(signal), target);
      assert.equal(judge.tuned.size, 0, `MIDI ${midi}, ${cents} Cent, alle ${gap} s`);
    }
  }
});

test('Richtig gestimmte Saiten werden bei normalem Anschlag nach höchstens 1,2 s bestätigt', () => {
  for (const midi of GUITAR) {
    const target = midiToFreq(midi);
    const judge = new TuningJudge();
    const results = measure({ freq: target, level: -45, seconds: 1.7, seed: midi });
    assert.equal(play(judge, results, target), 1, `MIDI ${midi}`);
    assert.ok(judge.tuned.has(0), `MIDI ${midi}`);
  }
});

test('Leise, richtig gestimmte Saiten (−55 dB) werden nach höchstens drei Anschlägen bestätigt', () => {
  // E2 ist ausgenommen: Der Grundton geht im Handy-Mikrofon unter, der Ton liegt nur ~8 dB über dem Rauschen
  for (const midi of GUITAR.slice(1)) {
    const target = midiToFreq(midi);
    const judge = new TuningJudge();
    let plucks = 0;
    while (!judge.tuned.has(0) && plucks < 3) {
      plucks++;
      play(judge, measure({ freq: target, level: -55, seed: 31 * plucks + midi }), target, plucks * 3000);
    }
    assert.ok(judge.tuned.has(0), `MIDI ${midi} nach ${plucks} Anschlägen nicht bestätigt`);
  }
});

test('Sehr leise, 5 Cent zu tiefe Saiten (−58 dB) werden auch nach drei Anschlägen nicht bestätigt', () => {
  // So nah am Rauschen streut die Messung um mehrere Cent; die App bittet dann um kräftigeres Zupfen
  for (const midi of [40, 45, 50, 55]) {
    const target = midiToFreq(midi);
    const judge = new TuningJudge();
    for (let k = 1; k <= 3; k++) {
      play(judge, measure({ freq: shift(target, -5), level: -58, seconds: 2.2, seed: 31 * k + midi }), target, k * 3000);
      assert.equal(judge.tuned.size, 0, `MIDI ${midi}, Anschlag ${k}`);
    }
  }
});

test('Haltezeit summiert sich über Anschläge, eine Messung daneben setzt sie zurück', () => {
  const judge = new TuningJudge();
  assert.equal(feed(judge, 0, 200), false);
  judge.silence();
  assert.equal(feed(judge, 0, 200, { now: 5000 }), true, 'zweiter Anschlag');

  judge.reset();
  feed(judge, 0, 200);
  judge.silence();
  feed(judge, -10, 40, { now: 5000 });
  judge.silence();
  assert.equal(feed(judge, 0, 200, { now: 9000 }), false, 'nach falscher Messung');
});

test('Einschwingen, leise und veraltete Messungen zählen nicht', () => {
  for (const o of [{ age: -1000 }, { weak: true }, { stale: true }]) {
    const judge = new TuningJudge();
    assert.equal(feed(judge, 0, 1000, o), false, JSON.stringify(o));
    assert.equal(judge.inTune, true, 'grün, aber nicht bestätigt');
  }
});

test('Häkchen verschwindet, wenn die Saite sich verstimmt – nicht durch kurze Störungen', () => {
  const judge = new TuningJudge();
  feed(judge, 0, 500);
  assert.ok(judge.tuned.has(0));
  feed(judge, 20, 100, { now: 1000 });
  assert.ok(judge.tuned.has(0), 'kurze Störung');
  feed(judge, 0, 500, { now: 2000 });
  feed(judge, -20, 1000, { now: 3000, weak: true });
  assert.ok(judge.tuned.has(0), 'unsichere Messungen');
  feed(judge, -20, 400, { now: 5000 });
  assert.ok(!judge.tuned.has(0), 'verstimmt');
});

test('Häkchen verschwindet auch, wenn die verstimmte Saite nur kurz klingt', () => {
  const judge = new TuningJudge();
  feed(judge, 0, 500);
  for (const now of [2000, 4000, 6000]) {
    judge.silence();
    feed(judge, -20, 140, { now });
  }
  assert.ok(!judge.tuned.has(0));
});

test('Bestätigung erlischt mit der ersten Messung daneben und braucht wieder die volle Haltezeit', () => {
  const judge = new TuningJudge();
  assert.equal(feed(judge, 0, 500), true);
  feed(judge, 8, 20, { now: 520, weak: true });
  assert.equal(judge.confirmed, false);
  assert.equal(feed(judge, 0, 200, { now: 560 }), false, 'zu früh erneut bestätigt');
  assert.equal(feed(judge, 0, 200, { now: 780 }), true);
});

test('Jede Saite wird einzeln bewertet; reset vergisst alles', () => {
  const judge = new TuningJudge();
  feed(judge, 0, 500, { key: 1 });
  feed(judge, 0, 200, { key: 2, now: 1000 });
  assert.deepEqual([...judge.tuned], [1]);
  feed(judge, -30, 500, { key: 2, now: 2000 });
  assert.deepEqual([...judge.tuned], [1]);
  judge.reset();
  assert.equal(judge.tuned.size, 0);
});

test('Fest gewählte Saite: Ton einer anderen Saite wird erkannt', () => {
  const e4 = 5;
  assert.equal(assignString(midiToFreq(59), GUITAR, e4).doubt, 'other', 'H3 gezupft, E4 gewählt');
  assert.equal(assignString(midiToFreq(59), GUITAR, e4).nearest, 4);
  assert.equal(assignString(shift(midiToFreq(64), -200), GUITAR, e4).doubt, null, 'E4 zwei Halbtöne zu tief');
  assert.equal(assignString(midiToFreq(33), GUITAR, 0).doubt, null, 'schlaffe E2-Saite');
});

test('Automatik: keine Drehrichtung, wenn der Ton zwischen zwei Saiten liegt', () => {
  const a2 = midiToFreq(45);
  assert.equal(assignString(shift(a2, 270), GUITAR, null).doubt, 'unsure', 'A2 überspannt, näher an D3');
  assert.equal(assignString(shift(a2, 230), GUITAR, null).doubt, 'unsure');
  assert.equal(assignString(shift(a2, 60), GUITAR, null).doubt, null);
  // Außerhalb der Saiten ist nur eine Zuordnung möglich, z. B. neue, noch schlaffe Saite
  assert.equal(assignString(midiToFreq(33), GUITAR, null).doubt, null);
  assert.equal(assignString(midiToFreq(67), GUITAR, null).doubt, null);
  // Von „Halbton tiefer“ auf Standard stimmen: jede Saite −100 Cent, eindeutig
  GUITAR.forEach((m, i) => assert.deepEqual(assignString(midiToFreq(m - 1), GUITAR, null), { index: i, nearest: i, doubt: null }));
  // Ukulele: Saiten nicht nach Tonhöhe sortiert
  const uke = TUNINGS.ukulele[0].strings;
  assert.equal(assignString(midiToFreq(58), uke, null).doubt, null, 'unter der tiefsten Saite');
  assert.equal(assignString(midiToFreq(62), uke, null).doubt, 'unsure', 'zwischen C4 und E4');
  assert.equal(assignString(midiToFreq(68), uke, null).doubt, 'unsure', 'zwischen G4 und A4');
  assert.equal(assignString(shift(midiToFreq(69), -60), uke, null).doubt, null, 'A4 leicht zu tief');
});

test('Kammerton wird bei der Zuordnung berücksichtigt', () => {
  assert.deepEqual(assignString(midiToFreq(50, 430), GUITAR, null, 430), { index: 2, nearest: 2, doubt: null });
});
