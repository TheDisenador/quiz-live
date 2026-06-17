const crypto = require("crypto");
const { Pool } = require("pg");

function createMemoryStorage() {
  const quizzes = [];
  const sessions = [];

  return {
    kind: "memory",
    ready: Promise.resolve(),
    async saveQuiz(hostToken, quiz, existingId) {
      const existing = quizzes.find((item) => item.id === existingId && item.hostToken === hostToken);
      if (existing) return existing.id;
      const record = {
        id: crypto.randomUUID(),
        hostToken,
        title: quiz.title,
        quiz,
        createdAt: new Date().toISOString()
      };
      quizzes.push(record);
      return record.id;
    },
    async createSession(quizId, pin) {
      const record = {
        id: crypto.randomUUID(),
        quizId,
        pin,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        results: []
      };
      sessions.push(record);
      return record.id;
    },
    async finishSession(sessionId, players) {
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) return;
      session.finishedAt = new Date().toISOString();
      session.results = players.map((player, index) => ({
        name: player.name,
        score: player.score,
        rank: index + 1
      }));
    },
    async getHistory(hostToken) {
      return quizzes
        .filter((quiz) => quiz.hostToken === hostToken)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((quiz) => ({
          id: quiz.id,
          title: quiz.title,
          quiz: quiz.quiz,
          createdAt: quiz.createdAt,
          sessions: sessions
            .filter((session) => session.quizId === quiz.id && session.finishedAt)
            .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
        }));
    }
  };
}

function createPostgresStorage(databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false },
    max: 5
  });

  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS quiz_definitions (
      id TEXT PRIMARY KEY,
      host_token TEXT NOT NULL,
      title TEXT NOT NULL,
      quiz_data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS quiz_definitions_host_token_idx
      ON quiz_definitions (host_token, created_at DESC);

    CREATE TABLE IF NOT EXISTS game_sessions (
      id TEXT PRIMARY KEY,
      quiz_id TEXT NOT NULL REFERENCES quiz_definitions(id) ON DELETE CASCADE,
      room_pin TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS game_sessions_quiz_id_idx
      ON game_sessions (quiz_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS game_results (
      session_id TEXT NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
      player_name TEXT NOT NULL,
      score INTEGER NOT NULL,
      rank INTEGER NOT NULL,
      PRIMARY KEY (session_id, rank)
    );
  `);

  return {
    kind: "postgres",
    ready,
    async saveQuiz(hostToken, quiz, existingId) {
      await ready;
      if (existingId) {
        const existing = await pool.query(
          `SELECT id FROM quiz_definitions WHERE id = $1 AND host_token = $2`,
          [existingId, hostToken]
        );
        if (existing.rowCount) return existing.rows[0].id;
      }
      const id = crypto.randomUUID();
      await pool.query(
        `INSERT INTO quiz_definitions (id, host_token, title, quiz_data)
         VALUES ($1, $2, $3, $4)`,
        [id, hostToken, quiz.title, quiz]
      );
      return id;
    },
    async createSession(quizId, pin) {
      await ready;
      const id = crypto.randomUUID();
      await pool.query(
        `INSERT INTO game_sessions (id, quiz_id, room_pin) VALUES ($1, $2, $3)`,
        [id, quizId, pin]
      );
      return id;
    },
    async finishSession(sessionId, players) {
      await ready;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `UPDATE game_sessions SET finished_at = NOW() WHERE id = $1`,
          [sessionId]
        );
        for (let index = 0; index < players.length; index += 1) {
          const player = players[index];
          await client.query(
            `INSERT INTO game_results (session_id, player_name, score, rank)
             VALUES ($1, $2, $3, $4)`,
            [sessionId, player.name, player.score, index + 1]
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    async getHistory(hostToken) {
      await ready;
      const { rows } = await pool.query(`
        SELECT
          q.id AS quiz_id,
          q.title,
          q.quiz_data,
          q.created_at,
          s.id AS session_id,
          s.room_pin,
          s.started_at,
          s.finished_at,
          r.player_name,
          r.score,
          r.rank
        FROM quiz_definitions q
        LEFT JOIN game_sessions s ON s.quiz_id = q.id AND s.finished_at IS NOT NULL
        LEFT JOIN game_results r ON r.session_id = s.id
        WHERE q.host_token = $1
        ORDER BY q.created_at DESC, s.finished_at DESC NULLS LAST, r.rank ASC
      `, [hostToken]);

      const quizzes = new Map();
      for (const row of rows) {
        if (!quizzes.has(row.quiz_id)) {
          quizzes.set(row.quiz_id, {
            id: row.quiz_id,
            title: row.title,
            quiz: row.quiz_data,
            createdAt: row.created_at,
            sessions: []
          });
        }
        const quiz = quizzes.get(row.quiz_id);
        if (!row.session_id) continue;
        let session = quiz.sessions.find((item) => item.id === row.session_id);
        if (!session) {
          session = {
            id: row.session_id,
            pin: row.room_pin,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
            results: []
          };
          quiz.sessions.push(session);
        }
        if (row.player_name) {
          session.results.push({ name: row.player_name, score: row.score, rank: row.rank });
        }
      }
      return [...quizzes.values()];
    }
  };
}

function createStorage(databaseUrl) {
  return databaseUrl ? createPostgresStorage(databaseUrl) : createMemoryStorage();
}

module.exports = { createStorage };
