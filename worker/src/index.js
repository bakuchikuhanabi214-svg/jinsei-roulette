// 人生ルーレット 対戦サーバー（Cloudflare Workers + Durable Objects）
//  GET  /api/new                → 新しいルームコード（ルームマッチ用）
//  GET  /api/quick              → 空きのある公開ルームのコード（クイックマッチ用）
//  GET  /api/room/:code/ws      → WebSocket（ルームに参加）
//  GET  /api/health             → 動作確認
//  POST /api/ev                 → 遊ばれ方の記録（開始・ゴール・途中離脱の回数だけ。個人情報は持たない）
//  GET  /api/stats              → 記録の集計
//
// ゲームの計算は各プレイヤーのブラウザで行う。サーバーは「開始の合図（共通の乱数シード）」と
// 「人間プレイヤーの入力（ルーレット・選択肢）」を同じ順番で全員に配るだけ。

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 4;

function mkCode() {
  const a = new Uint8Array(5);
  crypto.getRandomValues(a);
  return [...a].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api(?=\/)/, '');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (path === '/health') return json({ ok: true });
    if (path === '/new') return json({ code: mkCode() });
    if (path === '/ev' || path === '/stats') {
      const st = env.STATS.get(env.STATS.idFromName('main'));
      if (path === '/stats') return json(await (await st.fetch('https://stats/get')).json());
      if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
      const body = (await req.text()).slice(0, 500);
      await st.fetch('https://stats/add', { method: 'POST', body });
      return json({ ok: true });
    }
    if (path === '/quick') {
      const lobby = env.LOBBY.get(env.LOBBY.idFromName('main'));
      const r = await lobby.fetch('https://lobby/quick');
      return json(await r.json());
    }
    const m = path.match(/^\/room\/([A-Z2-9]{5})\/ws$/);
    if (m) {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'WebSocketで接続してください' }, 426);
      const room = env.ROOM.get(env.ROOM.idFromName(m[1]));
      const fwd = new URL(req.url);
      fwd.searchParams.set('code', m[1]);
      return room.fetch(new Request(fwd.toString(), req));
    }
    return json({ error: 'not found' }, 404);
  },
};

// ---------------------------------------------------------------- ルーム
export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.members = []; // {cid, name, look, ws}
    this.phase = 'lobby'; // lobby | playing
    this.pub = false;
    this.code = null;
    this.slots = null;
    this.startMsg = null; // 途中参加（復帰）用：開始の合図
    this.log = [];        // 途中参加（復帰）用：これまでの入力
    this.seen = new Set();
    this.waits = new Map(); // idx -> 時間切れタイマー
    this.grace = new Map(); // cid -> 切断から退出扱いまでの猶予タイマー
    this.gone = new Set();  // 退出扱いになった人（以後その席の入力はサーバーが「CPUに交代」で埋める）
  }

  async fetch(req) {
    const url = new URL(req.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.code = url.searchParams.get('code');
    const cid = (url.searchParams.get('cid') || '').replace(/[^a-z0-9]/gi, '').slice(0, 24) || crypto.randomUUID().slice(0, 12);
    const name = (url.searchParams.get('name') || 'ゲスト').slice(0, 8);
    if (this.members.length === 0 && this.phase === 'lobby') this.pub = url.searchParams.get('pub') === '1';

    const reject = (msg, code) => {
      server.send(JSON.stringify({ t: 'error', msg }));
      server.close(code, 'rejected');
      return new Response(null, { status: 101, webSocket: client });
    };
    if (this.phase !== 'lobby') {
      // ゲーム中は、自分の席がある人だけ戻ってこられる（復帰）
      if (!this.slots || !this.slots.some((x) => x.cid === cid)) return reject('このルームはゲーム中です', 4000);
      for (const old of this.members.filter((x) => x.cid === cid)) {
        this.members = this.members.filter((x) => x !== old);
        try { old.ws.close(4002, 'replaced'); } catch (e) {}
      }
      clearTimeout(this.grace.get(cid));
      this.grace.delete(cid);
      const mem = { cid, name, look: null, ws: server };
      this.members.push(mem);
      server.addEventListener('message', (e) => this.onMsg(mem, e.data));
      const bye = () => this.onLeave(mem);
      server.addEventListener('close', bye);
      server.addEventListener('error', bye);
      server.send(JSON.stringify({ t: 'hello', cid, code: this.code, pub: this.pub, resume: true }));
      server.send(JSON.stringify(this.startMsg));
      for (const m of this.log) server.send(JSON.stringify(m));
      return new Response(null, { status: 101, webSocket: client });
    }

    // 同じ人の再接続は古い接続と入れ替える
    for (const old of this.members.filter((x) => x.cid === cid)) {
      this.members = this.members.filter((x) => x !== old);
      try { old.ws.close(4002, 'replaced'); } catch (e) {}
    }
    if (this.members.length >= MAX_PLAYERS) return reject('このルームは満員です', 4001);

    const mem = { cid, name, look: null, ws: server };
    this.members.push(mem);
    server.addEventListener('message', (e) => this.onMsg(mem, e.data));
    const bye = () => this.onLeave(mem);
    server.addEventListener('close', bye);
    server.addEventListener('error', bye);

    server.send(JSON.stringify({ t: 'hello', cid, code: this.code, pub: this.pub }));
    this.broadcastMembers();
    this.report();
    return new Response(null, { status: 101, webSocket: client });
  }

  host() {
    return this.members[0] ? this.members[0].cid : null;
  }

  send(obj) {
    const s = JSON.stringify(obj);
    for (const m of this.members) {
      try { m.ws.send(s); } catch (e) {}
    }
  }

  broadcastMembers() {
    this.send({
      t: 'members',
      host: this.host(),
      phase: this.phase,
      pub: this.pub,
      members: this.members.map((m) => ({ cid: m.cid, name: m.name, look: m.look, vote: m.vote | 0, smode: m.smode || 'host' })),
    });
  }

  onMsg(mem, data) {
    if (typeof data !== 'string' || data.length > 8000) return;
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'ping') {
      try { mem.ws.send('{"t":"pong"}'); } catch (e) {}
      return;
    }
    if (msg.t === 'profile') {
      mem.name = String(msg.name || '').slice(0, 8) || 'ゲスト';
      mem.look = msg.look && typeof msg.look === 'object' ? msg.look : null;
      mem.vote = [0, 1, 2].includes(msg.vote) ? msg.vote : 0; // 希望するゲーム速度
      mem.smode = msg.smode === 'vote' ? 'vote' : 'host';     // 速度の決め方（ホストの値が使われる）
      this.broadcastMembers();
      return;
    }
    if (msg.t === 'start' && mem.cid === this.host() && this.phase === 'lobby' && Array.isArray(msg.slots)) {
      const slots = msg.slots.slice(0, MAX_PLAYERS).map((s) => ({
        cid: s && s.cid && this.members.some((m) => m.cid === s.cid) ? s.cid : null,
        name: String((s && s.name) || '').slice(0, 8),
        look: s && typeof s.look === 'object' ? s.look : null,
      }));
      if (slots.length < 2) return;
      this.phase = 'playing';
      this.slots = slots;
      this.startMsg = { t: 'start', seed: msg.seed >>> 0, slots, rules: msg.rules || {} };
      this.log = [];
      this.seen = new Set();
      this.send(this.startMsg);
      this.report();
      return;
    }
    if (msg.t === 'input' && this.phase === 'playing') {
      const slot = msg.slot | 0;
      if (!this.slots || !this.slots[slot] || this.slots[slot].cid !== mem.cid) return; // 自分の席以外は操作できない
      this.accept({ t: 'input', idx: msg.idx | 0, slot, kind: String(msg.kind || '').slice(0, 10), v: msg.v | 0 });
      return;
    }
    // だれかの入力待ちが始まった。時間内に入力がなければ、サーバーが「自動」の入力を配る（放置でゲームが止まらないように）
    if (msg.t === 'wait' && this.phase === 'playing') {
      const idx = msg.idx | 0, slot = msg.slot | 0, kind = String(msg.kind || '').slice(0, 10);
      if (this.seen.has(idx) || this.waits.has(idx) || !this.slots || !this.slots[slot] || idx < 0 || idx > 100000) return;
      if (this.gone.has(this.slots[slot].cid)) return this.accept({ t: 'input', idx, slot, kind, v: -2 });
      const ms = (kind === 'mg' ? 75000 : kind === 'choose' ? 40000 : 30000) * (Number(this.env.TSCALE) || 1); // TSCALE はテスト用
      this.waits.set(idx, setTimeout(() => this.accept({ t: 'input', idx, slot, kind, v: -1, auto: 1 }), ms));
      this.pend = this.pend || new Map();
      this.pend.set(idx, { slot, kind });
      return;
    }
    if (msg.t === 'end' && mem.cid === this.host() && this.phase === 'playing') {
      this.resetGame();
      this.broadcastMembers();
      this.report();
    }
  }

  // 同じ番号の入力は最初の1つだけ有効（本人の入力と時間切れの自動入力が重なっても1つになる）
  accept(m) {
    if (this.seen.has(m.idx)) return;
    this.seen.add(m.idx);
    if (this.pend) this.pend.delete(m.idx);
    clearTimeout(this.waits.get(m.idx));
    this.waits.delete(m.idx);
    if (this.log.length < 20000) this.log.push(m);
    this.send(m);
  }

  resetGame() {
    this.phase = 'lobby';
    this.slots = null;
    this.startMsg = null;
    this.log = [];
    this.seen = new Set();
    for (const t of this.waits.values()) clearTimeout(t);
    this.waits.clear();
    for (const t of this.grace.values()) clearTimeout(t);
    this.grace.clear();
    this.gone = new Set();
    this.pend = new Map();
  }

  onLeave(mem) {
    if (!this.members.includes(mem)) return;
    this.members = this.members.filter((m) => m !== mem);
    if (this.phase === 'playing') {
      // スマホの画面が消えただけかもしれないので、60秒は戻ってくるのを待つ
      const cid = mem.cid;
      clearTimeout(this.grace.get(cid));
      this.grace.set(cid, setTimeout(() => {
        this.grace.delete(cid);
        if (this.members.some((m) => m.cid === cid) || this.phase !== 'playing') return;
        // 退出扱い：この人の入力は、順番どおりの位置で「CPUに交代」(-2) として全員に配る
        this.gone.add(cid);
        if (this.members.length === 0) return this.resetGame();
        for (const [idx, w] of this.pend || []) {
          if (!this.seen.has(idx) && this.slots[w.slot] && this.slots[w.slot].cid === cid) this.accept({ t: 'input', idx, slot: w.slot, kind: w.kind, v: -2 });
        }
      }, 60000 * (Number(this.env.TSCALE) || 1)));
    }
    this.broadcastMembers();
    this.report();
  }

  report() {
    if (!this.pub || !this.code) return;
    const lobby = this.env.LOBBY.get(this.env.LOBBY.idFromName('main'));
    lobby
      .fetch('https://lobby/update', {
        method: 'POST',
        body: JSON.stringify({ code: this.code, count: this.members.length, open: this.phase === 'lobby' }),
      })
      .catch(() => {});
  }
}

// ---------------------------------------------------------------- クイックマッチ用ロビー
export class Lobby {
  constructor(state, env) {
    this.rooms = new Map(); // code -> {count, open, ts}
  }

  async fetch(req) {
    const url = new URL(req.url);
    const now = Date.now();
    for (const [c, r] of this.rooms) if (now - r.ts > 180000) this.rooms.delete(c);

    if (url.pathname === '/update') {
      const b = await req.json();
      if (!b || typeof b.code !== 'string') return new Response('bad', { status: 400 });
      if (b.count === 0) this.rooms.delete(b.code);
      else this.rooms.set(b.code, { count: b.count | 0, open: !!b.open, ts: now });
      return new Response('ok');
    }
    if (url.pathname === '/quick') {
      let best = null;
      for (const [c, r] of this.rooms) {
        const fresh = r.count > 0 || now - r.ts < 20000;
        if (r.open && r.count < MAX_PLAYERS && fresh && (!best || r.count > best[1].count)) best = [c, r];
      }
      if (best) {
        best[1].ts = now;
        return Response.json({ code: best[0] });
      }
      const code = mkCode();
      this.rooms.set(code, { count: 0, open: true, ts: now });
      return Response.json({ code });
    }
    return new Response('not found', { status: 404 });
  }
}

// ---------------------------------------------------------------- 遊ばれ方の記録（日ごとの回数だけ）
export class Stats {
  constructor(state) {
    this.state = state;
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/add') {
      let b = {};
      try { b = JSON.parse(await req.text()); } catch (e) {}
      const ok = ['start', 'goal', 'quit', 'share', 'visit'];
      if (!ok.includes(b.e)) return new Response('bad', { status: 400 });
      const day = new Date().toISOString().slice(0, 10);
      const keys = [`${day}:${b.e}`, `all:${b.e}`];
      if (b.mode === 'online' || b.mode === 'local') keys.push(`${day}:${b.e}:${b.mode}`);
      if (b.course === 'full' || b.course === 'short') keys.push(`all:${b.e}:${b.course}`);
      if (b.e === 'quit' && Number.isInteger(b.pct)) keys.push(`all:quit:${Math.min(9, Math.max(0, Math.floor(b.pct / 10)))}0%`);
      if (['ja', 'en', 'km'].includes(b.lang)) keys.push(`all:${b.e}:${b.lang}`);
      for (const k of keys) {
        const v = (await this.state.storage.get(k)) || 0;
        await this.state.storage.put(k, v + 1);
      }
      return new Response('ok');
    }
    if (url.pathname === '/get') {
      const all = await this.state.storage.list({ limit: 1000 });
      return Response.json(Object.fromEntries(all));
    }
    return new Response('not found', { status: 404 });
  }
}
