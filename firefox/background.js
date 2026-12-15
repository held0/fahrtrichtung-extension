// Service Worker for Fahrtrichtung Extension
// Fetches and parses fernbahn.de wagon order data
// Uses bahn.de's own timetable API for definitive station lists (with times)
// NOTE: DOMParser is NOT available in service workers, so we use regex parsing

// utils.js is loaded via manifest.json background.scripts

const BG_VERSION = 4;

// ---------------------------------------------------------------------------
// Dev-Kennung: Eine entpackt geladene Entwicklungsversion bekommt ein anderes
// Icon (gelbes DEV-Band), damit sie sich in der Symbolleiste von der Store-
// Version unterscheidet. Erkennung ohne Zusatzberechtigung: Store-Installationen
// haben eine injizierte update_url im Manifest bzw. eine der bekannten Store-IDs.
// ---------------------------------------------------------------------------
const STORE_IDS = new Set([
  'oeonipcihoehcheadnelfokabaihcggh',   // Chrome Web Store
  'pldcdckanhipjkgcbnjpacmihapgebci',   // Edge Add-ons
  'fahrtrichtung@extension',            // Firefox AMO (gecko id)
]);

// Safari: Die Erweiterung steckt in einer Mac-/iOS-App (Xcode-Build), es gibt weder
// update_url noch eine feste ID. Dort nie als DEV kennzeichnen, und das Onboarding
// uebernimmt die Begleit-App (kein zusaetzlicher Tab).
function isSafari() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  return /Safari\//.test(ua) && !/Chrome|Chromium|Edg\/|OPR\/|Firefox/.test(ua);
}

function isDevInstall() {
  if (isSafari()) return false;
  try {
    const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
    if (manifest && manifest.update_url) return false;
    return !STORE_IDS.has(chrome.runtime.id);
  } catch (e) { return false; }
}

function applyDevIcon() {
  if (!isDevInstall() || !chrome.action?.setIcon) return;
  chrome.action.setIcon({ path: { 16: 'icon-dev16.png', 48: 'icon-dev48.png', 128: 'icon-dev128.png' } }).catch?.(() => {});
  chrome.action.setTitle?.({ title: 'Fahrtrichtung (DEV, entpackt geladen)' });
}
applyDevIcon();
chrome.runtime.onInstalled.addListener(applyDevIcon);
chrome.runtime.onStartup?.addListener(applyDevIcon);

// Nach der Erst-Installation einmalig die Onboarding-Tour öffnen (nicht in Safari,
// dort zeigt die Begleit-App die Anleitung).
// Bewusst NUR bei reason === 'install' — Updates und Browser-Starts
// dürfen kein Tab aufreißen.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install' && !isSafari()) {
    chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
  }
});

// Beim Deinstallieren oeffnet der Browser eine freiwillige Kurzumfrage auf
// fahrtrichtung.info. Bewusst OHNE Parameter: Die Extension uebermittelt dabei
// nichts (Store-Angabe "keine Datenerhebung"); Sprache und Browser erkennt die
// Seite selbst wie jede Website.
try { chrome.runtime.setUninstallURL?.('https://fahrtrichtung.info/tschuess'); } catch (e) { /* nicht kritisch */ }

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === 'fetchFernbahn') {
    pageFetchTabId = Number.isInteger(request.tabId) ? request.tabId : null;
    handleFetchFernbahn(request)
      .then(sendResponse)
      .catch(err => sendResponse({ error: err.message, code: err.code || null }));
    return true;
  }
});

// journeyHint (optional): exakte Zugkennung aus dem bahn.de-Sitzplatzdialog
//   { trainNumber, departureEva, departureTime: 'YYYY-MM-DDTHH:MM:SS',
//     arrivalEva, arrivalTime, zugfahrtKey }
// Damit findet bahn.de den Zug ohne jede Namens-/Nummernheuristik.
// fernbahn.de wird ab Fahrplan 2027 nicht fortgefuehrt („ausbleibende Datenlieferungen“, Mitteilung 10.12.2026).
// Fuer Fahrten ab dem Fahrplanwechsel gibt es keine verlaesslichen Reihungen mehr: die 2026er-Eintraege
// gelten nicht fuer den neuen Fahrplan, 2027er gibt es nicht. Deshalb gar nicht erst anfragen.
const DATA_END_DATE = '2026-12-13';

async function handleFetchFernbahn({ trainNumber, trainType, fromStation, toStation, travelDate, journeyHint }) {
  if ((travelDate || new Date().toISOString().slice(0, 10)) >= DATA_END_DATE) {
    const err = new Error(`Keine Reihungsdaten fuer Fahrten ab ${DATA_END_DATE} (Fahrplandaten werden aktualisiert)`);
    err.code = 'DATA_PAUSED';
    throw err;
  }
  const year = travelDate ? new Date(travelDate).getFullYear() : new Date().getFullYear();
  const url = `https://www.fernbahn.de/datenbank/suche/?fahrplan_jahr=${year}&zug_nummer=${trainNumber}&filterview[]=1&filterview[]=2&fv_suche_reihungsverzeichnis=1`;

  const dateStr = travelDate || new Date().toISOString().slice(0, 10);
  const src = await fernbahnWithFallback(url, `${year}:${trainNumber}`, { trainType, trainNumber, date: dateStr });
  const { cachedAt = null, backupDate = null } = src;

  let entries, exactMatch, validEntry, latestValidityTo = null;
  if (src.backup) {
    // Auskunft vom Server: dort ist die Auswahl (Gattung, Datum) schon passiert, nur EIN Eintrag kommt zurueck
    validEntry = src.backup.entry;
    entries = [validEntry];
    exactMatch = src.backup.exact ? validEntry : null;
    latestValidityTo = src.backup.latestValidityTo || null;
  } else {
    // Filter entries by train type (fernbahn.de searches by number only, may return multiple types)
    entries = entriesForType(parseEntries(src.html), trainType);
    if (entries.length === 0) {
      throw new Error(`Keine Wagenreihung gefunden für ${trainType} ${trainNumber}`);
    }
    exactMatch = findValidEntry(entries, dateStr);
    validEntry = exactMatch || entries[entries.length - 1];
  }

  // Find the latest known validity end date across all entries
  if (!exactMatch && !src.backup) {
    for (const e of entries) {
      const t = e.validity?.to || e.validity?.from;
      if (t && (!latestValidityTo || t > latestValidityTo)) latestValidityTo = t;
    }
  }

  console.log('[Fahrtrichtung]', trainType, trainNumber, 'date:', dateStr,
    '| entries:', entries.length,
    '| exactMatch:', !!exactMatch,
    '| latestValidityTo:', latestValidityTo,
    '| validity:', validEntry.validity,
    '| hint:', journeyHint ? `${journeyHint.departureEva}@${journeyHint.departureTime}` : 'none');

  // Fetch definitive station list (with scheduled times) from bahn.de
  let stationOrder = [];
  let stationSource = 'none';
  try {
    stationOrder = await fetchBahnDeStations(trainType, trainNumber, dateStr, { journeyHint, route: validEntry.route });
    stationSource = 'bahn.de';
  } catch (e) {
    console.warn('[Fahrtrichtung] bahn.de fetch failed, trying fernbahn fallback:', e.message);
  }

  // Safety net: the station list must belong to the route we parsed from
  // fernbahn.de (zero overlap = different train). With bahn.de we match the
  // exact train name, so this should never trigger — but a wrong list would
  // produce wrong/empty directions, so keep the guard.
  if (stationOrder.length && !stationOrderMatchesEntry(stationOrder, validEntry)) {
    console.warn('[Fahrtrichtung] bahn.de station list does not match fernbahn.de route',
      '| route:', validEntry.route,
      '| bahn.de:', stationNames(stationOrder).join(' > '),
      '— falling back to fernbahn.de');
    stationOrder = [];
    stationSource = 'none';
  }

  // Fallback: use fernbahn.de's own station order (guaranteed consistent with the
  // segments we parsed) whenever bahn.de failed or returned the wrong train.
  if (!stationOrder.length) {
    stationOrder = await fetchFernbahnStationOrder(validEntry);
    if (stationOrder.length) stationSource = 'fernbahn';
  } else if (stationSource === 'bahn.de') {
    // bahn.de lists only stops with passenger exchange. Night trains pass e.g.
    // Frankfurt(M)Hbf without letting anyone on or off, so the station is
    // missing — and with it the fernbahn segment boundary where the train
    // reverses. Insert such missing boundaries from fernbahn's own station
    // sequence (one extra request, only when a boundary is actually missing).
    stationOrder = await insertMissingBoundaries(stationOrder, validEntry, trainType);
  }

  // Tageszuege: liegt ein Wende-Bahnhof heute nicht auf der Route (Umleitung,
  // z. B. ueber Frankfurt Sued statt Hbf), wendet der Zug dort nicht → Abschnitte
  // zusammenlegen. Nachtzuege nicht: dort fehlen Wende-Bahnhoefe nur, weil ohne Halt
  // durchgefahren wird (insertMissingBoundaries).
  let segments = validEntry.segments;
  if (stationSource === 'bahn.de' && !NIGHT_TRAIN_TYPES.has(String(trainType || '').toUpperCase())) {
    const missing = missingInnerBoundaries(segments, stationOrder);
    const bypassed = [];
    for (const bnd of missing) {
      let geo = null;
      try { geo = await resolveStation(bnd); } catch (e) { /* bahn.de nicht erreichbar → nichts zusammenlegen */ }
      if (isBoundaryOnRoute(stationOrder, geo)) bypassed.push(bnd);
    }
    if (bypassed.length) {
      console.log('[Fahrtrichtung] Wende-Bahnhof heute umfahren, keine Wende:', bypassed.join(', '));
      segments = mergeBypassedBoundaries(segments, bypassed);
    }
  }

  const fromSegmentIdx = findSegmentForStation(segments, fromStation, stationOrder);
  const toSegmentIdx = findSegmentForStation(segments, toStation, stationOrder);

  return {
    bgVersion: BG_VERSION,
    trainFull: `${trainType} ${trainNumber}`,
    route: validEntry.route,
    validity: validEntry.validity,
    validityExact: !!exactMatch,
    latestValidityTo,
    segments,
    wagonNumbers: validEntry.wagonNumbers,
    stationOrder,
    stationSource,
    fromSegmentIdx,
    toSegmentIdx,
    cachedAt,   // != null: fernbahn.de war nicht erreichbar, Reihung aus dem lokalen Cache
    backupDate   // != null: Auskunft aus der Sicherungskopie auf unserem Server (Stand)
  };
}

// ============================================================================
// bahn.de timetable API ("reiseloesung")
//
// Same API the bahn.de website itself uses. Flow:
//   1. departures board at a station for a 1-hour window
//      GET /web/api/reiseloesung/abfahrten?datum=YYYY-MM-DD&zeit=HH:MM:SS&ortExtId=<eva>
//      -> entries[] with verkehrmittel.name ("ICE 691"), zeit, journeyId
//   2. full train run for that journeyId
//      GET /web/api/reiseloesung/fahrt?journeyId=...&poly=false
//      -> halte[] with name, extId, ankunft.sollzeit / abfahrt.sollzeit
//
// With a journeyHint (from the seat dialog) step 1 is ONE request at the exact
// departure station/time. Without a hint (website search, tests) we look up the
// route's origin station and scan the day hour by hour.
// ============================================================================

const BAHN_DE_HOSTS = ['https://www.bahn.de', 'https://int.bahn.de'];
const BAHN_DE_PRODUCTS = ['ICE', 'EC_IC', 'IR'];
// Fernverkehrsgattungen, zwischen denen dieselbe Zugnummer denselben Zug meint:
// fernbahn.de fuehrt z.B. "IC 1979", bahn.de zeigt "ICE 1979"; "RJ 251" vs "RJX 251".
const LONG_DISTANCE_TYPES = new Set(['ICE', 'IC', 'EC', 'ECE', 'RJ', 'RJX', 'NJ', 'EN', 'TGV', 'EST', 'IR', 'D']);

// Passt ein Tafel-Eintrag zum gesuchten Zug? Exakter Name zuerst; sonst gleiche
// Nummer, wenn beide Gattungen Fernverkehr sind (der Wrong-Train-Guard in
// handleFetchFernbahn faengt danach noch Zuege mit fremder Route ab).
function boardEntryMatches(entryName, trainName) {
  if (entryName === trainName) return true;
  const a = entryName.match(/^([A-Z]+)\s+(\d+)$/);
  const b = trainName.match(/^([A-Z]+)\s+(\d+)$/);
  if (!a || !b || a[2] !== b[2]) return false;
  return LONG_DISTANCE_TYPES.has(a[1]) && LONG_DISTANCE_TYPES.has(b[1]);
}

async function fetchBahnDeStations(trainType, trainNumber, travelDate, opts = {}) {
  const trainName = `${trainType} ${trainNumber}`;
  const hint = opts.journeyHint;

  let journeyId = null;
  if (hint && hint.departureEva && hint.departureTime) {
    journeyId = await findJourneyByHint(trainName, hint);
    if (!journeyId) console.warn('[Fahrtrichtung] bahn.de: train not found at hinted departure, scanning the day');
  }
  if (!journeyId) {
    journeyId = await findJourneyByScan(trainName, travelDate, opts.route, hint);
  }
  if (!journeyId) throw new Error(`bahn.de: ${trainName} not found on ${travelDate}`);

  const run = await bahnDeGetJson('/web/api/reiseloesung/fahrt', { journeyId, poly: 'false' });
  const stops = parseBahnDeHalte(run?.halte);
  if (!stops.length) throw new Error('bahn.de: empty train run');
  return stops;
}

// Departure board at the hinted station around the hinted time -> journeyId.
// Tries the exact minute first, then a wider window (in case the dialog time
// and the board time differ slightly, e.g. after a schedule change).
async function findJourneyByHint(trainName, hint) {
  const date = hint.departureTime.slice(0, 10);
  const wanted = hint.departureTime.slice(0, 16);           // YYYY-MM-DDTHH:MM
  for (const offsetMin of [2, 45]) {
    const zeit = shiftTime(hint.departureTime.slice(11, 16), -offsetMin);
    const entries = await fetchDepartures(hint.departureEva, date, zeit);
    // Rangfolge: exakter Name + Minute > exakter Name > gleiche Nummer + Minute > gleiche Nummer
    const pick = entries.find(e => e.name === trainName && e.zeit.slice(0, 16) === wanted)
      || entries.find(e => e.name === trainName)
      || entries.find(e => boardEntryMatches(e.name, trainName) && e.zeit.slice(0, 16) === wanted)
      || entries.find(e => boardEntryMatches(e.name, trainName));
    if (pick) return pick.journeyId;
  }
  return null;
}

// No hint: resolve the origin station of the fernbahn route ("Berlin-Gesundbrunnen — München Hbf")
// and scan its departures over the day. If the train doesn't show up there (rerouted),
// try the terminus' arrivals as well.
async function findJourneyByScan(trainName, travelDate, route, hint) {
  const [originName, terminusName] = (route || '').split(/\s+[–—-]+\s+/).map(s => s.trim());
  const candidates = [];
  if (hint?.departureEva) candidates.push({ eva: hint.departureEva, board: 'abfahrten' });
  if (originName) {
    const eva = await resolveStationEva(originName);
    if (eva) candidates.push({ eva, board: 'abfahrten' });
  }
  if (terminusName) {
    const eva = await resolveStationEva(terminusName);
    if (eva) candidates.push({ eva, board: 'ankuenfte' });
  }

  // Long-distance trains run roughly 04:00–24:00; start there, wrap around after.
  const hours = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3];
  for (const c of candidates) {
    for (const h of hours) {
      const entries = await fetchDepartures(c.eva, travelDate, `${String(h).padStart(2, '0')}:00:00`, c.board);
      const hit = entries.find(e => e.name === trainName) || entries.find(e => boardEntryMatches(e.name, trainName));
      if (hit) return hit.journeyId;
    }
  }
  return null;
}

async function fetchDepartures(eva, date, zeit, board = 'abfahrten') {
  const params = { datum: date, zeit, ortExtId: String(eva), mitVias: 'false' };
  const data = await bahnDeGetJson(`/web/api/reiseloesung/${board}`, params, BAHN_DE_PRODUCTS.map(p => ['verkehrsmittel[]', p]));
  return parseBahnDeBoard(data?.entries);
}

async function resolveStation(name) {
  const data = await bahnDeGetJson('/web/api/reiseloesung/orte', { suchbegriff: name, typ: 'ALL', limit: '5' });
  if (!Array.isArray(data)) return null;
  const wantedNorm = normalizeStation(name);
  const stations = data.filter(o => o?.type === 'ST' && o.extId);
  // Prefer an exact (normalized) name match, else the first station result
  const st = stations.find(o => normalizeStation(o.name) === wantedNorm) || stations[0];
  if (!st) return null;
  return { extId: String(st.extId), name: st.name, lat: typeof st.lat === 'number' ? st.lat : null, lon: typeof st.lon === 'number' ? st.lon : null };
}

async function resolveStationEva(name) {
  const st = await resolveStation(name);
  return st ? st.extId : null;
}

// GET helper: tries www.bahn.de, then int.bahn.de. Backs off and retries on
// 429/5xx. bahn.de's limiter allows a burst of ~30 requests, then only a slow
// trickle for a while (measured 2026-09-11) — one popup needs 2 requests, a
// full day scan up to ~25, so keep a gap between calls and wait properly on 429.
const BAHN_DE_MIN_GAP_MS = 250;
let bahnDeNextSlot = 0;
// Safari schickt bei Anfragen aus der Erweiterung keine bahn.de-Cookies mit
// (Tracking-Schutz) → Akamai antwortet mit 403, die Stationsliste fehlt (keine
// Fahrzeiten). Fallback: dieselbe Anfrage aus der geoeffneten bahn.de-Seite
// stellen (Content-Script, gleiche Herkunft, Cookies vorhanden). Nur wenn der
// direkte Weg scheitert und das Popup die Tab-ID mitgeschickt hat.
let pageFetchTabId = null;

async function bahnDeGetJsonViaPage(path, qs) {
  if (pageFetchTabId == null || !chrome.scripting?.executeScript) return null;
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: pageFetchTabId },
    func: async (url) => {
      try {
        const r = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'include' });
        return { status: r.status, text: r.ok ? await r.text() : '' };
      } catch (e) { return { status: 0, text: '' }; }
    },
    args: [`${path}?${qs}`],
  });
  const out = res?.result;
  if (!out || out.status !== 200) throw new Error(`bahn.de ${path} via Seite HTTP ${out?.status ?? '?'}`);
  return JSON.parse(out.text);
}

async function bahnDeGetJson(path, params, extraPairs = []) {
  const qs = new URLSearchParams(params);
  for (const [k, v] of extraPairs) qs.append(k, v);
  let lastErr = null;
  for (const host of BAHN_DE_HOSTS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = Date.now();
      const slot = Math.max(now, bahnDeNextSlot);
      bahnDeNextSlot = slot + BAHN_DE_MIN_GAP_MS;
      if (slot > now) await sleep(slot - now);
      try {
        const resp = await fetch(`${host}${path}?${qs.toString()}`, {
          headers: { 'Accept': 'application/json' },
        });
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = new Error(`bahn.de ${path} HTTP ${resp.status}`);
          const retryAfter = Number(resp.headers?.get?.('retry-after')) || 0;
          await sleep(retryAfter ? Math.min(retryAfter, 20) * 1000 : (resp.status === 429 ? 3000 : 700) * (attempt + 1));
          continue;
        }
        if (!resp.ok) {
          // 4xx (403 Akamai, 400 Parameter, 404): Wiederholen bringt nichts —
          // direkt den naechsten Host probieren.
          lastErr = new Error(`bahn.de ${path} HTTP ${resp.status}`);
          break;
        }
        return await resp.json();
      } catch (e) {
        lastErr = e;
        await sleep(300 * (attempt + 1));   // Netzwerk-/Parsefehler: kurz warten, nochmal
      }
    }
  }
  try {
    const viaPage = await bahnDeGetJsonViaPage(path, qs.toString());
    if (viaPage) return viaPage;
  } catch (e) { lastErr = e; }
  throw lastErr || new Error('bahn.de unreachable');
}

// fernbahn.de antwortet gelegentlich mit einem einzelnen 429/503 (Watchdog
// 2026-10-05, eine Minute spaeter wieder 200). Kurz warten und hoechstens
// zweimal wiederholen — die Seite ist klein, also keine aggressiven Retries.
// Haengt fernbahn.de (2026-10-20: Anfragen liefen > 40 s ins Leere, dann 504), darf das Popup nicht
// ewig laden: jeder Versuch bricht nach FERNBAHN_TIMEOUT_MS ab, nach einem Timeout kein zweiter Versuch.
const FERNBAHN_TIMEOUT_MS = 12000;
async function fernbahnFetch(url) {
  // 429/5xx hoechstens EINMAL wiederholen (Seite schonen; danach greift der Cache)
  let resp;
  for (let attempt = 0; attempt < 2; attempt++) {
    resp = await fetchWithTimeout(url, FERNBAHN_TIMEOUT_MS);   // wirft bei Timeout/Netzfehler
    if (resp.status !== 429 && resp.status < 500) return resp;
    if (attempt === 1) break;
    const retryAfter = Number(resp.headers?.get?.('retry-after')) || 0;
    await sleep(retryAfter ? Math.min(retryAfter, 5) * 1000 : 1500 * (attempt + 1));
  }
  return resp;
}

async function fetchWithTimeout(url, ms, opts = {}) {
  if (typeof AbortController !== 'function' || typeof setTimeout !== 'function') return fetch(url, opts);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (e?.name === 'AbortError') { const err = new Error(`${new URL(url).hostname} antwortet nicht (Timeout nach ${ms / 1000} s)`); err.code = 'FERNBAHN_TIMEOUT'; throw err; }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Letzte erfolgreiche fernbahn-Antwort je Zug lokal merken (chrome.storage.local, nur im Browser des
// Nutzers). Ist fernbahn.de ueberlastet oder down, zeigen wir die gemerkte Reihung statt eines Fehlers.
// Die Reihungen aendern sich selten (fernbahn-Updates seit 27.09. pausiert); max. 60 Tage, 30 Zuege.
const FB_CACHE_KEY = 'fernbahnCache';
const FB_CACHE_MAX_AGE_MS = 60 * 24 * 3600 * 1000;
const FB_CACHE_MAX_ENTRIES = 30;

async function fernbahnWithFallback(url, cacheId, query) {
  let failure;
  try {
    const resp = await fernbahnFetch(url);
    if (resp.ok) {
      const html = await resp.text();
      await fbCachePut(cacheId, html);
      return { html };
    }
    failure = new Error(`fernbahn.de returned ${resp.status}`);
    failure.code = resp.status === 429 ? 'FERNBAHN_BUSY' : resp.status >= 500 ? 'FERNBAHN_DOWN' : 'FERNBAHN_ERROR';
  } catch (e) {
    failure = e;
    if (!failure.code) failure.code = /load failed|failed to fetch|networkerror/i.test(e?.message || '') ? 'NETWORK' : 'FERNBAHN_DOWN';
  }
  const cached = await fbCacheGet(cacheId);
  if (cached) return { html: cached.html, cachedAt: cached.at };
  const backup = await fernbahnBackup(query);
  if (backup) return { backup, backupDate: backup.stand || null };
  throw failure;
}

// Zweite Rueckfallebene: Auskunft unseres Servers aus seiner Sicherungskopie (mit Erlaubnis von
// fernbahn.de). Er antwortet nur, wenn fernbahn.de selbst gerade nicht erreichbar ist, und nur mit
// dem einen passenden Eintrag fuer Zug + Datum. POST, damit Zug/Datum in keiner URL-Logzeile landen.
const BACKUP_API = 'https://fahrtrichtung.info/api/reihung';
async function fernbahnBackup({ trainType, trainNumber, date }) {
  try {
    const resp = await fetchWithTimeout(BACKUP_API, 8000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: trainType, number: String(trainNumber), date, v: chrome.runtime?.getManifest?.().version || '' }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.entry?.segments?.length ? data : null;
  } catch (e) { return null; }
}

async function fbCacheGet(id) {
  try {
    const all = (await chrome.storage.local.get(FB_CACHE_KEY))[FB_CACHE_KEY] || {};
    const e = all[id];
    return e && Date.now() - e.at < FB_CACHE_MAX_AGE_MS ? e : null;
  } catch (e) { return null; }
}

async function fbCachePut(id, html) {
  try {
    const all = (await chrome.storage.local.get(FB_CACHE_KEY))[FB_CACHE_KEY] || {};
    all[id] = { html, at: Date.now() };
    const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, FB_CACHE_MAX_ENTRIES);
    await chrome.storage.local.set({ [FB_CACHE_KEY]: Object.fromEntries(keep) });
  } catch (e) { /* Cache ist optional */ }
}

function sleep(ms) {
  if (typeof setTimeout !== 'function') return Promise.resolve();   // reduzierte Sandboxes
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Board entries -> { name: "ICE 691", zeit: "2026-09-11T17:17:00", journeyId }
function parseBahnDeBoard(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const e of entries) {
    const name = (e?.verkehrmittel?.name || e?.verkehrmittel?.mittelText || '').replace(/\s+/g, ' ').trim();
    if (!name || !e.journeyId) continue;
    out.push({ name, zeit: e.zeit || '', journeyId: e.journeyId });
  }
  return out;
}

// Train run stops -> internal station format ({ name, dep, arr }), times as
// ISO strings in local (Europe/Berlin) time exactly as bahn.de delivers them.
function parseBahnDeHalte(halte) {
  if (!Array.isArray(halte)) return [];
  return halte
    .filter(h => h?.name)
    .map(h => {
      const stop = {
        name: h.name.replace(/\s+/g, ' ').trim(),
        dep: h.abfahrt?.sollzeit || null,
        arr: h.ankunft?.sollzeit || null,
      };
      const xy = typeof h.id === 'string' ? h.id.match(/@X=(-?\d+)@Y=(-?\d+)/) : null;
      if (xy) { stop.lon = Number(xy[1]) / 1e6; stop.lat = Number(xy[2]) / 1e6; }
      return stop;
    });
}

// "08:36" - 45 min -> "07:51:00" (same day; clamps at 00:00:00)
function shiftTime(hhmm, deltaMin) {
  const [h, m] = hhmm.split(':').map(Number);
  let total = h * 60 + m + deltaMin;
  if (total < 0) total = 0;
  if (total > 23 * 60 + 59) total = 23 * 60 + 59;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`;
}

// ============================================================================
// fernbahn.de
// ============================================================================

// Fetch the station order from fernbahn.de's own detail page (via zug_id).
// This list always belongs to the exact entry we parsed, so it's the reliable
// fallback when bahn.de is unreachable or returns the wrong train.
async function fetchFernbahnStationOrder(validEntry) {
  if (!validEntry.zugId) return [];
  try {
    const detailUrl = `https://www.fernbahn.de/datenbank/suche/?zug_id=${validEntry.zugId}`;
    const detailResp = await fernbahnFetch(detailUrl);
    if (!detailResp.ok) return [];
    return parseFernbahnStationOrder(await detailResp.text()).map(name => ({ name, dep: null, arr: null }));
  } catch (e) {
    console.warn('[Fahrtrichtung] Fernbahn station-order fallback failed:', e.message);
    return [];
  }
}

// Insert segment-boundary stations that bahn.de omitted. Night trains (NJ/EN)
// pass e.g. Frankfurt(M)Hbf at 3 am without passenger exchange — bahn.de lists
// neither the stop nor shows it on any board, but the train DOES reverse there.
// Position is found GEOMETRICALLY: the run's stops carry coordinates, the
// boundary's come from the station search; it goes into the gap between two
// consecutive stops where the detour is smallest (and small in absolute terms).
//
// Deliberately NOT done for daytime trains: if an ICE/IC/RJ misses a Kopfbahnhof
// boundary today, it is being rerouted around it (construction) and does NOT
// reverse — the plain edge-clamp in findSegmentForStation (one direction for the
// whole run) is the right answer there. Only interior boundaries (where the
// direction actually changes) are considered; route endpoints never.
const NIGHT_TRAIN_TYPES = new Set(['NJ', 'EN', 'D']);
async function insertMissingBoundaries(stationOrder, validEntry, trainType) {
  if (!NIGHT_TRAIN_TYPES.has(String(trainType || '').toUpperCase())) return stationOrder;
  const segments = validEntry.segments || [];
  if (segments.length < 2) return stationOrder;
  const names = stationNames(stationOrder).map(normalizeStation);
  const boundaries = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const bnd = segments[i].to || segments[i + 1].from;
    if (bnd && !boundaries.includes(bnd)) boundaries.push(bnd);
  }
  const missing = boundaries.filter(bnd => findSegBoundary(bnd, names) < 0);
  if (!missing.length) return stationOrder;

  const result = stationOrder.slice();
  for (const bnd of missing) {
    let geo = null;
    try { geo = await resolveStation(bnd); } catch (e) { /* bahn.de down — leave list as is */ }
    if (!geo || geo.lat == null || geo.lon == null) continue;
    const at = bestInsertIndex(result, geo);
    if (at < 0) continue;
    result.splice(at, 0, { name: bnd, dep: null, arr: null, lat: geo.lat, lon: geo.lon, inferred: true });
    console.log('[Fahrtrichtung] boundary station missing on bahn.de, inserted by geometry:', bnd, '@', at);
  }
  return result;
}

// bestInsertIndex / projectionParam / geoDistance: siehe utils.js

// Verify a station list actually belongs to the train we parsed from
// fernbahn.de. We anchor on stations we KNOW are on the route — the route
// endpoints ("Wien Hbf — München Hbf") and every segment boundary. If not a
// single anchor appears in the list, it's a different train sharing the number.
function stationOrderMatchesEntry(stationOrder, validEntry) {
  if (!stationOrder.length) return false;
  const names = stationNames(stationOrder).map(normalizeStation);

  const anchors = [];
  if (validEntry.route) {
    for (const part of validEntry.route.split(/\s+[–—-]+\s+/)) {
      const p = part.trim();
      if (p) anchors.push(p);
    }
  }
  for (const seg of validEntry.segments) {
    if (seg.from) anchors.push(seg.from);
    if (seg.to) anchors.push(seg.to);
  }
  if (!anchors.length) return true; // nothing to check against — don't reject

  return anchors.some(a => findSegBoundary(a, names) >= 0);
}

// Extract just the station names from stationOrder (which may be objects or strings)
function stationNames(stationOrder) {
  return stationOrder.map(s => typeof s === 'string' ? s : s.name);
}

// Determine which segment a station falls into using the definitive station order.
// Uses stationMatchLoose so "Hamburg Hbf" is found inside "Frankfurt – Hamburg-Altona" segment.
function findSegmentForStation(segments, station, stationOrder) {
  if (!station || !segments.length) return -1;

  const names = stationNames(stationOrder).map(normalizeStation);

  // Find station in the ordered list
  const stationIdx = findInStationList(normalizeStation(station), names);
  if (stationIdx < 0) return -1;

  // Find which segment contains this station by locating segment boundaries in the station list.
  // Uses stationMatchLoose for boundary lookup (e.g. "Hamburg Hbf" within "Hamburg-Altona" segment).
  let coverLo = -1, coverLoSeg = -1;   // lowest covered list index across all segments
  let coverHi = -1, coverHiSeg = -1;   // highest covered list index across all segments
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    let segFromIdx = findSegBoundary(seg.from, names);
    let segToIdx = findSegBoundary(seg.to, names);

    // Fall back to list edges if a boundary isn't found
    if (segFromIdx < 0 && segToIdx >= 0) segFromIdx = 0;
    if (segToIdx < 0 && segFromIdx >= 0) segToIdx = names.length - 1;

    if (segFromIdx >= 0 && segToIdx >= 0) {
      const lo = Math.min(segFromIdx, segToIdx);
      const hi = Math.max(segFromIdx, segToIdx);
      if (stationIdx >= lo && stationIdx <= hi) return i;
      if (coverLo < 0 || lo < coverLo) { coverLo = lo; coverLoSeg = i; }
      if (coverHi < 0 || hi > coverHi) { coverHi = hi; coverHiSeg = i; }
    }
  }

  // Today's actual route can extend beyond the stretch fernbahn.de covers
  // (e.g. a rerouted ICE 691 starting in Hamburg while the wagon-order diagram
  // begins at Berlin). Stations outside the covered range belong to the
  // outermost segment on that side.
  if (coverLo >= 0 && stationIdx < coverLo) return coverLoSeg;
  if (coverHi >= 0 && stationIdx > coverHi) return coverHiSeg;

  return -1;
}

// Find a segment boundary station in the station list using loose matching.
// Tries exact/substring first (findInStationList), then falls back to stationMatchLoose.
function findSegBoundary(stationName, normNames) {
  const norm = normalizeStation(stationName);
  const idx = findInStationList(norm, normNames);
  if (idx >= 0) return idx;
  // Loose match: "Hamburg-Altona" should match near "Hamburg Hbf" in the list
  for (let i = 0; i < normNames.length; i++) {
    if (stationMatchLoose(norm, normNames[i])) return i;
  }
  return -1;
}


// fernbahn.de sucht nur nach der Nummer: „IC 856“ und „ICE 856“ kommen zusammen. Erst die exakt
// gleiche Gattung nehmen; nur wenn es die nicht gibt, wie frueher per Praefix (fernbahn fuehrt
// manchen Zug unter anderer Fernverkehrsgattung als bahn.de).
function entriesForType(entries, trainType) {
  const t = String(trainType || '').toUpperCase();
  const typeOf = name => (String(name).toUpperCase().match(/^[A-Z]+/) || [''])[0];
  const exact = entries.filter(e => typeOf(e.trainName) === t);
  return exact.length ? exact : entries.filter(e => e.trainName.toUpperCase().startsWith(t));
}

function parseEntries(html) {
  const entries = [];
  const entryPattern = /<div\s+class="reihungsverzeichnis-eintrag[^"]*"[^>]*>([\s\S]*?)<!-- reihungsverzeichnis-eintrag -->/g;
  let entryMatch;

  while ((entryMatch = entryPattern.exec(html)) !== null) {
    const block = entryMatch[1];
    const entry = parseEntry(block);
    if (entry) entries.push(entry);
  }

  return entries;
}

function parseEntry(block) {
  const zugnrMatch = block.match(/<div\s+class="zugnr">([\s\S]*?)<\/div>/);
  const trainName = zugnrMatch ? stripHtml(zugnrMatch[1]).trim() : '';

  const vonbisMatch = block.match(/<div\s+class="vonbis">([\s\S]*?)<\/div>/);
  const route = vonbisMatch ? decodeEntities(stripHtml(vonbisMatch[1])).replace(/\s+/g, ' ').trim() : '';

  const richtungMatch = block.match(/<div\s+class="richtungswechsel">([\s\S]*?)<\/div>/);
  const segments = richtungMatch ? parseRichtungswechsel(richtungMatch[1]) : [];

  const wagonNumbers = [];
  const wagenNumPattern = /<span\s+class="wagen-nummer">(\d+)<\/span>/g;
  let wm;
  while ((wm = wagenNumPattern.exec(block)) !== null) {
    wagonNumbers.push(wm[1]);
  }

  const zugnameMatch = block.match(/<div\s+class="zugname">([\s\S]*?)<\/div>/);
  const validity = parseValidity(zugnameMatch ? zugnameMatch[1] : '');

  const zugIdMatch = block.match(/zug_id=(\d+)/);
  const zugId = zugIdMatch ? zugIdMatch[1] : null;

  return { trainName, route, segments, wagonNumbers, validity, zugId };
}

function parseRichtungswechsel(html) {
  const segments = [];
  const parts = html.split(/<br\s*\/?>/i).filter(p => p.trim());

  for (const part of parts) {
    const hasLeftArrow = part.includes('pfeillinks');
    const hasRightArrow = part.includes('pfeilrechts');

    const textContent = decodeEntities(stripHtml(part)).trim();
    if (!textContent) continue;

    // Segment separator is a dash surrounded by whitespace (" – ").
    // Require whitespace on BOTH sides so hyphens *inside* station names
    // (Berlin-Gesundbrunnen, München-Pasing, Baden-Baden) don't split a segment.
    const routeMatch = textContent.match(/(.+?)\s+[–—-]\s+(.+)/);
    const from = routeMatch ? routeMatch[1].trim() : textContent;
    const to = routeMatch ? routeMatch[2].trim() : '';

    segments.push({
      from,
      to,
      direction: hasLeftArrow ? 'left' : (hasRightArrow ? 'right' : 'unknown'),
      text: textContent,
      firstWagonIsFront: hasLeftArrow
    });
  }

  return segments;
}

function parseValidity(html) {
  const text = decodeEntities(stripHtml(html)).replace(/\s+/g, ' ').replace(/\s*ansehen\s*$/, '').trim();

  const timePattern = /<time\s+datetime="([^"]+)">/g;
  const times = [];
  let tm;
  while ((tm = timePattern.exec(html)) !== null) {
    times.push(tm[1]);
  }

  let from = times[0] || null;
  let to = times[1] || null;

  // Single date: "bis 08.06.2026" = valid UNTIL, "ab 08.06.2026" = valid FROM
  if (times.length === 1) {
    if (text.includes(' bis ')) {
      to = times[0];
      from = null;
    } else {
      // "ab" or other context: treat as start date
      to = null;
    }
  }

  // Parse day-of-week restrictions from text
  // Examples: "Mo", "Mo-Sa", "Di, Mi, Do, Fr, Sa, So", "tgl" (= daily)
  const dayMap = { 'mo': 1, 'di': 2, 'mi': 3, 'do': 4, 'fr': 5, 'sa': 6, 'so': 0 };
  let days = null; // null = all days
  if (text && !text.includes('tgl')) {
    // Match day abbreviations before the first date or "ab"/"bis"
    const dayPart = text.match(/gültig\s+(.+?)(?:\s+\d|\s+ab\s|\s+bis\s)/i);
    if (dayPart) {
      const dayStr = dayPart[1].trim();
      // Parse comma-separated parts, each can be a range ("Mo-Fr") or single day ("So")
      days = [];
      const parts = dayStr.split(/,\s*/);
      for (const part of parts) {
        const rangeMatch = part.match(/^(Mo|Di|Mi|Do|Fr|Sa|So)-(Mo|Di|Mi|Do|Fr|Sa|So)$/i);
        if (rangeMatch) {
          const startDay = dayMap[rangeMatch[1].toLowerCase()];
          const endDay = dayMap[rangeMatch[2].toLowerCase()];
          for (let d = startDay; ; d = (d + 1) % 7) {
            days.push(d);
            if (d === endDay) break;
          }
        } else {
          const abbrs = part.match(/\b(Mo|Di|Mi|Do|Fr|Sa|So)\b/gi);
          if (abbrs?.length) {
            days = days.concat(abbrs.map(a => dayMap[a.toLowerCase()]));
          }
        }
      }
    }
  }

  return { text, from, to, days };
}

function findValidEntry(entries, dateStr) {
  const date = new Date(dateStr);
  const dayOfWeek = date.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat

  for (const entry of entries) {
    const { from, to, days } = entry.validity;

    // Check day-of-week restriction
    if (days && !days.includes(dayOfWeek)) continue;

    if (from && to) {
      if (date >= new Date(from) && date <= new Date(to)) return entry;
    } else if (from && !to) {
      if (date >= new Date(from)) return entry;
    } else if (!from && to) {
      if (date <= new Date(to)) return entry;
    } else {
      // No dates specified - entry is always valid (entire timetable period)
      return entry;
    }
  }

  return null;
}

// Fallback: parse fernbahn.de detail page for station order
function parseFernbahnStationOrder(html) {
  const stations = [];

  const startMatch = html.match(/id="zls-daten-bahnhof-start"[^>]*>([^<]+)/);
  if (startMatch) stations.push(decodeEntities(startMatch[1]).trim());

  const viaPattern = /id="zls-daten-bahnhof-via\d+"[^>]*>([^<]*)/g;
  let vm;
  while ((vm = viaPattern.exec(html)) !== null) {
    const text = decodeEntities(vm[1]).trim();
    if (text) {
      for (const s of text.split(/\s*-\s*/)) {
        const station = s.trim();
        if (station) stations.push(station);
      }
    }
  }

  const endMatch = html.match(/id="zls-daten-bahnhof-ziel"[^>]*>([^<]+)/);
  if (endMatch) stations.push(decodeEntities(endMatch[1]).trim());

  return stations;
}

function stripHtml(html) {
  return html.replace(/<[^>]+>/g, '');
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n)));
}
