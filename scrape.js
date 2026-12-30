/**
 * Merya Hotels — rate & availability scraper
 * Hotelogix Web Booking Engine (booking.staygrid.com)
 *
 * Runs in GitHub Actions with Playwright (a real browser is required:
 * the engine mints a new session key per request and bounces plain
 * HTTP clients back to the search page).
 *
 * Output: rates.json  (committed back to the repo by the workflow)
 */

const { chromium } = require('playwright');
const fs = require('fs');

// ───────────────────────────── config ─────────────────────────────

const BASE = 'https://booking.staygrid.com/webv2/index/index/key/';

const BRANCHES = {
  shafa: {
    name: 'Merya Al Shafa',
    name_ar: 'ميريا الشفا',
    hotelId: 87384,
    key: 'b696d2839749ffca687ee4e768bafd0e17639661206923fca8033e6____WUFYNWVaRGhMbTNpYmhzSUlLLzE4ZzU3KzRXaDN5VDQ2WGtLL0NNMDFUcyswRVhwQ3NnSmtUZk5xbU5ZYnpvZE9PTGk1Y0NUTE8yc1V3K2Z4Sy9iTVQzWGRoLzd5dlVpeVMzOStCeWxCUlNETUd0a3duaE5HdEpWaDdHZXVBNC8%257C'
  },
  zahra: {
    name: 'Merya Al Zahra',
    name_ar: 'ميريا الزهراء',
    hotelId: 77010,
    key: 'beb25861a362c1574702f07eca5b8ce7175758376068c2999064345____VEwvOVN1LzV2Y2xKU0lEM0hBK1kxdkxHUThoNGtvQUlkQVVIOXlLUWFWbWxYTHBTTW5UaWxJUEUwcUdrZ3E5Ymhvbkg0U2FsNWVrV1MwZmVhT0V4SDhReDJCaTdXSzU1cDVkVk1sSXN2Y2wweEw1OXRVV2dvYk5Rd0s0a04wd2Y%257C'
  }
};

// roomseq (base64) decodes to these codes
const ROOM_NAMES = {
  STD:   'ستوديو',
  OBA:   'جناح',
  OBACV: 'جناح غرفة نوم مع إطلالة على المدينة',
  TBA:   'جناح غرفتين',
  TBSS:  'جناح غرفتين سوبيريور',
  TBACV: 'جناح غرفتين مع إطلالة على المدينة',
  TBSSC: 'جناح غرفتين سوبيريور مع إطلالة على المدينة',

  // Al Shafa — the names the Respond.io agent's instructions use,
  // confirmed by the owner 2026-10-28 (JVILA is the two-storey villa)
  SUT:    'جناح من غرفة نوم وصالة',
  SUTWVB: 'جناح من غرفة نوم وصالة مع بلكونة وإطلالة',
  JVILA:  'فيلا دورين مع بلكونة وإطلالة',
  SUTWT:  'جناح من غرفة نوم وصالة مع تراس',
  TBS:    'جناح من غرفتين نوم وصالة',
  TBSVB:  'جناح من غرفتين نوم وصالة مع بلكونة وإطلالة',
  HANDI:  'جناح من غرفتين نوم وصالة مع بلكونة وإطلالة لذوي الاحتياجات الخاصة'
};

// windows to price each run: every single night from tomorrow out to
// DAYS_AHEAD, so the agent can quote the exact night a guest asks about
// DAYS_AHEAD env (workflow input) allows a short test run
const DAYS_AHEAD = parseInt(process.env.DAYS_AHEAD, 10) || 60;
const WINDOWS = Array.from({ length: DAYS_AHEAD }, (_, i) => ({ in: i + 1, nights: 1 }));

// one search at a time: parallel searches made the engine return empty room
// lists (and an F5 503) for nights that do have rooms — tested 2026-10-28
const WORKERS = 1;

// The room list comes from one background request (occupancywiserate). It
// normally answers in 1-10s but sometimes hangs and never answers (seen
// 2026-12-30: 82s with no reply, then 1s for the next search). Waiting longer
// does not help, so give up early and search again.
const REPLY_WAIT = 20000;
const ATTEMPTS = 3;
// nights still unanswered are searched again at the end, until the run is
// 3 hours old, so it still finishes before the 09:00 sync
const RETRY_PASSES = 6;
const RETRY_PAUSE = 5 * 60000; // breather when most nights failed (engine down)
const START = Date.now();
const RETRY_DEADLINE = START + 180 * 60000;
// first look: each branch gets this long, so a dead engine cannot eat the whole
// run or starve the second branch. Nights not reached go to the retry passes
const BRANCH_TIME = 80 * 60000;

// ───────────────────────────── helpers ─────────────────────────────

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(n) {
  const d = new Date(START); // fixed, so a run crossing midnight UTC keeps its dates
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + n);
  return d;
}

function decodeSeq(s) {
  try {
    const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(t + '==='.slice((t.length + 3) % 4), 'base64').toString('utf8');
  } catch (e) {
    return String(s);
  }
}

function round2(n) { return Math.round(n * 100) / 100; }

// ───────────────────────────── scrape ─────────────────────────────

async function openSession(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 2400 } });
  return { ctx, page: await ctx.newPage() };
}

// resolves once the room list request is answered; null if it never is
function roomsReply(page, t0) {
  return page.waitForResponse(r => r.url().includes('/occupancywiserate/'), { timeout: 60000 })
    .then(async r => {
      const body = await r.text().catch(() => '');
      return { ms: Date.now() - t0, status: r.status(), size: body.length,
        rooms: (body.match(/roomseq=/g) || []).length };
    })
    .catch(() => null);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function searchWindow(page, b, checkin, checkout, shotTag) {
  await page.goto(BASE + b.key, { waitUntil: 'domcontentloaded', timeout: 60000 });

  let t0 = Date.now();
  let reply = roomsReply(page, t0);
  await page.evaluate(([ci, co]) => {
    const f = Array.from(document.forms).find(x => x.elements['checkInMysql']);
    if (!f) throw new Error('search_form_not_found');
    f.elements['checkInMysql'].value = ci;
    f.elements['checkOutMysql'].value = co;
    f.submit();
  }, [checkin, checkout]);

  await page.waitForURL(/\/selectroom\//, { timeout: 30000 }).catch(() => {});
  let got = await Promise.race([reply, sleep(REPLY_WAIT).then(() => null)]);

  // some properties only render the room list behind an explicit hotel filter
  const u = page.url();
  if (!got && u.indexOf('/selectroom/') >= 0 && u.indexOf('filterHotel') < 0) {
    t0 = Date.now();
    reply = roomsReply(page, t0);
    await page.goto(u.replace(/\/$/, '') + '/filterHotel/' + b.hotelId,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    got = await Promise.race([reply, sleep(REPLY_WAIT).then(() => null)]);
  }
  // the answer is drawn into the page right after it arrives; the page may also
  // redirect itself and ask again, so an empty answer gets a short wait too
  await page.waitForSelector('[roomseq]', { state: 'attached',
    timeout: !got ? 1000 : got.rooms ? 15000 : 8000 }).catch(() => {});

  if (!(await page.$('[roomseq]'))) {
    // screenshots only for empty results — 120 full-page shots per run is too many
    await page.screenshot({ path: 'shot-' + shotTag + '.png', fullPage: true, timeout: 10000 }).catch(() => {});
    const txt = await page.evaluate(() =>
      document.body.innerText.replace(/\s+/g, ' ').slice(0, 240)).catch(() => '');
    // not answered = we do not know. Answered without rooms is not proof of a
    // sold-out night either: the engine also sends empty answers for open nights
    // (seen 2026-12-30), so empties are searched again too
    const answered = got && got.status === 200;
    return { rooms: [], note: answered ? 'no_rooms' : 'error', reply: got,
      url: page.url().slice(0, 120), page_text: txt };
  }

  const raw = await page.evaluate(() => {
    // the room type's display name, taken from the page itself so new
    // room types never need a code added to ROOM_NAMES by hand
    // the room type sits in the "Accommodation Type" column as a link in an
    // ancestor of the rate block (the block's own h4 is the RATE PLAN name,
    // e.g. "Room Only" — not what we want)
    function pickName(blk) {
      let p = blk;
      for (let lvl = 0; lvl < 6 && p; lvl++) {
        p = p.parentElement;
        if (!p) break;
        for (const a of p.querySelectorAll('a')) {
          const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (t.length < 3 || t.length > 60) continue;
          if (/^[\d.,\s]+$/.test(t)) continue;
          if (/^(SAR|SR)\b/i.test(t)) continue;
          if (/view all|book\s*now|select|reserve|login|sign/i.test(t)) continue;
          return t;
        }
      }
      return null;
    }

    const out = [];
    document.querySelectorAll('.accomodation-rate').forEach(blk => {
      const sq = blk.querySelector('[roomseq]');
      const pr = blk.querySelector('.pax-price.price');
      if (!sq || !pr) return;
      const m = (pr.textContent || '').match(/([\d,]+\.\d{2})/);
      if (!m) return;
      const left = (blk.innerText.match(/(\d+)\s*room\(s\)\s*left/) || [])[1];
      out.push({
        seq: sq.getAttribute('roomseq'),
        name_page: pickName(blk),
        total: parseFloat(m[1].replace(/,/g, '')),
        rooms_left: left ? parseInt(left, 10) : null
      });
    });
    return out;
  });

  const nights = Math.round(
    (Date.parse(checkout + 'T00:00:00Z') - Date.parse(checkin + 'T00:00:00Z')) / 86400000);

  // same room type can appear under several rate plans — keep the cheapest
  const best = {};
  for (const r of raw) {
    if (!isFinite(r.total) || r.total <= 0) continue;
    const code = decodeSeq(r.seq);
    const row = {
      code,
      // verified Arabic name wins; otherwise whatever the engine displays
      room: ROOM_NAMES[code] || r.name_page || code,
      name_page: r.name_page || null,
      total: round2(r.total),
      per_night: round2(r.total / nights),
      rooms_left: r.rooms_left
    };
    if (!best[code] || row.total < best[code].total) best[code] = row;
  }

  const rooms = Object.values(best).sort((a, b) => a.total - b.total);
  return { rooms, note: rooms.length ? 'ok' : 'no_rooms', reply: got, url: page.url().slice(0, 120) };
}

// one night, searched up to ATTEMPTS times. `s` is the shared warm session; a
// hung search gets a new tab first, then a completely new session
async function priceWindow(browser, s, b, code, w) {
  const checkin = ymd(addDays(w.in));
  const checkout = ymd(addDays(w.in + w.nights));
  const tag = code + '-' + w.in;
  const tries = [];
  let r;
  for (let n = 1; n <= ATTEMPTS; n++) {
    try {
      r = await searchWindow(s.page, b, checkin, checkout, tag);
    } catch (e) {
      r = { rooms: [], note: 'error', error: String(e).slice(0, 200) };
    }
    tries.push(r.reply ? [r.reply.ms + 'ms', r.reply.status, r.reply.size + 'b', r.reply.rooms + 'r'].join('/')
      : (r.error ? 'fail' : 'hang'));
    if (r.note === 'ok') break;
    if (n === 1) {
      await s.page.close().catch(() => {});
      s.page = await s.ctx.newPage();
    } else {
      await s.ctx.close().catch(() => {});
      Object.assign(s, await openSession(browser));
    }
  }
  console.log(checkin + ' ' + code + ' ' + r.note + ' ' + r.rooms.length + ' rooms [' + tries.join(', ') + ']');
  return {
    checkin, checkout, nights: w.nights,
    status: r.note,
    error: r.note === 'error' ? (r.error || 'engine_no_reply') : undefined,
    cheapest: r.rooms[0] || null,
    rooms: r.rooms,
    engine: tries.join(', '),
    debug: r.note === 'ok' ? undefined : { url: r.url, page_text: r.page_text }
  };
}

async function scrapeBranch(browser, code) {
  const b = BRANCHES[code];
  const windows = new Array(WINDOWS.length);
  const stop = Date.now() + BRANCH_TIME;
  let next = 0;

  // each worker keeps one warm session for all its nights
  async function worker() {
    const s = await openSession(browser);
    try {
      while (next < WINDOWS.length) {
        const i = next++;
        windows[i] = Date.now() < stop
          ? await priceWindow(browser, s, b, code, WINDOWS[i])
          : { checkin: ymd(addDays(WINDOWS[i].in)), checkout: ymd(addDays(WINDOWS[i].in + WINDOWS[i].nights)),
              nights: WINDOWS[i].nights, status: 'error', error: 'time_limit', cheapest: null, rooms: [] };
      }
    } finally {
      await s.ctx.close().catch(() => {});
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));

  return {
    branch: code,
    hotel: b.name,
    hotel_ar: b.name_ar,
    hotelId: b.hotelId,
    currency: 'SAR',
    tax: 'شامل الضريبة',
    windows
  };
}

// second look at every night without rooms: unanswered ones on every pass,
// ones answered as empty on the first two passes only (some are really sold out)
async function retryEmpty(browser, out) {
  for (let pass = 1; pass <= RETRY_PASSES; pass++) {
    const todo = [];
    let total = 0;
    for (const code of Object.keys(out.branches)) {
      (out.branches[code].windows || []).forEach((w, i) => {
        total++;
        if (w.status === 'error' || (w.status === 'no_rooms' && pass <= 2)) todo.push([code, i]);
      });
    }
    if (!todo.length || Date.now() > RETRY_DEADLINE) break;
    if (todo.length > total / 2) await sleep(RETRY_PAUSE);
    // nearest nights first: they matter most if the time runs out
    todo.sort((a, b) => a[1] - b[1]);
    let fixed = 0, tried = 0;
    const s = await openSession(browser);
    for (const [code, i] of todo) {
      if (Date.now() > RETRY_DEADLINE) break;
      tried++;
      const w = await priceWindow(browser, s, BRANCHES[code], code, WINDOWS[i]);
      if (w.status === 'ok') fixed++;
      if (w.status !== 'error') out.branches[code].windows[i] = w;
    }
    await s.ctx.close().catch(() => {});
    console.log('retry pass ' + pass + ': ' + fixed + ' fixed of ' + tried + ' tried, ' + todo.length + ' open');
  }
}

// ───────────────────────────── main ─────────────────────────────

(async () => {
  const browser = await chromium.launch();
  const out = {
    generated_at: new Date().toISOString(),
    source: 'Hotelogix Web Booking Engine (booking.staygrid.com)',
    branches: {}
  };

  for (const code of Object.keys(BRANCHES)) {
    try {
      out.branches[code] = await scrapeBranch(browser, code);
    } catch (e) {
      out.branches[code] = { branch: code, status: 'error', error: String(e).slice(0, 300), windows: [] };
    }
  }

  // never lose the first pass to a problem in the second
  try { await retryEmpty(browser, out); } catch (e) { console.log('retry stopped: ' + String(e).slice(0, 200)); }
  await browser.close().catch(() => {});

  // one-line summary for the commit log
  out.summary = Object.keys(out.branches).map(c => {
    const b = out.branches[c];
    const ok = (b.windows || []).filter(w => w.status === 'ok').length;
    const total = (b.windows || []).length;
    return c + ': ' + ok + '/' + total + ' windows ok';
  }).join(' | ');

  fs.writeFileSync('rates.json', JSON.stringify(out, null, 2));
  console.log(out.summary);
})();
