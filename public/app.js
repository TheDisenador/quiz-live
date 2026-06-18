const socket = io();
const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
let badge = document.querySelector("#connectionBadge");
const authArea = document.querySelector("#authArea");

let role = null;
let currentPin = null;
let currentUser = null;
let oauthConfigured = false;
let editingQuizId = null;
let questionCounter = 0;
let timerId = null;
let progress = { answered: 0, totalPlayers: 0 };
let savedQuizzes = new Map();

async function loadAuth() {
  try {
    const response = await fetch("/api/me");
    const data = await response.json();
    currentUser = data.user;
    oauthConfigured = data.oauthConfigured;
  } catch {
    currentUser = null;
  }
  renderAuth();
}

function renderAuth() {
  if (currentUser) {
    authArea.innerHTML = `
      <button class="user-pill" data-action="dashboard">
        ${currentUser.avatarUrl ? `<img src="${escapeHtml(currentUser.avatarUrl)}" alt="">` : ""}
        <span>${escapeHtml(currentUser.name)}</span>
      </button>
      <button class="logout-link" data-action="logout">Выйти</button>
      <span id="connectionBadge" class="connection ${socket.connected ? "" : "offline"}">${socket.connected ? "Онлайн" : "Нет связи"}</span>`;
  } else {
    authArea.innerHTML = `
      <button class="history-link" data-action="login">Войти ведущему</button>
      <span id="connectionBadge" class="connection ${socket.connected ? "" : "offline"}">${socket.connected ? "Онлайн" : "Нет связи"}</span>`;
  }
  badge = document.querySelector("#connectionBadge");
}

function leaveActiveSession() {
  if (!currentPin) return;
  if (role === "host") socket.emit("host:close");
  if (role === "player") socket.emit("player:leave");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
  })[char]);
}

function notify(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toast.classList.remove("show"), 2600);
}

function useTemplate(id) {
  clearInterval(timerId);
  app.replaceChildren(document.querySelector(id).content.cloneNode(true));
}

function showHome(invitePin = "") {
  leaveActiveSession();
  role = null;
  currentPin = null;
  useTemplate("#homeTemplate");
  const joinForm = document.querySelector("#joinForm");
  const normalizedPin = /^\d{6}$/.test(String(invitePin)) ? String(invitePin) : "";
  if (normalizedPin) {
    joinForm.elements.pin.value = normalizedPin;
    joinForm.querySelector("[data-pin-field]").classList.add("is-hidden");
    joinForm.querySelector("h2").textContent = "Войти в викторину";
    joinForm.querySelector("[data-invite-copy]").innerHTML = `PIN <strong>${escapeHtml(normalizedPin)}</strong> уже указан. Введите только имя.`;
  }
  joinForm.addEventListener("submit", joinGame);
}

function showLogin() {
  leaveActiveSession();
  role = null;
  currentPin = null;
  app.innerHTML = `
    <section class="login-card card">
      <span class="eyebrow">Кабинет ведущего</span>
      <h1>Ваши викторины — в одном месте</h1>
      <p>Войдите через корпоративную или личную почту Google, чтобы заранее создавать викторины, запускать их позже и хранить историю результатов.</p>
      ${oauthConfigured
        ? `<a class="button button-primary google-button" href="/auth/google"><span class="google-mark">G</span>Войти через Google</a>`
        : `<p class="form-error">Google‑авторизация ещё настраивается администратором.</p>`}
    </section>`;
}

function showEditor(record = null) {
  if (!currentUser) return showLogin();
  leaveActiveSession();
  role = null;
  currentPin = null;
  useTemplate("#editorTemplate");
  questionCounter = 0;
  editingQuizId = record?.id || null;
  document.querySelector(".section-heading h1").textContent = record ? "Редактирование викторины" : "Новая викторина";
  const quiz = record?.quiz || null;
  if (quiz) {
    document.querySelector('#quizForm [name="title"]').value = quiz.title;
    quiz.questions.forEach((question) => addQuestion(question));
  } else {
    addQuestion({
      prompt: "",
      answers: ["", "", "", ""],
      correctIndex: 0,
      duration: 20,
      points: 1000
    });
  }
  document.querySelector("#quizForm").addEventListener("submit", createGame);
}

async function showHistory() {
  if (!currentUser) return showLogin();
  leaveActiveSession();
  role = null;
  currentPin = null;
  clearInterval(timerId);
  app.innerHTML = `
    <section class="history-shell">
      <div class="section-heading">
        <div><span class="eyebrow">Кабинет ведущего</span><h1>Мои викторины</h1></div>
        <button class="button button-primary" data-action="create">Новая викторина</button>
      </div>
      <div class="history-loading card">Загружаем историю…</div>
    </section>`;

  try {
    const response = await fetch("/api/quizzes");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Не удалось загрузить историю");
    savedQuizzes = new Map(data.quizzes.map((item) => [item.id, item]));
    renderHistory(data);
  } catch (error) {
    app.querySelector(".history-loading").innerHTML = `
      <h2>История пока недоступна</h2>
      <p>${escapeHtml(error.message)}</p>
      <button class="button button-ghost" data-action="home">На главную</button>`;
  }
}

function renderHistory(data) {
  const container = app.querySelector(".history-loading");
  if (!data.quizzes.length) {
    container.innerHTML = `
      <div class="empty-icon">⌁</div>
      <h2>Здесь появятся ваши игры</h2>
      <p>Создайте викторину и проведите первую комнату — итоговый рейтинг сохранится автоматически.</p>
      <button class="button button-primary" data-action="create">Создать викторину</button>`;
    return;
  }

  container.className = "history-list";
  container.innerHTML = data.quizzes.map((item) => `
    <article class="history-card card">
      <div class="history-card-head">
        <div>
          <span class="history-date">Создана ${formatDate(item.createdAt)}</span>
          <h2>${escapeHtml(item.title)}</h2>
          <p>${item.quiz.questions.length} ${plural(item.quiz.questions.length, "вопрос", "вопроса", "вопросов")} · ${item.sessions.length} ${plural(item.sessions.length, "игра", "игры", "игр")}</p>
        </div>
        <div class="quiz-actions">
          <button class="button button-ghost" data-edit-quiz="${escapeHtml(item.id)}">Редактировать</button>
          <button class="button button-primary" data-replay="${escapeHtml(item.id)}">Запустить</button>
        </div>
      </div>
      ${item.sessions.length ? `<div class="session-list">${item.sessions.map(sessionMarkup).join("")}</div>` : `<p class="no-sessions">Эту викторину ещё не проводили до конца.</p>`}
    </article>`).join("");
}

function sessionMarkup(session) {
  const winner = session.results?.[0];
  return `
    <details class="session-row">
      <summary>
        <span><strong>${formatDate(session.finishedAt)}</strong><small>PIN ${escapeHtml(session.pin)}</small></span>
        <span>${session.results.length} ${plural(session.results.length, "участник", "участника", "участников")}</span>
        <span>${winner ? `🏆 ${escapeHtml(winner.name)} · ${winner.score}` : "Без результатов"}</span>
      </summary>
      <div class="session-results">${leaderboardMarkup(session.results || [])}</div>
    </details>`;
}

function formatDate(value) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
  }).format(new Date(value));
}

function plural(number, one, few, many) {
  const mod10 = number % 10;
  const mod100 = number % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function addQuestion(data = {}) {
  const fragment = document.querySelector("#questionEditorTemplate").content.cloneNode(true);
  const card = fragment.querySelector(".question-card");
  card.dataset.id = String(++questionCounter);
  card.querySelector('[name="prompt"]').value = data.prompt || "";
  card.querySelector('[name="type"]').value = data.type || "choice";
  card.querySelector('[name="duration"]').value = String(data.duration || 20);
  card.querySelector('[name="points"]').value = String(data.points ?? 1000);
  card.querySelector('[name="mediaType"]').value = data.mediaType || "none";
  card.querySelector('[name="mediaUrl"]').value = data.mediaUrl || "";
  card.querySelector('[name="correctText"]').value = data.correctText || "";
  card.querySelectorAll('[name="answer"]').forEach((input, index) => {
    input.value = data.answers?.[index] || "";
  });
  const correct = card.querySelector(`[name="correct"][value="${data.correctIndex ?? 0}"]`);
  if (correct) correct.checked = true;
  wireQuestionCard(card);
  document.querySelector("#questionList").append(card);
  renumberQuestions();
}

function wireQuestionCard(card) {
  card.querySelector('[name="type"]').addEventListener("change", () => updateQuestionFields(card));
  card.querySelector('[name="mediaType"]').addEventListener("change", () => updateQuestionFields(card));
  updateQuestionFields(card);
}

function updateQuestionFields(card) {
  const isText = card.querySelector('[name="type"]').value === "text";
  card.querySelector(".choice-fields").classList.toggle("is-hidden", isText);
  card.querySelector(".text-fields").classList.toggle("is-hidden", !isText);
  card.querySelectorAll('[name="answer"], [name="correct"]').forEach((input) => input.disabled = isText);
  card.querySelector('[name="correctText"]').disabled = !isText;

  const hasMedia = card.querySelector('[name="mediaType"]').value !== "none";
  card.querySelector(".media-url").classList.toggle("is-hidden", !hasMedia);
  card.querySelector('[name="mediaUrl"]').disabled = !hasMedia;
}

function renumberQuestions() {
  document.querySelectorAll(".question-card").forEach((card, index) => {
    card.querySelector("[data-question-number]").textContent = `Вопрос ${index + 1}`;
  });
}

function serializeQuiz(form) {
  return {
    title: form.elements.title.value,
    questions: [...form.querySelectorAll(".question-card")].map((card) => {
      const type = card.querySelector('[name="type"]').value;
      const question = {
        prompt: card.querySelector('[name="prompt"]').value,
        type,
        duration: Number(card.querySelector('[name="duration"]').value),
        points: Number(card.querySelector('[name="points"]').value),
        mediaType: card.querySelector('[name="mediaType"]').value,
        mediaUrl: card.querySelector('[name="mediaUrl"]').value
      };
      if (type === "choice") {
        question.answers = [...card.querySelectorAll('[name="answer"]')].map((input) => input.value);
        question.correctIndex = Number(card.querySelector('[name="correct"]:checked')?.value || 0);
      } else {
        question.correctText = card.querySelector('[name="correctText"]').value;
      }
      return question;
    })
  };
}

async function createGame(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const error = form.querySelector("[data-error]");
  error.textContent = "";
  const mode = event.submitter?.value || "save";
  try {
    const response = await fetch(editingQuizId ? `/api/quizzes/${editingQuizId}` : "/api/quizzes", {
      method: editingQuizId ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(serializeQuiz(form))
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Не удалось сохранить викторину");
    editingQuizId = data.id;
    if (mode === "start") launchQuiz(data.id);
    else {
      notify("Викторина сохранена");
      showHistory();
    }
  } catch (saveError) {
    error.textContent = saveError.message;
  }
}

function launchQuiz(quizId) {
  if (!currentUser) return showLogin();
  role = "host";
  app.innerHTML = `<section class="game-shell"><div class="status-card card"><h1>Создаём комнату…</h1></div></section>`;
  socket.emit("host:create", { quizId }, (response) => {
    if (!response.ok) {
      role = null;
      notify(response.error);
      showHistory();
      return;
    }
    currentPin = response.pin;
  });
}

function joinGame(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const error = form.querySelector("[data-error]");
  error.textContent = "";
  role = "player";
  const payload = { pin: form.elements.pin.value, name: form.elements.name.value };
  socket.emit("player:join", payload, (response) => {
    if (!response.ok) {
      role = null;
      error.textContent = response.error;
      return;
    }
    currentPin = payload.pin;
  });
}

function renderLobby(data) {
  currentPin = data.pin;
  if (role === "host") {
    const inviteUrl = new URL("/", location.origin);
    inviteUrl.searchParams.set("pin", data.pin);
    app.innerHTML = `
      <section class="game-shell">
        <span class="pin-label">Подключайтесь на этом сайте по PIN</span>
        <h1 class="pin">${escapeHtml(data.pin)}</h1>
        <p class="room-title">${escapeHtml(data.title)}</p>
        <div class="invite-link card">
          <span>Или отправьте участникам ссылку</span>
          <div class="invite-row">
            <input value="${escapeHtml(inviteUrl.toString())}" readonly aria-label="Ссылка для участников">
            <button class="button button-ghost" type="button" data-copy-invite>Копировать</button>
          </div>
        </div>
        <div class="player-cloud">
          ${data.players.map((p) => `<span class="player-chip ${p.connected ? "" : "offline"}">${escapeHtml(p.name)}</span>`).join("") || "<span class=\"waiting-copy\">Ждём первых участников…</span>"}
        </div>
        <button class="button button-primary button-large" data-start ${data.players.length ? "" : "disabled"}>Начать игру · ${data.players.length}</button>
      </section>`;
    app.querySelector("[data-copy-invite]").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(inviteUrl.toString());
        notify("Ссылка для участников скопирована");
      } catch {
        const input = app.querySelector('[aria-label="Ссылка для участников"]');
        input.select();
        notify("Выделили ссылку — скопируйте её вручную");
      }
    });
    app.querySelector("[data-start]").addEventListener("click", (event) => {
      event.currentTarget.disabled = true;
      event.currentTarget.textContent = "Запускаем…";
      socket.emit("host:start");
    }, { once: true });
  } else {
    app.innerHTML = `
      <section class="game-shell">
        <div class="status-card card">
          <div class="status-icon">✓</div>
          <h1 class="waiting-title">Вы в игре!</h1>
          <p class="waiting-copy">${escapeHtml(data.title)}<br>Ждём, когда ведущий начнёт.</p>
        </div>
      </section>`;
  }
}

function mediaMarkup(question) {
  if (!question.mediaUrl || question.mediaType === "none") return "";
  const url = escapeHtml(question.mediaUrl);
  if (question.mediaType === "image") {
    return `<div class="media-stage"><img src="${url}" alt="Иллюстрация к вопросу"></div>`;
  }
  const youtubeId = getYoutubeId(question.mediaUrl);
  if (youtubeId) {
    return `<div class="media-stage"><iframe src="https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&mute=1" title="Видео к вопросу" allow="autoplay; encrypted-media" allowfullscreen></iframe></div>`;
  }
  return `<div class="media-stage"><video src="${url}" controls autoplay muted playsinline></video></div>`;
}

function getYoutubeId(value) {
  try {
    const url = new URL(value);
    let id = "";
    if (url.hostname === "youtu.be" || url.hostname.endsWith(".youtu.be")) id = url.pathname.slice(1).split("/")[0];
    if (url.hostname === "youtube.com" || url.hostname.endsWith(".youtube.com")) id = url.searchParams.get("v") || url.pathname.split("/embed/")[1]?.split("/")[0] || "";
    return /^[\w-]{6,20}$/.test(id) ? id : "";
  } catch {}
  return "";
}

function startTimer(endsAt) {
  clearInterval(timerId);
  const update = () => {
    const seconds = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    const timer = document.querySelector("[data-timer]");
    if (timer) timer.textContent = seconds;
    if (seconds <= 0) clearInterval(timerId);
  };
  update();
  timerId = setInterval(update, 250);
}

function renderQuestion(question) {
  progress = { answered: 0, totalPlayers: progress.totalPlayers || 0 };
  const answerMarkup = question.type === "choice"
    ? `<div class="answers-grid">${question.answers.map((answer, index) => `<button class="answer-button" data-answer="${index}" ${role === "host" ? "disabled" : ""}>${escapeHtml(answer)}</button>`).join("")}</div>`
    : role === "player"
      ? `<form class="text-answer-form"><input name="answer" maxlength="120" placeholder="Введите ответ" required autocomplete="off"><button class="button button-primary">Ответить</button></form>`
      : `<div class="card status-card"><p class="waiting-copy">Участники вводят ответ на своих устройствах</p></div>`;

  app.innerHTML = `
    <section class="question-view">
      <div class="question-meta"><span>Вопрос ${question.index + 1} из ${question.total}</span><span class="timer" data-timer>—</span></div>
      <h1>${escapeHtml(question.prompt)}</h1>
      ${mediaMarkup(question)}
      ${answerMarkup}
      ${role === "host" ? `<p class="progress-copy" data-progress>Ответили: 0</p><button class="button button-ghost" data-reveal>Завершить вопрос</button>` : ""}
    </section>`;

  startTimer(question.endsAt);
  if (role === "player") {
    app.querySelectorAll("[data-answer]").forEach((button) => button.addEventListener("click", () => submitAnswer(button.dataset.answer)));
    app.querySelector(".text-answer-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      submitAnswer(event.currentTarget.elements.answer.value);
    });
  } else {
    app.querySelector("[data-reveal]").addEventListener("click", () => socket.emit("host:reveal"));
  }
}

function submitAnswer(value) {
  app.querySelectorAll("button, input").forEach((element) => element.disabled = true);
  socket.emit("player:answer", { value }, (response) => {
    if (!response.ok) {
      notify(response.error);
      return;
    }
    app.innerHTML = `
      <section class="game-shell">
        <div class="status-card card">
          <div class="status-icon">${response.correct ? "⚡" : "✓"}</div>
          <h1>${response.correct ? "Верно!" : "Ответ принят"}</h1>
          <p class="score-flash">${response.correct ? `+${response.earned}` : "+0"}</p>
          <p class="waiting-copy">Ждём остальных участников…</p>
        </div>
      </section>`;
  });
}

function renderResults(data) {
  clearInterval(timerId);
  const maxCount = Math.max(1, ...(data.counts || []));
  const answerBlock = data.type === "choice"
    ? data.answers.map((answer, index) => `
        <div class="bar-row">
          <div class="bar-track ${index === data.correctIndex ? "correct" : ""}">
            <div class="bar-fill" style="width:${(data.counts[index] / maxCount) * 100}%"></div>
            <span class="bar-label">${index === data.correctIndex ? "✓ " : ""}${escapeHtml(answer)}</span>
          </div><strong>${data.counts[index]}</strong>
        </div>`).join("")
    : `<p class="waiting-copy">Правильный ответ</p><h2>${escapeHtml(data.correctText)}</h2><p>${data.answered} ответов получено</p>`;

  app.innerHTML = `
    <section class="result-shell">
      <span class="eyebrow">Промежуточный результат</span>
      <h1>Как ответили?</h1>
      <div class="result-layout">
        <div class="result-card card"><h2>Ответы</h2>${answerBlock}</div>
        <div class="result-card card"><h2>Лидеры</h2>${leaderboardMarkup(data.leaderboard)}</div>
      </div>
      ${role === "host" ? `<div class="result-actions"><button class="button button-primary button-large" data-next>Дальше</button></div>` : `<p class="waiting-copy result-actions">Следующий вопрос запускает ведущий</p>`}
    </section>`;
  app.querySelector("[data-next]")?.addEventListener("click", () => socket.emit("host:next"));
}

function leaderboardMarkup(players) {
  return players.length
    ? players.map((player, index) => `<div class="leader-row"><strong>${index + 1}</strong><span>${escapeHtml(player.name)}</span><strong>${player.score}</strong></div>`).join("")
    : "<p class=\"waiting-copy\">Пока пусто</p>";
}

function renderFinished(data) {
  clearInterval(timerId);
  const winners = data.leaderboard.slice(0, 3);
  app.innerHTML = `
    <section class="result-shell">
      <span class="eyebrow">Игра завершена</span>
      <h1>${escapeHtml(data.title)}</h1>
      <div class="podium">
        ${winners[1] ? `<div class="podium-place"><span>2 · ${escapeHtml(winners[1].name)}</span><small>${winners[1].score}</small></div>` : ""}
        ${winners[0] ? `<div class="podium-place"><span>1 · ${escapeHtml(winners[0].name)}</span><small>${winners[0].score}</small></div>` : ""}
        ${winners[2] ? `<div class="podium-place"><span>3 · ${escapeHtml(winners[2].name)}</span><small>${winners[2].score}</small></div>` : ""}
      </div>
      <div class="result-card card">${leaderboardMarkup(data.leaderboard)}</div>
      <div class="result-actions"><button class="button button-primary" data-action="home">На главную</button></div>
    </section>`;
}

document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "home") showHome();
  if (action === "create") currentUser ? showEditor() : showLogin();
  if (action === "history" || action === "dashboard") showHistory();
  if (action === "login") showLogin();
  if (action === "logout") {
    fetch("/auth/logout", { method: "POST" }).finally(() => {
      currentUser = null;
      renderAuth();
      showHome();
    });
  }
  if (action === "add-question") addQuestion();
  if (action === "remove-question") {
    const cards = document.querySelectorAll(".question-card");
    if (cards.length <= 1) return notify("Нужен хотя бы один вопрос");
    event.target.closest(".question-card").remove();
    renumberQuestions();
  }
  const replayId = event.target.closest("[data-replay]")?.dataset.replay;
  if (replayId && savedQuizzes.has(replayId)) launchQuiz(replayId);
  const editId = event.target.closest("[data-edit-quiz]")?.dataset.editQuiz;
  if (editId && savedQuizzes.has(editId)) showEditor(savedQuizzes.get(editId));
});

socket.on("connect", () => {
  if (badge) {
    badge.textContent = "Онлайн";
    badge.classList.remove("offline");
  }
});
socket.on("disconnect", () => {
  if (badge) {
    badge.textContent = "Нет связи";
    badge.classList.add("offline");
  }
});
socket.on("game:lobby", renderLobby);
socket.on("game:question", renderQuestion);
socket.on("game:progress", (data) => {
  progress = data;
  const node = document.querySelector("[data-progress]");
  if (node) node.textContent = `Ответили: ${data.answered} из ${data.totalPlayers}`;
});
socket.on("game:results", renderResults);
socket.on("game:finished", renderFinished);
socket.on("game:closed", () => {
  showHome();
  notify("Ведущий закрыл комнату");
});

loadAuth().then(() => {
  const params = new URLSearchParams(location.search);
  const invitePin = params.get("pin") || "";
  if (params.get("login") === "success") {
    history.replaceState({}, "", "/");
    showHistory();
  } else {
    if (params.get("login") === "error") notify("Не удалось войти через Google");
    if (params.has("login")) history.replaceState({}, "", invitePin ? `/?pin=${encodeURIComponent(invitePin)}` : "/");
    showHome(invitePin);
  }
});
