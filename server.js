const path = require("path");
const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { OAuth2Client } = require("google-auth-library");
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
const SESSION_COOKIE = "quiz_turan_session";
const OAUTH_STATE_COOKIE = "quiz_turan_oauth_state";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const AUTH_CALLBACK_URL = process.env.AUTH_CALLBACK_URL || "";

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size, storage: storage.kind }));

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((item) => {
    const index = item.indexOf("=");
    if (index < 0) return ["", ""];
    return [item.slice(0, index).trim(), decodeURIComponent(item.slice(index + 1))];
  }).filter(([key]) => key));
}

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function verifySession(token) {
  try {
    const [body, signature] = String(token || "").split(".");
    if (!body || !signature) return null;
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
    if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function requestUser(req) {
  return verifySession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

function requireAuth(req, res, next) {
  const user = requestUser(req);
  if (!user) return res.status(401).json({ error: "Войдите в аккаунт ведущего" });
  req.user = user;
  next();
}

function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path || "/"}`];
  if (options.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${options.sameSite || "Lax"}`);
  if (options.secure !== false && process.env.NODE_ENV === "production") parts.push("Secure");
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  res.append("Set-Cookie", parts.join("; "));
}

function oauthRedirectUri(req) {
  return AUTH_CALLBACK_URL || `${req.protocol}://${req.get("host")}/auth/google/callback`;
}

function googleClient(req) {
  return new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, oauthRedirectUri(req));
}

app.get("/auth/google", (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(503).send("Google OAuth ещё не настроен");
  const state = crypto.randomBytes(24).toString("hex");
  setCookie(res, OAUTH_STATE_COOKIE, state, { maxAge: 600, path: "/auth/google/callback" });
  const client = googleClient(req);
  res.redirect(client.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    state,
    prompt: "select_account"
  }));
});

app.get("/auth/google/callback", async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    if (!req.query.state || req.query.state !== cookies[OAUTH_STATE_COOKIE]) throw new Error("Некорректное состояние авторизации");
    const client = googleClient(req);
    const { tokens } = await client.getToken(String(req.query.code || ""));
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: GOOGLE_CLIENT_ID });
    const profile = ticket.getPayload();
    if (!profile?.sub || !profile.email || !profile.email_verified) throw new Error("Google не подтвердил адрес почты");
    const user = await storage.upsertUser({
      googleSub: profile.sub,
      email: profile.email,
      name: profile.name || profile.email,
      avatarUrl: profile.picture || ""
    });
    const session = signSession({ ...user, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
    setCookie(res, SESSION_COOKIE, session, { maxAge: 30 * 24 * 60 * 60 });
    setCookie(res, OAUTH_STATE_COOKIE, "", { maxAge: 0, path: "/auth/google/callback" });
    res.redirect("/?login=success");
  } catch (error) {
    console.error("Ошибка Google OAuth:", error.message);
    res.redirect("/?login=error");
  }
});

app.post("/auth/logout", (_req, res) => {
  setCookie(res, SESSION_COOKIE, "", { maxAge: 0 });
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  const user = requestUser(req);
  res.json({ user: user ? { id: user.id, email: user.email, name: user.name, avatarUrl: user.avatarUrl } : null, oauthConfigured: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) });
});

app.get("/api/quizzes", requireAuth, async (req, res) => {
  try {
    const quizzes = await storage.getDashboard(req.user.id);
    res.json({ quizzes, persistent: storage.kind === "postgres" });
  } catch (error) {
    console.error("Не удалось загрузить кабинет:", error);
    res.status(503).json({ error: "Кабинет временно недоступен" });
  }
});

app.post("/api/quizzes", requireAuth, async (req, res) => {
  try {
    const quiz = normalizeQuiz(req.body);
    const id = await storage.saveQuiz(req.user.id, quiz);
    res.status(201).json({ id, quiz });
  } catch (error) {
    res.status(400).json({ error: error.message || "Не удалось сохранить викторину" });
  }
});

app.put("/api/quizzes/:id", requireAuth, async (req, res) => {
  try {
    const quiz = normalizeQuiz(req.body);
    const id = await storage.saveQuiz(req.user.id, quiz, cleanText(req.params.id, 100));
    res.json({ id, quiz });
  } catch (error) {
    res.status(400).json({ error: error.message || "Не удалось обновить викторину" });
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
  if (!room || room.closed || rooms.get(room.pin) !== room) return;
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
  if (!room || room.closed || rooms.get(room.pin) !== room || room.phase !== "question") return;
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
  if (!room || room.closed || rooms.get(room.pin) !== room) return;
  clearTimeout(room.timer);
  clearTimeout(room.expiryTimer);
  room.phase = "finished";
  room.closed = true;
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
  rooms.delete(room.pin);
  for (const socketId of room.players.keys()) {
    const playerSocket = io.sockets.sockets.get(socketId);
    if (playerSocket) playerSocket.data.pin = null;
  }
  const hostSocket = io.sockets.sockets.get(room.hostId);
  if (hostSocket) hostSocket.data.pin = null;
}

function findHostedRoom(socket) {
  return [...rooms.values()].find((room) => room.hostId === socket.id);
}

function closeRoom(room, notify = true) {
  if (!room || room.closed) return;
  room.closed = true;
  clearTimeout(room.timer);
  clearTimeout(room.expiryTimer);
  rooms.delete(room.pin);
  if (notify) io.to(room.pin).emit("game:closed");
}

io.use((socket, next) => {
  socket.data.user = verifySession(parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE]);
  next();
});

io.on("connection", (socket) => {
  socket.on("host:close", () => {
    const room = findHostedRoom(socket);
    if (room) closeRoom(room);
    socket.data.pin = null;
  });

  socket.on("player:leave", () => {
    const room = rooms.get(socket.data.pin);
    if (!room) return;
    room.players.delete(socket.id);
    room.answers.delete(socket.id);
    socket.leave(room.pin);
    socket.data.pin = null;
    if (room.phase === "lobby") emitLobby(room);
    if (room.phase === "question" && room.players.size > 0 && room.answers.size >= room.players.size) {
      setTimeout(() => revealResults(room), 200);
    }
  });

  socket.on("host:create", async (payload, respond = () => {}) => {
    try {
      if (!socket.data.user) return respond({ ok: false, error: "Войдите в аккаунт ведущего" });
      const previousRoom = findHostedRoom(socket);
      if (previousRoom) {
        socket.to(previousRoom.pin).emit("game:closed");
        socket.leave(previousRoom.pin);
        closeRoom(previousRoom, false);
      }
      const quizId = cleanText(payload?.quizId, 100);
      const quiz = await storage.getQuiz(socket.data.user.id, quizId);
      if (!quiz) throw new Error("Викторина не найдена или принадлежит другому ведущему");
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
        timer: null,
        expiryTimer: null,
        closed: false
      };
      room.expiryTimer = setTimeout(() => closeRoom(room), 2 * 60 * 60 * 1000);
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
    // Reserve the transition before awaiting storage so repeated clicks cannot
    // create several sessions or start the first question more than once.
    room.phase = "starting";
    try {
      room.sessionId = await storage.createSession(room.quizId, room.pin);
    } catch (error) {
      console.error("Не удалось создать запись игровой сессии:", error);
    }
    if (room.closed || rooms.get(room.pin) !== room) return;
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
      closeRoom(room);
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
  console.log(`Quiz by Turan University запущен на http://localhost:${PORT}`);
});
