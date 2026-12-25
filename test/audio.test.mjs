/**
 * Mikrofon ein- und ausschalten (js/audio.js) mit nachgebildeten Browser-Schnittstellen:
 * Abbruch von außen, Stummschaltung und Verlassen der App während des Starts.
 */
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Tuner } from '../js/audio.js';

class FakeTrack extends EventTarget {
  muted = false;
  readyState = 'live';
  stop() {
    this.readyState = 'ended'; // eigenes Beenden löst im Browser kein 'ended' aus
  }
}

class FakeContext {
  state = 'running';
  sampleRate = 48000;
  resume = async () => {};
  close = async () => {
    this.state = 'closed';
  };
  createMediaStreamSource = () => ({ connect() {} });
  createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (buffer) => buffer.fill(0) });
}

let track;
let tuner;
let lost;
const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  track = new FakeTrack();
  globalThis.window = { AudioContext: FakeContext, isSecureContext: true };
  const getUserMedia = async () => ({ getTracks: () => [track], getAudioTracks: () => [track] });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia } } });
  lost = 0;
  tuner = new Tuner(() => {}, () => lost++);
});

afterEach(() => {
  tuner.stop();
  mock.timers.reset();
  delete globalThis.window;
  if (original) Object.defineProperty(globalThis, 'navigator', original);
  else delete globalThis.navigator;
});

test('Mikrofon von außen beendet: Tuner stoppt und meldet es genau einmal', async () => {
  assert.equal(await tuner.start(), true);
  assert.equal(tuner.running, true);
  track.dispatchEvent(new Event('ended'));
  track.dispatchEvent(new Event('ended'));
  assert.equal(tuner.running, false);
  assert.equal(lost, 1);
});

test('Selbst gestoppt: keine Meldung, auch nicht durch verspätete Ereignisse', async () => {
  await tuner.start();
  tuner.stop();
  assert.equal(track.readyState, 'ended');
  track.dispatchEvent(new Event('ended'));
  assert.equal(lost, 0);
});

test('Stummschaltung: kurz wird toleriert, länger gilt als Abbruch', async () => {
  await tuner.start();
  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  mock.timers.tick(500);
  track.muted = false;
  mock.timers.tick(2000);
  assert.equal(lost, 0);
  assert.equal(tuner.running, true);

  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  mock.timers.tick(2000);
  assert.equal(lost, 1);
  assert.equal(tuner.running, false);
});

test('Mikrofon schon beim Einschalten stumm (z. B. laufender Anruf): gilt nach kurzer Zeit als Abbruch', async () => {
  track.muted = true;
  await tuner.start();
  mock.timers.tick(1000);
  assert.equal(lost, 0);
  mock.timers.tick(1000);
  assert.equal(lost, 1);
  assert.equal(tuner.running, false);
});

test('App während des Starts verlassen: Mikrofon wird sofort wieder abgeschaltet, Neustart möglich', async () => {
  assert.equal(await tuner.start({ wanted: () => false }), false);
  assert.equal(tuner.running, false);
  assert.equal(track.readyState, 'ended');
  assert.equal(lost, 0);

  track = new FakeTrack();
  assert.equal(await tuner.start({ wanted: () => true }), true);
  assert.equal(tuner.running, true);
  assert.equal(track.readyState, 'live');
});
