"use strict";

/**
 * Onyx Surf — servidor online de salas (lobby + relay de estado).
 *
 * Protocolo: JSON sobre WebSocket. Ver README-IMPLANTACAO.md.
 * As salas ficam apenas na memória: reiniciar o servidor apaga todas.
 *
 * Variáveis de ambiente:
 *   PORT  porta HTTP/WebSocket (padrão 8080; o Render define sozinho)
 *   HOST  endereço de escuta (padrão 0.0.0.0; use 127.0.0.1 atrás do Caddy)
 */

const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "0.0.0.0";

// Sem caracteres ambíguos: nada de 0/O/1/I.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

const MAX_MESSAGE_BYTES = 16 * 1024; // 16 KB por mensagem
const MAX_STATE_PER_SECOND = 30; // state e bot_state, por cliente
const MAX_MESSAGES_PER_SECOND = 200; // teto geral, por cliente
const MAX_NAME_LENGTH = 16;
const VALID_EVENTS = new Set(["died", "finished", "turbo", "brake"]);

/** @type {Map<string, object>} código -> sala */
const rooms = new Map();
/** @type {Set<object>} clientes conectados */
const clients = new Set();
let nextClientId = 1; // ids numéricos: o cliente Godot usa inteiros
const matchQueue = []; // fila da partida rápida
let queueTimer = null;
let queueDeadline = 0;

// ---------------------------------------------------------------- utilidades

function clampInt(value, min, max, fallback) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeName(value) {
  const name = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return name || "Jogador";
}

function sanitizeColor(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const color = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 32);
  return color || "#ffffff";
}

/** Número finito ou 0 (evita repassar NaN/Infinity/objetos). */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Campo "state" do jogador: aceita texto curto ou número. */
function sanitizeStateField(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return String(value ?? "").slice(0, 32);
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) {
      code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error("Não foi possível gerar um código de sala.");
}

function send(client, message) {
  if (client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify(message));
  }
}

function sendError(client, message) {
  send(client, { type: "error", message });
}

function rosterOf(room) {
  return room.players.map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    ready: p.ready,
  }));
}

function broadcastRoom(room) {
  const message = {
    type: "room",
    code: room.code,
    host_id: room.hostId,
    roster: rosterOf(room),
    config: { ...room.config },
  };
  for (const player of room.players) send(player, message);
}

function broadcastToOthers(room, sender, message) {
  for (const player of room.players) {
    if (player !== sender) send(player, message);
  }
}

// ------------------------------------------------------------------- salas

function leaveRoom(client) {
  const room = client.room;
  if (!room) return;
  client.room = null;
  client.ready = false;

  const index = room.players.indexOf(client);
  if (index !== -1) room.players.splice(index, 1);

  if (room.players.length === 0) {
    rooms.delete(room.code); // limpa sala vazia
    return;
  }

  // Host saiu: promove o próximo jogador da lista.
  if (room.hostId === client.id) {
    room.hostId = room.players[0].id;
  }

  broadcastToOthers(room, client, {
    type: "peer_left",
    id: client.id,
    name: client.name,
  });
  broadcastRoom(room);
}

function enterRoom(client, room, name, color) {
  client.name = sanitizeName(name);
  client.color = sanitizeColor(color);
  client.ready = false;
  client.room = room;
  room.players.push(client);
  broadcastRoom(room);
}

// -------------------------------------------------------------- manipuladores

function handleCreate(client, msg) {
  removeFromQueue(client);
  if (client.room) leaveRoom(client);

  const room = {
    code: generateRoomCode(),
    hostId: client.id,
    players: [],
    started: false,
    config: {
      max_players: clampInt(msg.max_players, 2, 4, 4),
      bots_enabled: Boolean(msg.bots_enabled),
      bot_count: clampInt(msg.bot_count, 0, 3, 0),
    },
  };
  rooms.set(room.code, room);
  enterRoom(client, room, msg.name, msg.color);
}

function handleJoin(client, msg) {
  const code = String(msg.code ?? "").trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    sendError(client, "Código de sala inválido. Confira o código e tente de novo.");
    return;
  }
  if (client.room === room) {
    broadcastRoom(room);
    return;
  }
  if (room.started) {
    sendError(client, "A corrida dessa sala já começou.");
    return;
  }
  if (room.players.length >= room.config.max_players) {
    sendError(client, "A sala está cheia.");
    return;
  }
  removeFromQueue(client);
  if (client.room) leaveRoom(client);
  enterRoom(client, room, msg.name, msg.color);
}

// ------------------------------------------------------- partida rápida
function queueConfig() {
  const first = matchQueue[0];
  return first ? first.queueConfig : { max_players: 4, bots_enabled: true, bot_count: 3 };
}

function broadcastQueue(countdown) {
  const cfg = queueConfig();
  const message = {
    type: "queue",
    found: matchQueue.length,
    target: cfg.max_players,
    countdown: Math.max(0, Math.ceil(countdown)),
  };
  for (const player of matchQueue) send(player, message);
}

function removeFromQueue(client) {
  const index = matchQueue.indexOf(client);
  if (index === -1) return;
  matchQueue.splice(index, 1);
  if (matchQueue.length === 0 && queueTimer) {
    clearInterval(queueTimer);
    queueTimer = null;
  } else if (matchQueue.length > 0) {
    broadcastQueue((queueDeadline - Date.now()) / 1000);
  }
}

function startQueuedMatch() {
  if (queueTimer) {
    clearInterval(queueTimer);
    queueTimer = null;
  }
  const players = matchQueue.splice(0, matchQueue.length);
  if (players.length === 0) return;
  const cfg = { ...players[0].queueConfig };
  // Se demorou e faltou gente, completa com bots para não travar.
  const missing = cfg.max_players - players.length;
  if (missing > 0) {
    cfg.bots_enabled = true;
    cfg.bot_count = Math.max(cfg.bot_count, missing);
  }
  const room = {
    code: generateRoomCode(),
    hostId: players[0].id,
    players: [],
    started: true,
    config: cfg,
  };
  rooms.set(room.code, room);
  for (const player of players) {
    player.room = room;
    player.ready = true;
    room.players.push(player);
  }
  broadcastRoom(room);
  const message = {
    type: "start",
    seed: crypto.randomInt(1, 2147483647),
    host_id: room.hostId,
    roster: rosterOf(room),
    config: { ...room.config },
    quick_match: true,
  };
  for (const player of room.players) send(player, message);
}

function handleQueue(client, msg) {
  if (client.room) leaveRoom(client);
  client.name = sanitizeName(msg.name);
  client.color = sanitizeColor(msg.color);
  client.queueConfig = {
    max_players: clampInt(msg.max_players, 2, 4, 4),
    bots_enabled: msg.bots_enabled === undefined ? true : Boolean(msg.bots_enabled),
    bot_count: clampInt(msg.bot_count, 0, 3, 3),
  };
  if (!matchQueue.includes(client)) matchQueue.push(client);
  const cfg = queueConfig();
  if (matchQueue.length >= cfg.max_players) {
    startQueuedMatch();
    return;
  }
  // Com 2+ jogadores, espera poucos segundos para encher; sozinho,
  // espera um pouco mais e depois completa com bots.
  const waitSeconds = matchQueue.length >= 2 ? 5 : 12;
  queueDeadline = Date.now() + waitSeconds * 1000;
  broadcastQueue(waitSeconds);
  if (!queueTimer) {
    queueTimer = setInterval(() => {
      const remaining = (queueDeadline - Date.now()) / 1000;
      if (remaining <= 0) {
        startQueuedMatch();
      } else {
        broadcastQueue(remaining);
      }
    }, 1000);
    queueTimer.unref();
  }
}

function handleReady(client, msg) {
  if (!client.room) {
    sendError(client, "Você não está em nenhuma sala.");
    return;
  }
  client.ready = Boolean(msg.ready);
  broadcastRoom(client.room);
}

function handleStart(client) {
  const room = client.room;
  if (!room) {
    sendError(client, "Você não está em nenhuma sala.");
    return;
  }
  if (room.hostId !== client.id) {
    sendError(client, "Somente o anfitrião pode iniciar a corrida.");
    return;
  }
  if (room.started) {
    sendError(client, "A corrida já começou.");
    return;
  }
  if (!room.players.every((p) => p.ready)) {
    sendError(client, "Nem todos os jogadores estão prontos.");
    return;
  }
  room.started = true;
  const message = {
    type: "start",
    seed: crypto.randomInt(1, 2147483647),
    host_id: room.hostId,
    roster: rosterOf(room),
    config: { ...room.config },
  };
  for (const player of room.players) send(player, message);
}

function handleState(client, msg) {
  if (!client.room) return; // sem sala: ignora em silêncio
  broadcastToOthers(client.room, client, {
    type: "state",
    from: client.id,
    dist: num(msg.dist),
    lane: num(msg.lane),
    x: num(msg.x),
    y: num(msg.y),
    state: sanitizeStateField(msg.state),
    alive: Boolean(msg.alive),
    finished: Boolean(msg.finished),
    coins: num(msg.coins),
    score: num(msg.score),
    speed: num(msg.speed),
  });
}

function handleEvent(client, msg) {
  if (!client.room) {
    sendError(client, "Você não está em nenhuma sala.");
    return;
  }
  if (!VALID_EVENTS.has(msg.event)) {
    sendError(client, "Evento inválido.");
    return;
  }
  broadcastToOthers(client.room, client, {
    type: "event",
    from: client.id,
    event: msg.event,
    dist: num(msg.dist),
    coins: num(msg.coins),
    score: num(msg.score),
  });
}

function sanitizeBot(bot) {
  if (!bot || typeof bot !== "object") return null;
  return {
    name: sanitizeName(bot.name),
    dist: num(bot.dist),
    lane: num(bot.lane),
    x: num(bot.x),
    y: num(bot.y),
    state: sanitizeStateField(bot.state),
    alive: Boolean(bot.alive),
    coins: num(bot.coins),
    score: num(bot.score),
    speed: num(bot.speed),
    color: sanitizeColor(bot.color),
  };
}

function handleBotState(client, msg) {
  const room = client.room;
  if (!room) return;
  if (room.hostId !== client.id) return; // só o host transmite os bots
  if (!Array.isArray(msg.bots)) return;
  const bots = msg.bots.slice(0, 3).map(sanitizeBot).filter(Boolean);
  broadcastToOthers(room, client, { type: "bot_state", from: client.id, bots });
}

// ------------------------------------------------------------- limite de taxa

/** Janela deslizante simples: true se ainda pode enviar. */
function allowRate(timestamps, limit, now) {
  while (timestamps.length && timestamps[0] <= now - 1000) timestamps.shift();
  if (timestamps.length >= limit) return false;
  timestamps.push(now);
  return true;
}

// -------------------------------------------------------------------- HTTP

const httpServer = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (req.method === "GET" && path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: clients.size, queue: matchQueue.length }));
    return;
  }
  if (req.method === "GET" && path === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Onyx Surf: servidor de salas online. Conecte pelo jogo (WebSocket).\n");
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Não encontrado.\n");
});

// --------------------------------------------------------------- WebSocket

const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MESSAGE_BYTES });

wss.on("connection", (ws) => {
  const client = {
    id: nextClientId++,
    ws,
    name: "Jogador",
    color: "#ffffff",
    ready: false,
    room: null,
    alive: true,
    messageTimes: [],
    stateTimes: [],
  };
  clients.add(client);
  send(client, { type: "welcome", id: client.id });

  ws.on("pong", () => {
    client.alive = true;
  });

  ws.on("message", (data) => {
    const now = Date.now();
    if (!allowRate(client.messageTimes, MAX_MESSAGES_PER_SECOND, now)) return;
    if (data.length > MAX_MESSAGE_BYTES) {
      sendError(client, "Mensagem grande demais.");
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      sendError(client, "Mensagem inválida (não é JSON).");
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      sendError(client, "Mensagem inválida.");
      return;
    }

    switch (msg.type) {
      case "create":
        handleCreate(client, msg);
        break;
      case "join":
        handleJoin(client, msg);
        break;
      case "ready":
        handleReady(client, msg);
        break;
      case "start":
        handleStart(client);
        break;
      case "state":
        if (allowRate(client.stateTimes, MAX_STATE_PER_SECOND, now)) {
          handleState(client, msg);
        } // excesso é descartado em silêncio
        break;
      case "event":
        handleEvent(client, msg);
        break;
      case "bot_state":
        if (allowRate(client.stateTimes, MAX_STATE_PER_SECOND, now)) {
          handleBotState(client, msg);
        }
        break;
      case "queue":
        handleQueue(client, msg);
        break;
      case "leave":
        removeFromQueue(client);
        leaveRoom(client);
        break;
      case "ping":
        send(client, { type: "pong" });
        break;
      default:
        sendError(client, "Tipo de mensagem desconhecido.");
    }
  });

  const cleanup = () => {
    clients.delete(client);
    removeFromQueue(client);
    leaveRoom(client);
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

// Remove conexões mortas (sem resposta ao ping do WebSocket).
const heartbeat = setInterval(() => {
  for (const client of clients) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
  }
}, 30000);
heartbeat.unref();

httpServer.listen(PORT, HOST, () => {
  console.log(`Onyx Surf: servidor ouvindo em http://${HOST}:${PORT} (WebSocket no mesmo endereço)`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    console.log(`Recebido ${signal}, encerrando...`);
    clearInterval(heartbeat);
    for (const client of clients) client.ws.close(1001, "Servidor encerrando");
    wss.close(() => httpServer.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
