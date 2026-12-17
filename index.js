// TowerMeta Game - online sunucu (oda yonetimi + mesaj aktarimi)
// Sunucu oyunu simule ETMEZ: oda/slot/renk/nick durumunu tutar, kurucunun (host) mesajlarini herkese,
// istemcilerin komutlarini kurucuya iletir. Bu sayede 512 MB ucretsiz Render planinda cok az kaynak kullanir.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_ROOMS = 200;
const rooms = new Map();            // code -> room

function code() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let t = 0; t < 50; t++) {
    let c = ''; for (let i = 0; i < 5; i++) c += A[Math.floor(Math.random() * A.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const clean = (s, n = 14) => String(s || '').replace(/[|;,\n\r]/g, ' ').trim().slice(0, n) || 'Player';

function stateMsg(r) {
  const sl = r.slots.map(s => `${s.kind},${s.ws ? s.nick : ''},${s.color}`).join(';');
  return `state|${r.teams}|${r.map}|${r.diff}|${r.seed}|${sl}`;
}
function send(ws, m) { if (ws && ws.readyState === 1) ws.send(m); }
function broadcast(r, m, except) { for (const s of r.slots) if (s.ws && s.ws !== except) send(s.ws, m); }
function pushState(r) { broadcast(r, stateMsg(r)); }

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) }));
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

// Render ucretsiz plan bosta uyur; baglantiyi canli tut
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) {} } }, 25000);

wss.on('connection', (ws) => {
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  ws.room = null; ws.slot = -1;

  ws.on('message', (data) => {
    const msg = data.toString();
    const a = msg.indexOf('|');
    const cmd = a < 0 ? msg : msg.slice(0, a);
    const rest = a < 0 ? '' : msg.slice(a + 1);
    const r = ws.room;

    if (cmd === 'create') {
      if (r || rooms.size >= MAX_ROOMS) return send(ws, 'err|server busy');
      const c = code(); if (!c) return send(ws, 'err|no room code');
      const room = { code: c, teams: 2, map: 0, diff: 1, seed: 1 + Math.floor(Math.random() * 99999), started: false, host: 0,
        slots: [0, 1, 2, 3].map(i => ({ kind: i === 0 ? 1 : 0, nick: '', color: i, ws: null })) };
      room.slots[0].ws = ws; room.slots[0].nick = clean(rest);
      rooms.set(c, room); ws.room = room; ws.slot = 0;
      send(ws, `room|${c}|0|1`); pushState(room); return;
    }
    if (cmd === 'join') {
      if (r) return;
      const p = rest.split('|'); const room = rooms.get((p[0] || '').toUpperCase());
      if (!room) return send(ws, 'err|room not found');
      if (room.started) return send(ws, 'err|battle already started');
      const idx = room.slots.findIndex((s, i) => i < room.teams && s.kind === 1 && !s.ws);
      if (idx < 0) return send(ws, 'err|room full (host must open a player slot)');
      const s = room.slots[idx]; s.ws = ws; s.nick = clean(p[1]);
      ws.room = room; ws.slot = idx;
      send(ws, `room|${room.code}|${idx}|0`); pushState(room); return;
    }
    if (!r) return;
    const isHost = ws.slot === r.host;

    switch (cmd) {
      case 'cfg': if (isHost && !r.started) {
        const p = rest.split('|').map(Number);
        r.teams = Math.min(4, Math.max(2, p[0] | 0)); r.map = Math.max(0, p[1] | 0); r.diff = Math.min(2, Math.max(0, p[2] | 0));
        r.seed = 1 + Math.floor(Math.random() * 99999);
        // takim sayisi azalirsa disarida kalan oyuncu slotlari yapay zekaya doner (oyuncu varsa kalir)
        pushState(r);
      } break;
      case 'kind': if (isHost && !r.started) {
        const p = rest.split('|').map(Number); const s = r.slots[p[0]];
        if (s && !s.ws && p[0] !== r.host) { s.kind = p[1] ? 1 : 0; pushState(r); }
      } break;
      case 'color': if (!r.started) {
        const p = rest.split('|').map(Number); const i = p[0] | 0; const s = r.slots[i];
        if (s && (isHost || i === ws.slot)) { s.color = Math.min(3, Math.max(0, p[1] | 0)); pushState(r); }
      } break;
      case 'start': if (isHost && !r.started) {
        r.started = true;
        for (let i = 0; i < 4; i++) if (r.slots[i].kind === 1 && !r.slots[i].ws) r.slots[i].kind = 0;   // bos oyuncu slotlari yapay zeka olur
        pushState(r); broadcast(r, 'start');
      } break;
      case 'g': if (isHost && r.started) broadcast(r, 'g|' + rest, ws); break;                         // host -> herkes
      case 'c': if (!isHost && r.started) send(r.slots[r.host].ws, `c|${ws.slot}|${rest}`); break;      // istemci -> host
    }
  });

  ws.on('close', () => {
    const r = ws.room; if (!r) return;
    const s = r.slots[ws.slot]; if (s && s.ws === ws) { s.ws = null; s.nick = ''; }
    if (ws.slot === r.host) {          // kurucu ayrildi: oda kapanir
      broadcast(r, 'err|host left'); for (const x of r.slots) if (x.ws) { x.ws.room = null; try { x.ws.close(); } catch (e) {} }
      rooms.delete(r.code); return;
    }
    if (r.started) broadcast(r, `left|${ws.slot}`); else { s.kind = s.kind; pushState(r); }
    if (!r.slots.some(x => x.ws)) rooms.delete(r.code);
  });
  ws.on('error', () => {});
});

server.listen(PORT, () => console.log(`TowerMeta Game server listening on :${PORT}`));
