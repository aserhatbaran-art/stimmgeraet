/**
 * Tracker: entscheidet, welche Messungen angezeigt werden, und glättet sie.
 *
 * Die Erkennung (pitch.js) liefert alle 20 ms eine Rohmessung. Rohmessungen sind
 * bei leisen Tönen lückenhaft und streuen. Der Tracker macht daraus einen ruhigen,
 * schnell reagierenden Anzeigewert:
 *
 *  - Rauschpegel wird laufend geschätzt; ein Ton zählt, wenn er sich davon abhebt.
 *    So werden auch sehr leise Saiten erkannt, ohne dass Raumgeräusche Töne erzeugen.
 *  - Hysterese: Ein neuer Ton braucht strengere Bedingungen (klar, deutlich über dem
 *    Rauschen, vier übereinstimmende Messungen) als ein bereits verfolgter, ausklingender Ton.
 *  - Störgeräusche: Ein neuer Ton muss im Tonumfang des Instruments liegen, über 60 ms eine
 *    feste Tonhöhe halten und darf nicht sofort verklingen. Sprechen (gleitende Tonhöhe),
 *    Klopfen (verklingt sofort) und Pfeifen (zu hoch) werden so nicht angezeigt. Nach
 *    verworfenen Störungen gilt einige Sekunden lang eine längere Probezeit (200 ms).
 *  - Oktavsprünge innerhalb eines verfolgten Tons werden korrigiert, einzelne Ausreißer verworfen.
 *  - Glättung mit einem Kalman-Filter (Tonhöhe + Änderungsgeschwindigkeit): Jede Messung
 *    wird nach ihrer Zuverlässigkeit gewichtet – unsichere Messungen bewegen die Anzeige kaum.
 *    Weil der Filter die Änderungsgeschwindigkeit mitschätzt, folgt er dem Drehen am Wirbel
 *    ohne Nachlauf und bleibt trotzdem ruhig, wenn die Tonhöhe steht.
 *
 * Die Datei verwendet keine Browser-APIs und ist deshalb auch in Node testbar.
 */

const toCents = (freq) => 1200 * Math.log2(freq / 440);
const toFreq = (cents) => 440 * 2 ** (cents / 1200);
const OCTAVE_JUMPS = [-1200, 1200, -1902, 1902]; // Oktave und Duodezime (Grundton verfehlt / dritter Oberton)
const SUB_JUMPS = [-1200, -1902, -2400]; // gemeinsame tiefere Periode von Saite und Störgeräusch


export class Tracker {
  /**
   * @param {object} [o]
   * @param {number} [o.startClarity=0.8] Mindest-Klarheit, um einen neuen Ton zu beginnen
   * @param {number} [o.keepClarity=0.55] Mindest-Klarheit, um einen verfolgten Ton weiter anzuzeigen
   * @param {number} [o.startSnr=8]       Mindestabstand zum Rauschen (dB) für einen neuen Ton
   * @param {number} [o.keepSnr=3]        Mindestabstand zum Rauschen (dB) für einen verfolgten Ton
   * @param {number} [o.moveClarity=0.7]  Messungen unter dieser Klarheit …
   * @param {number} [o.moveSnr=8]        … oder unter diesem Rauschabstand (dB) gelten als schwach: Knapp über dem
   *                                      Raumrauschen schwanken sie langsam um mehrere Cent. Sie bewegen den Zeiger
   *                                      nur sehr langsam (vierfache Varianz, keine Geschwindigkeit), damit er beim
   *                                      Ausklingen ruhig bleibt und trotzdem dem Tonhöhenverlauf folgt.
   * @param {number} [o.weakFrames=5]    so viele übereinstimmende Messungen in Folge starten auch einen sehr leisen Ton
   * @param {number} [o.window=45]        so weit (Cent) darf eine Messung vom verfolgten Ton abweichen
   * @param {number} [o.staleMs=200]      ohne gültige Messung gilt die Anzeige danach als veraltet
   * @param {number} [o.holdMs=1500]      … und wird danach gelöscht
   * @param {number} [o.q=1000]          Prozessrauschen des Kalman-Filters (Cent²/s³): größer = folgt schneller, zittert mehr
   * @param {number} [o.damping=0.4]      Abklingzeit (s) der geschätzten Änderungsgeschwindigkeit
   * @param {number} [o.overlap=4]        Aufeinanderfolgende Messfenster überlappen stark und sind daher nicht
   *                                      unabhängig; ihre Varianz wird um diesen Faktor erhöht
   * @param {number} [o.reliable=0.75]    ab dieser Klarheit darf eine Messung die Änderungsgeschwindigkeit beeinflussen
   * @param {number} [o.sigmaBase=1.8]    erwartete Messstreuung (Cent) klarer Messungen …
   * @param {number} [o.sigmaSlope=54]    … und ihr Anstieg unterhalb einer Klarheit von 0,75.
   *                                      Beide ermittelt mit tools/simulate.mjs (Nylonsaiten, Handy-Mikrofon).
   */
  constructor(o = {}) {
    this.startClarity = o.startClarity ?? 0.8;
    this.keepClarity = o.keepClarity ?? 0.55;
    this.startSnr = o.startSnr ?? 8;
    this.keepSnr = o.keepSnr ?? 3;
    this.moveClarity = o.moveClarity ?? 0.7;
    this.moveSnr = o.moveSnr ?? 8;
    this.weakFrames = o.weakFrames ?? 5;
    this.window = o.window ?? 45;
    this.staleMs = o.staleMs ?? 200;
    this.holdMs = o.holdMs ?? 1500;
    this.q = o.q ?? 1000;
    this.damping = o.damping ?? 0.4;
    this.overlap = o.overlap ?? 4;
    this.reliable = o.reliable ?? 0.75;
    this.sigmaBase = o.sigmaBase ?? 1.8;
    this.sigmaSlope = o.sigmaSlope ?? 54;
    this.confirmFrames = o.confirmFrames ?? 4;
    this.busyFrames = o.busyFrames ?? 10;
    this.confirmSpread = o.confirmSpread ?? 10;
    this.weakSpread = o.weakSpread ?? 20;
    this.maxDrop = o.maxDrop ?? 5;
    this.busyMs = o.busyMs ?? 3000;
    this.busyLevel = o.busyLevel ?? 0.5; // eine verworfene Störfolge wirkt so rund 2 s nach
    this.subFrames = o.subFrames ?? 8;
    this.disturbed = o.disturbed ?? 0.08;
    this.snapSpread = o.snapSpread ?? 4;
    this.snapDistance = o.snapDistance ?? 6;
    this.setRange(o.range ?? null);
    this.reset();
  }

  /** Erwartete Messstreuung (Cent) einer Rohmessung abhängig von ihrer Klarheit. */
  sigma(clarity) {
    return this.sigmaBase + Math.max(0, 0.75 - clarity) * this.sigmaSlope;
  }

  reset() {
    this.floorDb = null; // geschätzter Rauschpegel
    this.noiseFrames = 0; // Anzahl bisher zum Einlernen genutzter Rausch-Messungen
    this.rejects = 0; // als Ausreißer verworfene Messungen in Folge
    this.trackStart = 0; // Beginn des verfolgten Tons
    this.trackStartDb = 0; // Pegel zu Beginn des verfolgten Tons
    this.clarity = 0.9; // übliche Klarheit des verfolgten Tons (gleitender Mittelwert)
    this.trackDb = -100; // üblicher Pegel des verfolgten Tons (gleitender Mittelwert)
    this.lastOnset = -Infinity;
    this.prevX = null; // Tonhöhe der zuvor angezeigten, evtl. noch nachklingenden Saite
    this.slowDb = null; // träger Pegel zur Anschlagerkennung
    this.x = null; // geschätzte Tonhöhe (Cent relativ zu A4)
    this.v = 0; // geschätzte Änderungsgeschwindigkeit (Cent/s)
    this.P = [0, 0, 0]; // Kovarianz [Pxx, Pxv, Pvv]
    this.lastAccept = -Infinity;
    this.lastMove = -Infinity; // letzte Messung, die den Zeiger bewegen durfte
    this.lastUpdate = 0;
    this.cands = []; // möglicher neuer Ton: letzte übereinstimmende Messungen, warten auf Bestätigung
    this.busy = 0; // Maß für kürzlich verworfene Störgeräusche (klingt mit busyMs ab)
    this.lastFrame = 0;
    this.weak = []; // letzte unsichere Messungen eines möglichen sehr leisen Tons
    this.clean = []; // letzte saubere Messungen des verfolgten Tons (zum Zurückspringen nach Störungen)
  }

  /**
   * @param {{freq: number|null, clarity: number, rms: number}} r Rohmessung
   * @param {number} now Zeit in Millisekunden
   * @returns {{freq: number|null, stale: boolean, weak: boolean, age: number, levelDb: number, floorDb: number}}
   *          freq: anzuzeigende Frequenz oder null; stale: Ton ist gerade nicht messbar (Anzeige blass);
   *          weak: Ton ist hörbar, aber zu leise für eine sichere Messung (Hinweis: kräftiger zupfen);
   *          age: Millisekunden seit dem letzten Anschlag bzw. Beginn des Tons
   */
  update(r, now) {
    const db = 20 * Math.log10(Math.max(r.rms || 0, 1e-10));
    const pos = r.freq ? toCents(r.freq) : null;

    // Digitale Stille (z. B. leerer Puffer direkt nach dem Start) sagt nichts über das Raumrauschen
    if (db < -110) {
      return this._output(now, db);
    }

    // Anschlag: Pegel springt deutlich über den bisherigen Verlauf
    const onset = this.slowDb !== null && db > this.slowDb + 9;
    if (onset) this.lastOnset = now;
    this.slowDb = this.slowDb === null ? db : this.slowDb + (db - this.slowDb) * 0.3;

    // Rauschpegel: aus Messungen ohne Ton, schnell nach unten, langsam nach oben.
    // In den ersten Messungen nach dem Start schnell in beide Richtungen (Einlernen).
    if (this.floorDb === null) this.floorDb = Math.min(db, -65);
    const pitched = pos !== null && r.clarity >= this.keepClarity;
    const learning = this.noiseFrames < 15;
    if (db < this.floorDb) {
      this.floorDb += (db - this.floorDb) * (learning ? 0.5 : 0.25);
    } else if (!pitched) {
      this.floorDb += (db - this.floorDb) * (learning ? 0.3 : 0.03);
    }
    if (!pitched) this.noiseFrames++;

    // Gleichbleibender Dauerton (Netzbrummen, Lüfter): Saiten klingen ab, ein Ton, der nach 6 s
    // noch genauso laut ist wie zu Beginn, ist ein Störgeräusch → als Rauschpegel übernehmen.
    if (this.x !== null && now - this.trackStart > 6000 && db > this.trackStartDb - 6) {
      this.floorDb = Math.max(this.floorDb, db);
    }
    const snr = db - this.floorDb;

    const tracking = this.x !== null && now - this.lastAccept <= this.holdMs;
    const strong = pos !== null && r.clarity >= this.startClarity && snr >= this.startSnr;
    let accepted = null;
    let sub = false;

    if (pos !== null && tracking && !onset && r.clarity >= this.keepClarity && snr >= this.keepSnr) {
      // Verfolgter Ton: Oktavfehler unsicherer Messungen werden unten auf die Lage des Tons
      // zurückgeführt. Klare Messungen nicht – sonst bliebe ein falsch erkannter Beginn in der
      // falschen Oktave hängen. Sie laufen unten als möglicher neuer Ton weiter.
      // Klingt ein Störgeräusch mit, findet die Erkennung oft eine gemeinsame, tiefere Periode
      // (eine oder zwei Oktaven oder eine Duodezime unter der Saite). Ohne Anschlag und ohne
      // Pegelanstieg ist eine klare Messung dort zweideutig: Störung oder leiser gezupfte tiefere
      // Saite. Sie bewegt die Anzeige nicht, kann aber unten mit längerer Probezeit (subFrames)
      // einen neuen Ton starten – eine Störung ist bis dahin meist vorbei.
      const mixed = now - this.trackStart > 300 && now - this.lastOnset > 250 && db < this.trackDb + 3;
      sub = strong && mixed && SUB_JUMPS.some((jump) => Math.abs(pos - this.x - jump) < this.window);
    }
    if (pos !== null && tracking && !onset && r.clarity >= this.keepClarity && snr >= this.keepSnr && !sub) {
      let p = pos;
      let corrected = false;
      for (const jump of strong ? [] : OCTAVE_JUMPS) {
        if (Math.abs(p - this.x - jump) < this.window) {
          p -= jump;
          corrected = true;
          break;
        }
      }
      // Weniger verlässlich und daher geringer gewichtet: korrigierte Oktavfehler und Messungen
      // knapp über dem Rauschen (Raumrauschen im Bereich des Tons verschiebt die Messung)
      // Deutlich weniger klar als bisher bei diesem Ton: Ein zweites Geräusch (z. B. eine Stimme)
      // klingt mit und verschiebt die Messung → kaum gewichten.
      const disturbed = r.clarity < this.clarity - this.disturbed;
      this.clarity += (r.clarity - this.clarity) * 0.1;
      const sigma =
        this.sigma(r.clarity) * (corrected ? 2 : 1) * (disturbed ? 3 : 1) * Math.min(4, Math.max(1, 15 / Math.max(snr, 1)));
      const reliable = r.clarity >= this.reliable && !corrected && !disturbed && snr >= 10;
      const moves = r.clarity >= this.moveClarity && snr >= this.moveSnr;
      const R = sigma * sigma * this.overlap * (moves ? 1 : 4);
      if (Math.abs(p - this.x) <= this.window && this._update(p, R, now, reliable && moves)) {
        accepted = p;
        if (!corrected) this.trackDb += (db - this.trackDb) * 0.2;
        if (moves) this.lastMove = now;
      }
      // Nach einer Störung zurückspringen: Drei saubere, übereinstimmende Messungen in Folge,
      // aber die Anzeige liegt daneben → sie wurde von der Störung weggezogen.
      const clean = !corrected && !disturbed && r.clarity >= 0.85 && snr >= this.moveSnr && Math.abs(p - this.x) <= this.window;
      if (clean) {
        this.clean.push(p);
        if (this.clean.length > 3) this.clean.shift();
      } else {
        this.clean.length = 0;
      }
      if (this.clean.length === 3) {
        const mean = (this.clean[0] + this.clean[1] + this.clean[2]) / 3;
        const spread = Math.max(...this.clean) - Math.min(...this.clean);
        if (spread <= this.snapSpread && Math.abs(mean - this.x) > this.snapDistance) {
          this.x = mean;
          this.v = 0;
          this.P = [this.sigma(r.clarity) ** 2 * this.overlap, 0, this.P[2]];
          this.lastUpdate = now;
          this.rejects = 0;
          accepted = mean;
          this.lastMove = now;
        }
      }
    } else {
      this.clean.length = 0;
    }

    // Störgeräusche: Eine Saite klingt nach dem Anschlag mit fast fester Tonhöhe weiter und wird
    // nur langsam leiser. Sprechen gleitet in der Tonhöhe, Klopfen verklingt sofort, Pfeifen liegt
    // außerhalb des Instruments. Ein neuer Ton muss deshalb im Tonumfang liegen und über mehrere
    // Messungen stabil sein. Wurden kürzlich solche Störungen verworfen, gilt eine längere Probezeit.
    this.busy *= Math.exp(-(now - this.lastFrame) / this.busyMs);
    this.lastFrame = now;
    const inRange = pos !== null && (!this.range || (r.freq >= this.range[0] && r.freq <= this.range[1]));
    // Auch etwas unsicherere Messungen setzen eine begonnene Folge fort (z. B. während die
    // vorige Saite noch nachklingt); für den Start muss aber die Hälfte der Folge klar sein.
    // Die zuletzt angeschlagene Saite hat Vorrang: Die vorige klingt oft noch nach und dominiert
    // zeitweise die Messung. Zu ihr wird nur zurückgewechselt, wenn sie neu angeschlagen wird.
    const previous =
      pos !== null &&
      this.prevX !== null &&
      tracking &&
      Math.abs(pos - this.prevX) <= 25 &&
      now - this.lastOnset > 250 &&
      db < this.trackDb + 3;
    const usable = accepted === null && inRange && !previous && r.clarity >= this.keepClarity && snr >= this.moveSnr;
    const last = this.cands[this.cands.length - 1];
    if (last && accepted !== null && Math.abs(accepted - last.pos) <= 25) {
      this.cands.length = 0; // die Folge gehört zum verfolgten Ton – keine Störung
    } else if (last && (now - last.t > 50 || (usable && Math.abs(pos - last.pos) > 25))) {
      this._abandon();
    }

    if (usable && (strong || this.cands.length > 0)) {
      this.cands.push({ pos, t: now, db, strong, sub });
      if (this.cands.length > Math.max(this.busyFrames, this.subFrames)) this.cands.shift();
      const need = this.cands.some((c) => c.sub)
        ? this.subFrames
        : this.busy >= this.busyLevel
          ? this.busyFrames
          : this.confirmFrames;
      const p = this._stable(need, this.confirmSpread);
      if (p !== null) {
        this.prevX = tracking ? this.x : null;
        this._init(p, this.sigma(r.clarity) ** 2, now);
        this._newTrack(now, db, r.clarity);
        this.cands.length = 0;
        accepted = p;
        this.lastMove = now;
      }
    }

    // Sehr leiser Ton: mehrere unsichere, aber übereinstimmende Messungen in Folge
    if (accepted === null && !tracking) {
      if (inRange && r.clarity >= this.keepClarity + 0.05 && snr >= this.keepSnr - 1) {
        const prev = this.weak[this.weak.length - 1];
        if (prev && now - prev.t > 50) this.weak.length = 0; // nur Messungen in Folge zählen
        this.weak.push({ pos, strong, db, t: now });
        if (this.weak.length > this.weakFrames) this.weak.shift();
        if (this.weak.length === this.weakFrames) {
          const sorted = this.weak.map((w) => w.pos).sort((a, b) => a - b);
          const median = sorted[sorted.length >> 1];
          // Die größere Streuung ist nur für Töne knapp über dem Rauschen gedacht. Laute, klare
          // Messungen (z. B. Sprechen) müssen so stabil sein wie beim normalen Start.
          const spread = this.weak.some((w) => w.strong) ? this.confirmSpread : this.weakSpread;
          const fading = this.weak[this.weak.length - 1].db < this.weak[0].db - this.maxDrop;
          if (sorted[sorted.length - 1] - sorted[0] <= spread && !fading && this.busy < this.busyLevel) {
            this.prevX = null;
            this._init(median, this.sigma(r.clarity) ** 2, now);
            this._newTrack(now, db, r.clarity);
            accepted = median; // bleibt „schwach“: lastMove wird nicht gesetzt
          }
        }
      } else {
        this.weak.length = 0;
      }
    }
    if (accepted !== null) this.weak.length = 0;

    if (accepted !== null) this.lastAccept = now;

    return this._output(now, db);
  }

  /**
   * Prüft, ob die letzten `count` Kandidaten einen stabilen Ton bilden: Tonhöhe innerhalb
   * `spread` Cent und Pegel nicht schnell abfallend. Liefert dann die jüngste Tonhöhe, sonst null.
   */
  _stable(count, spread) {
    const c = this.cands;
    if (c.length < count) return null;
    let lo = Infinity;
    let hi = -Infinity;
    let clear = 0;
    for (let i = c.length - count; i < c.length; i++) {
      lo = Math.min(lo, c[i].pos);
      hi = Math.max(hi, c[i].pos);
      if (c[i].strong) clear++;
    }
    if (hi - lo > spread || 2 * clear < count) return null;
    if (c[c.length - 1].db < c[c.length - count].db - this.maxDrop) return null;
    return c[c.length - 1].pos;
  }

  /** Kandidatenfolge abbrechen; wer mehrfach klang und nicht bestätigt wurde, war eine Störung. */
  _abandon() {
    if (this.cands.filter((c) => c.strong).length >= 2) this.busy += 1;
    this.cands.length = 0;
  }

  /** Tonumfang des Instruments (Hz); null = alle Töne (chromatisch). */
  setRange(range) {
    const [lo, hi] = Array.isArray(range) ? range.map(Number) : [];
    this.range = Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi > lo ? [lo, hi] : null;
  }

  _newTrack(now, db, clarity = 0.9) {
    this.clarity = clarity;
    this.trackDb = db;
    this.trackStart = now;
    this.trackStartDb = db;
  }

  _output(now, db) {
    if (this.x !== null && now - this.lastAccept > this.holdMs) this.x = null; // Ton ist verklungen
    return {
      freq: this.x === null ? null : toFreq(this.x),
      stale: this.x !== null && now - this.lastAccept > this.staleMs,
      weak: this.x !== null && now - this.lastAccept <= this.staleMs && now - this.lastMove > 150,
      age: this.x === null ? 0 : now - Math.max(this.trackStart, this.lastOnset),
      levelDb: db,
      floorDb: this.floorDb ?? -100,
    };
  }

  _init(p, R, now) {
    this.rejects = 0;
    this.x = p;
    this.v = 0;
    this.P = [R, 0, 100 * 100];
    this.lastUpdate = now;
  }

  /**
   * Kalman-Schritt: Vorhersage bis `now`, dann Messung p mit Varianz R einrechnen.
   * Unsichere Messungen (reliable = false) korrigieren nur die Tonhöhe, nicht die
   * Änderungsgeschwindigkeit – sonst würde eine Folge verschobener Werte den Zeiger wegziehen.
   * @returns {boolean} false, wenn die Messung als Ausreißer verworfen wurde
   */
  _update(p, R, now, reliable = true) {
    const dt = (now - this.lastUpdate) / 1000;
    if (dt > 0.3) {
      // Nach einer Lücke neu ansetzen statt von einem alten Wert aus hinterherzuziehen
      this._init(p, R, now);
      return true;
    }
    // Vorhersage: konstante Geschwindigkeit, die langsam abklingt
    const decay = Math.exp(-dt / this.damping);
    const [a, b, c] = this.P;
    const x = this.x + this.v * dt;
    const v = this.v * decay;
    const q = this.q;
    // P = F·P·Fᵀ + Q  mit F = [[1, dt], [0, decay]]
    const a1 = a + 2 * dt * b + dt * dt * c + (q * dt ** 3) / 3;
    const b1 = decay * (b + dt * c) + (q * dt * dt) / 2;
    const c1 = decay * decay * c + q * dt;

    // Ausreißer: weit außerhalb der erwarteten Streuung. Nach mehreren Verwürfen in Folge
    // wird die Grenze weiter, damit der Filter einer echten Änderung (Wirbel) nicht verloren geht.
    const S = a1 + R;
    const y = p - x;
    if (y * y > 16 * S * (1 + this.rejects) + 9) {
      this.rejects++;
      return false;
    }
    this.rejects = 0;

    const k0 = a1 / S;
    const k1 = reliable ? b1 / S : 0;
    this.x = x + k0 * y;
    this.v = v + k1 * y;
    this.P = reliable ? [(1 - k0) * a1, (1 - k0) * b1, c1 - k1 * b1] : [(1 - k0) * a1, (1 - k0) * b1, c1];
    this.lastUpdate = now;
    return true;
  }
}
