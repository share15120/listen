// Jam YouTube — écoute synchronisée entre potes
// Zéro dépendance : Node.js 18+ suffit (node server.js)

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;

// ---------- Salons (en mémoire) ----------
// room = { code, current, queue, playing, startedAt, pausedAt, clients:Set, users:Map }
const rooms = new Map();
let nextTrackId = 1;

function getRoom(code) {
  code = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
  if (!code) return null;
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      current: null,      // morceau en cours
      queue: [],          // morceaux à venir
      playing: false,
      startedAt: 0,       // heure serveur (ms) correspondant à la position 0 du morceau
      pausedAt: 0,        // position (s) quand c'est en pause
      clients: new Set(),
      users: new Map(),   // clientId -> pseudo
    });
  }
  return rooms.get(code);
}

function position(room) {
  if (!room.current) return 0;
  return room.playing ? (Date.now() - room.startedAt) / 1000 : room.pausedAt;
}

function publicState(room) {
  return {
    code: room.code,
    current: room.current,
    queue: room.queue,
    playing: room.playing,
    position: position(room),
    serverTime: Date.now(),
    users: [...room.users.values()],
  };
}

function broadcast(room) {
  const data = `event: state\ndata: ${JSON.stringify(publicState(room))}\n\n`;
  for (const res of room.clients) res.write(data);
}

function playTrack(room, track, at = 0) {
  room.current = track;
  room.playing = !!track;
  room.pausedAt = at;
  room.startedAt = Date.now() - at * 1000;
}

function nextTrack(room) {
  const track = room.queue.shift() || null;
  playTrack(room, track, 0);
}

// ---------- Actions envoyées par les clients ----------
function handleAction(room, a, user) {
  switch (a.type) {
    case "add": {
      if (!/^[A-Za-z0-9_-]{11}$/.test(a.videoId || "")) return "videoId invalide";
      const track = {
        id: nextTrackId++,
        videoId: a.videoId,
        title: String(a.title || "Sans titre").slice(0, 200),
        thumbnail: String(a.thumbnail || `https://i.ytimg.com/vi/${a.videoId}/mqdefault.jpg`).slice(0, 500),
        addedBy: user,
      };
      if (!room.current) playTrack(room, track, 0);
      else room.queue.push(track);
      break;
    }
    case "play":
      if (room.current && !room.playing) {
        room.playing = true;
        room.startedAt = Date.now() - room.pausedAt * 1000;
      }
      break;
    case "pause":
      if (room.current && room.playing) {
        room.pausedAt = position(room);
        room.playing = false;
      }
      break;
    case "seek": {
      const t = Math.max(0, Number(a.position) || 0);
      room.pausedAt = t;
      room.startedAt = Date.now() - t * 1000;
      break;
    }
    case "next":
      nextTrack(room);
      break;
    case "ended":
      // Plusieurs clients signalent la fin : on n'avance qu'une fois
      if (room.current && room.current.id === a.trackId) nextTrack(room);
      else return null;
      break;
    case "remove":
      room.queue = room.queue.filter((t) => t.id !== a.trackId);
      break;
    case "playNow": {
      const i = room.queue.findIndex((t) => t.id === a.trackId);
      if (i >= 0) playTrack(room, room.queue.splice(i, 1)[0], 0);
      break;
    }
    case "moveUp": {
      const i = room.queue.findIndex((t) => t.id === a.trackId);
      if (i > 0) [room.queue[i - 1], room.queue[i]] = [room.queue[i], room.queue[i - 1]];
      break;
    }
    default:
      return "action inconnue";
  }
  broadcast(room);
  return null;
}

// ---------- Recherche via Brave Search ----------
function extractVideoId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (host === "youtu.be") return u.pathname.slice(1, 12);
    if (host === "youtube.com") {
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

// À partir d'un lien YouTube collé, on retrouve le titre (service public de YouTube, sans clé)
async function lookupLink(link) {
  const id = extractVideoId(link.trim());
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error("Ce n'est pas un lien YouTube valide");
  const info = { videoId: id, title: "Vidéo YouTube", channel: "", thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` };
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + id)}`);
    if (r.ok) {
      const j = await r.json();
      info.title = j.title || info.title;
      info.channel = j.author_name || "";
    }
  } catch {}
  return info;
}

// ---------- Serveur HTTP ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 10000) { reject(new Error("trop gros")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    // Page principale
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return fs.createReadStream(path.join(__dirname, "public", "index.html")).pipe(res);
    }

    // Heure du serveur (pour caler les horloges)
    if (url.pathname === "/api/time") return sendJson(res, 200, { t: Date.now() });

    // Infos d'un lien YouTube collé
    if (url.pathname === "/api/lookup") {
      try {
        return sendJson(res, 200, await lookupLink((url.searchParams.get("url") || "").slice(0, 500)));
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    // /api/room/:code/events  (flux temps réel, Server-Sent Events)
    if (parts[0] === "api" && parts[1] === "room" && parts[3] === "events" && req.method === "GET") {
      const room = getRoom(parts[2]);
      if (!room) return sendJson(res, 400, { error: "code invalide" });
      const name = (url.searchParams.get("name") || "Anonyme").slice(0, 30);
      const clientId = Math.random().toString(36).slice(2);

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      room.clients.add(res);
      room.users.set(clientId, name);
      broadcast(room);

      const ping = setInterval(() => res.write(": ping\n\n"), 20000);
      req.on("close", () => {
        clearInterval(ping);
        room.clients.delete(res);
        room.users.delete(clientId);
        if (room.clients.size === 0) {
          // On garde le salon 10 min au cas où quelqu'un revient
          setTimeout(() => { if (room.clients.size === 0) rooms.delete(room.code); }, 10 * 60 * 1000);
        } else broadcast(room);
      });
      return;
    }

    // /api/room/:code/action
    if (parts[0] === "api" && parts[1] === "room" && parts[3] === "action" && req.method === "POST") {
      const room = getRoom(parts[2]);
      if (!room) return sendJson(res, 400, { error: "code invalide" });
      const body = await readBody(req);
      const err = handleAction(room, body, String(body.user || "Anonyme").slice(0, 30));
      return err ? sendJson(res, 400, { error: err }) : sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: "introuvable" });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`🎵 Jam YouTube lancé sur http://localhost:${PORT}`);
});
