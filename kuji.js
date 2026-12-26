(() => {
  'use strict';

  const PEER_PREFIX = 'minna-kuji-v1-';
  const HOST_KEY = 'kuji-host';
  const CHILD_KEY = 'kuji-child';
  const ID_KEY = 'kuji-id';
  const REVEAL_MS = 2600;   // 本人の演出が終わるまで、みんなの結果には出さない
  const PING_MS = 5000;
  const TIMEOUT_MS = 16000;
  const MAX_LOTS = 10000;
  const FEED_SIZE = 30;
  const HOST_FEED_SIZE = 300; // 親の画面に表示する件数（新しい順）
  const NAME_HEADS = ['赤い', '青い', '金の', '銀の', '白い', '黒い', '緑の', '虹色の', '元気な', '陽気な', '眠そうな', '踊る', '笑う', '歌う', '走る', '光る', '小さな', '大きな', '不思議な', 'のんびり'];
  const NAME_TAILS = ['パンダ', 'キツネ', 'タヌキ', 'ネコ', 'イヌ', 'ウサギ', 'クマ', 'ペンギン', 'フクロウ', 'カエル', 'リス', 'ゾウ', 'キリン', 'ライオン', 'トラ', 'イルカ', 'クジラ', 'カメ', 'ハリネズミ', 'カワウソ', 'コアラ', 'ヒツジ', 'ラッコ', 'アザラシ', 'ツル'];

  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- 共通 ---------- */
  function load(storage, key) {
    try { return JSON.parse(storage.getItem(key)); } catch (e) { return null; }
  }
  function save(storage, key, value) {
    try { storage.setItem(key, JSON.stringify(value)); } catch (e) { /* 保存不可でも続行 */ }
  }
  function drop(storage, key) {
    try { storage.removeItem(key); } catch (e) { /* 何もしない */ }
  }

  // 偏りのない 0〜max-1 の乱数
  function randomInt(max) {
    const limit = Math.floor(0x100000000 / max) * max;
    const buf = new Uint32Array(1);
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return buf[0] % max;
  }
  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }
  const newCode = () => String(randomInt(1000000)).padStart(6, '0');

  function show(name) {
    ['home', 'setup', 'host', 'child'].forEach((v) => { $('view-' + v).hidden = v !== name; });
    window.scrollTo(0, 0);
  }
  function net(message) {
    $('net').textContent = message || '';
    $('net').hidden = !message;
  }
  // 入力された文字列は必ず textContent で表示する
  function fillList(ul, rows, emptyText) {
    const items = rows.map(([left, right, cls]) => {
      const li = document.createElement('li');
      if (cls) li.className = cls;
      [left, right].forEach((text) => {
        const span = document.createElement('span');
        span.textContent = text;
        li.append(span);
      });
      return li;
    });
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = emptyText;
      items.push(li);
    }
    ul.replaceChildren(...items);
  }
  const resultRow = (name, r) => [name, r.win ? r.text : 'はずれ', r.win ? 'win' : ''];

  function send(conn, message) {
    if (conn && conn.open) {
      try { conn.send(message); } catch (e) { /* 切断処理に任せる */ }
    }
  }

  let wakeLock = null;
  async function keepAwake() {
    if (!('wakeLock' in navigator) || document.hidden || (wakeLock && !wakeLock.released)) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 非対応・拒否 */ }
  }

  /* ---------- 親 ---------- */
  let host = null;          // { code, cfg, lots, players, feed, open, round }
  let hostPeer = null;
  const links = new Map();  // 参加者ID -> { conn, seen }
  let publishTimer = null;

  // 部屋の中で重複しない名前を付ける。組み合わせを使い切ったら番号を足す
  function uniqueName() {
    const used = new Set(Object.values(host.players).map((p) => p.name));
    const base = NAME_HEADS.flatMap((h) => NAME_TAILS.map((t) => h + t));
    for (let n = 1; ; n++) {
      const free = base.map((b) => (n === 1 ? b : b + n)).filter((b) => !used.has(b));
      if (free.length) return free[randomInt(free.length)];
    }
  }

  const saveHost = () => save(sessionStorage, HOST_KEY, host);

  function newRound(cfg) {
    const lots = [];
    cfg.prizes.forEach((p, i) => { for (let n = 0; n < p.count; n++) lots.push(i); });
    while (lots.length < cfg.total) lots.push(-1);
    const players = {};
    if (host) {
      Object.keys(host.players).forEach((id) => {
        if (links.has(id)) players[id] = { name: host.players[id].name, results: [] };
      });
    }
    host = {
      code: host ? host.code : newCode(),
      cfg, lots: shuffle(lots), players, feed: [], open: false,
      round: Date.now()
    };
    saveHost();
  }

  function openHost(isNew) {
    if (hostPeer) hostPeer.destroy();
    net('接続を準備しています…');
    const peer = new Peer(PEER_PREFIX + host.code);
    hostPeer = peer;

    peer.on('open', () => { if (peer === hostPeer) { net(''); isNew = false; } });
    peer.on('connection', acceptChild);
    peer.on('disconnected', () => {
      if (peer !== hostPeer || peer.destroyed) return;
      net('通信が切れました。再接続しています…');
      setTimeout(() => {
        if (peer === hostPeer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, 2000);
    });
    peer.on('error', (err) => {
      if (peer !== hostPeer) return;
      if (err.type === 'unavailable-id' && isNew) {
        host.code = newCode();
        saveHost();
        renderHost();
        openHost(true);
      } else if (peer.destroyed || err.type === 'unavailable-id') {
        // 再読み込み直後は、同じコードがしばらく使用中扱いになる
        net('同じコードで再接続しています…');
        setTimeout(() => { if (peer === hostPeer && host) openHost(isNew); }, 4000);
      }
    });
  }

  function acceptChild(conn) {
    let id = null;
    conn.on('data', (msg) => {
      if (!host || !msg || typeof msg !== 'object') return;
      if (msg.t === 'join') {
        if (id || typeof msg.id !== 'string' || !/^[0-9a-f]{32}$/.test(msg.id)) return;
        id = msg.id;
        const old = links.get(id);
        links.set(id, { conn, seen: Date.now() });
        if (old && old.conn !== conn) {
          send(old.conn, { t: 'replaced' });
          setTimeout(() => old.conn.close(), 500);
        }
        if (!host.players[id]) host.players[id] = { name: uniqueName(), results: [] };
        sendMe(id);
        publish();
        return;
      }
      const link = id && links.get(id);
      if (!link || link.conn !== conn) return;
      link.seen = Date.now();
      if (msg.t === 'ping') send(conn, { t: 'pong' });
      if (msg.t === 'draw') drawFor(id, conn, msg);
      if (msg.t === 'leave') conn.close();
    });
    conn.on('close', () => {
      const link = id && links.get(id);
      if (link && link.conn === conn) { links.delete(id); publish(); }
    });
    conn.on('error', () => conn.close());
  }

  function sendMe(id) {
    const link = links.get(id);
    const player = host.players[id];
    if (link && player) send(link.conn, { t: 'me', name: player.name, round: host.round, results: player.results });
  }

  function drawFor(id, conn, msg) {
    const player = host.players[id];
    if (!player || msg.round !== host.round) { sendMe(id); return; }
    const n = msg.n;
    // 通信のやり直しで同じ要求が来ても、二重に引かせない
    if (Number.isInteger(n) && n >= 0 && n < player.results.length) {
      send(conn, { t: 'result', round: host.round, n, result: player.results[n] });
      return;
    }
    if (n !== player.results.length || !host.open || !host.lots.length) {
      send(conn, { t: 'refused' });
      sendMe(id);
      publish();
      return;
    }
    const lot = host.lots.pop();
    const result = lot < 0 ? { win: false, text: '' } : { win: true, text: host.cfg.prizes[lot].text };
    player.results.push(result);
    host.feed.unshift({ name: player.name, win: result.win, text: result.text, at: Date.now() });
    send(conn, { t: 'result', round: host.round, n, result });
    publish();
    setTimeout(publish, REVEAL_MS + 50);
  }

  function publicState() {
    const now = Date.now();
    return {
      t: 'state',
      round: host.round,
      open: host.open,
      remain: host.lots.length,
      total: host.cfg.total,
      online: links.size,
      feed: host.feed.filter((f) => now - f.at >= REVEAL_MS).slice(0, FEED_SIZE)
        .map(({ name, win, text }) => ({ name, win, text }))
    };
  }

  // 変更が重なったときはまとめて配信する
  function publish() {
    if (publishTimer) return;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      if (!host) return;
      saveHost();
      const state = publicState();
      links.forEach((link) => send(link.conn, state));
      renderHost();
    }, 100);
  }

  function renderHost() {
    $('host-code').textContent = host.code;
    renderQr();
    $('s-online').textContent = links.size;
    $('s-remain').textContent = host.lots.length;
    $('s-win').textContent = host.lots.filter((l) => l >= 0).length;
    $('toggle-open').textContent = host.open ? '受付を止める' : 'くじ引きを始める';
    fillList($('host-prizes'), host.cfg.prizes.map((p, i) =>
      [p.text, `${host.lots.filter((l) => l === i).length} / ${p.count}本`]), 'あたりはありません');
    fillList($('host-players'), Object.keys(host.players).map((id) => {
      const p = host.players[id];
      const on = links.has(id);
      return [p.name + (on ? '' : '（切断中）'), `${p.results.length}回（あたり${p.results.filter((r) => r.win).length}）`, on ? '' : 'off'];
    }), 'まだ参加者がいません');
    fillList($('host-feed'), host.feed.slice(0, HOST_FEED_SIZE).map((f) => resultRow(f.name, f)), 'まだ誰も引いていません');
  }

  function showHost() {
    show('host');
    renderHost();
    keepAwake();
  }

  function closeRoom() {
    if (!confirm('部屋を閉じると、参加者全員の接続が切れ、結果も消えます。閉じますか？')) return;
    links.forEach((link) => send(link.conn, { t: 'closed' }));
    const peer = hostPeer;
    hostPeer = null;
    host = null;
    links.clear();
    drop(sessionStorage, HOST_KEY);
    setTimeout(() => { if (peer) peer.destroy(); }, 500);
    net('');
    show('home');
  }

  const joinUrl = () => location.href.split('#')[0] + '#' + host.code;

  let qrUrl = '';
  function renderQr() {
    const url = joinUrl();
    if (url === qrUrl || typeof qrcode === 'undefined') return;
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const cell = 8;
    const margin = 4; // 読み取りに必要な余白（4マス）
    const count = qr.getModuleCount();
    const canvas = $('qr');
    canvas.width = canvas.height = (count + margin * 2) * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let y = 0; y < count; y++) {
      for (let x = 0; x < count; x++) {
        if (qr.isDark(y, x)) ctx.fillRect((x + margin) * cell, (y + margin) * cell, cell, cell);
      }
    }
    qrUrl = url;
    canvas.hidden = $('qr-note').hidden = false;
  }

  async function copyLink() {
    const url = joinUrl();
    try {
      await navigator.clipboard.writeText(url);
      $('copy').textContent = 'コピーしました';
      setTimeout(() => { $('copy').textContent = '参加用リンクをコピー'; }, 2000);
    } catch (e) {
      prompt('このリンクをコピーしてください', url);
    }
  }

  async function share() {
    try {
      await navigator.share({ title: 'みんなでくじ引き', text: `接続コード：${host.code}`, url: joinUrl() });
    } catch (e) { /* キャンセル時は何もしない */ }
  }

  /* ---------- 親：設定フォーム ---------- */
  function addPrize(text = '', count = 1) {
    const row = document.createElement('div');
    row.className = 'prize';
    const name = document.createElement('input');
    name.maxLength = 60;
    name.placeholder = '例：お菓子セット';
    name.setAttribute('aria-label', 'あたりの内容');
    name.value = text;
    const num = document.createElement('input');
    num.type = 'number';
    num.inputMode = 'numeric';
    num.min = 1;
    num.max = MAX_LOTS;
    num.setAttribute('aria-label', '本数');
    num.value = count;
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '×';
    del.setAttribute('aria-label', 'このあたりを削除');
    del.addEventListener('click', () => { row.remove(); updateSummary(); });
    row.append(name, num, del);
    $('prizes').append(row);
  }

  function readSetup() {
    const prizes = [...$('prizes').children].map((row) => {
      const [name, num] = row.querySelectorAll('input');
      return { text: name.value.trim(), count: Number(num.value) };
    }).filter((p) => p.text);
    return { total: Number($('total').value), prizes };
  }

  function updateSummary() {
    const cfg = readSetup();
    const wins = cfg.prizes.reduce((sum, p) => sum + p.count, 0);
    $('setup-error').textContent = '';
    $('setup-summary').textContent = wins > cfg.total
      ? `あたりが${wins}本あり、くじの総数を超えています`
      : `あたり${wins}本、はずれ${cfg.total - wins}本`;
  }

  function submitSetup(e) {
    e.preventDefault();
    const cfg = readSetup();
    const valid = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_LOTS;
    const wins = cfg.prizes.reduce((sum, p) => sum + p.count, 0);
    let error = '';
    if (!valid(cfg.total) || !cfg.prizes.every((p) => valid(p.count))) error = `数は1〜${MAX_LOTS}の整数で入力してください。`;
    else if (!cfg.prizes.length) error = 'あたりの内容を1つ以上入力してください。';
    else if (wins > cfg.total) error = 'あたりの合計を、くじの総数以下にしてください。';
    if (error) { $('setup-error').textContent = error; return; }

    const isNew = !host;
    newRound(cfg);
    showHost();
    if (isNew) openHost(true);
    else { links.forEach((link, id) => sendMe(id)); publish(); }
  }

  /* ---------- 子 ---------- */
  let child = null; // { code, conn, seen, round, results, state, drawing, ... }
  let childPeer = null;
  let retryTimer = null;

  function myId() {
    let id = load(localStorage, ID_KEY);
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
      id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
      save(localStorage, ID_KEY, id);
    }
    return id;
  }

  function join(code) {
    child = { id: myId(), code, conn: null, seen: 0, round: null, results: [], state: null, drawing: false, onResult: null };
    save(sessionStorage, CHILD_KEY, { code });
    $('child-name').textContent = '';
    $('child-code').textContent = code;
    $('ticket').className = 'ticket';
    show('child');
    renderChild();
    keepAwake();
    connectChild();
  }

  function retry(message) {
    if (!child) return;
    net(message);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connectChild, 3000);
  }

  function connectChild() {
    if (!child) return;
    clearTimeout(retryTimer);
    if (childPeer) { const old = childPeer; childPeer = null; old.destroy(); }
    child.conn = null;
    renderChild();
    net('接続しています…');
    const peer = new Peer();
    childPeer = peer;
    const current = () => child && peer === childPeer;
    // 応答がないまま止まった場合のやり直し
    retryTimer = setTimeout(() => { if (current()) connectChild(); }, 15000);

    peer.on('open', () => {
      if (!current() || child.conn) return;
      const conn = peer.connect(PEER_PREFIX + child.code, { reliable: true });
      child.conn = conn;
      conn.on('open', () => {
        if (!current()) return;
        clearTimeout(retryTimer);
        child.seen = Date.now();
        net('');
        send(conn, { t: 'join', id: child.id });
      });
      conn.on('data', (msg) => { if (current()) receive(msg); });
      conn.on('close', () => { if (current()) retry('親との接続が切れました。再接続しています…'); });
    });
    peer.on('error', (err) => {
      if (!current()) return;
      // 接続成立後の中継サーバー側エラーは、直接通信に影響しない
      if (child.conn && child.conn.open) return;
      retry(err.type === 'peer-unavailable'
        ? 'この接続コードの部屋が見つかりません。探し直しています…'
        : '接続できませんでした。やり直しています…');
    });
  }

  function receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    child.seen = Date.now();
    if (msg.t === 'state') {
      child.state = msg;
      renderChild();
    } else if (msg.t === 'me') {
      $('child-name').textContent = msg.name + ' さん';
      if (msg.round !== child.round) {
        child.round = msg.round;
        child.results = [];
        $('ticket').className = 'ticket';
      }
      // 結果待ちの間に再接続した場合は、届いていなかった結果で演出を続ける
      const missed = child.onResult && msg.results[child.results.length];
      if (missed) child.onResult(missed);
      else {
        if (child.onResult) child.onResult(null);
        if (!child.drawing) child.results = msg.results;
      }
      renderChild();
    } else if (msg.t === 'result') {
      if (msg.round === child.round && msg.n === child.results.length && child.onResult) child.onResult(msg.result);
    } else if (msg.t === 'refused') {
      if (child.onResult) child.onResult(null);
    } else if (msg.t === 'closed') {
      leave('親が部屋を閉じました。');
    } else if (msg.t === 'replaced') {
      leave('別の画面で参加したため、この画面の接続を終了しました。');
    }
  }

  async function draw() {
    if (!child || child.drawing || $('draw').disabled) return;
    const me = child;
    me.drawing = true;
    $('ticket').className = 'ticket';
    $('stage').classList.add('shaking');
    renderChild();

    const answer = new Promise((resolve) => { me.onResult = resolve; });
    send(me.conn, { t: 'draw', round: me.round, n: me.results.length });
    const round = me.round;
    const [result] = await Promise.all([answer, wait(1400)]);
    me.onResult = null;
    $('stage').classList.remove('shaking');

    if (child === me && result && me.round === round) {
      me.results.push(result);
      $('ticket-label').textContent = result.win ? 'あたり！' : '残念…';
      $('ticket-text').textContent = result.win ? result.text : 'はずれ';
      $('ticket').className = 'ticket show' + (result.win ? ' win' : '');
      await wait(900);
      if (child === me && result.win) {
        celebrate();
        if (navigator.vibrate) navigator.vibrate([80, 60, 160]);
      }
    }
    me.drawing = false;
    if (child === me) renderChild();
  }

  function renderChild() {
    const s = child.state;
    const online = !!(child.conn && child.conn.open);
    const can = online && !child.drawing && child.round !== null && s && s.round === child.round && s.open && s.remain > 0;
    let message = '';
    if (child.drawing) message = $('stage').classList.contains('shaking') ? 'ガラガラ…' : '';
    else if (!s || !online) message = '親につながるのを待っています';
    else if (s.remain <= 0) message = 'くじがなくなりました';
    else if (!s.open) message = '親が始めるのを待っています';
    else message = `何回でも引けます（残りくじ ${s.remain}本）`;

    $('child-msg').textContent = message;
    $('draw').disabled = !can;
    $('stage').classList.toggle('ready', !!can);
    if (!child.drawing) {
      $('mine-card').hidden = !child.results.length;
      fillList($('mine'), child.results.map((r, i) => resultRow(`${i + 1}回目`, r)).reverse(), '');
    }
    fillList($('child-feed'), s ? s.feed.map((f) => resultRow(f.name, f)) : [], 'まだ誰も引いていません');
  }

  function leave(message) {
    if (child) {
      send(child.conn, { t: 'leave' });
      if (child.onResult) child.onResult(null);
    }
    child = null;
    clearTimeout(retryTimer);
    const peer = childPeer;
    childPeer = null;
    setTimeout(() => { if (peer) peer.destroy(); }, 300);
    drop(sessionStorage, CHILD_KEY);
    $('stage').classList.remove('shaking', 'ready');
    net(message || '');
    show('home');
  }

  function celebrate() {
    const colors = ['#d3263a', '#f4b92f', '#ffffff', '#1f2747', '#3aa0d8'];
    const pieces = Array.from({ length: 70 }, () => {
      const i = document.createElement('i');
      i.style.left = Math.random() * 100 + '%';
      i.style.background = colors[Math.floor(Math.random() * colors.length)];
      i.style.animationDuration = 1.8 + Math.random() * 1.8 + 's';
      i.style.animationDelay = Math.random() * 0.5 + 's';
      i.style.setProperty('--dx', Math.random() * 160 - 80 + 'px');
      i.style.setProperty('--r', Math.random() * 1440 - 720 + 'deg');
      return i;
    });
    $('confetti').replaceChildren(...pieces);
    setTimeout(() => pieces.forEach((p) => p.remove()), 4500);
  }

  /* ---------- 死活監視 ---------- */
  setInterval(() => {
    const now = Date.now();
    if (host) {
      links.forEach((link, id) => {
        if (now - link.seen > TIMEOUT_MS) { links.delete(id); link.conn.close(); publish(); }
      });
    }
    if (child && child.conn && child.conn.open) {
      if (now - child.seen > TIMEOUT_MS) connectChild();
      else send(child.conn, { t: 'ping' });
    }
  }, PING_MS);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || (!host && !child)) return;
    keepAwake();
    if (host) {
      // 親が画面を離れていた間の時間切れで、参加者を切らない
      links.forEach((link) => { link.seen = Date.now(); });
    }
    if (child && Date.now() - child.seen > TIMEOUT_MS) connectChild();
  });

  /* ---------- 画面操作 ---------- */
  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    join($('join-code').value);
  });
  $('to-setup').addEventListener('click', () => { net(''); show('setup'); updateSummary(); });
  $('setup-back').addEventListener('click', () => { if (host) showHost(); else show('home'); });
  $('add-prize').addEventListener('click', () => { addPrize(); updateSummary(); });
  $('setup-form').addEventListener('input', updateSummary);
  $('setup-form').addEventListener('submit', submitSetup);
  $('copy').addEventListener('click', copyLink);
  $('share').hidden = !navigator.share;
  $('share').addEventListener('click', share);
  $('toggle-open').addEventListener('click', () => { host.open = !host.open; publish(); });
  $('edit').addEventListener('click', () => {
    if (host.feed.length && !confirm('新しいくじを作ると、今の結果は消えます。設定に進みますか？')) return;
    show('setup');
    updateSummary();
  });
  $('close-room').addEventListener('click', closeRoom);
  $('draw').addEventListener('click', draw);
  $('leave').addEventListener('click', () => {
    if (confirm('退出しますか？')) leave();
  });

  /* ---------- 起動 ---------- */
  if (typeof Peer === 'undefined') {
    show('home');
    net('通信用の部品を読み込めませんでした。通信環境を確認して、開き直してください。');
    document.querySelectorAll('#view-home button').forEach((b) => { b.disabled = true; });
    return;
  }

  const savedHost = load(sessionStorage, HOST_KEY);
  const savedChild = load(sessionStorage, CHILD_KEY);
  const linkCode = /^#(\d{6})$/.test(location.hash) ? location.hash.slice(1) : '';
  $('join-code').value = linkCode;

  if (savedHost) {
    host = savedHost;
    $('total').value = host.cfg.total;
    host.cfg.prizes.forEach((p) => addPrize(p.text, p.count));
    showHost();
    openHost(false);
  } else {
    addPrize('', 1);
    if (savedChild && (!linkCode || linkCode === savedChild.code)) join(savedChild.code);
    else show('home');
  }
})();
