import './styles.css';

const STORAGE_URL_KEY = 'mm_mobile_server_url_v1';
const STORAGE_TOKEN_KEY = 'mm_mobile_token_v1';
const STORAGE_DEV_ID = 'mm_mobile_device_id_v1';
const STORAGE_CACHE_MASTERS = 'mm_mobile_cache_masters_v1';
const STORAGE_CACHE_DASH = 'mm_mobile_cache_dash_v1';

const appEl = document.getElementById('app');
appEl.innerHTML = `<div id="view-root"></div><div id="modal-root"></div>`;
const viewRoot = document.getElementById('view-root');
const modalRoot = document.getElementById('modal-root');

let serverUrl = (localStorage.getItem(STORAGE_URL_KEY) || '').replace(/\/+$/, '');
let authToken = sessionStorage.getItem(STORAGE_TOKEN_KEY) || localStorage.getItem(STORAGE_TOKEN_KEY) || '';
let dashboard = null;
let masters = [];
let activeTab = 'machines';
let sse = null;
let sseReconnectTimer = null;
let modalMachineId = null;
let isOfflineMode = false;
let isScanningNetwork = false;

if ('serviceWorker' in navigator && !window.Capacitor) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

try {
  masters = JSON.parse(localStorage.getItem(STORAGE_CACHE_MASTERS) || '[]');
  dashboard = JSON.parse(localStorage.getItem(STORAGE_CACHE_DASH) || 'null');
} catch {}

function getDeviceId() {
  let id = localStorage.getItem(STORAGE_DEV_ID);
  if (!id) {
    id = `mob-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    localStorage.setItem(STORAGE_DEV_ID, id);
  }
  return id;
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function isUserTyping() {
  const tag = document.activeElement?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function toast(msg) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function formatHms(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function computeMachineActiveMs(m) {
  const st = m?.liveState;
  let total = Math.max(0, Number(st?.accumulatedActiveMs) || 0);
  if (st?.activeSessionStartedAt) {
    const startMs = Date.parse(st.activeSessionStartedAt);
    if (Number.isFinite(startMs) && Date.now() > startMs) {
      total += Date.now() - startMs;
    }
  }
  return total;
}

function navSvg(name) {
  const map = {
    machines: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
    devices: '<rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    profiles: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>',
    audit: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  };
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${map[name] || ''}</svg>`;
}

function machineSvg(brand) {
  const accent = brand === 'Doosan' ? '#f97316' : '#dc2626';
  return `<svg width="42" height="32" viewBox="0 0 76 58" fill="none"><rect x="4" y="48" width="68" height="6" rx="2" fill="#1e2430" stroke="#64748b" stroke-width="1.4"/><rect x="6" y="7" width="48" height="41" rx="3" fill="#232936" stroke="#94a3b8" stroke-width="1.5"/><rect x="6" y="7" width="48" height="6" rx="2" fill="${accent}"/><rect x="12" y="17" width="36" height="22" rx="2" fill="#0d131d" stroke="#475569" stroke-width="1.2"/><rect x="57" y="11" width="13" height="34" rx="2" fill="#181c24" stroke="#64748b" stroke-width="1.3"/><rect x="59" y="14" width="9" height="8" rx="1" fill="${accent}"/></svg>`;
}

function forceLogoutLocal(msg) {
  authToken = '';
  modalMachineId = null;
  modalRoot.innerHTML = '';
  sessionStorage.removeItem(STORAGE_TOKEN_KEY);
  localStorage.removeItem(STORAGE_TOKEN_KEY);
  if (sse) {
    sse.close();
    sse = null;
  }
  if (msg) toast(msg);
  render();
}

async function api(path, options = {}) {
  if (!serverUrl) throw new Error('Informe o código do M&M.');
  const headers = {
    'Content-Type': 'application/json',
    'X-MM-Device-Id': getDeviceId(),
    'X-MM-Device-Name': /Android/i.test(navigator.userAgent) ? 'M&M Mobile (Android)' : 'M&M Mobile',
    'X-MM-Device-Kind': 'mobile-leader',
    ...(options.headers || {}),
  };
  if (authToken) headers['X-MM-Token'] = authToken;
  const res = await fetch(`${serverUrl}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/auth/verify') {
    forceLogoutLocal(data.error || 'Sessão encerrada.');
    throw new Error(data.error || 'Sessão encerrada.');
  }
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
}

async function probeHealth(url, timeoutMs = 450) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(`${url}/api/health`, { signal: ctrl.signal });
    clearTimeout(t);
    const j = await r.json().catch(() => ({}));
    return j?.ok && j?.app === 'MetalMaker-MM' ? url : null;
  } catch {
    return null;
  }
}

async function autoDiscoverServer(onProgress, deepScan = true) {
  const quick = [];
  if (serverUrl) quick.push(serverUrl);
  if (window.location.hostname && window.location.hostname !== 'localhost') {
    quick.push(`http://${window.location.hostname}:3840`);
  }
  quick.push('http://localhost:3840', 'http://127.0.0.1:3840');

  for (const url of [...new Set(quick)]) {
    const hit = await probeHealth(url, 900);
    if (hit) {
      serverUrl = hit;
      localStorage.setItem(STORAGE_URL_KEY, serverUrl);
      return true;
    }
  }
  if (!deepScan) return false;

  const prefixes = new Set(['192.168.0', '192.168.1', '192.168.15', '10.0.0', '10.0.1']);
  try {
    const m = serverUrl.match(/https?:\/\/(\d+\.\d+\.\d+)\.\d+/);
    if (m) prefixes.add(m[1]);
  } catch {}

  for (const prefix of prefixes) {
    if (onProgress) onProgress(`Procurando M&M em ${prefix}.1–254...`);
    const ips = [];
    for (let i = 1; i <= 254; i += 1) ips.push(`http://${prefix}.${i}:3840`);
    for (let i = 0; i < ips.length; i += 32) {
      const results = await Promise.all(ips.slice(i, i + 32).map((u) => probeHealth(u, 420)));
      const found = results.find(Boolean);
      if (found) {
        serverUrl = found;
        localStorage.setItem(STORAGE_URL_KEY, serverUrl);
        return true;
      }
    }
  }
  return false;
}

function connectSse() {
  if (sse) sse.close();
  clearTimeout(sseReconnectTimer);
  if (!serverUrl || !authToken) return;
  const devId = encodeURIComponent(getDeviceId());
  const devName = encodeURIComponent(/Android/i.test(navigator.userAgent) ? 'M&M Mobile (Android)' : 'M&M Mobile');
  sse = new EventSource(`${serverUrl}/api/events?deviceId=${devId}&kind=mobile-leader&name=${devName}`);
  sse.onmessage = (ev) => {
    try {
      const parsed = JSON.parse(ev.data || '{}');
      if (parsed.type === 'device-disconnected' && parsed.deviceId === getDeviceId()) {
        forceLogoutLocal('Desconectado pelo PC da Liderança.');
        return;
      }
    } catch {}
    if (authToken) loadDashboard(true).catch(() => {});
  };
  sse.onerror = () => {
    if (sse) {
      sse.close();
      sse = null;
    }
    if (authToken && serverUrl) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = setTimeout(connectSse, 4000);
    }
  };
}

window.addEventListener('pagehide', () => {
  if (sse) {
    sse.close();
    sse = null;
  }
});

async function loadMasters() {
  const data = await api('/api/auth/masters');
  masters = data.masters || [];
  localStorage.setItem(STORAGE_CACHE_MASTERS, JSON.stringify(masters));
}

async function loadDashboard(silent = false) {
  try {
    dashboard = await api('/api/dashboard');
    isOfflineMode = false;
    localStorage.setItem(STORAGE_CACHE_DASH, JSON.stringify(dashboard));
    // [CUIDADO]: Nunca re-renderiza enquanto o usuário está digitando ou com modal aberto (evita teclado fechar!)
    if (!silent || (!modalMachineId && !isUserTyping())) {
      render();
    }
  } catch {
    if (!authToken) return;
    isOfflineMode = true;
    if (!silent) {
      render();
      toast('Modo Offline: exibindo últimos dados salvos.');
    }
  }
}

setInterval(() => {
  if (authToken && serverUrl) {
    api('/api/devices/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: getDeviceId(),
        kind: 'mobile-leader',
        name: /Android/i.test(navigator.userAgent) ? 'M&M Mobile (Android)' : 'M&M Mobile',
      }),
    }).catch(() => {});
  }
}, 15000);

setInterval(() => {
  if (!dashboard || activeTab !== 'machines') return;
  Object.values(dashboard.machines || {}).forEach((m) => {
    const el = document.querySelector(`[data-clock="${CSS.escape(m.id)}"]`);
    if (el) el.textContent = formatHms(computeMachineActiveMs(m));
  });
}, 1000);

function decodeMmCode(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  const m = clean.match(/^(?:MM-)?([0-9A-Z]{4})-?([0-9A-Z]{3})(?::(\d{1,5}))?$/);
  if (!m) return '';
  const num = parseInt(m[1] + m[2], 36);
  if (!Number.isFinite(num) || num < 0 || num > 0xffffffff) return '';
  const ip = [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
  const port = m[3] || '3840';
  return `http://${ip}:${port}`;
}

function normalizeServerUrl(raw) {
  const decoded = decodeMmCode(raw);
  if (decoded) return decoded;
  let u = String(raw || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  try {
    const parsed = new URL(u);
    if (!parsed.port) parsed.port = '3840';
    return parsed.origin;
  } catch {
    return u;
  }
}

function renderConnectScreen() {
  modalRoot.innerHTML = '';
  viewRoot.innerHTML = `
    <div class="shell">
      <div class="card" style="margin-top:24px; text-align:center;">
        <img src="./icons/icon-192.png" alt="M&M" style="width:76px; height:76px; border-radius:18px; margin-bottom:10px; border:1px solid var(--border-strong);" />
        <h2 style="margin:0 0 6px;">M&amp;M Mobile</h2>
        <p style="margin:0 0 18px; color:var(--muted); font-size:14px;">
          Digite o <b>Código</b> exibido no topo do MetalMaker do PC (funciona 100% offline na rede da fábrica).
        </p>

        <form id="conn-form" style="display:flex; flex-direction:column; gap:10px; text-align:left;">
          <label style="font-size:12px; color:var(--muted); font-weight:700;">CÓDIGO DA CENTRAL M&amp;M (OU IP)</label>
          <input id="inp-url" class="input" type="text" value="${esc(serverUrl)}" placeholder="Ex: MM-1HGE-0YZ" required style="text-transform:uppercase; font-family:ui-monospace,Consolas,monospace; font-weight:800;" />
          <button type="submit" class="btn btn--primary">Conectar ao PC</button>
          <button type="button" class="btn" id="btn-scan">Buscar Automático na Rede</button>
          <div id="scan-status" style="font-size:12px; color:var(--muted); text-align:center; min-height:16px;"></div>
        </form>
      </div>
    </div>
  `;

  document.getElementById('conn-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    serverUrl = normalizeServerUrl(document.getElementById('inp-url').value);
    try {
      await loadMasters();
      localStorage.setItem(STORAGE_URL_KEY, serverUrl);
      toast('Conectado ao M&M do PC!');
      render();
    } catch (err) {
      toast(`Sem conexão em ${serverUrl} (${err?.message || 'verifique Firewall/Wi-Fi'})`);
    }
  });

  document.getElementById('btn-scan').addEventListener('click', async () => {
    if (isScanningNetwork) return;
    isScanningNetwork = true;
    const stEl = document.getElementById('scan-status');
    try {
      const ok = await autoDiscoverServer((msg) => {
        if (stEl) stEl.textContent = msg;
      }, true);
      if (ok) {
        await loadMasters();
        toast(`Encontrado: ${serverUrl}`);
        render();
      } else {
        if (stEl) stEl.textContent = 'Não encontrado automaticamente. Digite o Código exibido no M&M do PC.';
        toast('M&M não encontrado na varredura.');
      }
    } catch (err) {
      if (stEl) stEl.textContent = err?.message || 'Erro na busca.';
      toast('Falha ao conectar no M&M encontrado.');
    } finally {
      isScanningNetwork = false;
    }
  });
}

function renderLoginScreen() {
  modalRoot.innerHTML = '';
  viewRoot.innerHTML = `
    <div class="shell">
      <div class="card" style="margin-top:18px;">
        <div class="row" style="margin-bottom:14px;">
          <div>
            <div style="font-weight:800; font-size:18px;">Acesso da Liderança</div>
            <div style="font-size:12px; color:var(--muted);">${esc(serverUrl)}</div>
          </div>
          <button class="btn btn--sm" id="btn-change-ip">Trocar Código</button>
        </div>

        <form id="login-form" style="display:flex; flex-direction:column; gap:10px;">
          <label style="font-size:12px; color:var(--muted); font-weight:700;">PERFIL DE LÍDER</label>
          <select id="sel-master" class="select">
            ${masters.map((m) => `<option value="${esc(m.id)}">${esc(m.displayName)} — ${esc(m.role)}</option>`).join('')}
          </select>
          <label style="font-size:12px; color:var(--muted); font-weight:700;">PIN / SENHA</label>
          <input id="inp-pin" class="input" type="password" inputmode="numeric" placeholder="Digite o PIN do M&M" required />
          <button type="submit" class="btn btn--primary">Entrar no Comando</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('btn-change-ip').addEventListener('click', () => {
    masters = [];
    renderConnectScreen();
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const profileId = document.getElementById('sel-master').value;
      const pin = document.getElementById('inp-pin').value;
      const res = await api('/api/auth/verify', {
        method: 'POST',
        body: JSON.stringify({ profileId, pin, deviceId: getDeviceId() }),
      });
      authToken = res.token;
      sessionStorage.setItem(STORAGE_TOKEN_KEY, authToken);
      localStorage.setItem(STORAGE_TOKEN_KEY, authToken);
      connectSse();
      await loadDashboard();
      toast(`Bem-vindo, ${res.profile.displayName}!`);
    } catch (err) {
      toast(err.message);
    }
  });
}

// [CUIDADO]: Modal renderizado em #modal-root isolado para o teclado nunca fechar durante SSE!
function openPopupModal(machineId) {
  modalMachineId = machineId;
  const m = dashboard?.machines?.[machineId];
  if (!m) return;
  modalRoot.innerHTML = `
    <div class="modal-bg" id="modal-bg">
      <div class="modal">
        <div class="row" style="margin-bottom:12px;">
          <strong style="font-size:17px;">Enviar Pop-up para ${esc(m.name)}</strong>
          <button type="button" class="btn btn--sm" id="btn-close-modal">Fechar</button>
        </div>
        <form id="modal-form" style="display:flex; flex-direction:column; gap:10px;">
          <select name="type" class="select">
            <option value="notice">Recado / Comunicado</option>
            <option value="warning">Advertência Urgente</option>
          </select>
          <input name="title" class="input" type="text" placeholder="Título do aviso..." required />
          <textarea name="body" class="textarea" rows="3" placeholder="Mensagem que saltará na tela da máquina..." required></textarea>
          <button type="submit" class="btn btn--primary">Disparar Pop-up Agora</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('btn-close-modal').addEventListener('click', () => {
    modalMachineId = null;
    modalRoot.innerHTML = '';
    loadDashboard(true);
  });
  document.getElementById('modal-bg').addEventListener('click', (e) => {
    if (e.target.id === 'modal-bg') {
      modalMachineId = null;
      modalRoot.innerHTML = '';
      loadDashboard(true);
    }
  });
  document.getElementById('modal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/messages', {
        method: 'POST',
        body: JSON.stringify({
          type: fd.get('type'),
          title: fd.get('title'),
          body: fd.get('body'),
          targetMachines: [modalMachineId],
        }),
      });
      modalMachineId = null;
      modalRoot.innerHTML = '';
      toast('Pop-up disparado ao vivo!');
      loadDashboard(true);
    } catch (err) {
      toast(err.message || 'Erro ao enviar pop-up.');
    }
  });
}

function render() {
  if (!serverUrl || masters.length === 0) {
    renderConnectScreen();
    return;
  }
  if (!authToken || !dashboard) {
    renderLoginScreen();
    return;
  }

  const machines = Object.values(dashboard.machines || {});
  const devices = dashboard.devices || [];
  const profiles = dashboard.profiles || [];
  const audit = (dashboard.unifiedAudit || dashboard.audit || []).slice(0, 40);
  const onlineMachines = machines.filter((m) => m.liveState?.tabletOnline).length;
  const totalParts = machines.reduce((acc, m) => acc + (Number(m.liveState?.cncPartCount) || 0), 0);

  let bodyHtml = '';
  if (activeTab === 'machines') {
    bodyHtml = `
      <div class="kpi-strip">
        <div class="kpi-box">
          <div class="kpi-lbl">Tablets Online</div>
          <div class="kpi-val">${onlineMachines} <span style="font-size:13px;color:var(--muted);">/ ${machines.length}</span></div>
        </div>
        <div class="kpi-box">
          <div class="kpi-lbl">Peças CNC (M30)</div>
          <div class="kpi-val">${totalParts}</div>
        </div>
      </div>
      ${machines.map((m) => {
        const st = m.liveState || {};
        const online = Boolean(st.tabletOnline);
        const cls = m.brand === 'Doosan' ? 'card--doosan' : 'card--haas';
        const occ = Number(st.occupiedTurrets) || 0;
        const tot = Number(st.totalTurrets || m.totalTurrets || m.defaultTurrets) || 1;
        const occPct = Math.min(100, Math.round((occ / tot) * 100));
        return `
          <article class="card ${cls}">
            <div class="row">
              <div style="display:flex; gap:10px; align-items:center;">
                ${machineSvg(m.brand)}
                <div>
                  <div style="font-size:10.5px; color:var(--muted); font-weight:800;">${esc(m.brand)} • ${tot} TORRES</div>
                  <div style="font-size:18px; font-weight:800;">${esc(m.name)}</div>
                </div>
              </div>
              <span class="pill ${online ? 'pill--ok' : 'pill--off'}">${online ? 'ONLINE' : 'OFFLINE'}</span>
            </div>

            <div class="clock-box">
              <div>
                <div style="font-size:10px; color:var(--muted); font-weight:700;">TEMPO ATIVO</div>
                <div class="clock-val" data-clock="${esc(m.id)}">${formatHms(computeMachineActiveMs(m))}</div>
              </div>
              <span class="pill ${st.activeSessionStartedAt ? 'pill--ok' : 'pill--off'}">${st.activeSessionStartedAt ? 'CONTANDO' : 'AGUARDANDO'}</span>
            </div>

            <div class="occ-track"><div class="occ-fill" style="width:${occPct}%;"></div></div>

            <div style="font-size:13px; color:var(--muted); margin-bottom:10px;">
              Operador: <b style="color:#fff;">${esc(st.operator?.name || 'Nenhum')}</b> •
              Ocupação: <b style="color:#fff;">${occ}/${tot}</b> •
              Peças: <b style="color:#fff;">${st.cncPartCount || 0}</b>
            </div>

            <div class="grid-2">
              <button class="btn btn--primary btn--sm" data-popup="${esc(m.id)}">Enviar Pop-up</button>
              <button class="btn btn--sm" data-m30="${esc(m.id)}">+1 M30</button>
            </div>
          </article>
        `;
      }).join('')}
    `;
  } else if (activeTab === 'devices') {
    bodyHtml = `
      <div class="card">
        <div class="row">
          <div>
            <strong>Dispositivos Conectados (${devices.filter((d) => d.online).length} online)</strong>
            <div style="font-size:12px; color:var(--muted);">Tablets CNC, celulares e PCs ligados ao M&amp;M</div>
          </div>
          <button class="btn btn--sm" id="btn-ref-dev">Atualizar</button>
        </div>
      </div>
      ${devices.map((d) => `
        <div class="card">
          <div class="row" style="margin-bottom:6px;">
            <strong>${esc(d.name)}</strong>
            <span class="pill ${d.online ? 'pill--ok' : 'pill--off'}">${d.online ? 'ONLINE' : 'OFFLINE'}</span>
          </div>
          <div style="font-size:12px; color:var(--muted); margin-bottom:10px;">
            IP: <b style="color:#fff;">${esc(d.ip)}</b> • ${esc(d.platform)}<br/>
            Usuário: <b style="color:#fff;">${esc(d.kind === 'tablet-cnc' ? d.operator : d.profileName)}</b> • Sinal há ${d.secondsAgo}s
          </div>
          ${d.online && d.id !== getDeviceId() ? `
            <button class="btn btn--danger btn--sm" style="width:100%;" data-dev-kick="${esc(d.id)}" data-dev-name="${esc(d.name)}">Desconectar Dispositivo</button>
          ` : ''}
        </div>
      `).join('')}
    `;
  } else if (activeTab === 'profiles') {
    bodyHtml = `
      <div class="card">
        <strong style="display:block; margin-bottom:10px;">Novo Perfil de Sistema (Salva direto no PC)</strong>
        <form id="prof-form" style="display:flex; flex-direction:column; gap:8px;">
          <input name="name" class="input" type="text" placeholder="Nome (ex: Manutenção)" required />
          <input name="role" class="input" type="text" placeholder="Cargo (ex: Equipe Técnica)" />
          <input name="pin" class="input" type="password" inputmode="numeric" placeholder="PIN (ex: 30001)" required />
          <button type="submit" class="btn btn--primary">Criar e Enviar aos Tablets</button>
        </form>
      </div>
      ${profiles.map((p) => `
        <div class="card">
          <div class="row">
            <div>
              <strong>${esc(p.displayName)}</strong>
              <div style="font-size:12px; color:var(--muted);">${esc(p.role)} • ${(p.machines || []).join(', ')}</div>
            </div>
            ${!p.isMaster ? `<button class="btn btn--danger btn--sm" data-del-prof="${esc(p.id)}">Excluir</button>` : '<span class="pill">Master</span>'}
          </div>
        </div>
      `).join('')}
    `;
  } else if (activeTab === 'audit') {
    bodyHtml = audit.length === 0 ? '<div class="card" style="color:var(--muted);text-align:center;">Nenhum evento registrado ainda.</div>' : audit.map((a) => `
      <div class="card" style="padding:10px 12px;">
        <div class="row" style="font-size:12px; margin-bottom:4px;">
          <b>${esc(a.action)}</b>
          <span style="color:var(--muted);">${new Date(a.timestamp || a.at || Date.now()).toLocaleTimeString('pt-BR')}</span>
        </div>
        <div style="font-size:12px; color:var(--muted);">${esc(a.target)} — ${esc(a.details || '')}</div>
      </div>
    `).join('');
  }

  viewRoot.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <img src="./icons/icon-192.png" alt="M&M" />
          <div>
            <div class="brand-t">M&amp;M MOBILE ${isOfflineMode ? '<span class="pill pill--warn">OFFLINE</span>' : '<span class="pill pill--ok">LIVE</span>'}</div>
            <div class="brand-s">${esc(serverUrl)}</div>
          </div>
        </div>
        <button class="btn btn--sm" id="btn-logout">Logoff</button>
      </header>
      ${bodyHtml}
    </div>
    <nav class="bnav">
      <button class="bnav__btn ${activeTab === 'machines' ? 'bnav__btn--active' : ''}" data-tab="machines">${navSvg('machines')}<span>Máquinas</span></button>
      <button class="bnav__btn ${activeTab === 'devices' ? 'bnav__btn--active' : ''}" data-tab="devices">${navSvg('devices')}<span>Dispositivos</span></button>
      <button class="bnav__btn ${activeTab === 'profiles' ? 'bnav__btn--active' : ''}" data-tab="profiles">${navSvg('profiles')}<span>Perfis</span></button>
      <button class="bnav__btn ${activeTab === 'audit' ? 'bnav__btn--active' : ''}" data-tab="audit">${navSvg('audit')}<span>Auditoria</span></button>
    </nav>
  `;

  document.getElementById('btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    forceLogoutLocal('Logoff realizado.');
  });

  document.querySelectorAll('[data-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      activeTab = b.dataset.tab;
      render();
    });
  });

  document.querySelectorAll('[data-popup]').forEach((b) => {
    b.addEventListener('click', () => openPopupModal(b.dataset.popup));
  });

  document.querySelectorAll('[data-m30]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api('/api/cnc/telemetry', { method: 'POST', body: JSON.stringify({ machineId: b.dataset.m30, deltaParts: 1 }) });
        toast('+1 peça M30 registrada!');
        loadDashboard(true);
      } catch (err) {
        toast(err.message || 'Erro ao registrar M30.');
      }
    });
  });

  document.getElementById('btn-ref-dev')?.addEventListener('click', () => loadDashboard());
  document.querySelectorAll('[data-dev-kick]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api(`/api/devices/${encodeURIComponent(b.dataset.devKick)}/disconnect`, { method: 'POST' });
        toast(`${b.dataset.devName} desconectado!`);
        loadDashboard(true);
      } catch (err) {
        toast(err.message || 'Erro ao desconectar.');
      }
    });
  });

  document.getElementById('prof-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          role: fd.get('role') || 'Equipe Técnica',
          pin: fd.get('pin'),
          machines: ['doosan', 'haas-1', 'haas-2', 'haas-3'],
          permissions: {},
        }),
      });
      e.target.reset();
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      toast('Perfil criado no PC e enviado aos tablets!');
      await loadDashboard(false);
    } catch (err) {
      toast(err.message || 'Erro ao criar perfil.');
    }
  });

  document.querySelectorAll('[data-del-prof]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api(`/api/profiles/${encodeURIComponent(b.dataset.delProf)}`, { method: 'DELETE' });
        toast('Perfil removido!');
        loadDashboard(true);
      } catch (err) {
        toast(err.message || 'Erro ao remover perfil.');
      }
    });
  });
}

(async function boot() {
  await autoDiscoverServer(null, false);
  if (serverUrl) {
    try { await loadMasters(); } catch {}
  }
  if (authToken && serverUrl) {
    connectSse();
    await loadDashboard(true);
  }
  render();
})();
