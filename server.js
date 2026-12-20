
const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const path = require("path");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 10000;
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => {
  res.json({ status: "ok", game: "BUFALOBAR" });
});

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = "";
    for (let i = 0; i < 5; i++) {
      code += chars[crypto.randomInt(chars.length)];
    }
  } while (rooms.has(code));
  return code;
}

function send(ws, type, data = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, ...data }));
  }
}

function broadcast(room, type, data = {}) {
  for (const player of room.players) {
    send(player, type, data);
  }
}

function publicState(room) {
  return {
    code: room.code,
    players: room.players.map((p, index) => ({
      number: index + 1,
      name: room.names[index]
    })),
    currentPlayer: room.currentPlayer,
    tries: room.tries,
    best: room.best,
    started: room.started
  };
}

function updateRoom(room) {
  broadcast(room, "room_state", publicState(room));
}

function removePlayer(ws) {
  const code = ws.roomCode;
  if (!code) return;

  const room = rooms.get(code);
  if (!room) return;

  const index = room.players.indexOf(ws);
  if (index === -1) return;

  room.players.splice(index, 1);
  room.names.splice(index, 1);

  if (room.players.length === 0) {
    rooms.delete(code);
    return;
  }

  room.started = false;
  room.currentPlayer = 0;
  room.tries = [0, 0];
  room.best = [0, 0];

  for (const player of room.players) {
    player.roomCode = null;
  }

  broadcast(room, "opponent_left", {
    message: "Ton adversaire a quitté la partie."
  });

  rooms.delete(code);
}

wss.on("connection", (ws) => {
  ws.id = crypto.randomUUID();
  ws.roomCode = null;

  send(ws, "connected", {
    message: "Connexion au serveur BUFALOBAR réussie."
  });

  ws.on("message", (raw) => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      send(ws, "error", { message: "Message invalide." });
      return;
    }

    // Créer une partie
    if (msg.type === "create_room") {
      if (ws.roomCode) {
        send(ws, "error", { message: "Tu es déjà dans une partie." });
        return;
      }

      const code = makeCode();

      const room = {
        code,
        players: [ws],
        names: [String(msg.name || "Joueur 1").slice(0, 18)],
        currentPlayer: 0,
        tries: [0, 0],
        best: [0, 0],
        started: false
      };

      rooms.set(code, room);
      ws.roomCode = code;

      send(ws, "room_created", { code });
      updateRoom(room);
      return;
    }

    // Rejoindre une partie
    if (msg.type === "join_room") {
      if (ws.roomCode) {
        send(ws, "error", { message: "Tu es déjà dans une partie." });
        return;
      }

      const code = String(msg.code || "").toUpperCase().trim();
      const room = rooms.get(code);

      if (!room) {
        send(ws, "error", { message: "Code de partie introuvable." });
        return;
      }

      if (room.players.length >= 2) {
        send(ws, "error", { message: "Cette partie est déjà complète." });
        return;
      }

      room.players.push(ws);
      room.names.push(String(msg.name || "Joueur 2").slice(0, 18));
      ws.roomCode = code;

      broadcast(room, "joined", {
        message: "Les deux joueurs sont connectés."
      });

      updateRoom(room);
      return;
    }

    const room = rooms.get(ws.roomCode);
    if (!room) {
      send(ws, "error", { message: "Aucune partie active." });
      return;
    }

    const playerIndex = room.players.indexOf(ws);
    if (playerIndex === -1) return;

    // Démarrer la partie
    if (msg.type === "start_game") {
      if (room.players.length !== 2) {
        send(ws, "error", {
          message: "Il faut deux joueurs pour commencer."
        });
        return;
      }

      if (playerIndex !== 0) {
        send(ws, "error", {
          message: "Seul le créateur peut démarrer la partie."
        });
        return;
      }

      room.started = true;
      room.currentPlayer = 0;
      room.tries = [0, 0];
      room.best = [0, 0];

      broadcast(room, "game_started", publicState(room));
      return;
    }

    // Lancer un verre : seul le joueur dont c'est le tour peut lancer.
    if (msg.type === "shot") {
      if (!room.started || playerIndex !== room.currentPlayer) {
        send(ws, "error", { message: "Ce n'est pas ton tour." });
        return;
      }

      if (room.tries[playerIndex] >= 3) {
        send(ws, "error", { message: "Tes trois essais sont terminés." });
        return;
      }

      const glass = ["highball", "whisky", "flute"].includes(msg.glass)
        ? msg.glass
        : "highball";

      const power = Number(msg.power);
      if (!Number.isFinite(power) || power < 0 || power > 100) {
        send(ws, "error", { message: "Puissance de lancer invalide." });
        return;
      }

      broadcast(room, "shot", {
        player: playerIndex,
        glass,
        power
      });
      return;
    }

    // Résultat du lancer envoyé par le joueur actif.
    if (msg.type === "shot_result") {
      if (!room.started || playerIndex !== room.currentPlayer) return;

      if (room.tries[playerIndex] >= 3) return;

      const points = Math.max(
        0,
        Math.min(10000, Math.round(Number(msg.points) || 0))
      );

      room.tries[playerIndex]++;
      room.best[playerIndex] = Math.max(
        room.best[playerIndex],
        points
      );

      const completed = room.tries.every(value => value >= 3);

      if (!completed) {
        room.currentPlayer = room.currentPlayer === 0 ? 1 : 0;

        if (room.tries[room.currentPlayer] >= 3) {
          room.currentPlayer = room.currentPlayer === 0 ? 1 : 0;
        }
      }

      broadcast(room, "shot_finished", {
        player: playerIndex,
        points,
        fallen: Boolean(msg.fallen),
        state: publicState(room),
        completed
      });

      if (completed) {
        room.started = false;
        broadcast(room, "game_finished", {
          best: room.best,
          names: room.names
        });
      }

      return;
    }

    if (msg.type === "leave_room") {
      removePlayer(ws);
      return;
    }
  });

  ws.on("close", () => removePlayer(ws));
  ws.on("error", () => removePlayer(ws));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`BUFALOBAR lancé sur le port ${PORT}`);
});
