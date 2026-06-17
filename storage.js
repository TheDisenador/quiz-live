const crypto = require("crypto");

function mapMemoryDashboard(quizzes, sessions, userId) {
  return quizzes
    .filter((quiz) => quiz.userId === userId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((quiz) => ({
      id: quiz.id,
      title: quiz.title,
      quiz: quiz.quiz,
      createdAt: quiz.createdAt,
      updatedAt: quiz.updatedAt,
      sessions: sessions
        .filter((session) => session.quizId === quiz.id && session.finishedAt)
        .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
    }));
}

function createMemoryStorage() {
  const users = [];
  const quizzes = [];
  const sessions = [];

  return {
    kind: "memory",
    ready: Promise.resolve(),
    async upsertUser(profile) {
      let user = users.find((item) => item.googleSub === profile.googleSub);
      if (!user) {
        user = { id: crypto.randomUUID(), ...profile, createdAt: new Date().toISOString() };
        users.push(user);
      } else {
        Object.assign(user, profile);
      }
      return user;
    },
    async saveQuiz(userId, quiz, existingId) {
      const existing = quizzes.find((item) => item.id === existingId && item.userId === userId);
      if (existing) {
        existing.title = quiz.title;
        existing.quiz = quiz;
        existing.updatedAt = new Date().toISOString();
        return existing.id;
      }
      const now = new Date().toISOString();
      const record = { id: crypto.randomUUID(), userId, title: quiz.title, quiz, createdAt: now, updatedAt: now };
      quizzes.push(record);
      return record.id;
    },
    async getQuiz(userId, quizId) {
      const record = quizzes.find((item) => item.id === quizId && item.userId === userId);
      return record ? { id: record.id, title: record.title, questions: record.quiz.questions } : null;
    },
    async getDashboard(userId) {
      return mapMemoryDashboard(quizzes, sessions, userId);
    },
    async createSession(quizId, pin) {
      const record = {
        id: crypto.randomUUID(), quizId, pin,
        startedAt: new Date().toISOString(), finishedAt: null, results: []
      };
      sessions.push(record);
      return record.id;
    },
    async finishSession(sessionId, players) {
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) return;
      session.finishedAt = new Date().toISOString();
      session.results = players.map((player, index) => ({ name: player.name, score: player.score, rank: index + 1 }));
    }
  };
}

function createPostgresStorage(databaseUrl) {
  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false },
    max: 5
  });

  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      google_sub TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      avatar_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS quiz_definitions (
      id TEXT PRIMARY KEY,
      host_token TEXT,
      title TEXT NOT NULL,
      quiz_data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE quiz_definitions ALTER COLUMN host_token DROP NOT NULL;
    ALTER TABLE quiz_definitions ADD COLUMN IF NOT EXISTS user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE quiz_definitions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    CREATE INDEX IF NOT EXISTS quiz_definitions_user_id_idx
      ON quiz_definitions (user_id, updated_at DESC);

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

  async function queryDashboard(userId) {
    await ready;
    const { rows } = await pool.query(`
      SELECT q.id AS quiz_id, q.title, q.quiz_data, q.created_at, q.updated_at,
             s.id AS session_id, s.room_pin, s.started_at, s.finished_at,
             r.player_name, r.score, r.rank
      FROM quiz_definitions q
      LEFT JOIN game_sessions s ON s.quiz_id = q.id AND s.finished_at IS NOT NULL
      LEFT JOIN game_results r ON r.session_id = s.id
      WHERE q.user_id = $1
      ORDER BY q.updated_at DESC, s.finished_at DESC NULLS LAST, r.rank ASC
    `, [userId]);

    const quizzes = new Map();
    for (const row of rows) {
      if (!quizzes.has(row.quiz_id)) {
        quizzes.set(row.quiz_id, {
          id: row.quiz_id, title: row.title, quiz: row.quiz_data,
          createdAt: row.created_at, updatedAt: row.updated_at, sessions: []
        });
      }
      const quiz = quizzes.get(row.quiz_id);
      if (!row.session_id) continue;
      let session = quiz.sessions.find((item) => item.id === row.session_id);
      if (!session) {
        session = {
          id: row.session_id, pin: row.room_pin,
          startedAt: row.started_at, finishedAt: row.finished_at, results: []
        };
        quiz.sessions.push(session);
      }
      if (row.player_name) session.results.push({ name: row.player_name, score: row.score, rank: row.rank });
    }
    return [...quizzes.values()];
  }

  return {
    kind: "postgres",
    ready,
    async upsertUser(profile) {
      await ready;
      const id = crypto.randomUUID();
      const { rows } = await pool.query(`
        INSERT INTO users (id, google_sub, email, name, avatar_url)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (google_sub) DO UPDATE SET
          email = EXCLUDED.email,
          name = EXCLUDED.name,
          avatar_url = EXCLUDED.avatar_url,
          updated_at = NOW()
        RETURNING id, email, name, avatar_url
      `, [id, profile.googleSub, profile.email, profile.name, profile.avatarUrl]);
      return { id: rows[0].id, email: rows[0].email, name: rows[0].name, avatarUrl: rows[0].avatar_url };
    },
    async saveQuiz(userId, quiz, existingId) {
      await ready;
      if (existingId) {
        const updated = await pool.query(`
          UPDATE quiz_definitions
          SET title = $1, quiz_data = $2, updated_at = NOW()
          WHERE id = $3 AND user_id = $4
          RETURNING id
        `, [quiz.title, quiz, existingId, userId]);
        if (updated.rowCount) return updated.rows[0].id;
      }
      const id = crypto.randomUUID();
      await pool.query(`
        INSERT INTO quiz_definitions (id, user_id, title, quiz_data)
        VALUES ($1, $2, $3, $4)
      `, [id, userId, quiz.title, quiz]);
      return id;
    },
    async getQuiz(userId, quizId) {
      await ready;
      const { rows } = await pool.query(`
        SELECT id, title, quiz_data FROM quiz_definitions WHERE id = $1 AND user_id = $2
      `, [quizId, userId]);
      if (!rows[0]) return null;
      return { id: rows[0].id, title: rows[0].title, questions: rows[0].quiz_data.questions };
    },
    getDashboard: queryDashboard,
    async createSession(quizId, pin) {
      await ready;
      const id = crypto.randomUUID();
      await pool.query(`INSERT INTO game_sessions (id, quiz_id, room_pin) VALUES ($1, $2, $3)`, [id, quizId, pin]);
      return id;
    },
    async finishSession(sessionId, players) {
      await ready;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`UPDATE game_sessions SET finished_at = NOW() WHERE id = $1`, [sessionId]);
        for (let index = 0; index < players.length; index += 1) {
          const player = players[index];
          await client.query(`
            INSERT INTO game_results (session_id, player_name, score, rank)
            VALUES ($1, $2, $3, $4)
          `, [sessionId, player.name, player.score, index + 1]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  };
}

function createStorage(databaseUrl) {
  return databaseUrl ? createPostgresStorage(databaseUrl) : createMemoryStorage();
}

module.exports = { createStorage };
