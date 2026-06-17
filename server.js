const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { createStorage } = require("./storage");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e6,
  cors: { origin: false }
});

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const storage = createStorage(process.env.DATABASE_URL);

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size, storage: storage.kind }));

app.get("/api/history", async (req, res) => {
  const hostToken = cleanText(req.get("x-host-token"), 100);
  if (hostToken.length < 16) return res.status(401).json({ error: "Неизвестный ведущий" });
  try {
    const quizzes = await storage.getHistory(hostToken);
    res.json({ quizzes, persistent: storage.kind === "postgres" });
  } catch (error) {
    console.error("Не удалось загрузить историю:", error);
    res.status(503).json({ error: "История временно недоступна" });
  }
});

app.use(express.static(path.join(__dirname, "public")));

function cleanText(value, max = 200) {
  return String(value ?? "").trim().slice(0, max);
}

function cleanUrl(value) {
  const candidate = cleanText(value, 1000);
  if (!candidate) return "";
  try {
    const url = new URL(candidate);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function normalizeQuestion(raw) {
  const type = raw?.type === "text" ? "text" : "choice";
  const prompt = cleanText(raw?.prompt, 300);
  if (!prompt) throw new Error("У каждого вопроса должен быть текст");

  const duration = Math.min(120, Math.max(5, Number(raw?.duration) || 20));
  const points = Math.min(5000, Math.max(0, Number(raw?.points) || 1000));
  const mediaType = ["image", "video"].includes(raw?.mediaType) ? raw.mediaType : "none";
  const mediaUrl = mediaType === "none" ? "" : cleanUrl(raw?.mediaUrl);

  if (type === "text") {
    const correctText = cleanText(raw?.correctText, 120);
    if (!correctText) throw new Error(`У вопроса «${prompt}» не указан правильный ответ`);
    return { type, prompt, duration, points, mediaType, mediaUrl, correctText };
  }

  const answers = Array.isArray(raw?.answers)
    ? raw.answers.slice(0, 6).map((answer) => cleanText(answer, 120))
    : [];
  if (answers.length < 2 || answers.some((answer) => !answer)) {
    throw new Error(`У вопроса «${prompt}» должно быть не менее двух вариантов`);
  }
  const correctIndex = Number(raw?.correctIndex);
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= answers.length) {
    throw new Error(`У вопроса «${prompt}» не выбран правильный вариант`);
  }
  return { type, prompt, duration, points, mediaType, mediaUrl, answers, correctIndex };
}

function normalizeQuiz(raw) {
  const title = cleanText(raw?.title, 100) || "Новая викторина";
  if (!Array.isArray(raw?.questions) || raw.questions.length === 0 || raw.questions.length > 50) {
    throw new Error("Добавьте от 1 до 50 вопросов");
  }
  return { title, questions: raw.questions.map(normalizeQuestion) };
}

function createPin() {
  let pin;
  do pin = String(Math.floor(100000 + Math.random() * 900000));
  while (rooms.has(pin));
  return pin;
}

function publicPlayers(room) {
  return [...room.players.values()]
    .map(({ id, name, score, connected }) => ({ id, name, score, connected }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function emitLobby(room) {
  io.to(room.pin).emit("game:lobby", {
    pin: room.pin,
    title: room.quiz.title,
    players: publicPlayers(room)
  });
}

function clientQuestion(question, index, total, endsAt) {
  return {
    index,
    total,
    prompt: question.prompt,
    type: question.type,
    duration: question.duration,
    points: question.points,
    mediaType: question.mediaType,
    mediaUrl: question.mediaUrl,
    answers: question.type === "choice" ? question.answers : undefined,
    endsAt
  };
}

function beginQuestion(room, index) {
  clearTimeout(room.timer);
  room.questionIndex = index;
  room.phase = "question";
  room.answers.clear();
  room.questionStartedAt = Date.now();
  const question = room.quiz.questions[index];
  room.endsAt = room.questionStartedAt + question.duration * 1000;

  io.to(room.pin).emit("game:question", clientQuestion(
    question,
    index,
    room.quiz.questions.length,
    room.endsAt
  ));

  room.timer = setTimeout(() => revealResults(room), question.duration * 1000 + 100);
}

function revealResults(room) {
  if (!room || room.phase !== "question") return;
  clearTimeout(room.timer);
  room.phase = "results";
  const question = room.quiz.questions[room.questionIndex];
  const counts = question.type === "choice"
    ? question.answers.map((_answer, index) =>
      [...room.answers.values()].filter((answer) => Number(answer.value) === index).length)
    : [];

  io.to(room.pin).emit("game:results", {
    questionIndex: room.questionIndex,
    type: question.type,
    answers: question.answers,
    correctIndex: question.correctIndex,
    correctText: question.type === "text" ? question.correctText : undefined,
    counts,
    leaderboard: publicPlayers(room).slice(0, 10),
    answered: room.answers.size,
    totalPlayers: room.players.size
  });
}

function finishGame(room) {
  clearTimeout(room.timer);
  room.phase = "finished";
  const leaderboard = publicPlayers(room);
  io.to(room.pin).emit("game:finished", {
    title: room.quiz.title,
    leaderboard
  });
  if (room.sessionId && !room.resultSaved) {
    room.resultSaved = true;
    storage.finishSession(room.sessionId, leaderboard).catch((error) => {
      room.resultSaved = false;
      console.error("Не удалось сохранить результаты:", error);
    });
  }
}

function findHostedRoom(socket) {
  return [...rooms.values()].find((room) => room.hostId === socket.id);
}

io.on("connection", (socket) => {
  socket.on("host:create", async (payload, respond = () => {}) => {
    try {
      const previousRoom = findHostedRoom(socket);
      if (previousRoom) {
        clearTimeout(previousRoom.timer);
        socket.to(previousRoom.pin).emit("game:closed");
        socket.leave(previousRoom.pin);
        rooms.delete(previousRoom.pin);
      }
      const quiz = normalizeQuiz(payload);
      const hostToken = cleanText(payload?.hostToken, 100);
      if (hostToken.length < 16) throw new Error("Не удалось определить ведущего");
      const requestedQuizId = cleanText(payload?.quizId, 100);
      const quizId = await storage.saveQuiz(hostToken, quiz, requestedQuizId);
      const pin = createPin();
      const room = {
        pin,
        quiz,
        quizId,
        sessionId: null,
        resultSaved: false,
        hostId: socket.id,
        phase: "lobby",
        questionIndex: -1,
        questionStartedAt: 0,
        endsAt: 0,
        players: new Map(),
        answers: new Map(),
        timer: null
      };
      rooms.set(pin, room);
      socket.join(pin);
      socket.data.role = "host";
      socket.data.pin = pin;
      respond({ ok: true, pin });
      emitLobby(room);
    } catch (error) {
      respond({ ok: false, error: error.message || "Не удалось создать игру" });
    }
  });

  socket.on("player:join", (payload, respond = () => {}) => {
    const pin = cleanText(payload?.pin, 6);
    const name = cleanText(payload?.name, 24);
    const room = rooms.get(pin);
    if (!room) return respond({ ok: false, error: "Комната с таким PIN не найдена" });
    if (room.phase !== "lobby") return respond({ ok: false, error: "Игра уже началась" });
    if (!name) return respond({ ok: false, error: "Введите имя" });
    if (room.players.size >= 200) return respond({ ok: false, error: "Комната заполнена" });
    if ([...room.players.values()].some((player) => player.name.toLowerCase() === name.toLowerCase())) {
      return respond({ ok: false, error: "Это имя уже занято" });
    }

    room.players.set(socket.id, { id: socket.id, name, score: 0, connected: true });
    socket.join(pin);
    socket.data.role = "player";
    socket.data.pin = pin;
    respond({ ok: true, title: room.quiz.title });
    emitLobby(room);
  });

  socket.on("host:start", async () => {
    const room = findHostedRoom(socket);
    if (!room || room.phase !== "lobby" || room.players.size === 0) return;
    try {
      room.sessionId = await storage.createSession(room.quizId, room.pin);
    } catch (error) {
      console.error("Не удалось создать запись игровой сессии:", error);
    }
    beginQuestion(room, 0);
  });

  socket.on("host:reveal", () => {
    const room = findHostedRoom(socket);
    if (room) revealResults(room);
  });

  socket.on("host:next", () => {
    const room = findHostedRoom(socket);
    if (!room || room.phase !== "results") return;
    const nextIndex = room.questionIndex + 1;
    if (nextIndex >= room.quiz.questions.length) finishGame(room);
    else beginQuestion(room, nextIndex);
  });

  socket.on("player:answer", (payload, respond = () => {}) => {
    const room = rooms.get(socket.data.pin);
    const player = room?.players.get(socket.id);
    if (!room || !player || room.phase !== "question") {
      return respond({ ok: false, error: "Сейчас нельзя отвечать" });
    }
    if (room.answers.has(socket.id)) return respond({ ok: false, error: "Ответ уже принят" });

    const question = room.quiz.questions[room.questionIndex];
    let value;
    let correct = false;
    if (question.type === "choice") {
      value = Number(payload?.value);
      if (!Number.isInteger(value) || value < 0 || value >= question.answers.length) {
        return respond({ ok: false, error: "Некорректный вариант" });
      }
      correct = value === question.correctIndex;
    } else {
      value = cleanText(payload?.value, 120);
      if (!value) return respond({ ok: false, error: "Введите ответ" });
      correct = value.toLocaleLowerCase("ru") === question.correctText.toLocaleLowerCase("ru");
    }

    const elapsed = Date.now() - room.questionStartedAt;
    const ratio = Math.max(0, 1 - elapsed / (question.duration * 1000));
    const earned = correct ? Math.round(question.points * (0.5 + ratio * 0.5)) : 0;
    player.score += earned;
    room.answers.set(socket.id, { value, correct, earned });
    respond({ ok: true, correct, earned });
    io.to(room.hostId).emit("game:progress", {
      answered: room.answers.size,
      totalPlayers: room.players.size
    });

    if (room.answers.size >= room.players.size) {
      setTimeout(() => revealResults(room), 600);
    }
  });

  socket.on("disconnect", () => {
    const pin = socket.data.pin;
    const room = rooms.get(pin);
    if (!room) return;
    if (room.hostId === socket.id) {
      clearTimeout(room.timer);
      io.to(pin).emit("game:closed");
      rooms.delete(pin);
      return;
    }
    const player = room.players.get(socket.id);
    if (!player) return;
    if (room.phase === "lobby") room.players.delete(socket.id);
    else player.connected = false;
    emitLobby(room);
  });
});

server.listen(PORT, () => {
  console.log(`Quiz Live запущен на http://localhost:${PORT}`);
});
