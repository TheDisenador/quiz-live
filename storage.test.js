const test = require("node:test");
const assert = require("node:assert/strict");
const { createStorage } = require("./storage");

const quiz = {
  title: "Тестовая викторина",
  questions: [{
    type: "choice",
    prompt: "Вопрос",
    duration: 20,
    points: 1000,
    mediaType: "none",
    mediaUrl: "",
    answers: ["Да", "Нет"],
    correctIndex: 0
  }]
};

test("saved quizzes and game history belong only to their host", async () => {
  const storage = createStorage();
  const firstHost = await storage.upsertUser({
    googleSub: "google-1", email: "first@example.com", name: "First", avatarUrl: ""
  });
  const secondHost = await storage.upsertUser({
    googleSub: "google-2", email: "second@example.com", name: "Second", avatarUrl: ""
  });

  const quizId = await storage.saveQuiz(firstHost.id, quiz);
  assert.equal((await storage.getDashboard(firstHost.id)).length, 1);
  assert.equal((await storage.getDashboard(secondHost.id)).length, 0);
  assert.equal(await storage.getQuiz(secondHost.id, quizId), null);

  const sessionId = await storage.createSession(quizId, "123456");
  await storage.finishSession(sessionId, [{ name: "Алия", score: 900 }]);

  const [savedQuiz] = await storage.getDashboard(firstHost.id);
  assert.equal(savedQuiz.sessions.length, 1);
  assert.deepEqual(savedQuiz.sessions[0].results, [{ name: "Алия", score: 900, rank: 1 }]);
});
