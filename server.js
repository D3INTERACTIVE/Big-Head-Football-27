'use strict';
/* Big Head Football 27 - servidor 1 vs 1 y 2 vs 2 AUTORITATIVO.
   La simulación (físicas, balón, goles, habilidades, power-ups, cronómetro) se ejecuta AQUÍ,
   con el MISMO código del juego (public/index.html) dentro de un contexto aislado (vm).
   Los clientes solo envían teclas y reciben instantáneas del estado. */
const path = require('path'), fs = require('fs'), vm = require('vm'), http = require('http');
const express = require('express'), { Server } = require('socket.io');

const lan = process.argv.includes('--lan');
const PORT = process.env.PORT || 3000;
const GRACE = 20000;          // ms para reconectar durante una partida
const LOBBY_TTL = 120000;     // ms máx. en preparación
const STEP = 1000 / 60;       // física a 60 Hz; instantáneas a 30 Hz

/* ---------- código del juego (se carga una vez, se ejecuta una vez por partida) ---------- */
const HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const SCRIPT = new vm.Script(HTML.match(/<script>([\s\S]*?)<\/script>/)[1], { filename: 'game.js' });
const INJECT = new vm.Script(`
var NETIN=[{},{},{},{}];
inp=function(i){return NETIN[i]||{}};
function SNAP(){return JSON.stringify({line,ready:halfReady,left:halfClock,s:state,tm:time,sd:sudden,sc:score.slice(),sh:shake,wd:WD,lg:lowg,
wl:WL.map(function(w){return w?{hp:w.hp}:0}),
p:P.map(function(p){return{x:p.x,y:p.y,vx:p.vx,vy:p.vy,th:p.th,kt:p.kt,d:p.d,hr:p.hr,L:p.L,fo:p.fo,fx:p.fx,fz:p.frz>0?1:0,st:p.stun>0?1:0,ac:p.ac,ao:p.abOn?1:0,ds:p.dash>0?1:0}}),
bl:balls.map(function(b){return{x:b.x,y:b.y,vx:b.vx,vy:b.vy,a:b.a,r:b.r,sk:b.sk||0,hen:b.hen?1:0,sc:b.sc||1,fi:b.fire>0?1:0,re:b.reb>0?1:0,mg:b.mg!=null?1:0,gt:b.gt,sx:b.sx||0}}),
pu:pups.map(function(u){return{x:u.x,y:u.y,k:u.k,t:u.t,l:u.life}})})}
function phase(){return state}
function ended(){return state==='end'}
`, { filename: 'inject.js' });

function createGame(teams,options={}) {
  const noop = () => {};
  const P = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : P), set: () => true, apply: () => P, construct: () => P });
  const ctx = vm.createContext({
    document: P, navigator: {}, localStorage: { getItem: () => null, setItem: noop }, sessionStorage: { getItem: () => null, setItem: noop },
    performance: { now: () => Date.now() }, console: { log: noop, error: noop, warn: noop },
    setTimeout: () => 0, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: noop, addEventListener: noop
  });
  ctx.window = ctx;
  SCRIPT.runInContext(ctx);
  INJECT.runInContext(ctx);
  vm.runInContext('start(2,null,' + JSON.stringify(teams) + ',[1,1],'+JSON.stringify(options)+')', ctx);   // modo 2 = dos humanos
  return ctx;
}

/* ---------- estado del servidor ---------- */
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, pingInterval: 10000, pingTimeout: 15000 });
const cl = new Map();        // cid -> {sock, st:'idle'|'queue'|'room'|'lobby'|'match', room, lobby, mid, idx}
const rooms = new Map();     // code -> {code, host, guest}
const lobbies = new Map();   // id -> {id, pl:[cid,cid], team:[t,t], rdy:[0,0], room, ttl}
const matches = new Map();   // mid -> {id, ctx, pl:[{cid,dc}], teams, tick, acc, over}
let queue = [];

app.get('/health', (q, r) => { r.set('Access-Control-Allow-Origin', '*'); r.set('Cache-Control', 'no-store'); r.json({ ok: true, t: Date.now(), matches: matches.size, online: io.engine.clientsCount }); });
if (lan) {
  let interfaces = {}; try { interfaces = require('os').networkInterfaces() } catch { console.warn('Consulta la IPv4 con ipconfig') }
  const urls = Object.values(interfaces).flat()
    .filter(x => x.family === 'IPv4' && !x.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(x.address))
    .map(x => 'http://' + x.address + ':' + PORT);
  console.log('LAN • Abre esta dirección en ambos dispositivos:', urls.join('  ') || 'http://localhost:' + PORT);
  app.get(['/', '/index.html'], (req,res) => res.set('Cache-Control','no-store').send(
    HTML.replace('const LAN_HOST=null', 'const LAN_HOST=' + JSON.stringify(urls))));
}
app.use(express.static(path.join(__dirname, 'public')));

const rid = () => Math.random().toString(36).slice(2, 10);
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let s; do { s = ''; for (let i = 0; i < 5; i++) s += ALPH[Math.random() * ALPH.length | 0]; } while (rooms.has(s)); return s; }
function send(cid, ev, data) { const c = cl.get(cid); if (c && c.sock && c.sock.connected) c.sock.emit(ev, data); }
function idle(cid) { const c = cl.get(cid); if (c) { c.st = 'idle'; c.room = c.lobby = c.mid = null; } }

/* ---------- emparejamiento rápido ---------- */
function pairUp(){
 queue=queue.filter(id=>cl.get(id)?.sock&&cl.get(id).st==='queue');
 for(const r of rooms.values()){
  if(!r.public||cl.get(r.host)?.st!=='room')continue;
  while(r.players.length<r.cap){
   const i=queue.findIndex(id=>cl.get(id).cap===r.cap);if(i<0)break;
   joinRoom(r,queue.splice(i,1)[0])
  }
 }
 for(const cap of [2,4]){
  const pool=queue.filter(id=>cl.get(id).cap===cap);
  while(pool.length>=cap){
   const group=pool.splice(0,cap);queue=queue.filter(x=>!group.includes(x));newLobby(group,null)
  }
  pool.forEach(id=>send(id,'q:count',{n:pool.length,cap}))
 }
}
function pushRoom(r){
 r.players.forEach((cid,i)=>send(cid,'r:state',{code:r.code,public:r.public,you:i?'guest':'host',n:r.players.length,cap:r.cap,index:i}))
}
function joinRoom(r,cid){
 let c=cl.get(cid);r.players.push(cid);c.st='room';c.room=r.code;
 if(r.public&&r.players.length===r.cap)newLobby(r.players,r.code);else pushRoom(r)
}
function leaveRoom(cid){
 const c=cl.get(cid),r=c&&rooms.get(c.room);if(!r)return idle(cid);
 if(r.host===cid){
  rooms.delete(r.code);for(const x of r.players){if(x!==cid)send(x,'r:closed',{});idle(x)}
 }else{r.players=r.players.filter(x=>x!==cid);idle(cid);pushRoom(r)}
}
function newLobby(players,room){
 const n=players.length;
 if(![2,4].includes(n)||new Set(players).size!==n||!players.every(id=>cl.get(id)?.sock?.connected))return;
 const L={id:rid(),pl:players.slice(),slots:Array(n).fill(0),team:Array(n).fill(null),rdy:Array(n).fill(0),room,ttl:Date.now()+LOBBY_TTL,rules:rooms.get(room)?.rules||{abilities:true,powers:true,rest:true}};
 lobbies.set(L.id,L);
 L.pl.forEach((cid,i)=>{const c=cl.get(cid);c.st='lobby';c.lobby=L.id;c.idx=i;send(cid,'prep',{you:i,room:!!room,rules:L.rules,cap:n})})
}
function lobbyView(L) { L.pl.forEach(cid => send(cid, 'p:state', { team: L.team, slots:L.slots, rdy: L.rdy })); }
function dropLobby(id, who, why) {
  const L = lobbies.get(id); if (!L) return; lobbies.delete(id);
  L.pl.forEach(cid => { if (cid !== who) send(cid, 'p:left', { why }); idle(cid); });
  if (L.room) rooms.delete(L.room);
}

/* ---------- partidas ---------- */
function startMatch(L) {
  if(!lobbies.has(L.id)||L.pl.length!==(rooms.get(L.room)?.cap||L.pl.length)||!L.rdy.every(Boolean)||!L.pl.every(x=>cl.get(x)?.sock?.connected&&cl.get(x).lobby===L.id))return;
  if (rooms.get(L.room)?.direct) {
    if (L.direct) return;
    L.direct = true; L.open = [false,false]; L.sent=[false,false]; L.ttl=Date.now()+25000;
    L.pl.forEach((cid,you)=>send(cid,'lan:setup',{you,teams:L.team,rules:L.rules,slots:L.slots}));
    return;
  }
  lobbies.delete(L.id); if (L.room) rooms.delete(L.room);
  const teams = L.team.slice(), m = { id: rid(), ctx: createGame(teams,{rules:L.rules,slots:L.slots,duo:teams.length===4,four:teams.length===4}),rules:L.rules,slots:L.slots, pl: L.pl.map(cid => ({ cid, dc: null })), teams, tick: 0, acc: 0, over: false };
  matches.set(m.id, m);
  m.pl.forEach((p, i) => { const c = cl.get(p.cid); c.st = 'match'; c.mid = m.id; c.idx = i; c.lobby = c.room = null; if (c.sock) c.sock.join(m.id); send(p.cid, 'm:start', { mid: m.id, you: i, teams, rules:m.rules,slots:m.slots }); });
}
function notifyPeer(m){m.pl.forEach((p,i)=>send(p.cid,'m:peer',{left:Math.max(0,...m.pl.map((q,j)=>i!==j&&q.dc?GRACE-(Date.now()-q.dc):0))}))}
function endMatch(m, winner, reason) {
  if (m.over) return; m.over = true;
  let sc = [0, 0]; try { sc = JSON.parse(m.ctx.SNAP()).sc; } catch (e) {}
  if (winner == null) winner = sc[0] > sc[1] ? 0 : sc[1] > sc[0] ? 1 : -1;
  m.pl.forEach((p, i) => { send(p.cid, 'm:end', { sc, winner, reason, you: i }); idle(p.cid); const c = cl.get(p.cid); if (c && c.sock) c.sock.leave(m.id); });
  matches.delete(m.id);
}
let last = Date.now();
setInterval(() => {                                   // bucle de física (60 Hz fijo, con recuperación limitada)
  const n = Date.now(), el = n - last; last = n;
  for (const m of matches.values()) {
    if (m.over) continue;
    m.acc += el; let k = 0;
    while (m.acc >= STEP && k < 4) {
      m.acc -= STEP; k++;
      try { m.ctx.step(1 / 60); } catch (e) { console.error('step error', e); endMatch(m, null, 'error'); break; }
      if (m.ctx.ended()) { endMatch(m, null, 'time'); break; }
      if(++m.tick%(lan?1:2)===0){
        const snap=m.ctx.SNAP(),phase=m.ctx.phase();
        if(phase!==m.phase){m.phase=phase;io.to(m.id).emit('s',snap)}
        else io.to(m.id).volatile.emit('s',snap)
      }
    }
    if (k >= 4) m.acc = 0;
  }
}, 8);
setInterval(() => {                                   // limpieza: desconexiones, preparación caducada, salas huérfanas
  const n = Date.now();
  for (const m of matches.values()) if (!m.over) m.pl.forEach((p, i) => { if (p.dc && n - p.dc > GRACE) endMatch(m, 1 - (i%2), 'abandon'); });
  for (const L of lobbies.values()) if (n > L.ttl) dropLobby(L.id, null, 'timeout');
  for (const r of rooms.values()) { const h = cl.get(r.host); if(h?.st==='room'&&!h.sock)leaveRoom(r.host); }
}, 1000);

/* ---------- sockets ---------- */
io.on('connection', sock => {
  let cid = null, cnt = 0, t0 = Date.now();
  const me = () => (cid ? cl.get(cid) : null);
  const mt = () => { const c = me(); const m = c && c.st === 'match' && matches.get(c.mid); return m && !m.over ? { m, idx: c.idx } : null; };
  sock.onAny(() => { const n = Date.now(); if (n - t0 > 1000) { t0 = n; cnt = 0; } if (++cnt > 300) sock.disconnect(true); });   // anti-flood

  sock.on('hello', d => {
    if (cid || !d || typeof d.cid !== 'string' || d.cid.length < 8 || d.cid.length > 64) return sock.emit('err', 'bad_hello');
    cid = d.cid; let c = cl.get(cid);
    if (c && c.sock && c.sock !== sock && c.sock.connected) { c.sock.emit('dup'); c.sock.disconnect(true); }   // jugador duplicado: manda la última conexión
    if (!c) { c = { st: 'idle' }; cl.set(cid, c); }
    c.sock = sock; sock.emit('ready', { t: Date.now(), resuming: c.st === 'match' && matches.has(c.mid) });
    if (c.st === 'match') {
      const m = matches.get(c.mid);
      if (m && !m.over) { m.pl[c.idx].dc = null; sock.join(m.id); sock.emit('m:resume', { mid: m.id, you: c.idx, teams: m.teams,rules:m.rules,slots:m.slots }); notifyPeer(m); } else idle(cid);
    }
  });
  sock.on('pg', (t, cb) => { if (typeof cb === 'function') cb(t); });

  sock.on('q:join', opts => { const c = me(); if (!c) return; if (c.st !== 'idle') return sock.emit('err', 'busy'); c.cap=opts?.duo===true?4:2;c.st = 'queue'; queue.push(cid); sock.emit('q:ok'); pairUp(); });
  sock.on('q:cancel', () => { const c = me(); if (c && c.st === 'queue') { queue = queue.filter(x => x !== cid); c.st = 'idle';pairUp(); } });

  sock.on('r:create', (opts) => {
    const c = me(); if (!c) return; if (c.st !== 'idle') return sock.emit('err', 'busy');
    const rules={abilities:opts?.rules?.abilities!==false,powers:opts?.rules?.powers!==false,rest:opts?.rules?.rest!==false};
    const r = { code: newCode(), rules,public:opts?.public===true&&!opts?.direct, direct:opts?.direct===true, host:cid,players:[cid],cap:opts?.duo===true&&!opts?.direct?4:2 }; rooms.set(r.code, r); c.st = 'room'; c.room = r.code; pushRoom(r); if(r.public)pairUp();
  });
  sock.on('r:join', d => {
    const c = me(); if (!c) return; if (c.st !== 'idle') return sock.emit('err', 'busy');
    const code = String((d && d.code) || '').toUpperCase().trim(), r = rooms.get(code);
    if (!r || r.direct!==(d?.direct===true)) return sock.emit('r:err', 'notfound'); if (r.host === cid) return sock.emit('r:err', 'self'); if(r.players.length>=r.cap||cl.get(r.host)?.st!=='room')return sock.emit('r:err','full');
    joinRoom(r,cid);
  });
  sock.on('r:start', () => {
    const c = me(), r = c && rooms.get(c.room); if (!r || c.st !== "room" || r.host !== cid || r.players.length!==r.cap)return;
    newLobby(r.players,r.code)
  });
  sock.on('r:leave', () => { const c = me(); if (c && c.st === 'room') leaveRoom(cid); });

  sock.on('lan:sdp', d => {
    const c=me(), L=c && lobbies.get(c.lobby), i=c?.idx;
    if (!L?.direct || L.sent[i] || d?.type!==(i?'answer':'offer') ||
        typeof d.sdp!=='string' || d.sdp.length>32768) return;
    L.sent[i]=true;
    send(L.pl[1-i],'lan:sdp',{type:d.type,sdp:d.sdp});
  });
  sock.on('lan:open', () => {
    const c=me(), L=c && lobbies.get(c.lobby);
    if(!L?.direct || !L.sent[c.idx]) return;
    L.open[c.idx]=true;
    if(!L.open.every(Boolean)) return;
    lobbies.delete(L.id); rooms.delete(L.room);
    L.pl.forEach(id=>{idle(id);send(id,'lan:go',{})});
  });
  sock.on('p:team', (t,slot) => { const c = me(), L = c && lobbies.get(c.lobby); if (!L || L.direct || !Number.isInteger(t) || t < 0 || t >= 40) return; L.team[c.idx] = t; L.slots[c.idx]=t<20&&slot===1?1:0; L.rdy[c.idx] = 0; lobbyView(L); });
  sock.on('p:ready', () => { const c = me(), L = c && lobbies.get(c.lobby); if (!L || L.team[c.idx] == null) return; L.rdy[c.idx] = 1; lobbyView(L); if (L.rdy.every(Boolean) && L.pl.every(x => { const q = cl.get(x); return q && q.sock; })) startMatch(L); });
  sock.on('p:leave', () => { const c = me(); if (c && c.st === 'lobby') dropLobby(c.lobby, cid, 'left'); });

  sock.on('in', d => { const o = mt(); if (!o || !d) return; o.m.ctx.NETIN[o.idx] = { l: !!d.l, r: !!d.r, j: !!d.j, k: !!d.k }; });
  sock.on('half:ready',v=>{const o=mt();if(o&&(v===0||v===1))o.m.ctx.halfVote(o.idx,v)});
  sock.on('ab', () => { const o = mt(); if (o) vm.runInContext('act(P[' + o.idx + '])', o.m.ctx); });
  sock.on('m:leave', () => { const o = mt(); if (o) endMatch(o.m, 1 - (o.idx%2), 'abandon'); });

  sock.on('disconnect', () => {
    const c = me(); if (!c || c.sock !== sock) return; c.sock = null;
    if (c.st === 'queue') { queue = queue.filter(x => x !== cid); c.st = 'idle';pairUp(); }
    else if (c.st === 'room') leaveRoom(cid);
    else if (c.st === 'lobby') dropLobby(c.lobby, cid, 'disc');
    else if (c.st === 'match') { const m = matches.get(c.mid); if (m && !m.over) { m.ctx.NETIN[c.idx] = {}; m.pl[c.idx].dc = Date.now(); notifyPeer(m); } }
    setTimeout(() => { const x = cl.get(cid); if (x && !x.sock && x.st === 'idle') cl.delete(cid); }, 60000);
  });
});

server.listen(PORT, () => console.log('Big Head Football 27 online escuchando en el puerto ' + PORT));
