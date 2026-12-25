/**
 * Bewertung der Messwerte: Welche Saite ist gemeint, ist sie gestimmt, und darf die App
 * eine Drehrichtung nennen? Gemessen wird in pitch.js und tracker.js, angezeigt in app.js.
 *
 * Die Datei verwendet keine Browser-APIs und ist deshalb auch in Node testbar.
 */
import { freqToMidi, nearestString } from './tunings.js';

const AMBIGUOUS = 150; // ab dieser Abweichung (Cent) kann auch die Nachbarsaite gemeint sein …
const AMBIGUOUS_SHARE = 0.4; // … bei eng liegenden Saiten schon ab diesem Anteil ihres Abstands

/**
 * Ordnet einen Ton einer Saite zu und prüft, ob die Zuordnung eindeutig ist. Eine falsche
 * Drehrichtung kann eine Saite überspannen: A2, drei Halbtöne zu hoch, liegt näher an D3 –
 * „höher stimmen“ wäre dann gefährlich. Grenze: Liegt eine Saite so weit daneben, dass sie fast
 * den Ton der Nachbarsaite hat, ist sie am Klang nicht mehr von ihr zu unterscheiden.
 *
 * @param {number} freq gemessene Frequenz (Hz)
 * @param {number[]} strings Saiten als MIDI-Nummern
 * @param {number|null} locked Index der fest gewählten Saite, null = automatisch
 * @param {number} [a4=440] Kammerton (Hz)
 * @returns {{index: number, nearest: number, doubt: 'other'|'unsure'|null}}
 *          index: Saite, mit der verglichen wird; nearest: Saite, die dem Ton am nächsten liegt;
 *          doubt: 'other' = klingt nach einer anderen als der gewählten Saite,
 *          'unsure' = der Ton liegt zwischen zwei Saiten, null = eindeutig
 */
export function assignString(freq, strings, locked, a4 = 440) {
  const nearest = nearestString(freq, strings, a4);
  if (locked !== null) return { index: locked, nearest, doubt: nearest === locked ? null : 'other' };

  const midi = freqToMidi(freq, a4);
  const off = Math.abs(midi - strings[nearest]) * 100;
  // Abstand der beiden Saiten, zwischen denen der Ton liegt. Unter der tiefsten und über der
  // höchsten Saite gibt es keine zweite Möglichkeit → unendlich bzw. nie zweifelhaft.
  const below = Math.max(...strings.filter((s) => s <= midi));
  const above = Math.min(...strings.filter((s) => s > midi));
  const gap = (above - below) * 100;
  const doubt = Number.isFinite(gap) && off > Math.min(AMBIGUOUS, AMBIGUOUS_SHARE * gap);
  return { index: nearest, nearest, doubt: doubt ? 'unsure' : null };
}

/**
 * Entscheidet, wann eine Saite als gestimmt gilt.
 *
 * Eine gezupfte Saite klingt zuerst einige Cent zu hoch und sinkt dann auf ihre Tonhöhe. Eine
 * zu tiefe Saite läuft dabei kurz durch den grünen Bereich. Gezählt wird deshalb erst nach dem
 * Einschwingen. Zupft man eine noch klingende Saite erneut, steigt der Pegel oft kaum; dann verrät
 * der Sprung der Tonhöhe nach oben den neuen Anschlag. Leise Saiten klingen dafür oft zu kurz: Die Zeit summiert sich über mehrere
 * Anschläge derselben Saite, solange keine sichere Messung daneben liegt. Ebenso summiert sich
 * die Zeit neben dem Ziel, nach der das Häkchen wieder verschwindet.
 */
export class TuningJudge {
  /**
   * @param {object} [o]
   * @param {number} [o.enter=2]      grün ab dieser Abweichung (Cent) …
   * @param {number} [o.leave=3]      … und erst ab dieser wieder nicht mehr (kein Flackern an der Grenze)
   * @param {number} [o.settleMs=400] Einschwingzeit nach dem Anschlag
   * @param {number} [o.rise=2]       steigt der Ton um so viel (Cent) …
   * @param {number} [o.riseMs=200]   … innerhalb dieser Zeit, beginnt das Einschwingen von vorn
   * @param {number} [o.holdMs=300]   so lange muss die Saite danach grün sein, bis sie als gestimmt gilt …
   * @param {number} [o.dropMs=300]   … und so lange daneben liegen, bis sie es nicht mehr ist
   */
  constructor(o = {}) {
    this.enter = o.enter ?? 2;
    this.leave = o.leave ?? 3;
    this.settleMs = o.settleMs ?? 400;
    this.rise = o.rise ?? 2;
    this.riseMs = o.riseMs ?? 200;
    this.holdMs = o.holdMs ?? 300;
    this.dropMs = o.dropMs ?? 300;
    /** Gestimmte Saiten (Index) bzw. im chromatischen Modus Töne (MIDI-Nummer). */
    this.tuned = new Set();
    this.reset();
  }

  /** Alles vergessen, z. B. bei anderer Stimmung oder anderem Kammerton. */
  reset() {
    this.tuned.clear();
    this.key = null;
    this.held = 0; // sicher gemessene Zeit im grünen Bereich (ms)
    this.missed = 0; // sicher gemessene Zeit daneben (ms)
    this.silence();
  }

  /** Kein (eindeutiger) Ton. Die bisher gesammelte Zeit der Saite bleibt erhalten. */
  silence() {
    if (this.confirmed) this.held = 0; // der nächste Anschlag wird neu geprüft
    this.inTune = false;
    this.confirmed = false;
    this.age = 0;
    this.last = null;
    this.recent = []; // letzte Messungen [Zeit, Cent]
    this.restless = -Infinity; // letzter Anstieg der Tonhöhe
  }

  /**
   * @param {object} m
   * @param {number} m.key     Saite bzw. Ton, mit dem verglichen wird
   * @param {number} m.cents   Abweichung vom Ziel
   * @param {number} m.age     Millisekunden seit dem Anschlag (aus dem Tracker)
   * @param {boolean} m.stale  Ton ist gerade nicht messbar
   * @param {boolean} m.weak   Ton ist zu leise für eine sichere Messung
   * @param {number} now       Zeit in Millisekunden
   * @returns {boolean} true genau dann, wenn die Saite mit dieser Messung als gestimmt gilt
   */
  update({ key, cents, age, stale, weak }, now) {
    if (key !== this.key) {
      this.silence();
      this.key = key;
      this.held = 0;
      this.missed = 0;
    } else if (age < this.age) {
      this.silence(); // neu angeschlagen
    }
    const dt = this.last === null ? 0 : Math.min(50, Math.max(0, now - this.last));
    this.last = now;
    this.age = age;

    const off = Math.abs(cents);
    this.inTune = off <= (this.inTune ? this.leave : this.enter);
    if (this.confirmed && !this.inTune) {
      this.confirmed = false;
      this.held = 0;
    }
    this.recent.push([now, cents]);
    while (now - this.recent[0][0] > this.riseMs) this.recent.shift();
    if (cents - Math.min(...this.recent.map(([, c]) => c)) > this.rise) this.restless = now;
    if (stale || weak || Math.min(age, now - this.restless) < this.settleMs) return false;

    if (!this.inTune) {
      this.held = 0;
      this.missed += dt;
      if (this.missed >= this.dropMs) this.tuned.delete(key);
      return false;
    }
    this.missed = 0;
    this.held += dt;
    if (this.confirmed || this.held < this.holdMs) return false;
    this.confirmed = true;
    this.tuned.add(key);
    return true;
  }
}
