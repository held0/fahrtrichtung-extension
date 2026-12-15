const contentEl = document.getElementById('content');

// iPhone/iPad (Safari): Popup erscheint als Blatt in voller Breite — keine feste Desktop-Breite
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
  document.documentElement.classList.add('ios');
}
// Gebunden aufrufen: Safari liefert bei losgeloester Methode undefined
let currentTabId = null;   // fuer den Safari-Fallback (bahn.de-Anfragen ueber die Seite)
const msg = (key, subs) => chrome.i18n.getMessage(key, subs) || "";

// Set static i18n texts
{
  const disc = document.getElementById('disclaimer');
  const src = document.createElement('a');
  src.href = 'https://www.fernbahn.de';
  src.target = '_blank';
  src.textContent = 'fernbahn.de';
  disc.append(`${msg('disclaimer')} ${msg('dataSource')} `, src);
}

// Entwicklungsversion (entpackt geladen) im Kopf kennzeichnen — gleiche
// Erkennung wie applyDevIcon() im Service Worker
(() => {
  try {
    const manifest = chrome.runtime.getManifest();
    const storeIds = ['oeonipcihoehcheadnelfokabaihcggh', 'pldcdckanhipjkgcbnjpacmihapgebci', 'fahrtrichtung@extension'];
    const safari = /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg\/|OPR\/|Firefox/.test(navigator.userAgent);
    if (!safari && !manifest.update_url && !storeIds.includes(chrome.runtime.id)) {
      const header = document.querySelector('.header');
      if (header) {
        const tag = document.createElement('span');
        tag.className = 'dev-tag';
        tag.textContent = `DEV ${manifest.version}`;
        header.appendChild(tag);
      }
    }
  } catch (e) { /* ignore */ }
})();
document.getElementById('donate-appeal').textContent = msg('donateAppeal');
document.getElementById('donate-button-text').textContent = msg('donateButton');

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = tab?.id ?? null;

    if (!tab?.url?.includes('bahn.de')) {
      showHowTo(msg('notOnBahnDe'));
      return;
    }

    // Use scripting API to extract train info directly - no content script needed
    let trainInfo;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: extractTrainInfoFromPage
      });
      // Merge results from all frames
      trainInfo = { trains: [], fromStation: '', toStation: '', dialogTrain: '', travelDate: '', journeyHint: null };
      for (const r of results) {
        const res = r?.result;
        if (!res) continue;

        if (res.trains?.length) {
          trainInfo.trains.push(...res.trains);
        }
        if (res.fromStation && !trainInfo.fromStation) trainInfo.fromStation = res.fromStation;
        if (res.toStation && !trainInfo.toStation) trainInfo.toStation = res.toStation;
        if (res.travelDate && !trainInfo.travelDate) trainInfo.travelDate = res.travelDate;
        if (res.seatStep) trainInfo.seatStep = true;
        if (res.dialogTrain) {
          trainInfo.dialogTrain = res.dialogTrain;
          trainInfo.fromStation = res.fromStation || trainInfo.fromStation;
          trainInfo.toStation = res.toStation || trainInfo.toStation;
          if (res.journeyHint) trainInfo.journeyHint = res.journeyHint;
          if (res.travelDate) trainInfo.travelDate = res.travelDate;
        }
      }
      // Deduplicate trains
      const seen = new Set();
      trainInfo.trains = trainInfo.trains.filter(t => {
        if (seen.has(t.full)) return false;
        seen.add(t.full);
        return true;
      });
      // If a seat selection dialog is open, use only that train
      if (trainInfo.dialogTrain) {
        const match = trainInfo.trains.find(t => t.full === trainInfo.dialogTrain);
        if (match) {
          trainInfo.trains = [match];
        }
      }
    } catch (err) {
      showStatus('Seite konnte nicht gelesen werden: ' + err.message);
      return;
    }

    if (!trainInfo.dialogTrain) {
      // Schon im Reservierungsschritt (Schaltflaeche "Sitzplatz auswaehlen" sichtbar)? Dann nur der letzte Schritt.
      if (trainInfo.seatStep) contentEl.innerHTML = `<div class="status howto"><p>${escHtml(msg('almostThere'))}</p></div>`;
      else showHowTo(msg('needDialog'));
      return;
    }

    const travelDate = trainInfo.travelDate || new Date().toISOString().slice(0, 10);

    if (trainInfo.trains.length === 1) {
      await fetchAndDisplay(trainInfo.trains[0], trainInfo.fromStation, trainInfo.toStation, travelDate, trainInfo.journeyHint);
    } else {
      // dialogTrain is set but multiple trains found - shouldn't happen, but pick the dialog one
      const match = trainInfo.trains.find(t => t.full === trainInfo.dialogTrain);
      if (match) {
        await fetchAndDisplay(match, trainInfo.fromStation, trainInfo.toStation, travelDate, trainInfo.journeyHint);
      } else {
        showStatus('Zug aus Dialog nicht gefunden.');
      }
    }
  } catch (err) {
    showError(err.message);
  }
}

// This function runs IN the bahn.de page context via chrome.scripting.executeScript.
// It has NO access to external functions - everything must be inline.
function extractTrainInfoFromPage() {
  const trains = [];
  const seen = new Set();
  let fromStation = '';
  let toStation = '';

  // Collect text from page INCLUDING Shadow DOMs (bahn.de uses Web Components like <ri-transport-chip>)
  function collectShadowText(node) {
    let text = '';
    if (node.shadowRoot) {
      text += (node.shadowRoot.textContent || '') + '\n';
      for (const child of node.shadowRoot.querySelectorAll('*')) {
        text += collectShadowText(child);
      }
    }
    if (node.children) {
      for (const child of node.children) {
        text += collectShadowText(child);
      }
    }
    return text;
  }

  const bodyText = document.body.innerText || '';
  const shadowText = collectShadowText(document.body);
  const allText = bodyText + '\n' + shadowText;

  // Regex without trailing \b - shadow DOM may have "ICE 549nach" without space
  const trainPattern = /\b(ICE|ECE|IC|EC|RJX|RJ|TGV|EST|NJ|EN)\s*(\d{1,5})/g;
  let match;

  while ((match = trainPattern.exec(allText)) !== null) {
    const key = `${match[1]} ${match[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      trains.push({ type: match[1], number: match[2], full: key });
    }
  }

  // Detect seat selection dialog: bahn.de loads it in a GSD iframe whose URL contains
  // JSON with zugbezeichnung, abfahrtsbahnhof, ankunftsbahnhof
  let dialogTrain = '';
  let travelDate = '';
  let journeyHint = null;
  const isGsd = /\/web\/api\/gsd\//.test(location.href);
  if (isGsd) {
    try {
      const url = new URL(location.href);
      const rawData = url.searchParams.get('data');
      if (rawData) {
        const data = JSON.parse(rawData);
        const di = data.displayinformation;
        if (di?.zugbezeichnung) {
          dialogTrain = di.zugbezeichnung;
          fromStation = di.abfahrtsbahnhof || '';
          toStation = di.ankunftsbahnhof || '';
        }
        // Exakte Zugkennung fuer die bahn.de-Fahrplanabfrage: Abfahrtsbahnhof
        // (EVA-Nummer) + Abfahrtszeit identifizieren den Zuglauf eindeutig.
        const bk = data.buchungskontext?.buchungsKontextDaten;
        if (bk?.abfahrtHalt?.locationId && bk?.abfahrtHalt?.abfahrtZeit) {
          journeyHint = {
            trainNumber: bk.zugnummer || '',
            departureEva: String(bk.abfahrtHalt.locationId),
            departureTime: bk.abfahrtHalt.abfahrtZeit,
            arrivalEva: bk.ankunftHalt?.locationId ? String(bk.ankunftHalt.locationId) : '',
            arrivalTime: bk.ankunftHalt?.ankunftZeit || '',
            zugfahrtKey: bk.zugfahrtKey || ''
          };
          if (!travelDate && /^\d{4}-\d{2}-\d{2}T/.test(bk.abfahrtHalt.abfahrtZeit)) {
            travelDate = bk.abfahrtHalt.abfahrtZeit.slice(0, 10);
          }
        }
      }
    } catch (e) {
      // GSD URL parsing failed - fall through to other extraction methods
    }
  }

  // Extract travel date from page text
  // bahn.de shows it as "Do. 16. Juli 2026" in the seat reservation header
  if (!travelDate) {
    const months = { 'januar':1, 'februar':2, 'märz':3, 'april':4, 'mai':5, 'juni':6,
      'juli':7, 'august':8, 'september':9, 'oktober':10, 'november':11, 'dezember':12 };
    const longMatch = bodyText.match(/(\d{1,2})\.\s*(Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\s+(\d{4})/i);
    if (longMatch) {
      const day = String(longMatch[1]).padStart(2, '0');
      const mon = String(months[longMatch[2].toLowerCase()]).padStart(2, '0');
      travelDate = `${longMatch[3]}-${mon}-${day}`;
    }
  }
  // Fallback: DD.MM.YYYY with weekday prefix
  if (!travelDate) {
    const wdMatch = bodyText.match(/(?:Mo|Di|Mi|Do|Fr|Sa|So)[.,]?\s*(\d{2})\.(\d{2})\.(\d{4})/);
    if (wdMatch) {
      travelDate = `${wdMatch[3]}-${wdMatch[2]}-${wdMatch[1]}`;
    }
  }
  // Fallback: ISO date in GSD iframe URL
  if (!travelDate && isGsd) {
    try {
      const isoMatch = new URL(location.href).searchParams.get('data')?.match(/(\d{4}-\d{2}-\d{2})T/);
      if (isoMatch) travelDate = isoMatch[1];
    } catch (e) { /* ignore */ }
  }

  // Fallback: try loose pattern (no colon required) for route extraction
  if (!fromStation) {
    const routePattern = /(ICE|ECE|IC|EC|RJX|RJ|TGV|EST|NJ|EN)\s+(\d{1,5})\s*[:\.]?\s*(.+?)\s*[-–—]\s*(.+?)(?:\n|$)/;
    const routeMatch = bodyText.match(routePattern);
    if (routeMatch) {
      let rawFrom = routeMatch[3].trim();
      toStation = routeMatch[4].trim();

      const buttonWords = /^(prüfen|angebote|abbrechen|auswählen|details|zurück|weiter|schließen|öffnen|buchen|suchen|filter|sortieren|ändern|bearbeiten|löschen|hinzufügen|entfernen|speichern|aktualisieren)\b/i;
      while (buttonWords.test(rawFrom)) {
        rawFrom = rawFrom.replace(buttonWords, '').trim();
      }
      fromStation = rawFrom;
    }
  }

  // Fallback: extract stations from page header in body text (Köln Hbf – Berlin Hbf)
  if (!fromStation) {
    const headerMatch = bodyText.match(/([A-ZÄÖÜa-zäöüß]{2,}[\w\s\/]*(?:Hbf|Hauptbahnhof|Ostbahnhof|Südkreuz|Hof))\s*[–—]\s*([A-ZÄÖÜa-zäöüß]{2,}[\w\s\/]*(?:Hbf|Hauptbahnhof|Ostbahnhof|Südkreuz|Hof))/);
    if (headerMatch) {
      fromStation = headerMatch[1].trim();
      toStation = headerMatch[2].trim();
    }
  }

  // Reservierungsschritt der Buchung: dort gibt es die Schaltflaeche "Sitzplatz auswaehlen"
  const seatStep = /Sitzplatz ausw(ä|ae)hlen|Select seat|Choose seat/i.test(allText);

  return { trains, fromStation, toStation, dialogTrain, travelDate, journeyHint, seatStep };
}

function showStatus(message) {
  contentEl.innerHTML = `<div class="status">${escHtml(message)}</div>`;
}

// Hinweis, wenn der Sitzplatzdialog nicht offen ist: kurze Anleitung statt
// eines einzelnen Satzes (viele Nutzer klicken das Icon zu frueh an)
function showHowTo(lead) {
  const steps = ['stepConnection', 'stepSeatDialog', 'stepClickIcon'].map(k => `<li>${escHtml(msg(k))}</li>`).join('');
  contentEl.innerHTML = `<div class="status howto"><p>${escHtml(lead)}</p><ol>${steps}</ol></div>`;
}

async function fetchAndDisplay(train, fromStation, toStation, travelDate, journeyHint) {
  try {
    // Sicherheitsnetz: nie endlos „Lade Zugdaten…“ (z. B. Service Worker beendet, Quelle haengt)
    const timeout = new Promise(resolve => setTimeout(() => resolve({ error: 'timeout', code: 'POPUP_TIMEOUT' }), 45000));
    const result = await Promise.race([timeout, chrome.runtime.sendMessage({
      type: 'fetchFernbahn',
      trainNumber: train.number,
      trainType: train.type,
      fromStation: fromStation || '',
      toStation: toStation || '',
      travelDate: travelDate || new Date().toISOString().slice(0, 10),
      journeyHint: journeyHint || null,
      tabId: currentTabId
    })]);

    if (!result || result.error) {
      if (result && isNetworkBlock(result.error) && await offerFernbahnAccess(() => fetchAndDisplay(train, fromStation, toStation, travelDate, journeyHint))) return;
      showFriendlyError(result);
      return;
    }

    renderResult(result, fromStation, toStation);
  } catch (err) {
    showFriendlyError({ error: err.message });
  }
}

// Safari fragt nur fuer die geoeffnete Seite (bahn.de) nach; fernbahn.de ruft der Nutzer nie selbst
// auf, steht dort also auf „Fragen“ und die Hintergrund-Anfrage scheitert still ("Load failed").
// Dann Freigabe per Button anfragen (permissions.request braucht einen Klick) und neu laden.
const FERNBAHN_ORIGIN = 'https://www.fernbahn.de/*';
function isNetworkBlock(message) {
  return /load failed|failed to fetch|networkerror|network connection was lost/i.test(String(message || ''));
}
async function offerFernbahnAccess(retry) {
  if (!chrome.permissions?.request) return false;
  try {
    if (await chrome.permissions.contains({ origins: [FERNBAHN_ORIGIN] })) return false;   // Rechte da → echter Netzfehler
  } catch (e) { /* contains nicht verfuegbar: trotzdem anbieten */ }
  const path = document.documentElement.classList.contains('ios') ? msg('fernbahnAccessPathIos') : msg('fernbahnAccessPathMac');
  contentEl.innerHTML = `<div class="status howto">
      <p>${escHtml(msg('fernbahnAccessNeeded'))}</p>
      <button class="access-btn" id="fernbahn-access">${escHtml(msg('fernbahnAccessButton'))}</button>
      <p class="access-path">${escHtml(path)}</p>
    </div>`;
  document.getElementById('fernbahn-access').addEventListener('click', async () => {
    let granted = false;
    try { granted = await chrome.permissions.request({ origins: [FERNBAHN_ORIGIN] }); } catch (e) {}
    if (granted) { contentEl.innerHTML = '<div class="status"><div class="spinner"></div></div>'; retry(); }
    else document.querySelector('.access-path')?.classList.add('emph');
  });
  return true;
}

// Filter segments to only those relevant to the user's journey
function filterRelevantSegments(segments, fromSegIdx, toSegIdx) {
  if (fromSegIdx >= 0 && toSegIdx >= 0) {
    const lo = Math.min(fromSegIdx, toSegIdx);
    const hi = Math.max(fromSegIdx, toSegIdx);
    return { segments: segments.slice(lo, hi + 1), startIdx: lo };
  }
  return { segments, startIdx: 0 };
}

function formatDuration(duration) {
  if (!duration) return '';
  if (duration.hours > 0) {
    return `${duration.hours}h${String(duration.minutes).padStart(2, '0')}min`;
  }
  return `${duration.minutes}min`;
}

function renderResult(data, userFrom, userTo) {
  const html = [];

  // Extract station names from stationOrder (which now contains full objects with times)
  const stationNames = data.stationOrder?.map(s => typeof s === 'string' ? s : s.name) || [];

  // Clean station names using the bahn.de station list if available
  if (stationNames.length) {
    userFrom = cleanStationName(userFrom, stationNames);
    userTo = cleanStationName(userTo, stationNames);
  }

  // Show user's searched route if available, otherwise full train route
  const displayRoute = (userFrom && userTo) ? `${userFrom} \u2013 ${userTo}` : data.route;

  html.push(`
    <div class="train-header">
      <span class="train-name">${escHtml(data.trainFull)}</span>
      <span class="train-route">${escHtml(displayRoute)}</span>
    </div>
  `);

  // Filter segments to only show those relevant to the user's journey
  let relevantSegments = data.segments;
  let relevantStartIdx = 0;
  if (userFrom && userTo && data.segments.length > 1) {
    const result = filterRelevantSegments(data.segments, data.fromSegmentIdx ?? -1, data.toSegmentIdx ?? -1);
    relevantSegments = result.segments;
    relevantStartIdx = result.startIdx;
  }

  // Ein-/Ausstieg nur in die Abschnittsgrenzen einsetzen, wenn der Bahnhof in der
  // Stationsliste gefunden wurde. Sonst (z.B. fernbahn-Fallback ohne Ulm Hbf) entstuende
  // ein erfundener Abschnitt wie "Stuttgart Hbf – Ulm Hbf".
  const single = data.segments.length <= 1;
  const fromKnown = single || (data.fromSegmentIdx ?? -1) >= 0;
  const toKnown = single || (data.toSegmentIdx ?? -1) >= 0;

  // Build segment display data, applying boundary adjustments and skipping empty segments
  const displaySegments = [];
  for (let si = 0; si < relevantSegments.length; si++) {
    const seg = relevantSegments[si];
    const isFirst = si === 0;
    const isLast = si === relevantSegments.length - 1;

    let segFrom = seg.from;
    let segTo = seg.to;

    if (isFirst && fromKnown && userFrom && seg.from && !stationMatch(normalizeStation(seg.from), normalizeStation(userFrom))) {
      segFrom = userFrom;
    }

    if (isLast && toKnown && userTo && seg.to && !stationMatch(normalizeStation(seg.to), normalizeStation(userTo))) {
      segTo = userTo;
    }

    if (segFrom && segTo && stationMatch(normalizeStation(segFrom), normalizeStation(segTo))) {
      continue;
    }

    displaySegments.push({ seg, segFrom, segTo });
  }

  if (data.backupDate) {
    const [y, m, d] = data.backupDate.split('-');
    html.push(`<div class="validity cached">${escHtml(msg('mirrorNotice', `${d}.${m}.${y}`))}</div>`);
  } else if (data.cachedAt) {
    const d = new Date(data.cachedAt);
    html.push(`<div class="validity cached">${escHtml(msg('cachedNotice', `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.`))}</div>`);
  }

  if (displaySegments.length > 1) {
    html.push(`<div class="validity">${escHtml(msg('directionChanges'))}</div>`);
  } else if (displaySegments.length === 1 && !data.validityExact) {
    let hint = msg('noValidityHint');
    if (data.latestValidityTo) {
      const d = new Date(data.latestValidityTo);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yy = String(d.getFullYear()).slice(2);
      hint += ' ' + msg('lastValidData', `${dd}.${mm}.${yy}`);
    }
    html.push(`<div class="validity">${escHtml(hint)}</div>`);
  }

  // Richtungswechsel-Bahnhoefe zwischen den Abschnitten (fuer die Fahrzeit-Berechnung)
  const innerBoundaries = (data.segments || []).slice(0, -1).map(s => s.to).filter(Boolean);

  for (const { seg, segFrom, segTo } of displaySegments) {
    const displayDir = getDisplayDirection(seg, data.wagonNumbers);
    const dirClass = displayDir === 'left' ? 'direction-left' : displayDir === 'right' ? 'direction-right'
      : displayDir === 'mixed' ? 'direction-mixed' : '';
    const arrow = displayDir === 'left' ? '\u2190' : displayDir === 'right' ? '\u2192' : '?';
    const segText = segTo ? `${segFrom} \u2013 ${segTo}` : segFrom;
    const durationStr = formatDuration(computeSegmentDuration(segFrom, segTo, data.stationOrder, innerBoundaries));
    const routeHtml = `
        <div class="segment-route">
          ${escHtml(segText)}
          ${durationStr ? `<span class="segment-duration">${escHtml(durationStr)}</span>` : ''}
        </div>`;

    // Gegenlaeufige Zugteile: kein Pfeil am aeusseren Kasten, stattdessen je
    // Zugteil ein eigener Kasten (in bahn.de-Reihenfolge) mit Pfeil und Frontwagen
    if (displayDir === 'mixed') {
      const units = getUnitDirections(seg, data.wagonNumbers).map(u => {
        const right = u.direction === 'right';
        return `
          <div class="unit${right ? ' unit-right' : ''}">
            <div class="segment-badge"><span class="arrow-animated">${right ? '\u2192' : '\u2190'}</span></div>
            <div class="unit-range">${escHtml(msg('wagonRange', [String(u.from), String(u.to)]))}</div>
            <div class="front-wagon">${escHtml(msg('wagonFront', String(right ? u.to : u.from)))}</div>
          </div>`;
      }).join('');
      const info = escHtml(msg('mixedInfo'));
      // Echte Reihung: hinten links, vorne rechts, Fahrtrichtung nach rechts
      const real = getPhysicalUnits(seg, data.wagonNumbers).reverse()
        .map(u => `[${[...u].reverse().join(' ')}]`).join(' ');
      html.push(`
      <div class="segment ${dirClass}">${routeHtml}
        <div class="units">${units}</div>
        <div class="mixed-info" tabindex="0" aria-label="${info}"><span class="info-icon">i</span><div class="info-tip">${info}<div class="info-real">${escHtml(msg('mixedReal'))}</div><div class="info-consist">${escHtml(real)}</div></div></div>
      </div>
    `);
      continue;
    }

    const frontWagon = getDisplayFrontWagon(seg, data.wagonNumbers) || '';

    html.push(`
      <div class="segment ${dirClass}">
        <div class="segment-badge"><span class="arrow-animated">${arrow}</span></div>${routeHtml}
        <div class="segment-info">
          ${frontWagon ? `<span class="front-wagon">${escHtml(msg('wagonFront', frontWagon))}</span>` : ''}
        </div>
      </div>
    `);
  }

  contentEl.innerHTML = html.join('');

  // Show disclaimer when results are displayed
  const disc = document.getElementById('disclaimer');
  if (disc) disc.style.display = '';

  // Track usage and show donate banner at milestones
  showDonateIfMilestone();
}

// Fehler fuer Laien verstaendlich; die technische Ursache steht klein darunter (hilft bei Rueckfragen)
const SOURCE_DOWN_CODES = new Set(['FERNBAHN_BUSY', 'FERNBAHN_DOWN', 'FERNBAHN_TIMEOUT', 'FERNBAHN_ERROR']);
function showFriendlyError(result) {
  const code = result?.code || '';
  const raw = result?.error || '';
  let text;
  if (code === 'DATA_PAUSED') {
    contentEl.innerHTML = `<div class="status paused"><p><strong>${escHtml(msg('pausedTitle'))}</strong></p><p>${escHtml(msg('pausedText'))}</p>`
      + `<p><a href="https://fahrtrichtung.info" target="_blank">${escHtml(msg('pausedLink'))}</a></p></div>`;
    return;
  }
  if (SOURCE_DOWN_CODES.has(code) || /fernbahn\.de (returned|antwortet)/.test(raw)) text = msg('errSourceDown');
  else if (/^Keine Wagenreihung/.test(raw)) text = msg('errNoData');
  else text = msg('errGeneric');
  contentEl.innerHTML = `<div class="status error"><p>${escHtml(text)}</p>${raw ? `<p class="error-detail">${escHtml(raw)}</p>` : ''}</div>`;
}

function showError(msg) {
  contentEl.innerHTML = `<div class="status error">${escHtml(msg)}</div>`;
}

function escHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function showDonateIfMilestone() {
  const data = await chrome.storage.local.get({ openCount: 0 });
  const count = data.openCount + 1;
  await chrome.storage.local.set({ openCount: count });

  // Show banner every 25 uses: first time asks for a store rating, afterwards for a donation
  if (count < 25 || count % 25 !== 0) return;

  const banner = document.getElementById('donate-banner');
  const text = document.getElementById('milestone-text');
  if (!banner || !text) return;

  text.textContent = msg('donateMilestone', String(count));
  if (count === 25) {
    document.getElementById('donate-appeal').textContent = msg('rateAppeal');
    const link = document.getElementById('donate-link');
    link.href = storeReviewUrl();
    link.classList.add('rate');
    link.replaceChildren(`★ ${msg('rateButton')}`);
  }
  banner.style.display = '';
  startConfetti();
}

// Bewertungsseite im Store des jeweiligen Browsers (Opera installiert aus dem Chrome Web Store)
function storeReviewUrl() {
  const ua = navigator.userAgent;
  if (/Firefox\//.test(ua)) return 'https://addons.mozilla.org/firefox/addon/fahrtrichtung-anzeige/reviews/';
  if (/Edg\//.test(ua)) return 'https://microsoftedge.microsoft.com/addons/detail/pldcdckanhipjkgcbnjpacmihapgebci';
  if (/Safari\//.test(ua) && !/Chrome|Chromium|OPR\//.test(ua)) return 'https://apps.apple.com/app/id6823679916?action=write-review';
  return 'https://chromewebstore.google.com/detail/oeonipcihoehcheadnelfokabaihcggh/reviews';
}

function startConfetti() {
  const canvas = document.getElementById('confetti-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = canvas.offsetWidth;
  canvas.height = canvas.offsetHeight;

  const colors = ['#ec0016', '#ffc439', '#333', '#0070ba', '#4caf50', '#ff9800'];
  const pieces = [];
  for (let i = 0; i < 60; i++) {
    pieces.push({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height - canvas.height,
      w: 4 + Math.random() * 4,
      h: 6 + Math.random() * 6,
      color: colors[Math.floor(Math.random() * colors.length)],
      vy: 1 + Math.random() * 2,
      vx: (Math.random() - 0.5) * 2,
      rot: Math.random() * Math.PI * 2,
      vr: (Math.random() - 0.5) * 0.15
    });
  }

  let frame = 0;
  const maxFrames = 120;

  function draw() {
    if (frame > maxFrames) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Fade out in last 30 frames
    const alpha = frame > maxFrames - 30 ? (maxFrames - frame) / 30 : 1;
    ctx.globalAlpha = alpha;

    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }

    ctx.globalAlpha = 1;
    frame++;
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}

init();
