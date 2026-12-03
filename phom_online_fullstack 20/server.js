const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_FILE = path.join(__dirname, 'accounts.json');
let memAccounts = {};
try {
  if (fs.existsSync(DATA_FILE)) memAccounts = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (_) {}
function loadAccounts() {
  return memAccounts;
}
function saveAccounts(acc) {
  memAccounts = acc;
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(acc, null, 2)); } catch (_) {}
}
function hashPw(pw) {
  return crypto.createHash('sha256').update(String(pw)).digest('hex');
}
function recordServerMatch(room, player, outcome, delta) {
  if (!player.username) return;
  const accounts = loadAccounts();
  const acc = accounts[player.username];
  if (!acc) return;
  acc.gamesPlayed = (acc.gamesPlayed || 0) + 1;
  if (delta > 0) acc.wins = (acc.wins || 0) + 1;
  acc.totalNet = (acc.totalNet || 0) + delta;
  acc.history = acc.history || [];
  acc.history.unshift({
    time: new Date().toLocaleString('vi-VN'),
    room: room.code,
    outcome,
    delta
  });
  if (acc.history.length > 20) acc.history.pop();
  saveAccounts(accounts);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

function genRoomCode() {
  return 'PHOM-' + Math.floor(1000 + Math.random() * 9000);
}

function createDeck() {
  const deck = [];
  let id = 1;
  for (let s = 0; s < 4; s++) {
    for (let r = 1; r <= 13; r++) deck.push({ id: id++, rank: r, suit: s });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function isValidPhom(cards) {
  if (cards.length < 3) return false;
  if (cards.every(c => c.rank === cards[0].rank) && cards.length <= 4) {
    return new Set(cards.map(c => c.suit)).size === cards.length;
  }
  if (cards.every(c => c.suit === cards[0].suit)) {
    const sorted = [...cards].sort((a, b) => a.rank - b.rank);
    return sorted.every((c, i) => i === 0 || c.rank === sorted[i - 1].rank + 1);
  }
  return false;
}

function generateCandidatePhoms(cards) {
  const candidates = [];
  const byRank = new Map();
  const bySuit = new Map();
  for (const c of cards) {
    if (!byRank.has(c.rank)) byRank.set(c.rank, []);
    byRank.get(c.rank).push(c);
    if (!bySuit.has(c.suit)) bySuit.set(c.suit, []);
    bySuit.get(c.suit).push(c);
  }
  for (const g of byRank.values()) {
    if (g.length === 3) candidates.push(g);
    if (g.length === 4) {
      candidates.push(g);
      for (let i = 0; i < 4; i++) candidates.push(g.filter((_, idx) => idx !== i));
    }
  }
  for (const g of bySuit.values()) {
    if (g.length < 3) continue;
    const s = [...g].sort((a, b) => a.rank - b.rank);
    for (let i = 0; i < s.length; i++) {
      const run = [s[i]];
      for (let j = i + 1; j < s.length; j++) {
        if (s[j].rank === run[run.length - 1].rank + 1) {
          run.push(s[j]);
          if (run.length >= 3) candidates.push([...run]);
        } else break;
      }
    }
  }
  return candidates;
}

function findBestPhomPartition(cards, mustIncludeIds = []) {
  const candidates = generateCandidatePhoms(cards);
  const idToIdx = new Map(cards.map((c, i) => [c.id, i]));
  const mustMask = mustIncludeIds.reduce((m, id) => {
    const idx = idToIdx.get(id);
    return idx !== undefined ? m | (1 << idx) : m;
  }, 0);
  const mustSet = new Set(mustIncludeIds);
  const candMasks = candidates
    .filter(ph => ph.filter(c => mustSet.has(c.id)).length <= 1)
    .map(ph => ({
      ph,
      mask: ph.reduce((m, c) => m | (1 << idToIdx.get(c.id)), 0),
      pts: ph.reduce((s, c) => s + c.rank, 0)
    }));
  const totalPts = cards.reduce((s, c) => s + c.rank, 0);
  let bestSaved = -1, bestCombo = [];

  function dfs(idx, used, saved, chosen) {
    if ((used & mustMask) === mustMask && saved > bestSaved) {
      bestSaved = saved;
      bestCombo = [...chosen];
    }
    for (let i = idx; i < candMasks.length; i++) {
      const it = candMasks[i];
      if ((used & it.mask) !== 0) continue;
      chosen.push(it.ph);
      dfs(i + 1, used | it.mask, saved + it.pts, chosen);
      chosen.pop();
    }
  }
  dfs(0, 0, 0, []);
  if (bestSaved === -1) return null;
  const usedIds = new Set(bestCombo.flat().map(c => c.id));
  return {
    phoms: bestCombo,
    rac: cards.filter(c => !usedIds.has(c.id)),
    score: totalPts - bestSaved,
    hasPhom: bestCombo.length > 0
  };
}

function checkIsU(hand, eatenIds) {
  const res = findBestPhomPartition(hand, eatenIds);
  if (!res) return null;
  if (res.rac.length === 0 && res.phoms.length > 0) {
    return { phoms: res.phoms, discard: null, isUTron: hand.length === 10 };
  }
  if (hand.length === 10 && res.rac.length === 1 && !eatenIds.includes(res.rac[0].id)) {
    return { phoms: res.phoms, discard: res.rac[0], isUTron: false };
  }
  return null;
}

function sanitizeRoomForPlayer(room, socketId) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    matchCount: room.matchCount,
    currentTurnIdx: room.currentTurnIdx,
    turnDirection: room.turnDirection || 1,
    isPaused: Boolean(room.isPaused),
    deckCount: room.deck.length,
    lastDiscard: room.lastDiscard,
    settings: room.settings,
    spectators: room.spectators,
    chatMessages: room.chatMessages.slice(-50),
    roundHistory: room.roundHistory || [],
    lastRoundSummary: (room.roundHistory && room.roundHistory[0]) || null,
    pendingRequests: socketId === room.hostId ? room.pendingRequests : [],
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      initialChips: p.initialChips,
      chips: p.chips,
      handCount: p.hand.length,
      hand: (p.id === socketId || room.phase === 'END' || (p.allowedViewers && p.allowedViewers.includes(socketId))) ? p.hand : [],
      allowedViewers: p.id === socketId ? (p.allowedViewers || []) : [],
      eatenIds: p.id === socketId ? p.eatenIds : [],
      eatenCards: p.eatenCards || [],
      lastDrawnCardId: p.id === socketId ? (p.lastDrawnCardId || null) : null,
      discards: p.discards,
      laidPhoms: p.laidPhoms,
      hasLaidDown: p.hasLaidDown,
      isReady: Boolean(p.isReady),
      isOnline: p.isOnline !== false,
      isAfk: Boolean(p.isAfk),
      isU: p.isU,
      isUTron: p.isUTron,
      roundDelta: p.roundDelta
    }))
  };
}

function broadcastRoom(room) {
  for (const p of room.players) {
    io.to(p.id).emit('room_state', sanitizeRoomForPlayer(room, p.id));
  }
  for (const sp of room.spectators) {
    io.to(sp.id).emit('room_state', sanitizeRoomForPlayer(room, sp.id));
  }
  for (const req of room.pendingRequests) {
    io.to(req.socketId).emit('join_pending', { code: room.code });
  }
}

const SUIT_SYM = ['♠', '♣', '♦', '♥'];
const RANK_SYM = {1:'A',2:'2',3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'10',11:'J',12:'Q',13:'K'};
function cardStr(c) { return `${RANK_SYM[c.rank]}${SUIT_SYM[c.suit]}`; }

function pushTimeline(room, text) {
  const msg = {
    sender: 'Hệ thống',
    isSystem: true,
    isSpectator: false,
    text,
    time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  };
  room.chatMessages.push(msg);
  if (room.chatMessages.length > 80) room.chatMessages.shift();
  io.to(room.code).emit('chat_message', msg);
}

function clearRoomTimer(room) {
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
  if (room.afkTimer) {
    clearTimeout(room.afkTimer);
    room.afkTimer = null;
  }
}

function markPlayerActive(room, player) {
  if (!player) return;
  player.consecutiveTimeouts = 0;
  if (player.isAfk) {
    player.isAfk = false;
    pushTimeline(room, `🟢 ${player.name} đã quay lại bàn chơi`);
  }
}

function pickSmartAutoDiscard(player) {
  const eaten = player.eatenIds || [];
  const legal = player.hand.filter(c => {
    if (eaten.includes(c.id)) return false;
    if (eaten.length > 0) {
      const rem = player.hand.filter(x => x.id !== c.id);
      return findBestPhomPartition(rem, eaten) !== null;
    }
    return true;
  });
  if (legal.length === 0) return player.hand[0] || null;
  const part = findBestPhomPartition(player.hand, player.eatenIds || []);
  const phomIds = new Set(part ? part.phoms.flat().map(c => c.id) : []);
  const nonPhom = legal.filter(c => !phomIds.has(c.id));
  const pool = nonPhom.length > 0 ? nonPhom : legal;
  const isCa = (c) => pool.some(o => o.id !== c.id && (o.rank === c.rank || (o.suit === c.suit && Math.abs(o.rank - c.rank) <= 2)));
  const pureRac = pool.filter(c => !isCa(c));
  const finalPool = pureRac.length > 0 ? pureRac : pool;
  finalPool.sort((a, b) => b.rank - a.rank);
  return finalPool[0];
}

function executeAutoPlayForCurrent(room, cur) {
  if (!cur || room.phase === 'IDLE' || room.phase === 'END' || room.isPaused) return;
  if (room.phase === 'DRAW_OR_EAT') {
    if (room.deck.length === 0) return finishRound(room);
    const drawn = room.deck.pop();
    cur.hand.push(drawn);
    cur.lastDrawnCardId = drawn.id;
    room.lastDiscard = null;
    room.phase = 'DISCARD';
    const u = checkIsU(cur.hand, cur.eatenIds || []);
    if (u) return handlePlayerU(room, cur, u, null);
  }
  if (room.phase === 'DISCARD') {
    if (cur.discards.length >= 3 && !cur.hasLaidDown) {
      const part = findBestPhomPartition(cur.hand, cur.eatenIds || []);
      if (part && part.hasPhom) {
        cur.laidPhoms = [...cur.laidPhoms, ...part.phoms];
        const laidIds = new Set(part.phoms.flat().map(c => c.id));
        cur.hand = cur.hand.filter(c => !laidIds.has(c.id));
        cur.eatenIds = (cur.eatenIds || []).filter(id => !laidIds.has(id));
        cur.hasLaidDown = true;
      }
    }
    const chosen = pickSmartAutoDiscard(cur);
    if (chosen) handleDiscard(room, cur, chosen.id);
  }
}

function recordRoundHistory(room, summary) {
  if (!room.roundHistory) room.roundHistory = [];
  room.roundHistory.unshift(summary);
  if (room.roundHistory.length > 5) room.roundHistory.length = 5;
}

function startTurnTimer(room, resumeFrom = null) {
  clearRoomTimer(room);
  const limit = room.settings.turnTimeLimit;
  if (!limit || limit <= 0 || room.phase === 'IDLE' || room.phase === 'END' || room.isPaused) return;
  const curTurnPlayer = room.players[room.currentTurnIdx];
  if (curTurnPlayer && curTurnPlayer.isAfk) {
    room.timeLeft = 2;
    io.to(room.code).emit('timer_tick', room.timeLeft);
    room.afkTimer = setTimeout(() => {
      executeAutoPlayForCurrent(room, room.players[room.currentTurnIdx]);
    }, 1500);
    return;
  }
  room.timeLeft = resumeFrom !== null ? resumeFrom : limit;
  io.to(room.code).emit('timer_tick', room.timeLeft);
  room.timer = setInterval(() => {
    room.timeLeft -= 1;
    io.to(room.code).emit('timer_tick', room.timeLeft);
    if (room.timeLeft <= 0) {
      clearRoomTimer(room);
      const cur = room.players[room.currentTurnIdx];
      if (!cur) return;
      cur.consecutiveTimeouts = (cur.consecutiveTimeouts || 0) + 1;
      if (cur.consecutiveTimeouts >= 2 && !cur.isAfk) {
        cur.isAfk = true;
        pushTimeline(room, `💤 ${cur.name} tạm vắng (AFK) sau 2 lượt hết giờ — hệ thống tự đánh hộ`);
      } else {
        pushTimeline(room, `⏱️ ${cur.name} hết giờ — hệ thống tự đánh hộ`);
      }
      executeAutoPlayForCurrent(room, cur);
    }
  }, 1000);
}

function finishRound(room) {
  room.phase = 'END';
  clearRoomTimer(room);
  for (const p of room.players) {
    if (!p.hasLaidDown) {
      const part = findBestPhomPartition(p.hand, p.eatenIds);
      if (part && part.hasPhom) {
        p.laidPhoms = part.phoms;
        const laid = new Set(part.phoms.flat().map(c => c.id));
        p.hand = p.hand.filter(c => !laid.has(c.id));
      }
      p.hasLaidDown = true;
    }
  }
  const standings = room.players.map(p => ({
    p,
    rac: p.hand.reduce((s, c) => s + c.rank, 0),
    isMom: p.laidPhoms.length === 0
  })).sort((a, b) => (a.isMom !== b.isMom ? (a.isMom ? 1 : -1) : a.rac - b.rac));

  const losses = [0, room.settings.rank2Loss, room.settings.rank3Loss, room.settings.rank4Loss];
  let totalWin = 0;
  standings.forEach((s, idx) => {
    if (idx === 0) return;
    const loss = s.isMom ? room.settings.chayLoss : (losses[idx] ?? room.settings.rank4Loss);
    s.p.chips -= loss;
    s.p.roundDelta = -loss;
    totalWin += loss;
  });
  standings[0].p.chips += totalWin;
  standings[0].p.roundDelta = totalWin;
  const summaryStandings = standings.map((s, idx) => {
    const label = idx === 0 ? 'Nhất' : s.isMom ? 'Cháy (Móm)' : `Hạng ${idx + 1}`;
    recordServerMatch(room, s.p, idx === 0 ? 'Nhất' : s.isMom ? 'Cháy' : `Hạng ${idx + 1}`, s.p.roundDelta);
    return {
      name: s.p.name,
      rankLabel: label,
      racScore: s.rac,
      isMom: s.isMom,
      isU: false,
      roundDelta: s.p.roundDelta,
      phomCount: s.p.laidPhoms.length
    };
  });
  recordRoundHistory(room, {
    matchNumber: room.matchCount,
    isU: false,
    uType: null,
    denInfo: null,
    eatenLog: [...(room.eatenLog || [])],
    standings: summaryStandings
  });
  const momNames = standings.filter(s => s.isMom).map(s => s.p.name);
  if (momNames.length > 0) {
    io.to(room.code).emit('table_effect', {
      type: 'mom',
      title: '🔥 CHÁY (MÓM)!',
      subtitle: `${momNames.join(', ')} không có Phỏm nào (-${room.settings.chayLoss}đ)`
    });
  }
  room.lastWinnerId = standings[0].p.id;
  room.starterIdx = room.players.findIndex(p => p.id === standings[0].p.id);
  broadcastRoom(room);
}

function handlePlayerU(room, winner, uData, denPlayerId = null) {
  room.phase = 'END';
  clearRoomTimer(room);
  if (uData.discard) {
    winner.hand = winner.hand.filter(c => c.id !== uData.discard.id);
    winner.discards.push(uData.discard);
  }
  winner.laidPhoms = [...winner.laidPhoms, ...uData.phoms];
  winner.hand = [];
  winner.hasLaidDown = true;
  winner.isU = true;
  winner.isUTron = uData.isUTron;
  const isUKhan = Boolean(uData.isUKhan);
  const pts = isUKhan ? (room.settings.uKhanPoints ?? 75) : (uData.isUTron ? room.settings.uTronPoints : room.settings.uThuongPoints);
  const isDen = denPlayerId && denPlayerId !== winner.id;
  const total = isDen ? (room.settings.uDenPoints ?? (pts * Math.max(1, room.players.length - 1))) : (pts * Math.max(1, room.players.length - 1));

  if (isDen) {
    for (const p of room.players) {
      if (p.id !== winner.id) {
        if (p.id === denPlayerId) {
          p.chips -= total;
          p.roundDelta = -total;
        } else {
          p.roundDelta = 0;
        }
      }
    }
  } else {
    for (const p of room.players) {
      if (p.id !== winner.id) {
        p.chips -= pts;
        p.roundDelta = -pts;
      }
    }
  }
  winner.chips += total;
  winner.roundDelta = total;
  const uTitle = isUKhan ? '🌟 Ù KHAN!' : (isDen ? '💥 Ù ĐỀN!' : (winner.isUTron ? '👑 Ù TRÒN 10 LÁ!' : '🏆 Ù RỒI!'));
  const denPlayer = isDen ? room.players.find(p => p.id === denPlayerId) : null;
  const uSub = isDen && denPlayer
    ? `${winner.name} Ù — ${denPlayer.name} đền cả làng (-${total}đ)`
    : `${winner.name} thắng lớn (+${total}đ)`;
  const uStandings = room.players.map(p => {
    const label = p.id === winner.id
      ? (isUKhan ? 'Ù Khan' : (isDen ? 'Ù Đền' : (winner.isUTron ? 'Ù tròn' : 'Ù thường')))
      : (p.id === denPlayerId ? 'Bị Ù Đền' : 'Thua Ù');
    recordServerMatch(room, p, label, p.roundDelta);
    return {
      name: p.name,
      rankLabel: label,
      racScore: p.id === winner.id ? 0 : p.hand.reduce((s, c) => s + c.rank, 0),
      isMom: false,
      isU: p.id === winner.id,
      roundDelta: p.roundDelta,
      phomCount: p.laidPhoms.length
    };
  }).sort((a, b) => b.roundDelta - a.roundDelta);
  recordRoundHistory(room, {
    matchNumber: room.matchCount,
    isU: true,
    uType: uTitle,
    denInfo: denPlayer ? { loserName: denPlayer.name, winnerName: winner.name, points: total } : null,
    eatenLog: [...(room.eatenLog || [])],
    standings: uStandings
  });
  io.to(room.code).emit('table_effect', {
    type: 'uWin',
    title: uTitle,
    subtitle: uSub
  });
  room.lastWinnerId = winner.id;
  room.starterIdx = room.players.findIndex(p => p.id === winner.id);
  broadcastRoom(room);
}

function handleDiscard(room, player, cardId) {
  const idx = player.hand.findIndex(c => c.id === cardId);
  if (idx === -1) return;
  const [card] = player.hand.splice(idx, 1);
  player.lastDrawnCardId = null;
  player.discards.push(card);
  player.discardCount = (player.discardCount || 0) + 1;
  room.lastDiscard = { card, fromPlayerId: player.id };
  pushTimeline(room, `👉 ${player.name} đánh ${cardStr(card)}`);
  if (room.players.every(p => p.discards.length >= 4)) {
    finishRound(room);
    return;
  }
  const dir = room.turnDirection || 1;
  const n = room.players.length;
  let nextIdx = (room.currentTurnIdx + dir + n) % n;
  for (let step = 0; step < n; step++) {
    if (room.players[nextIdx].discards.length < 4) break;
    nextIdx = (nextIdx + dir + n) % n;
  }
  room.currentTurnIdx = nextIdx;
  const nextP = room.players[room.currentTurnIdx];
  if (room.deck.length === 0 && nextP && !findBestPhomPartition([...nextP.hand, card], [...(nextP.eatenIds || []), card.id])) {
    finishRound(room);
    return;
  }
  room.phase = 'DRAW_OR_EAT';
  startTurnTimer(room);
  broadcastRoom(room);
}

io.on('connection', (socket) => {
  socket.on('register_account', ({ username, password }) => {
    const u = String(username || '').trim();
    const p = String(password || '').trim();
    if (u.length < 2 || p.length < 3) return socket.emit('auth_error', 'Tên >= 2 ký tự, mật khẩu >= 3 ký tự');
    const accounts = loadAccounts();
    if (accounts[u]) return socket.emit('auth_error', 'Tên đăng nhập đã tồn tại!');
    const token = crypto.randomBytes(24).toString('hex');
    accounts[u] = { username: u, passwordHash: hashPw(p), sessionToken: token, gamesPlayed: 0, wins: 0, totalNet: 0, history: [] };
    saveAccounts(accounts);
    socket.data.username = u;
    socket.emit('auth_success', { username: u, token, gamesPlayed: 0, wins: 0, totalNet: 0, history: [] });
  });

  function autoRejoinActiveRoom(socket, username) {
    for (const room of rooms.values()) {
      const existing = room.players.find(pl => pl.username === username);
      if (existing) {
        if (room.hostId === existing.id || room.hostId === existing.oldId) {
          room.hostId = socket.id;
        }
        existing.id = socket.id;
        existing.isOnline = true;
        socket.join(room.code);
        socket.data.roomCode = room.code;
        pushTimeline(room, `🟢 ${existing.name} đã tự động quay lại bàn!`);
        broadcastRoom(room);
        return true;
      }
    }
    return false;
  }

  socket.on('login_account', ({ username, password }) => {
    const u = String(username || '').trim();
    const p = String(password || '').trim();
    const accounts = loadAccounts();
    const acc = accounts[u];
    if (!acc || acc.passwordHash !== hashPw(p)) return socket.emit('auth_error', 'Sai tên đăng nhập hoặc mật khẩu!');
    if (!acc.sessionToken) {
      acc.sessionToken = crypto.randomBytes(24).toString('hex');
      saveAccounts(accounts);
    }
    socket.data.username = u;
    socket.emit('auth_success', { username: acc.username, token: acc.sessionToken, gamesPlayed: acc.gamesPlayed, wins: acc.wins, totalNet: acc.totalNet, history: acc.history });
    autoRejoinActiveRoom(socket, u);
  });

  socket.on('login_token', ({ username, token }) => {
    const u = String(username || '').trim();
    const accounts = loadAccounts();
    const acc = accounts[u];
    if (!acc || !token || acc.sessionToken !== token) return;
    socket.data.username = u;
    socket.emit('auth_success', { username: acc.username, token: acc.sessionToken, gamesPlayed: acc.gamesPlayed, wins: acc.wins, totalNet: acc.totalNet, history: acc.history });
    autoRejoinActiveRoom(socket, u);
  });

  socket.on('get_account_profile', () => {
    if (!socket.data.username) return;
    const accounts = loadAccounts();
    const acc = accounts[socket.data.username];
    if (acc) socket.emit('auth_success', { username: acc.username, gamesPlayed: acc.gamesPlayed, wins: acc.wins, totalNet: acc.totalNet, history: acc.history });
  });
  socket.on('create_room', ({ name, buyIn, settings }) => {
    if (!socket.data.username) {
      return socket.emit('error_msg', '🔒 Vui lòng đăng nhập hoặc tạo tài khoản trước khi tạo phòng!');
    }
    const code = genRoomCode();
    const room = {
      code,
      hostId: socket.id,
      phase: 'IDLE',
      matchCount: 0,
      starterIdx: 0,
      currentTurnIdx: 0,
      turnDirection: 1,
      isPaused: false,
      deck: [],
      lastDiscard: null,
      pendingRequests: [],
      spectators: [],
      chatMessages: [],
      timer: null,
      timeLeft: 0,
      settings: Object.assign({
        turnTimeLimit: 20,
        eat1Points: 5,
        eat2Points: 10,
        eatChotPoints: 20,
        uThuongPoints: 25,
        uTronPoints: 50,
        uDenPoints: 75,
        uKhanPoints: 75,
        rank2Loss: 5,
        rank3Loss: 10,
        rank4Loss: 15,
        chayLoss: 20,
        allowSendCard: true,
        reverseRotation: false
      }, settings || {}),
      players: [{
        id: socket.id,
        username: socket.data.username || null,
        name: (name || socket.data.username || 'Chủ phòng').slice(0, 18),
        initialChips: Math.max(100, Number(buyIn) || 1000),
        chips: Math.max(100, Number(buyIn) || 1000),
        hand: [], eatenIds: [], eatenCards: [], discards: [], laidPhoms: [],
              hasLaidDown: false, isRevealed: false, isReady: false, isOnline: true, isU: false, isUTron: false, roundDelta: 0, allowedViewers: []
      }]
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastRoom(room);
  });

  socket.on('request_join', ({ code, name, buyIn }) => {
    const room = rooms.get((code || '').trim().toUpperCase());
    if (!room) return socket.emit('error_msg', 'Không tìm thấy mã phòng!');
    // Rejoin nếu trùng username của người đang offline trong phòng
    if (socket.data.username) {
      const existing = room.players.find(p => p.username === socket.data.username);
      if (existing) {
        existing.id = socket.id;
        existing.isOnline = true;
        if (room.hostId === existing.oldId) room.hostId = socket.id;
        socket.join(room.code);
        socket.data.roomCode = room.code;
        pushTimeline(room, `🟢 ${existing.name} đã kết nối lại!`);
        broadcastRoom(room);
        return;
      }
    }
    if (room.players.length >= 4) return socket.emit('error_msg', 'Phòng đã đủ 4 người!');
    if (room.pendingRequests.some(r => r.socketId === socket.id)) return;
    room.pendingRequests.push({
      socketId: socket.id,
      username: socket.data.username || null,
      name: (name || socket.data.username || 'Người chơi').slice(0, 18),
      buyIn: Math.max(100, Number(buyIn) || 1000)
    });
    socket.data.roomCode = room.code;
    broadcastRoom(room);
  });

  socket.on('approve_join', ({ targetSocketId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (room.hostId !== socket.id) return socket.emit('error_msg', 'Chỉ Chủ phòng mới có quyền duyệt!');
    if (room.phase !== 'IDLE' && room.phase !== 'END') {
      return socket.emit('error_msg', 'Ván bài đang chạy, hãy chờ hết ván rồi duyệt người mới!');
    }
    const idx = room.pendingRequests.findIndex(r => r.socketId === targetSocketId);
    if (idx === -1) return;
    if (room.players.length >= 4) return socket.emit('error_msg', 'Bàn đã đủ 4 người chơi!');
    const [req] = room.pendingRequests.splice(idx, 1);
    room.spectators = room.spectators.filter(s => s.id !== req.socketId);
    const targetSocket = io.sockets.sockets.get(req.socketId);
    if (targetSocket) targetSocket.join(room.code);
    room.players.push({
      id: req.socketId,
      username: req.username || null,
      name: req.name,
      initialChips: req.buyIn,
      chips: req.buyIn,
      hand: [], eatenIds: [], eatenCards: [], discards: [], laidPhoms: [],
      hasLaidDown: false, isRevealed: false, isReady: false, isOnline: true, isU: false, isUTron: false, roundDelta: 0, allowedViewers: []
    });
    pushTimeline(room, `✅ Chủ phòng đã duyệt ${req.name} vào bàn (${req.buyIn}đ)`);
    broadcastRoom(room);
  });

  socket.on('reject_join', ({ targetSocketId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    room.pendingRequests = room.pendingRequests.filter(r => r.socketId !== targetSocketId);
    io.to(targetSocketId).emit('join_rejected');
    broadcastRoom(room);
  });

  socket.on('transfer_host', ({ targetSocketId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    if (!room.players.some(p => p.id === targetSocketId)) return;
    room.hostId = targetSocketId;
    broadcastRoom(room);
  });

  socket.on('spectate_room', ({ code, name }) => {
    const room = rooms.get((code || '').trim().toUpperCase());
    if (!room) return socket.emit('error_msg', 'Không tìm thấy mã phòng!');
    if (!room.spectators.some(s => s.id === socket.id) && !room.players.some(p => p.id === socket.id)) {
      room.spectators.push({ id: socket.id, name: (name || 'Khán giả').slice(0, 18) });
    }
    socket.join(room.code);
    socket.data.roomCode = room.code;
    broadcastRoom(room);
  });

  socket.on('request_peek', ({ targetPlayerId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    // Người đang ngồi trong bàn KHÔNG được xin xem bài của người khác; chỉ khán giả mới được
    if (room.players.some(p => p.id === socket.id)) {
      return socket.emit('error_msg', 'Người đang chơi trong bàn không thể xin xem bài người khác!');
    }
    const target = room.players.find(p => p.id === targetPlayerId);
    if (!target || target.id === socket.id) return;
    const requester = room.spectators.find(s => s.id === socket.id);
    if (!requester) return;
    io.to(target.id).emit('peek_request_received', {
      requesterId: socket.id,
      requesterName: requester.name
    });
  });

  socket.on('respond_peek', ({ requesterId, approved }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const target = room.players.find(p => p.id === socket.id);
    if (!target) return;
    if (!target.allowedViewers) target.allowedViewers = [];
    if (approved) {
      // Chỉ cho phép khán giả xem bài của TỐI ĐA 1 NGƯỜI trong bàn: gỡ khỏi các người chơi khác
      for (const other of room.players) {
        if (other.id !== target.id && other.allowedViewers) {
          other.allowedViewers = other.allowedViewers.filter(id => id !== requesterId);
        }
      }
      if (!target.allowedViewers.includes(requesterId)) target.allowedViewers.push(requesterId);
      io.to(requesterId).emit('error_msg', `✅ ${target.name} đã cho phép bạn xem bài (giới hạn 1 người/bàn)!`);
    } else {
      target.allowedViewers = target.allowedViewers.filter(id => id !== requesterId);
      io.to(requesterId).emit('error_msg', `❌ ${target.name} từ chối cho bạn xem bài.`);
    }
    broadcastRoom(room);
  });

  socket.on('kick_member', ({ targetId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || targetId === socket.id) return;
    if (room.phase !== 'IDLE' && room.phase !== 'END') {
      return socket.emit('error_msg', 'Chỉ được kick khi ở phòng chờ hoặc sau khi kết thúc ván!');
    }
    room.players = room.players.filter(p => p.id !== targetId);
    room.spectators = room.spectators.filter(s => s.id !== targetId);
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      targetSocket.leave(room.code);
      targetSocket.data.roomCode = null;
    }
    io.to(targetId).emit('kicked_from_room');
    broadcastRoom(room);
  });

  socket.on('close_room', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    clearRoomTimer(room);
    const code = room.code;
    io.to(code).emit('room_closed', '🚪 Chủ phòng đã đóng bàn chơi.');
    for (const sk of io.sockets.sockets.values()) {
      if (sk.data.roomCode === code) {
        sk.leave(code);
        sk.data.roomCode = null;
      }
    }
    rooms.delete(code);
  });

  socket.on('leave_room', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const isPlayer = room.players.some(p => p.id === socket.id);
    if (isPlayer && room.phase !== 'IDLE' && room.phase !== 'END') {
      return socket.emit('error_msg', 'Chỉ rời bàn được khi ở phòng chờ hoặc sau khi kết thúc ván!');
    }
    if (room.hostId === socket.id) {
      return socket.emit('error_msg', 'Bạn là Chủ phòng — hãy dùng nút Đóng bàn hoặc chuyển Chủ phòng trước!');
    }
    room.players = room.players.filter(p => p.id !== socket.id);
    room.spectators = room.spectators.filter(s => s.id !== socket.id);
    socket.leave(room.code);
    socket.data.roomCode = null;
    socket.emit('room_closed', '👋 Bạn đã rời bàn chơi.');
    broadcastRoom(room);
  });

  socket.on('chat_message', ({ text }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const clean = String(text || '').trim().slice(0, 160);
    if (!clean) return;
    const player = room.players.find(p => p.id === socket.id);
    const spec = room.spectators.find(s => s.id === socket.id);
    if (!player && !spec) return;
    const msg = {
      senderId: socket.id,
      sender: player ? player.name : spec.name,
      isSpectator: !player,
      text: clean,
      time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    };
    room.chatMessages.push(msg);
    if (room.chatMessages.length > 80) room.chatMessages.shift();
    io.to(room.code).emit('chat_message', msg);
  });

  socket.on('toggle_pause', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    if (room.phase !== 'DRAW_OR_EAT' && room.phase !== 'DISCARD') return;
    room.isPaused = !room.isPaused;
    if (room.isPaused) {
      clearRoomTimer(room);
      pushTimeline(room, '⏸️ Chủ phòng đã TẠM DỪNG ván bài');
    } else {
      pushTimeline(room, '▶️ Chủ phòng đã cho TIẾP TỤC ván bài');
      startTurnTimer(room, room.timeLeft > 0 ? room.timeLeft : null);
    }
    broadcastRoom(room);
  });

  socket.on('update_settings', ({ settings }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || !settings) return;
    Object.assign(room.settings, settings);
    broadcastRoom(room);
  });

  socket.on('toggle_ready', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || (room.phase !== 'IDLE' && room.phase !== 'END')) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p) return;
    p.isReady = !p.isReady;
    broadcastRoom(room);
  });

  socket.on('start_game', ({ settings }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.players.length < 2) return;
    const notReady = room.players.filter(p => p.id !== room.hostId && !p.isReady);
    if (notReady.length > 0) {
      return socket.emit('error_msg', `Chờ ${notReady.map(x => x.name).join(', ')} bấm Sẵn sàng!`);
    }
    if (settings) Object.assign(room.settings, settings);
    room.matchCount += 1;
    room.eatenLog = [];
    room.deck = createDeck();
    room.lastDiscard = null;
    if (room.lastWinnerId) {
      const wIdx = room.players.findIndex(p => p.id === room.lastWinnerId);
      if (wIdx !== -1) room.starterIdx = wIdx;
    }
    room.starterIdx = ((room.starterIdx % room.players.length) + room.players.length) % room.players.length;
    room.players.forEach((p, idx) => {
      p.hand = room.deck.splice(0, idx === room.starterIdx ? 10 : 9);
      p.eatenIds = []; p.eatenCards = []; p.discards = []; p.laidPhoms = [];
      p.eatenCountByFrom = {}; p.lastDrawnCardId = null; p.discardCount = 0;
      p.hasLaidDown = false; p.isRevealed = false; p.isReady = false; p.isU = false; p.isUTron = false; p.roundDelta = 0;
    });
    room.turnDirection = (room.settings.reverseRotation && room.matchCount % 2 === 0) ? -1 : 1;
    room.currentTurnIdx = room.starterIdx;
    room.phase = 'DISCARD';
    pushTimeline(room, `🎴 Ván #${room.matchCount} bắt đầu (${room.turnDirection === -1 ? '🔁 Đảo chiều' : '🔄 Chiều thuận'})! ${room.players[room.starterIdx].name} đi đầu.`);
    for (let i = 0; i < room.players.length; i++) {
      const pl = room.players[(room.starterIdx + i) % room.players.length];
      const u = checkIsU(pl.hand, pl.eatenIds);
      if (u) return handlePlayerU(room, pl, u);
      // Check Ù Khan: không có đôi/cạ nào trên tay
      let hasCa = false;
      for (let a = 0; a < pl.hand.length && !hasCa; a++) {
        for (let b = a + 1; b < pl.hand.length; b++) {
          const c1 = pl.hand[a], c2 = pl.hand[b];
          if (c1.rank === c2.rank || (c1.suit === c2.suit && Math.abs(c1.rank - c2.rank) <= 2)) {
            hasCa = true; break;
          }
        }
      }
      if (!hasCa) {
        pushTimeline(room, `🌟 ${pl.name} Ù KHAN!`);
        return handlePlayerU(room, pl, { phoms: [], discard: null, isUTron: false, isUKhan: true });
      }
    }
    startTurnTimer(room);
    broadcastRoom(room);
  });

  socket.on('draw_card', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.isPaused || room.phase !== 'DRAW_OR_EAT') return;
    const p = room.players[room.currentTurnIdx];
    if (!p || p.id !== socket.id) return;
    markPlayerActive(room, p);
    if (room.deck.length === 0) return finishRound(room);
    const drawn = room.deck.pop();
    p.hand.push(drawn);
    p.lastDrawnCardId = drawn.id;
    room.lastDiscard = null;
    room.phase = 'DISCARD';
    const u = checkIsU(p.hand, p.eatenIds);
    if (u) return handlePlayerU(room, p, u);
    startTurnTimer(room);
    broadcastRoom(room);
  });

  socket.on('eat_card', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.isPaused || room.phase !== 'DRAW_OR_EAT' || !room.lastDiscard) return;
    const p = room.players[room.currentTurnIdx];
    if (!p || p.id !== socket.id) return;
    const { card, fromPlayerId } = room.lastDiscard;
    const test = findBestPhomPartition([...p.hand, card], [...p.eatenIds, card.id]);
    if (!test) return socket.emit('error_msg', 'Không thể ăn lá này!');
    const prev = room.players.find(x => x.id === fromPlayerId);
    const isChot = prev && (prev.discardCount >= 4 || prev.discards.length === 4);
    const base = p.eatenIds.length === 0 ? room.settings.eat1Points : room.settings.eat2Points;
    const pts = isChot ? (room.settings.eatChotPoints ?? 20) : base;
    if (prev) {
      prev.discards.pop();
      prev.chips -= pts;
      // Chuyển bài (cân bài đã đánh dây chuyền): áp dụng cho cả 2, 3, 4 người để không ai vượt quá 4 lá
      const n = room.players.length;
      const dir = room.turnDirection || 1;
      const eaterIdx = room.players.findIndex(x => x.id === p.id);
      let currIdx = room.players.findIndex(x => x.id === prev.id);
      for (let step = 0; step < n * 2 && currIdx !== -1 && n >= 2; step++) {
        const backIdx = (currIdx - dir + n) % n;
        const currP = room.players[currIdx];
        const backP = room.players[backIdx];
        if (!backP || backIdx === currIdx) break;
        if (backIdx === eaterIdx && n > 2 && backP.discards.length < 4) break;
        if (backP.discards.length > currP.discards.length) {
          const shifted = backP.discards.pop();
          if (shifted) {
            currP.discards.push(shifted);
            pushTimeline(room, `🔀 Chuyển ${cardStr(shifted)}: ${backP.name} → ${currP.name} để cân vòng`);
          }
          if (backIdx === eaterIdx) break;
          currIdx = backIdx;
        } else {
          let bridged = false;
          for (let jump = 2; jump < n; jump++) {
            const farIdx = (currIdx - dir * jump + n * 10) % n;
            const farP = room.players[farIdx];
            if (farIdx === eaterIdx && n > 2 && farP.discards.length < 4) break;
            if (farP.discards.length > currP.discards.length) {
              let walkIdx = farIdx;
              for (let k = 0; k < jump; k++) {
                const nextWalkIdx = (walkIdx + dir + n) % n;
                const fromP = room.players[walkIdx];
                const toP = room.players[nextWalkIdx];
                const shifted = fromP.discards.pop();
                if (shifted) {
                  toP.discards.push(shifted);
                  pushTimeline(room, `🔀 Chuyển ${cardStr(shifted)}: ${fromP.name} → ${toP.name} để cân vòng`);
                }
                walkIdx = nextWalkIdx;
              }
              currIdx = farIdx;
              bridged = true;
              break;
            }
          }
          if (!bridged) break;
        }
      }
    }
    p.chips += pts;
    p.hand.push(card);
    p.eatenIds.push(card.id);
    if (!p.eatenCards) p.eatenCards = [];
    p.eatenCards.push(card);
    if (!p.eatenCountByFrom) p.eatenCountByFrom = {};
    if (prev) p.eatenCountByFrom[prev.id] = (p.eatenCountByFrom[prev.id] || 0) + 1;
    room.lastDiscard = null;
    room.phase = 'DISCARD';
    markPlayerActive(room, p);
    if (!room.eatenLog) room.eatenLog = [];
    room.eatenLog.push({
      eaterName: p.name,
      victimName: prev ? prev.name : '',
      cardLabel: cardStr(card),
      isChot: Boolean(isChot),
      points: pts
    });
    pushTimeline(room, `⚡ ${p.name} ăn ${isChot ? 'chốt ' : ''}${cardStr(card)} của ${prev ? prev.name : ''} (+${pts}đ)`);
    if (isChot && prev) {
      pushTimeline(room, `🔄 TÁI LƯỢT: ${prev.name} bị ăn chốt!`);
      io.to(room.code).emit('error_msg', `🔄 TÁI LƯỢT: ${p.name} ăn chốt của ${prev.name}!`);
      io.to(room.code).emit('table_effect', {
        type: 'eatChot',
        title: '💥 ĂN CHỐT!',
        subtitle: `${p.name} ăn chốt ${cardStr(card)} của ${prev.name} (+${pts}đ)`
      });
    }
    const u = checkIsU(p.hand, p.eatenIds);
    if (u) return handlePlayerU(room, p, u, prev ? prev.id : null);
    if (prev && p.eatenCountByFrom[prev.id] >= 3) {
      const part3 = findBestPhomPartition(p.hand, p.eatenIds);
      if (part3) return handlePlayerU(room, p, { phoms: part3.phoms, discard: part3.rac[0] || null, isUTron: part3.rac.length === 0 }, prev.id);
    }
    startTurnTimer(room);
    broadcastRoom(room);
  });

  socket.on('lay_phom', ({ cardIds } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.isPaused || room.phase !== 'DISCARD') return;
    const p = room.players[room.currentTurnIdx];
    if (!p || p.id !== socket.id) return;
    markPlayerActive(room, p);
    if (!Array.isArray(cardIds) || cardIds.length < 3) {
      return socket.emit('error_msg', 'Hãy chọn ít nhất 3 lá bài để hạ Phỏm!');
    }
    const chosenCards = p.hand.filter(c => cardIds.includes(c.id));
    if (!isValidPhom(chosenCards)) {
      return socket.emit('error_msg', 'Các lá đã chọn không phải là Phỏm hợp lệ!');
    }
    if (chosenCards.filter(c => (p.eatenIds || []).includes(c.id)).length > 1) {
      return socket.emit('error_msg', 'Mỗi Phỏm chỉ được chứa tối đa 1 lá bài đã ăn!');
    }
    const remHand = p.hand.filter(c => !cardIds.includes(c.id));
    const remEaten = p.eatenIds.filter(id => !cardIds.includes(id));
    if (remEaten.length > 0 && !findBestPhomPartition(remHand, remEaten)) {
      return socket.emit('error_msg', 'Không thể hạ bộ này vì sẽ làm kẹt lá bài đã ăn còn lại!');
    }
    p.laidPhoms = [...p.laidPhoms, chosenCards];
    p.hand = remHand;
    p.eatenIds = remEaten;
    p.hasLaidDown = true;
    pushTimeline(room, `📥 ${p.name} hạ Phỏm [${chosenCards.map(cardStr).join(' ')}]`);
    if (p.hand.length === 0) {
      return handlePlayerU(room, p, { phoms: [], discard: null, isUTron: false }, null);
    }
    broadcastRoom(room);
  });

  socket.on('send_card', ({ cardId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.isPaused || room.phase !== 'DISCARD') return;
    if (!room.settings.allowSendCard) {
      return socket.emit('error_msg', 'Ván này đang tắt tính năng gửi bài!');
    }
    const p = room.players[room.currentTurnIdx];
    if (!p || p.id !== socket.id || !p.hasLaidDown || p.hand.length <= 1) return;
    const card = p.hand.find(c => c.id === cardId);
    if (!card) return;
    for (const target of room.players) {
      if (!target.hasLaidDown) continue;
      for (let i = 0; i < target.laidPhoms.length; i++) {
        if (isValidPhom([...target.laidPhoms[i], card])) {
          target.laidPhoms[i].push(card);
          p.hand = p.hand.filter(c => c.id !== cardId);
          pushTimeline(room, `📤 ${p.name} gửi ${cardStr(card)} vào phỏm của ${target.name}`);
          broadcastRoom(room);
          return;
        }
      }
    }
    socket.emit('error_msg', 'Lá này không gửi được vào phỏm nào trên bàn!');
  });

  socket.on('discard_card', ({ cardId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.isPaused || room.phase !== 'DISCARD') return;
    const p = room.players[room.currentTurnIdx];
    if (!p || p.id !== socket.id) return;
    if (p.eatenIds.includes(cardId)) return socket.emit('error_msg', 'Không thể đánh lá đã ăn!');
    if ((p.eatenIds || []).length > 0) {
      const remAfterDisc = p.hand.filter(c => c.id !== cardId);
      if (!findBestPhomPartition(remAfterDisc, p.eatenIds)) {
        return socket.emit('error_msg', 'Không thể đánh lá này vì sẽ làm kẹt lá bài đã ăn!');
      }
    }
    markPlayerActive(room, p);
    handleDiscard(room, p, cardId);
  });
  socket.on('clear_afk', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (p) {
      markPlayerActive(room, p);
      broadcastRoom(room);
    }
  });
  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (p) {
      p.isOnline = false;
      p.oldId = socket.id;
      pushTimeline(room, `🔴 ${p.name} vừa mất kết nối (Offline)`);
      broadcastRoom(room);
    }
    room.spectators = room.spectators.filter(s => s.id !== socket.id);
    const hadReq = room.pendingRequests.some(r => r.socketId === socket.id);
    if (hadReq) {
      room.pendingRequests = room.pendingRequests.filter(r => r.socketId !== socket.id);
      broadcastRoom(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Phom Online Server running at http://localhost:${PORT}`));
