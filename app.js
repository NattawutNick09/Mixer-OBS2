// ============================================
//  OBS Audio Mixer
//  Uses obs-websocket-js v5
// ============================================

const obs = new OBSWebSocket();

let isConnected   = false;
let channels      = [];   // { inputName, inputKind, volumeDb, muted, monitoring }
let vuIntervalId  = null;
let soloedChannel = null; // name of soloed channel (null = none)
const pendingVolumeUpdates = new Map();
const volumeUpdateTimers = new Map();
const VOLUME_UPDATE_INTERVAL_MS = 33;

// =============================================
//  VU METER CONFIG
//  Segments mapped from 0dB (top) to -60dB (bottom)
// =============================================
const VU_SEGMENTS = 24;   // number of LED-style segments per column
// seg-0 = bottom (quietest), seg-23 = top (loudest)
// top  3 segs = red   (0dB ~ -3dB)
// next 4 segs = yellow(-3 ~ -18dB)
// rest 17 segs = green (-18 ~ -60dB)
const SEG_DB_MAX   =   0;
const SEG_DB_MIN   = -60;

function segColor(segIndex) {
    // segIndex 0 = bottom (quiet), VU_SEGMENTS-1 = top (loud)
    const fromTop = VU_SEGMENTS - 1 - segIndex;
    if (fromTop < 3)  return '#e63946'; // red
    if (fromTop < 7)  return '#f5c518'; // yellow
    return '#3cba54'; // green
}

// Convert linear volume (0-1 OBS mul) → dB
function mulToDb(mul) {
    if (mul <= 0) return -Infinity;
    return 20 * Math.log10(mul);
}

// Convert dB → 0-100 fader position (using OBS cubic curve)
// OBS uses cubic scale: position = cuberoot((db + 100) / 100) for the top range
// Simplified: map -60..0 dB linearly to 0..100 for our purposes
function dbToFader(db) {
    if (db <= SEG_DB_MIN) return 0;
    if (db >= SEG_DB_MAX) return 100;
    // Use OBS-style exponential mapping
    return Math.round(((db - SEG_DB_MIN) / (SEG_DB_MAX - SEG_DB_MIN)) * 100);
}

function faderToDb(pos) {
    // pos 0-100 → dB
    return SEG_DB_MIN + (pos / 100) * (SEG_DB_MAX - SEG_DB_MIN);
}

// Convert dB → multiplier
function dbToMul(db) {
    if (!isFinite(db) || db <= -100) return 0;
    return Math.pow(10, db / 20);
}

// ============================================
//  OBS WS5 Event Subscription Flags
// ============================================
// Must explicitly request InputVolumeMeters (0x10000) on connect
const OBS_EVENT_SUBS =
    (1 << 0)  |  // General
    (1 << 1)  |  // Config
    (1 << 2)  |  // Scenes
    (1 << 3)  |  // Inputs
    (1 << 4)  |  // Transitions
    (1 << 5)  |  // Filters
    (1 << 6)  |  // Outputs
    (1 << 7)  |  // SceneItems
    (1 << 8)  |  // MediaInputs
    (1 << 16);   // InputVolumeMeters ← key flag for VU meters

// ============================================
//  CONNECTION
// ============================================

async function toggleConnect() {
    if (isConnected) {
        await disconnectOBS();
    } else {
        await connectOBS();
    }
}

async function connectOBS() {
    const host = document.getElementById('ws-host').value.trim() || '127.0.0.1';
    const port = document.getElementById('ws-port').value.trim() || '4455';
    const pass = document.getElementById('ws-pass').value.trim();
    const url  = `ws://${host}:${port}`;

    setStatus('connecting');

    try {
        await obs.connect(url, pass || undefined, {
            eventSubscriptions: OBS_EVENT_SUBS
        });
        console.log('[OBS Mixer] Connected! eventSubscriptions =', OBS_EVENT_SUBS, '(0x' + OBS_EVENT_SUBS.toString(16) + ')');
        setStatus('connected');
        await loadInputs();
        startVuPolling();
    } catch (e) {
        console.error('OBS Connect Error:', e);
        setStatus('disconnected');

        // Provide detailed error message
        let msg = `เชื่อมต่อไม่สำเร็จ\n\n`;
        const errMsg = (e.message || String(e)).toLowerCase();

        if (errMsg.includes('insecure') || errMsg.includes('mixed') || errMsg.includes('blocked')) {
            msg += `🔒 Browser บล็อก WebSocket (ws://) เนื่องจากความปลอดภัย\n\n`;
            msg += `วิธีแก้: เปิดหน้าเว็บผ่าน HTTPS แทน\n`;
            msg += `ใช้ server.py แล้วเปิด https://${host}:8443`;
        } else if (errMsg.includes('timeout') || errMsg.includes('timed out')) {
            msg += `⏱️ หมดเวลา — ตรวจสอบว่า:\n`;
            msg += `• OBS เปิดอยู่บนเครื่อง ${host}\n`;
            msg += `• WebSocket Server เปิดอยู่ (Tools → WebSocket Settings)\n`;
            msg += `• Port ตรงกัน (${port})\n`;
            msg += `• มือถือกับ PC อยู่ WiFi เดียวกัน`;
        } else if (errMsg.includes('refused') || errMsg.includes('failed')) {
            msg += `❌ เชื่อมต่อถูกปฏิเสธ — ตรวจสอบว่า:\n`;
            msg += `• OBS เปิดอยู่\n`;
            msg += `• Tools → WebSocket Settings → Enable ✅\n`;
            msg += `• Port = ${port}\n`;
            msg += `• IP ${host} ถูกต้อง`;
        } else {
            msg += `Error: ${e.message || e}\n\n`;
            msg += `ตรวจสอบ:\n`;
            msg += `• OBS เปิดอยู่ + WebSocket Enable\n`;
            msg += `• IP: ${host}, Port: ${port}\n`;
            msg += `• มือถือกับ PC อยู่ WiFi เดียวกัน`;
        }

        alert(msg);
    }
}

async function disconnectOBS() {
    stopVuPolling();
    clearPendingVolumeUpdates();
    try { await obs.disconnect(); } catch (_) {}
    setStatus('disconnected');
    resetUI();
}

obs.on('ConnectionClosed', () => {
    stopVuPolling();
    clearPendingVolumeUpdates();
    setStatus('disconnected');
    resetUI();
});

// ============================================
//  OBS EVENT LISTENERS (realtime sync)
// ============================================

// Volume changed from OBS side
obs.on('InputVolumeChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.inputName);
    if (!ch) return;
    ch.volumeDb = data.inputVolumeDb;
    updateFaderUI(ch);
});

// Mute toggled from OBS side
obs.on('InputMuteStateChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.inputName);
    if (!ch) return;
    ch.muted = data.inputMuted;
    updateMuteUI(ch);
});

// New input added while connected
obs.on('InputCreated', async () => { await loadInputs(); });
obs.on('InputRemoved', async () => { await loadInputs(); });
obs.on('InputNameChanged', async () => { await loadInputs(); });

// ============================================
//  STATUS UI
// ============================================

function setStatus(state) {
    const dot   = document.getElementById('status-dot');
    const label = document.getElementById('status-label');
    const btn   = document.getElementById('btn-connect');

    dot.className = `status-dot ${state}`;

    if (state === 'connected') {
        isConnected = true;
        label.textContent = 'Connected';
        btn.textContent   = 'Disconnect';
        btn.classList.add('connected');
    } else if (state === 'connecting') {
        isConnected = false;
        label.textContent = 'Connecting...';
        btn.textContent   = 'Cancel';
        btn.classList.remove('connected');
    } else {
        isConnected = false;
        label.textContent = 'Disconnected';
        btn.textContent   = 'Connect';
        btn.classList.remove('connected');
    }
}

function resetUI() {
    channels = [];
    soloedChannel = null;
    document.getElementById('mixer-board').innerHTML = '';
    showState('empty');
}

function showState(state) {
    document.getElementById('empty-state').classList.toggle('hidden', state !== 'empty');
    document.getElementById('mixer-board').classList.toggle('hidden', state !== 'mixer');
    document.getElementById('master-section').classList.toggle('hidden', state !== 'mixer');
}

// ============================================
//  LOAD INPUTS
// ============================================

async function loadInputs() {
    try {
        const { inputs } = await obs.call('GetInputList');

        // Get volume + mute for each input
        const loaded = await Promise.all(
            inputs.map(async (inp) => {
                try {
                    const [volRes, muteRes, monRes] = await Promise.all([
                        obs.call('GetInputVolume',   { inputName: inp.inputName }),
                        obs.call('GetInputMute',     { inputName: inp.inputName }),
                        obs.call('GetInputAudioMonitorType', { inputName: inp.inputName })
                            .catch(() => ({ monitorType: 'none' }))
                    ]);
                    return {
                        inputName:   inp.inputName,
                        inputKind:   inp.inputKind,
                        volumeDb:    volRes.inputVolumeDb,
                        volumeMul:   volRes.inputVolumeMul,
                        muted:       muteRes.inputMuted,
                        monitoring:  monRes.monitorType, // 'none' | 'monitorOnly' | 'monitorAndOutput'
                        vuL:         -Infinity,
                        vuR:         -Infinity,
                    };
                } catch {
                    return null;
                }
            })
        );

        channels = loaded.filter(Boolean);

        if (channels.length === 0) {
            showState('empty');
            return;
        }

        renderMixer();
        showState('mixer');

    } catch (e) {
        console.error('Load inputs error:', e);
    }
}

// ============================================
//  HIDDEN CHANNELS (persisted in localStorage)
// ============================================

let hiddenChannels = new Set(
    JSON.parse(localStorage.getItem('hiddenChannels') || '[]')
);

function saveHiddenChannels() {
    localStorage.setItem('hiddenChannels', JSON.stringify([...hiddenChannels]));
}

function toggleHideChannel(inputName, idx) {
    const strip = document.getElementById(`ch-${idx}`);
    if (!strip) return;

    if (hiddenChannels.has(inputName)) {
        hiddenChannels.delete(inputName);
        strip.classList.remove('ch-hidden');
    } else {
        hiddenChannels.add(inputName);
        strip.classList.add('ch-hidden');
    }
    saveHiddenChannels();
    updateHiddenBadge();
}

function showAllChannels() {
    hiddenChannels.clear();
    saveHiddenChannels();
    document.querySelectorAll('.channel.ch-hidden').forEach(el => el.classList.remove('ch-hidden'));
    updateHiddenBadge();
}

function updateHiddenBadge() {
    let badge = document.getElementById('hidden-badge');
    const count = hiddenChannels.size;

    if (count === 0) {
        if (badge) badge.remove();
        return;
    }

    if (!badge) {
        badge = document.createElement('button');
        badge.id = 'hidden-badge';
        badge.className = 'hidden-badge';
        badge.onclick = showAllChannels;
        document.querySelector('.topbar-right').prepend(badge);
    }
    badge.innerHTML = `<span class="hb-count">${count}</span> ซ่อนอยู่ — แสดงทั้งหมด`;
}

// ============================================
//  RENDER MIXER
// ============================================

function renderMixer() {
    const board = document.getElementById('mixer-board');
    board.innerHTML = '';

    channels.forEach((ch, idx) => {
        const strip = buildChannelStrip(ch, idx);
        board.appendChild(strip);
    });

    // Apply saved hidden state
    channels.forEach((ch, idx) => {
        if (hiddenChannels.has(ch.inputName)) {
            document.getElementById(`ch-${idx}`)?.classList.add('ch-hidden');
        }
    });
    updateHiddenBadge();

    // After all strips are in DOM, size each fader correctly
    requestAnimationFrame(() => {
        channels.forEach((_, idx) => initFaderSize(idx));
    });
}

// Re-init on window resize
window.addEventListener('resize', () => {
    if (!isConnected) return;
    channels.forEach((_, idx) => initFaderSize(idx));
});

function buildChannelStrip(ch, idx) {
    const id        = `ch-${idx}`;
    const dbDisplay = isFinite(ch.volumeDb) ? `${ch.volumeDb.toFixed(1)} dB` : '-inf dB';
    const faderVal  = isFinite(ch.volumeDb) ? dbToFader(ch.volumeDb) : 0;
    const isMonitor = ch.monitoring !== 'none';
    const isMuted   = ch.muted;
    const statusText  = isMuted ? 'Muted' : 'Active';
    const statusClass = isMuted ? '' : 'active-status';

    const strip = document.createElement('div');
    strip.className = 'channel';
    strip.id = id;
    strip.setAttribute('data-name', ch.inputName);

    strip.innerHTML = `
        <!-- HEADER -->
        <div class="channel-header" style="position:relative;">
            <div class="channel-status ${statusClass}" id="${id}-status">${statusText}</div>
            <div class="channel-name" title="${escHtml(ch.inputName)}">${escHtml(shortName(ch.inputName))}</div>
            <div class="channel-vol-label" id="${id}-vol">${dbDisplay}</div>
            <button class="btn-hide-ch" onclick="toggleHideChannel('${escHtml(ch.inputName)}', ${idx})" title="ซ่อน channel นี้">✕</button>
        </div>

        <!-- FADER + VU in one track -->
        <div class="fader-vu-area">

            <!-- Single track column: gradient bg + dark overlay + fader -->
            <div class="track-col" id="${id}-track">
                <!-- Dark overlay (covers unlit portion from top) -->
                <div class="vu-dark" id="${id}-vu-dark"></div>
                <!-- Peak hold line -->
                <div class="vu-peak" id="${id}-vu-peak"></div>
                <!-- Unity (0dB) tick -->
                <div class="unity-tick" id="${id}-unity"></div>
                <!-- Fader overlay -->
                <div class="fader-wrap" id="${id}-fwrap">
                    <div class="fader-rotate" id="${id}-frot">
                        <input
                            type="range"
                            class="fader"
                            id="${id}-fader"
                            min="0" max="100" step="0.5"
                            value="${faderVal}"
                            oninput="onFaderInput(this, '${escHtml(ch.inputName)}')"
                            onchange="onFaderChange(this, '${escHtml(ch.inputName)}')"
                        >
                    </div>
                </div>
            </div>

            <!-- dB scale on the right -->
            <div class="db-scale">
                <span>0</span>
                <span>-6</span>
                <span>-12</span>
                <span>-18</span>
                <span>-24</span>
                <span>-30</span>
                <span>-36</span>
                <span>-42</span>
                <span>-48</span>
                <span>-54</span>
                <span>-60</span>
            </div>
        </div>

        <!-- FOOTER -->
        <div class="channel-footer">
            <div class="btn-row">
                <button class="btn-mute ${isMuted ? 'muted' : ''}" id="${id}-mute"
                    onclick="toggleMute('${escHtml(ch.inputName)}', ${idx})"
                    title="Mute">
                    ${isMuted ? '🔇' : '🔊'}
                </button>
            </div>
            <div class="btn-monitor-row">
                <button class="btn-monitor ${isMonitor ? 'active' : ''}" id="${id}-mon"
                    onclick="toggleMonitor('${escHtml(ch.inputName)}', ${idx})"
                    title="Monitor">🎧</button>
            </div>
        </div>
    `;

    return strip;
}

// Called after strip is in DOM — sets fader width to match track height
function initFaderSize(idx) {
    const track = document.getElementById(`ch-${idx}-track`);
    const wrap  = document.getElementById(`ch-${idx}-fwrap`);
    const rot   = document.getElementById(`ch-${idx}-frot`);
    const fdr   = document.getElementById(`ch-${idx}-fader`);
    const unity = document.getElementById(`ch-${idx}-unity`);
    if (!track || !wrap || !rot || !fdr) return;

    const h = track.clientHeight;   // travel = track height
    const w = track.clientWidth;    // knob extent = track width + extra

    // fader input: width = travel (h), height = knob extent (larger than w)
    fdr.style.width  = `${h}px`;
    fdr.style.height = `${w + 28}px`;  // 28px extra so knob extends beyond track
    rot.style.width  = `${h}px`;
    rot.style.height = `${w + 28}px`;

    // Unity tick: 0dB is at faderVal=100 → at TOP of track → bottom = h-1
    if (unity) unity.style.bottom = `${h - 2}px`;
}

function shortName(name) {
    return name.length > 10 ? name.substring(0, 9) + '…' : name;
}

// ============================================
//  FADER CONTROL
// ============================================

// Update the UI immediately and throttle OBS volume updates while dragging.
function onFaderInput(slider, inputName) {
    const db = faderToDb(parseFloat(slider.value));
    const idx = channels.findIndex(c => c.inputName === inputName);
    if (idx === -1) return;
    const id = `ch-${idx}`;
    const dbDisplay = isFinite(db) ? `${db.toFixed(1)} dB` : '-inf dB';
    document.getElementById(`${id}-vol`).textContent = dbDisplay;

    channels[idx].volumeDb = db;
    if (isConnected) queueVolumeUpdate(inputName, db);
}

function queueVolumeUpdate(inputName, db, delay = VOLUME_UPDATE_INTERVAL_MS) {
    pendingVolumeUpdates.set(inputName, db);
    if (volumeUpdateTimers.has(inputName)) return;

    volumeUpdateTimers.set(inputName, setTimeout(async () => {
        volumeUpdateTimers.delete(inputName);
        const latestDb = pendingVolumeUpdates.get(inputName);
        pendingVolumeUpdates.delete(inputName);
        if (latestDb === undefined || !isConnected) return;

        try {
            await obs.call('SetInputVolume', {
                inputName,
                inputVolumeMul: Math.max(0, dbToMul(latestDb))
            });
        } catch (e) {
            console.error('SetInputVolume error:', e);
        }

        if (pendingVolumeUpdates.has(inputName)) {
            queueVolumeUpdate(inputName, pendingVolumeUpdates.get(inputName));
        }
    }, delay));
}

function onFaderChange(slider, inputName) {
    if (!isConnected) return;
    const db = faderToDb(parseFloat(slider.value));
    const timer = volumeUpdateTimers.get(inputName);
    if (timer) {
        clearTimeout(timer);
        volumeUpdateTimers.delete(inputName);
    }
    pendingVolumeUpdates.set(inputName, db);
    queueVolumeUpdate(inputName, db, 0);
}

function clearPendingVolumeUpdates() {
    volumeUpdateTimers.forEach(timer => clearTimeout(timer));
    volumeUpdateTimers.clear();
    pendingVolumeUpdates.clear();
}

// ============================================
//  MUTE CONTROL
// ============================================

async function toggleMute(inputName, idx) {
    if (!isConnected) return;
    const ch = channels[idx];
    if (!ch) return;

    const newMuted = !ch.muted;

    try {
        await obs.call('SetInputMute', { inputName, inputMuted: newMuted });
        ch.muted = newMuted;
        updateMuteUI(ch);
    } catch (e) {
        console.error('SetInputMute error:', e);
    }
}

function updateMuteUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const id = `ch-${idx}`;

    const btn    = document.getElementById(`${id}-mute`);
    const status = document.getElementById(`${id}-status`);
    if (!btn || !status) return;

    if (ch.muted) {
        btn.classList.add('muted');
        btn.textContent = '🔇';
        status.textContent = 'Muted';
        status.classList.remove('active-status');
    } else {
        btn.classList.remove('muted');
        btn.textContent = '🔊';
        status.textContent = 'Active';
        status.classList.add('active-status');
    }
}

function updateFaderUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const id = `ch-${idx}`;

    const fader  = document.getElementById(`${id}-fader`);
    const volLbl = document.getElementById(`${id}-vol`);
    if (!fader || !volLbl) return;

    fader.value = dbToFader(ch.volumeDb);
    const dbDisplay = isFinite(ch.volumeDb) ? `${ch.volumeDb.toFixed(1)} dB` : '-inf dB';
    volLbl.textContent = dbDisplay;
}

// ============================================
//  MONITOR (Headphone) CONTROL
// ============================================

async function toggleMonitor(inputName, idx) {
    if (!isConnected) return;
    const ch = channels[idx];
    if (!ch) return;

    const isNone = ch.monitoring === 'none';
    const newType = isNone ? 'monitorAndOutput' : 'none';

    try {
        await obs.call('SetInputAudioMonitorType', {
            inputName,
            monitorType: newType
        });
        ch.monitoring = newType;

        const id  = `ch-${idx}`;
        const btn = document.getElementById(`${id}-mon`);
        if (btn) btn.classList.toggle('active', newType !== 'none');
    } catch (e) {
        console.error('SetInputAudioMonitorType error:', e);
    }
}

// ============================================
//  VU METER — polling for decay
// ============================================

function stopVuPolling() {
    if (vuIntervalId) {
        clearInterval(vuIntervalId);
        vuIntervalId = null;
    }
}

// pollVu is not needed — OBS pushes InputVolumeMeters automatically
// but we keep the interval to decay VU bars when no audio is playing
const vuDecayRate = 2; // segments per tick to decay

function startVuPolling() {
    if (vuIntervalId) return;
    vuIntervalId = setInterval(() => {
        // Decay all channels gradually when silent
        channels.forEach((ch, idx) => {
            if (ch.vuL > SEG_DB_MIN) {
                ch.vuL = Math.max(SEG_DB_MIN, ch.vuL - 3);
                ch.vuR = Math.max(SEG_DB_MIN, ch.vuR - 3);
                drawVu(idx, ch.vuL, ch.vuR);
            }
        });
    }, 80);
}

// ============================================
//  VU METER — receive from OBS event
// ============================================

obs.on('InputVolumeMeters', (data) => {
    if (!data || !data.inputs) return;

    data.inputs.forEach(inputData => {
        const ch  = channels.find(c => c.inputName === inputData.inputName);
        if (!ch) return;
        const idx = channels.indexOf(ch);

        /*
         * OBS WS5 InputVolumeMeters format:
         *   inputLevelsMul: [ [magnitude, peak, inputPeak], ... ]  per channel
         *   index 0 = Left channel, index 1 = Right channel (stereo)
         *   values are linear multipliers 0.0 → 1.0
         */
        const rawL = inputData.inputLevelsMul?.[0];
        const rawR = inputData.inputLevelsMul?.[1];

        const mulL = Array.isArray(rawL) ? (rawL[0] ?? 0) : (rawL ?? 0);
        const mulR = Array.isArray(rawR) ? (rawR[0] ?? 0) : (rawR ?? mulL);

        const dbL = mulToDb(mulL);
        const dbR = mulToDb(mulR);

        ch.vuL = dbL;
        ch.vuR = dbR;

        drawVu(idx, dbL, dbR);
    });
});

// Fallback: also try the lower-level 'message' to debug if events arrive
let vuLoggedOnce = false;
obs.on('InputVolumeMeters', () => {
    if (!vuLoggedOnce) {
        console.log('[OBS Mixer] ✅ InputVolumeMeters event received!');
        vuLoggedOnce = true;
    }
});

function drawVu(idx, dbL, dbR) {
    // Use average of L+R for the single combined fill bar
    const dbAvg = (isFinite(dbL) && isFinite(dbR))
        ? Math.max(dbL, dbR)   // show the louder channel
        : (isFinite(dbL) ? dbL : dbR);

    drawVuFill(idx, dbAvg);
}

// Peak hold state per channel index
const peakHoldState = {};  // idx → { pct: 0, timer: null }

function drawVuFill(idx, db) {
    // The track itself contains the green/yellow/red scale.  Reveal that scale
    // by shrinking the black overlay from the bottom as the level rises.
    const darkEl = document.getElementById(`ch-${idx}-vu-dark`);
    const peakEl = document.getElementById(`ch-${idx}-vu-peak`);
    if (!darkEl) return;

    // Map dB → 0-100% height
    const ratio = Math.max(0, Math.min(1, (db - SEG_DB_MIN) / (SEG_DB_MAX - SEG_DB_MIN)));
    const litSegments = Math.ceil(ratio * VU_SEGMENTS);
    const pct = (litSegments / VU_SEGMENTS) * 100;

    darkEl.style.height = `${100 - pct}%`;

    // Peak hold
    if (!peakHoldState[idx]) peakHoldState[idx] = { pct: 0, timer: null };
    const ph = peakHoldState[idx];

    if (pct > ph.pct) {
        ph.pct = pct;
        clearTimeout(ph.timer);
        ph.timer = setTimeout(() => {
            ph.pct = 0;
            if (peakEl) { peakEl.style.bottom = '0%'; peakEl.style.opacity = '0'; }
        }, 1500);
    }

    if (peakEl && ph.pct > 0) {
        peakEl.style.bottom  = `${ph.pct}%`;
        peakEl.style.opacity = '0.85';
    }
}

// ============================================
//  UTILS
// ============================================

function escHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function toggleSettings() {
    alert('Settings — coming soon!');
}

// ============================================
//  AUTO-DETECT HOST IP
// ============================================
// When page is loaded via LAN (not localhost/127.0.0.1),
// pre-fill the host field with the server's IP
// (which is the same as the PC running OBS).

function autoDetectHost() {
    const hostname = window.location.hostname;
    const hostInput = document.getElementById('ws-host');
    if (!hostInput) return;

    // If we're loaded from a LAN IP, use that as the OBS host
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '0.0.0.0') {
        hostInput.value = hostname;
        console.log('[OBS Mixer] Auto-detected OBS host:', hostname);
    }
}

// ============================================
//  QR CODE / SHARE
// ============================================

function showShareQR() {
    const modal = document.getElementById('share-modal');
    if (!modal) return;
    modal.classList.remove('hidden');

    const pageUrl = window.location.href;
    const urlEl   = document.getElementById('share-url');
    urlEl.textContent = pageUrl;

    // Generate QR code
    const canvas = document.getElementById('qr-canvas');
    if (typeof QRCode !== 'undefined' && canvas) {
        // qrcodejs uses a div target, let's use a wrapper
        canvas.innerHTML = '';
        new QRCode(canvas, {
            text: pageUrl,
            width: 200,
            height: 200,
            colorDark: '#ffffff',
            colorLight: '#1a1a1a',
            correctLevel: QRCode.CorrectLevel.M
        });
    }
}

function closeShareModal(e) {
    document.getElementById('share-modal')?.classList.add('hidden');
}

// Allow Enter key to connect
document.addEventListener('DOMContentLoaded', () => {
    ['ws-host','ws-port','ws-pass'].forEach(id => {
        document.getElementById(id)?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') toggleConnect();
        });
    });

    // Auto-fill host from page URL
    autoDetectHost();
});
