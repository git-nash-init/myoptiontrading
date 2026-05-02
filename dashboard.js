// ══════════════════════════════════════════════════════════════
// Dashboard JS — All logic from MyOptionTradeDashboard.html
// ══════════════════════════════════════════════════════════════

const API_BASE = 'https://apiconnect.angelone.in';
const WS_URL = 'wss://smartapisocket.angelone.in/smart-stream';
let SESSION = { apiKey: '', clientCode: '', jwtToken: '', feedToken: '', refreshToken: '', expiryDate: '', indexName: 'NIFTY', isMock: false, atmStrike: 0 };

// ── Event Bindings ──────────────────────────────────────────
document.getElementById('btn-connect').addEventListener('click', doLogin);
document.getElementById('btn-mock').addEventListener('click', startMockMode);
document.getElementById('btn-logout').addEventListener('click', doLogout);
document.getElementById('btn-show-log').addEventListener('click', (e) => { e.preventDefault(); toggleLog(); });
document.getElementById('btn-close-log').addEventListener('click', toggleLog);

// ── Login ───────────────────────────────────────────────────
async function doLogin() {
    const apiKey = document.getElementById('inp-apikey').value.trim(),
        client = document.getElementById('inp-client').value.trim(),
        pass = document.getElementById('inp-pass').value.trim(),
        totp = document.getElementById('inp-totp').value.trim(),
        expiry = document.getElementById('inp-expiry').value.trim(),
        index = document.getElementById('inp-index').value.trim().toUpperCase() || 'NIFTY';
    if (!apiKey || !client || !pass || !totp || !expiry) { showLoginErr('Please fill all fields.'); return; }
    showSpinner(true);
    try {
        const res = await fetch(`${API_BASE}/rest/auth/angelbroking/user/v1/loginByPassword`, { method: 'POST', headers: buildHeaders(apiKey, null), body: JSON.stringify({ clientcode: client, password: pass, totp }) });
        const json = await res.json();
        if (!json.status || !json.data) { showLoginErr(`Login failed: ${json.message || 'Invalid credentials'}`); showSpinner(false); return; }
        SESSION = { ...SESSION, apiKey, clientCode: client, jwtToken: json.data.jwtToken, feedToken: json.data.feedToken, refreshToken: json.data.refreshToken, expiryDate: expiry, indexName: index, isMock: false };
        log('ok', `Logged in as ${client}`); showSpinner(false); startDashboard();
    } catch (e) { showLoginErr(`Network error: ${e.message}. See CORS note.`); showSpinner(false); }
}

function buildHeaders(apiKey, jwt) {
    const h = { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB', 'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1', 'X-MACAddress': '00:00:00:00:00:00', 'X-PrivateKey': apiKey };
    if (jwt) h['Authorization'] = `Bearer ${jwt}`;
    return h;
}

// ── Instrument Master ───────────────────────────────────────
let instrumentCache = null;
async function loadInstrumentMaster() {
    log('info', 'Fetching instrument master…');
    try {
        const res = await fetch('https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json');
        instrumentCache = await res.json();
        log('ok', `Loaded ${instrumentCache.length.toLocaleString()} instruments`);
    } catch (e) { log('err', 'Instrument master: ' + e.message); }
}
function findOptionTokens(sym, expiry, strikes, type) {
    if (!instrumentCache) return {};
    const expStr = expiry.replace(/ /g, '').toUpperCase();
    const result = {};
    strikes.forEach(k => { const m = instrumentCache.find(i => i.name === sym && i.expiry === expStr && parseInt(i.strike) / 100 === k && i.instrumenttype === type && i.exch_seg === 'NFO'); if (m) result[k] = m.token; });
    return result;
}

// ── Option Chain OI ─────────────────────────────────────────
async function fetchOptionChainOI() {
    if (SESSION.isMock) { updateOIFromMock(); return; }
    try {
        const res = await fetch(`${API_BASE}/rest/secure/angelbroking/marketData/v1/getOptionChainData`, { method: 'POST', headers: buildHeaders(SESSION.apiKey, SESSION.jwtToken), body: JSON.stringify({ name: SESSION.indexName, expirydate: SESSION.expiryDate, strikePrice: String(SESSION.atmStrike || 24500), optionType: 'CE' }) });
        const json = await res.json();
        if (!json.status || !json.data) { log('warn', 'OI: ' + (json.message || 'empty')); return; }
        parseAndUpdateOI(json.data);
        document.getElementById('rest-badge').className = 'db-badge badge-rest'; document.getElementById('rest-badge').textContent = 'REST LIVE';
    } catch (e) { log('err', 'OI REST: ' + e.message); document.getElementById('rest-badge').className = 'db-badge badge-err'; }
}

function parseAndUpdateOI(apiData) {
    if (!Array.isArray(apiData)) return;
    const newOI = apiData.map(row => ({ strike: parseInt(row.strikePrice), callOI: parseInt(row.CE?.openInterest || 0) * 50, putOI: parseInt(row.PE?.openInterest || 0) * 50, prevCallOI: 0, prevPutOI: 0 })).filter(r => r.strike > 0).sort((a, b) => a.strike - b.strike);
    newOI.forEach(r => { const old = oiData.find(o => o.strike === r.strike); r.prevCallOI = old ? old.callOI : r.callOI; r.prevPutOI = old ? old.putOI : r.putOI; });
    oiData = newOI; updateHeatmap(); updateMetrics(); updateOIChart();
}

// ── WebSocket ───────────────────────────────────────────────
let ws = null, wsReconnectTimer = null;
async function connectWebSocket() {
    if (SESSION.isMock || !SESSION.jwtToken) return;
    log('info', 'Connecting WebSocket…'); ws = new WebSocket(WS_URL);
    ws.onopen = async () => {
        log('ok', 'WebSocket connected'); document.getElementById('ws-badge').className = 'db-badge badge-live'; document.getElementById('ws-badge').innerHTML = '<span class="dot"></span>WS LIVE';
        if (!instrumentCache) await loadInstrumentMaster();
        if (instrumentCache) {
            const ceT = findOptionTokens(SESSION.indexName, SESSION.expiryDate, STRIKES, 'CE'), peT = findOptionTokens(SESSION.indexName, SESSION.expiryDate, STRIKES, 'PE'), allT = [...Object.values(ceT), ...Object.values(peT)], spotT = SESSION.indexName === 'NIFTY' ? '26000' : '26009';
            ws.send(JSON.stringify({ correlationID: 'auth_' + Date.now(), action: 0, params: { jwttoken: SESSION.jwtToken, feedtoken: SESSION.feedToken, clientcode: SESSION.clientCode } }));
            setTimeout(() => { ws.send(JSON.stringify({ correlationID: 'sub_' + Date.now(), action: 1, params: { mode: 3, tokenList: [{ exchangeType: 1, tokens: [spotT] }, { exchangeType: 2, tokens: allT.slice(0, 50) }] } })); log('ok', `Subscribed ${allT.length} tokens`); }, 800);
        }
    };
    ws.onmessage = async (event) => { try { if (event.data instanceof ArrayBuffer || event.data instanceof Blob) { parseBinaryTick(event.data); } else { const m = JSON.parse(event.data); if (m.type === 'cn_ack') log('ok', 'WS ack'); } } catch (e) { } };
    ws.onclose = (e) => { log('warn', `WS closed (${e.code}). Retry 5s…`); document.getElementById('ws-badge').className = 'db-badge badge-err'; document.getElementById('ws-badge').textContent = 'WS ERR'; wsReconnectTimer = setTimeout(connectWebSocket, 5000); };
    ws.onerror = () => { log('err', 'WebSocket error'); document.getElementById('ws-badge').className = 'db-badge badge-err'; };
}

async function parseBinaryTick(data) {
    const buf = data instanceof Blob ? await data.arrayBuffer() : data; const view = new DataView(buf); if (buf.byteLength < 116) return;
    const readInt64 = (o) => Number(view.getBigInt64(o, false));
    const token = String.fromCharCode(...new Uint8Array(buf, 2, 26)).trim();
    const ltp = readInt64(44) / 100, close = readInt64(76) / 100, qty = readInt64(84), chg = (ltp - close).toFixed(2);
    let symName = token; if (instrumentCache) { const i = instrumentCache.find(x => x.token === token); if (i) symName = i.symbol || i.name + i.expiry + i.strike + i.instrumenttype; }
    addTickRow({ sym: symName, price: ltp.toFixed(2), chg, qty, side: Math.random() > 0.5 ? 'BUY' : 'SELL', time: tickTime() });
    if (token === '26000' || token === '26009') { spotPrice = ltp; updateHeader(); const n = new Date(), l = `${n.getHours().toString().padStart(2, '0')}:${n.getMinutes().toString().padStart(2, '0')}`; priceHistory = [...priceHistory.slice(1), { label: l, price: ltp }]; updatePriceChart(); }
}

// ── Mock Data ───────────────────────────────────────────────
const MOCK_SYMS = ['NF24MAY24500CE', 'NF24MAY24500PE', 'NF24MAY24400CE', 'NF24MAY24600PE', 'NF24MAY24300PE', 'NF24MAY24700CE', 'RIL24MAY3000CE', 'TCS24MAY4200CE', 'HDFCBK24MAY1700CE', 'BNF24MAY52000CE', 'NF24MAY25000CE', 'NF24MAY24000PE'];
function genMockTick() { return { sym: MOCK_SYMS[Math.floor(Math.random() * MOCK_SYMS.length)], price: (80 + Math.random() * 500).toFixed(2), chg: ((Math.random() - 0.5) * 14).toFixed(2), qty: (Math.floor(Math.random() * 10) + 1) * 50, side: Math.random() > 0.48 ? 'BUY' : 'SELL', time: tickTime() }; }
function updateOIFromMock() { oiData = oiData.map(d => ({ ...d, prevCallOI: d.callOI, prevPutOI: d.putOI, callOI: Math.max(500000, d.callOI + Math.round((Math.random() - 0.5) * 80000)), putOI: Math.max(500000, d.putOI + Math.round((Math.random() - 0.5) * 70000)) })); updateHeatmap(); updateMetrics(); updateOIChart(); }

// ── State ───────────────────────────────────────────────────
const OPEN_PRICE = 24450.00;
let STRIKES = [24000, 24100, 24200, 24300, 24400, 24500, 24600, 24700, 24800, 24900, 25000];
let spotPrice = 24482.15, oiData = [], priceHistory = [], totalTicks = 0, ticksThisSec = 0;
let oiChart, priceChart, mockTickTimer, mockOITimer, mockPriceTimer;

// ── Helpers ─────────────────────────────────────────────────
function buildInitialOI() { const ATM = SESSION.atmStrike || 24500; return STRIKES.map(s => { const d = Math.abs(s - ATM) / 100; return { strike: s, callOI: Math.max(600000, Math.round((d > 2 ? 8 + d * 3 : 20 - d * 2.5) * 100000 + Math.random() * 700000)), putOI: Math.max(600000, Math.round((d > 2 ? 6 + d * 2 : 16 - d * 2) * 100000 + Math.random() * 600000)), prevCallOI: 0, prevPutOI: 0 }; }); }
function buildInitialPrice() { const arr = []; let p = OPEN_PRICE; const now = new Date(); for (let i = 59; i >= 0; i--) { p += (Math.random() - 0.48) * 7; const t = new Date(now.getTime() - i * 60000); arr.push({ label: `${t.getHours().toString().padStart(2, '0')}:${t.getMinutes().toString().padStart(2, '0')}`, price: parseFloat(p.toFixed(2)) }); } return arr; }
function fmtOI(n) { return n >= 10000000 ? (n / 10000000).toFixed(2) + ' Cr' : n >= 100000 ? (n / 100000).toFixed(1) + ' L' : (n / 1000).toFixed(0) + ' K'; }
function fmtP(n) { return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function fmtChg(n) { const v = parseFloat(n); return (v >= 0 ? '+' : '') + v.toFixed(2); }
function nowTime() { const n = new Date(); return `${n.getHours().toString().padStart(2, '0')}:${n.getMinutes().toString().padStart(2, '0')}:${n.getSeconds().toString().padStart(2, '0')}`; }
function tickTime() { const n = new Date(); return `${n.getHours().toString().padStart(2, '0')}:${n.getMinutes().toString().padStart(2, '0')}:${n.getSeconds().toString().padStart(2, '0')}.${n.getMilliseconds().toString().padStart(3, '0').slice(0, 2)}`; }

// ── UI Updates ──────────────────────────────────────────────
function updateHeader() { const chg = (spotPrice - OPEN_PRICE).toFixed(2), pct = ((spotPrice - OPEN_PRICE) / OPEN_PRICE * 100).toFixed(2), pos = parseFloat(chg) >= 0; document.getElementById('spot-price').textContent = fmtP(spotPrice); const el = document.getElementById('spot-chg'); el.textContent = `${pos ? '▲' : '▼'} ${Math.abs(chg)} (${Math.abs(pct)}%)`; el.className = 'spot-chg ' + (pos ? 'chg-pos' : 'chg-neg'); }

function updateMetrics() { const tC = oiData.reduce((s, d) => s + d.callOI, 0), tP = oiData.reduce((s, d) => s + d.putOI, 0), pcr = tP / tC, mp = oiData.reduce((b, d) => d.callOI + d.putOI > b.v ? { s: d.strike, v: d.callOI + d.putOI } : b, { s: 24500, v: 0 }); document.getElementById('total-call').textContent = fmtOI(tC); document.getElementById('total-put').textContent = fmtOI(tP); document.getElementById('pcr-val').textContent = pcr.toFixed(2); document.getElementById('max-pain').textContent = mp.s.toLocaleString('en-IN'); document.getElementById('pcr-lbl').textContent = pcr > 1.2 ? '🟢 Bullish Bias' : pcr < 0.8 ? '🔴 Bearish Bias' : '⚪ Neutral'; document.getElementById('bot-atm').textContent = (SESSION.atmStrike || 24500).toLocaleString('en-IN'); }

function updateHeatmap() { const mC = Math.max(...oiData.map(d => d.callOI)), mP = Math.max(...oiData.map(d => d.putOI)), ATM = SESSION.atmStrike || 24500; document.getElementById('oi-heatmap').innerHTML = oiData.map(d => { const cw = Math.round((d.callOI / mC) * 100), pw = Math.round((d.putOI / mP) * 100), cd = d.callOI - d.prevCallOI, pd = d.putOI - d.prevPutOI, isATM = d.strike === ATM; return `<div class="oi-row"><div class="oi-call-side"><span class="oi-chg ${cd >= 0 ? 'td-pos' : 'td-neg'}">${fmtChg(cd / 1000)}K</span><span class="oi-num oi-num-r">${fmtOI(d.callOI)}</span><div class="oi-bar-wrap-c"><div class="oi-bar-c" style="width:${cw}px"></div></div></div><div class="oi-strike${isATM ? ' atm' : ''}">${d.strike.toLocaleString('en-IN')}</div><div class="oi-put-side"><div class="oi-bar-wrap-p"><div class="oi-bar-p" style="width:${pw}px"></div></div><span class="oi-num">${fmtOI(d.putOI)}</span><span class="oi-chg ${pd >= 0 ? 'td-pos' : 'td-neg'}">${fmtChg(pd / 1000)}K</span></div></div>`; }).join(''); }

function addTickRow(tick) { const tbody = document.getElementById('tick-body'), isBuy = tick.side === 'BUY', cV = parseFloat(tick.chg); const tr = document.createElement('tr'); tr.className = 'tick-new'; tr.innerHTML = `<td class="td-time">${tick.time}</td><td class="td-sym" title="${tick.sym}">${tick.sym}</td><td class="td-price">${tick.price}</td><td class="${cV >= 0 ? 'td-pos' : 'td-neg'}">${fmtChg(tick.chg)}</td><td style="color:var(--db-text2)">${Number(tick.qty).toLocaleString('en-IN')}</td><td><span class="${isBuy ? 'side-buy' : 'side-sell'}">${tick.side}</span></td>`; tbody.insertBefore(tr, tbody.firstChild); while (tbody.children.length > 25) tbody.removeChild(tbody.lastChild); totalTicks++; ticksThisSec++; document.getElementById('tick-feed-count').textContent = totalTicks.toLocaleString('en-IN') + ' ticks'; document.getElementById('tick-total').textContent = totalTicks + ' total'; }

// ── Charts ──────────────────────────────────────────────────
function initCharts() {
    const gc = 'rgba(255,255,255,0.06)', tc = '#888888', bf = { family: "'JetBrains Mono',monospace", size: 10 };
    const tip = { backgroundColor: '#1A1A1A', borderColor: '#2A2A2A', borderWidth: 1, titleFont: bf, bodyFont: bf, titleColor: '#FFFFFF', bodyColor: '#CCCCCC' };
    oiChart = new Chart(document.getElementById('oi-chart'), { type: 'bar', data: { labels: STRIKES.map(s => s.toLocaleString('en-IN')), datasets: [{ label: 'Call OI', data: oiData.map(d => Math.round(d.callOI / 1000)), backgroundColor: 'rgba(239,68,68,0.8)', borderRadius: 3, borderSkipped: false }, { label: 'Put OI', data: oiData.map(d => Math.round(d.putOI / 1000)), backgroundColor: 'rgba(16,185,129,0.8)', borderRadius: 3, borderSkipped: false }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { ...tip, callbacks: { label: c => ` ${c.dataset.label}: ${(c.raw * 1000).toLocaleString('en-IN')}` } } }, scales: { x: { grid: { color: gc }, ticks: { color: tc, font: bf, maxRotation: 35 } }, y: { grid: { color: gc }, ticks: { color: tc, font: bf, callback: v => v + 'K' } } } } });
    priceChart = new Chart(document.getElementById('price-chart'), { type: 'line', data: { labels: priceHistory.map(d => d.label), datasets: [{ label: 'NIFTY', data: priceHistory.map(d => d.price), borderColor: '#BFF549', backgroundColor: 'rgba(191,245,73,0.07)', borderWidth: 1.5, pointRadius: 0, fill: true, tension: 0.3 }, { label: 'Open', data: Array(priceHistory.length).fill(OPEN_PRICE), borderColor: 'rgba(245,158,11,0.5)', borderDash: [4, 4], borderWidth: 1, pointRadius: 0, fill: false }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { ...tip, callbacks: { label: c => ` ${c.dataset.label}: ${fmtP(c.raw)}` } } }, scales: { x: { grid: { color: gc }, ticks: { color: tc, font: bf, maxTicksLimit: 8 } }, y: { grid: { color: gc }, ticks: { color: tc, font: bf, callback: v => v.toLocaleString('en-IN') } } } } });
}
function updateOIChart() { if (!oiChart) return; oiChart.data.datasets[0].data = oiData.map(d => Math.round(d.callOI / 1000)); oiChart.data.datasets[1].data = oiData.map(d => Math.round(d.putOI / 1000)); oiChart.update('none'); }
function updatePriceChart() { if (!priceChart) return; priceChart.data.labels = priceHistory.map(d => d.label); priceChart.data.datasets[0].data = priceHistory.map(d => d.price); priceChart.data.datasets[1].data = Array(priceHistory.length).fill(OPEN_PRICE); priceChart.update('none'); }

// ── Dashboard Start ─────────────────────────────────────────
function startDashboard() {
    document.getElementById('login-screen').style.display = 'none'; document.getElementById('dashboard-screen').style.display = 'block';
    SESSION.atmStrike = Math.round(spotPrice / 100) * 100;
    const atm = SESSION.atmStrike; STRIKES = [-500, -400, -300, -200, -100, 0, 100, 200, 300, 400, 500].map(o => atm + o);
    oiData = buildInitialOI(); priceHistory = buildInitialPrice();
    for (let i = 0; i < 15; i++) addTickRow(genMockTick());
    updateHeader(); updateMetrics(); updateHeatmap(); initCharts();
    document.getElementById('hdr-index').textContent = SESSION.indexName + ' 50';
    document.getElementById('bot-index').textContent = SESSION.indexName;
    document.getElementById('bot-expiry').textContent = SESSION.expiryDate || '—';
    document.getElementById('open-val').textContent = fmtP(OPEN_PRICE);
    if (SESSION.isMock) {
        document.getElementById('mode-badge').className = 'db-badge badge-mock'; document.getElementById('mode-badge').textContent = '● MOCK';
        document.getElementById('ws-badge').className = 'db-badge badge-mock'; document.getElementById('ws-badge').innerHTML = '<span class="dot"></span>WS SIM';
        document.getElementById('rest-badge').className = 'db-badge badge-mock'; document.getElementById('rest-badge').textContent = 'REST SIM';
        document.getElementById('conn-status').textContent = 'Demo mode — Mock data active';
        mockTickTimer = setInterval(() => addTickRow(genMockTick()), 380);
        mockOITimer = setInterval(updateOIFromMock, 2000);
        mockPriceTimer = setInterval(() => { spotPrice = parseFloat((spotPrice + (Math.random() - 0.49) * 5).toFixed(2)); const n = new Date(), l = `${n.getHours().toString().padStart(2, '0')}:${n.getMinutes().toString().padStart(2, '0')}`; priceHistory = [...priceHistory.slice(1), { label: l, price: spotPrice }]; updateHeader(); updatePriceChart(); }, 900);
    } else {
        document.getElementById('mode-badge').className = 'db-badge badge-live'; document.getElementById('mode-badge').innerHTML = '<span class="dot"></span>LIVE';
        document.getElementById('conn-status').textContent = 'Connected as ' + SESSION.clientCode;
        connectWebSocket(); fetchOptionChainOI(); setInterval(fetchOptionChainOI, 2000); setInterval(refreshToken, 55 * 60 * 1000);
    }
    setInterval(() => document.getElementById('live-clock').textContent = nowTime(), 1000);
    setInterval(() => { document.getElementById('tps-val').textContent = ticksThisSec; ticksThisSec = 0; }, 1000);
    document.getElementById('live-clock').textContent = nowTime();
    document.getElementById('conn-log').style.display = 'block';
}

// ── Mock / Auth / Log Utilities ─────────────────────────────
function startMockMode() { SESSION.isMock = true; SESSION.indexName = (document.getElementById('inp-index').value.trim().toUpperCase() || 'NIFTY'); SESSION.expiryDate = document.getElementById('inp-expiry').value.trim() || '29 May 2025'; SESSION.atmStrike = 24500; log('info', 'Mock mode started'); startDashboard(); }

async function refreshToken() { if (SESSION.isMock) return; try { const r = await fetch(`${API_BASE}/rest/auth/angelbroking/jwt/v1/generateTokens`, { method: 'POST', headers: buildHeaders(SESSION.apiKey, SESSION.jwtToken), body: JSON.stringify({ refreshToken: SESSION.refreshToken }) }); const j = await r.json(); if (j.data?.jwtToken) { SESSION.jwtToken = j.data.jwtToken; SESSION.refreshToken = j.data.refreshToken; log('ok', 'JWT refreshed'); } } catch (e) { log('err', 'Token refresh: ' + e.message); } }

function doLogout() { if (ws) { ws.close(); ws = null; } clearInterval(mockTickTimer); clearInterval(mockOITimer); clearInterval(mockPriceTimer); clearTimeout(wsReconnectTimer); SESSION = { apiKey: '', clientCode: '', jwtToken: '', feedToken: '', refreshToken: '', expiryDate: '', indexName: 'NIFTY', isMock: false, atmStrike: 0 }; document.getElementById('dashboard-screen').style.display = 'none'; document.getElementById('login-screen').style.display = 'flex'; document.getElementById('conn-log').style.display = 'none'; }

function log(type, msg) { const el = document.getElementById('log-lines'); const line = document.createElement('div'); line.className = `log-line log-${type}`; line.textContent = `[${nowTime()}] ${msg}`; el.insertBefore(line, el.firstChild); while (el.children.length > 40) el.removeChild(el.lastChild); }
function toggleLog() { const el = document.getElementById('conn-log'); el.style.display = el.style.display === 'none' ? 'block' : 'none'; }
function showLoginErr(msg) { const el = document.getElementById('login-err'); el.textContent = msg; el.style.display = 'block'; setTimeout(() => el.style.display = 'none', 6000); }
function showSpinner(show) { document.getElementById('login-spinner').style.display = show ? 'block' : 'none'; }

// ── Auto-fill expiry ────────────────────────────────────────
(function () { const d = new Date(); d.setDate(d.getDate() + ((4 - d.getDay() + 7) % 7 || 7)); const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']; document.getElementById('inp-expiry').value = `${d.getDate()} ${m[d.getMonth()]} ${d.getFullYear()}`; })();
